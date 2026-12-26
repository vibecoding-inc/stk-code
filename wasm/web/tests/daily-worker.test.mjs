import test from "node:test";
import assert from "node:assert/strict";
import { handleInteractions } from "../../worker/interactions/router.mjs";
import {
  build_bot_invite_url,
  DAILY_BOT_PING_PERMS,
} from "../../worker/lib/discord-api.mjs";
import { handleTokenExchange } from "../../worker/routes/token.mjs";
import { handleTimeTrials } from "../../worker/routes/time-trials.mjs";
import { compute_podium_hash } from "../../worker/domains/time-trials/podium.mjs";
import { handleDailyCron } from "../../worker/jobs/daily-cron.mjs";
import {
  generate_daily_challenge,
  get_daily_window_ms,
  shift_day_key,
} from "../../worker/domains/daily/schedule.mjs";
import { sign_jwt } from "../../worker/lib/jwt.mjs";

const TEST_JWT_SECRET = "daily-time-trials-test-secret-0123456789";

function bytes_to_hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function generate_ed25519_keypair() {
  let pair = await crypto.subtle.generateKey({name: "Ed25519"}, true, ["sign", "verify"]);
  let raw_pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    privateKey: pair.privateKey,
    publicKeyHex: bytes_to_hex(raw_pub),
  };
}

async function make_signed_interaction(body_obj, {privateKey}) {
  let raw = JSON.stringify(body_obj);
  let timestamp = String(Math.floor(Date.now() / 1000));
  let sig = new Uint8Array(
    await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(timestamp + raw))
  );
  return new Request("https://example.workers.dev/api/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature-Ed25519": bytes_to_hex(sig),
      "X-Signature-Timestamp": timestamp,
    },
    body: raw,
  });
}

function create_daily_mock_db() {
  let users = new Map();
  let user_pbs = new Map();
  let daily_runs = new Map();
  let scope_members = new Map();
  let challenges = new Map();
  let pending_launches = new Map();
  let daily_subscriptions = new Map();

  const pb_key = (user_id, track, difficulty, laps, reverse) =>
    `${user_id}|${track}|${difficulty}|${laps}|${reverse ? 1 : 0}`;

  function query_standard_lb(track, difficulty, laps, reverse, scope_type, scope_id, limit) {
    let rows = [];
    for (let pb of user_pbs.values()) {
      let sm = scope_members.get(`${scope_type}|${scope_id}|${pb.user_id}`);
      if (
        pb.track === track &&
        pb.difficulty === difficulty &&
        pb.laps === laps &&
        pb.reverse === (reverse ? 1 : 0) &&
        sm
      ) {
        let u = users.get(pb.user_id) || {username: "Player", display_name: "Player", avatar: null};
        rows.push({
          user_id: pb.user_id,
          display_name: u.display_name,
          username: u.username,
          avatar: u.avatar || null,
          guild_nick: sm.guild_nick || null,
          guild_avatar: sm.guild_avatar || null,
          verified_at: Number(sm.verified_at || 0),
          run_id: pb.run_id,
          kart: pb.kart,
          kart_color: pb.kart_color,
          time_ms: pb.time_ms,
          updated_at: pb.updated_at,
        });
      }
    }
    rows.sort((a, b) => a.time_ms - b.time_ms || a.updated_at - b.updated_at);
    return typeof limit === "number" ? rows.slice(0, limit) : rows;
  }

  function query_daily_lb(day_key, scope_type, scope_id, limit) {
    let rows = [];
    for (let run of daily_runs.values()) {
      let sm = scope_members.get(`${scope_type}|${scope_id}|${run.user_id}`);
      if (run.day_key === day_key && sm) {
        let u = users.get(run.user_id) || {username: "Player", display_name: "Player", avatar: null};
        rows.push({
          user_id: run.user_id,
          display_name: u.display_name,
          username: u.username,
          avatar: u.avatar || null,
          guild_nick: sm.guild_nick || null,
          guild_avatar: sm.guild_avatar || null,
          verified_at: Number(sm.verified_at || 0),
          run_id: run.run_id,
          kart: run.kart,
          kart_color: run.kart_color,
          time_ms: run.time_ms,
          updated_at: run.updated_at,
        });
      }
    }
    rows.sort((a, b) => a.time_ms - b.time_ms || a.updated_at - b.updated_at);
    return typeof limit === "number" ? rows.slice(0, limit) : rows;
  }

  return {
    _state: {
      users,
      user_pbs,
      daily_runs,
      scope_members,
      challenges,
      pending_launches,
      daily_subscriptions,
    },
    prepare(sql) {
      let norm = sql.replace(/\s+/g, " ").trim();
      let bound = [];
      let stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async run() {
          if (norm.startsWith("INSERT INTO users")) {
            let [user_id, username, display_name, avatar, updated_at] = bound;
            let prev = users.get(user_id);
            users.set(user_id, {
              user_id,
              username,
              display_name,
              avatar: avatar || (prev && prev.avatar) || null,
              updated_at,
            });
          }
          else if (norm.startsWith("INSERT INTO scope_members")) {
            let [scope_type, scope_id, user_id, joined_at, guild_nick, guild_avatar, verified_at] = bound;
            let key = `${scope_type}|${scope_id}|${user_id}`;
            let prev = scope_members.get(key);
            let next_verified = Math.max(
              Number((prev && prev.verified_at) || 0),
              Number(verified_at !== undefined ? verified_at : joined_at || 0)
            );
            if (!prev) {
              scope_members.set(key, {
                guild_nick: guild_nick || null,
                guild_avatar: guild_avatar || null,
                verified_at: next_verified,
              });
            }
            else if (norm.includes("guild_nick = excluded.guild_nick")) {
              scope_members.set(key, {
                guild_nick: guild_nick || null,
                guild_avatar: guild_avatar || null,
                verified_at: next_verified,
              });
            }
            else if (norm.includes("DO UPDATE")) {
              scope_members.set(key, {
                ...prev,
                verified_at: next_verified,
              });
            }
          }
          else if (norm.startsWith("UPDATE scope_members")) {
            if (norm.includes("SET guild_nick = ?, guild_avatar = ?, verified_at = ?")) {
              let [guild_nick, guild_avatar, verified_at, scope_id, user_id] = bound;
              let key = `guild|${scope_id}|${user_id}`;
              if (scope_members.has(key)) {
                scope_members.set(key, {
                  guild_nick: guild_nick || null,
                  guild_avatar: guild_avatar || null,
                  verified_at: Number(verified_at || 0),
                });
              }
            }
            else if (norm.includes("SET verified_at = MAX(verified_at, ?)")) {
              let [verified_at, scope_id, user_id] = bound;
              let key = `guild|${scope_id}|${user_id}`;
              let prev = scope_members.get(key);
              if (prev) {
                scope_members.set(key, {
                  ...prev,
                  verified_at: Math.max(Number(prev.verified_at || 0), Number(verified_at || 0)),
                });
              }
            }
            else if (norm.includes("SET verified_at = ?")) {
              let [verified_at, scope_id, user_id] = bound;
              let key = `guild|${scope_id}|${user_id}`;
              let prev = scope_members.get(key);
              if (prev) {
                scope_members.set(key, {
                  ...prev,
                  verified_at: Number(verified_at || 0),
                });
              }
            }
          }
          else if (norm.startsWith("DELETE FROM scope_members")) {
            let [scope_id, user_id] = bound;
            scope_members.delete(`guild|${scope_id}|${user_id}`);
          }
          else if (norm.startsWith("INSERT INTO challenges")) {
            if (bound.length === 17) {
              let [
                challenge_id, scope_type, scope_id, channel_id, message_id,
                track, difficulty, laps, reverse, created_by, created_at,
                interaction_token, token_expires_at,
                challenge_type, day_key, kart_rule_type, kart_rule_value,
              ] = bound;
              challenges.set(challenge_id, {
                challenge_id, scope_type, scope_id, channel_id, message_id,
                track, difficulty, laps, reverse, created_by, created_at,
                interaction_token, token_expires_at,
                challenge_type, day_key, kart_rule_type, kart_rule_value,
              });
            }
            else {
              let [
                challenge_id, scope_type, scope_id, channel_id, message_id,
                track, difficulty, laps, reverse, created_by, created_at,
                interaction_token, token_expires_at,
              ] = bound;
              challenges.set(challenge_id, {
                challenge_id, scope_type, scope_id, channel_id, message_id,
                track, difficulty, laps, reverse, created_by, created_at,
                interaction_token, token_expires_at,
                challenge_type: "standard",
                day_key: null,
                kart_rule_type: "any",
                kart_rule_value: null,
              });
            }
          }
          else if (norm.startsWith("UPDATE challenges")) {
            let [message_id, interaction_token, token_expires_at, challenge_id] = bound;
            let c = challenges.get(challenge_id);
            if (c) {
              c.message_id = c.message_id || message_id;
              c.interaction_token = interaction_token;
              c.token_expires_at = token_expires_at;
            }
          }
          else if (norm.startsWith("INSERT INTO pending_launches")) {
            let [
              user_id, channel_id, challenge_id, message_id,
              interaction_token, token_expires_at, expires_at, launch_mode,
            ] = bound;
            pending_launches.set(`${user_id}|${channel_id}`, {
              user_id, channel_id, challenge_id, message_id,
              interaction_token, token_expires_at, followups_used: 0,
              expires_at, consumed: 0, launch_mode: launch_mode || "play",
              instance_id: null,
            });
          }
          else if (norm.startsWith("UPDATE pending_launches SET consumed = 1, instance_id = ?")) {
            let [instance_id, user_id, channel_id] = bound;
            let p = pending_launches.get(`${user_id}|${channel_id}`);
            if (p) {
              p.consumed = 1;
              p.instance_id = instance_id || null;
            }
          }
          else if (norm.startsWith("UPDATE pending_launches SET instance_id = ?")) {
            let [instance_id, user_id, channel_id] = bound;
            let p = pending_launches.get(`${user_id}|${channel_id}`);
            if (p) p.instance_id = instance_id || null;
          }
          else if (norm.startsWith("UPDATE pending_launches SET consumed = 1")) {
            let [user_id, channel_id] = bound;
            let p = pending_launches.get(`${user_id}|${channel_id}`);
            if (p) p.consumed = 1;
          }
          else if (norm.startsWith("UPDATE pending_launches SET followups_used")) {
            let [user_id, channel_id] = bound;
            let p = pending_launches.get(`${user_id}|${channel_id}`);
            if (p) p.followups_used += 1;
          }
          else if (norm.startsWith("INSERT INTO user_pbs")) {
            let [
              user_id, track, difficulty, laps, reverse,
              run_id, kart, kart_color, time_ms, r2_key, replay_version, updated_at,
            ] = bound;
            user_pbs.set(pb_key(user_id, track, difficulty, laps, reverse), {
              user_id, track, difficulty, laps, reverse,
              run_id, kart, kart_color, time_ms, r2_key, replay_version, updated_at,
            });
          }
          else if (norm.startsWith("INSERT INTO daily_runs")) {
            let [
              day_key, user_id, run_id, kart, kart_color,
              time_ms, r2_key, replay_version, updated_at,
            ] = bound;
            daily_runs.set(`${day_key}|${user_id}`, {
              day_key, user_id, run_id, kart, kart_color,
              time_ms, r2_key, replay_version, updated_at,
            });
          }
          else if (norm.startsWith("INSERT INTO daily_subscriptions")) {
            let [
              guild_id, channel_id, enabled, announce_first, ping_role_id,
              last_posted_date, last_challenge_id, last_message_id,
              updated_by, updated_at,
            ] = bound;
            let prev = daily_subscriptions.get(guild_id);
            daily_subscriptions.set(guild_id, {
              guild_id,
              channel_id,
              enabled,
              announce_first,
              ping_role_id,
              last_posted_date: prev ? prev.last_posted_date : last_posted_date,
              last_challenge_id: prev ? prev.last_challenge_id : last_challenge_id,
              last_message_id: prev ? prev.last_message_id : last_message_id,
              updated_by,
              updated_at,
            });
          }
          else if (norm.startsWith("UPDATE daily_subscriptions")) {
            let [last_posted_date, last_challenge_id, last_message_id, updated_at, guild_id] = bound;
            let sub = daily_subscriptions.get(guild_id);
            if (sub) {
              sub.last_posted_date = last_posted_date;
              sub.last_challenge_id = last_challenge_id;
              sub.last_message_id = last_message_id;
              sub.updated_at = updated_at;
            }
          }
          return {success: true};
        },
        async all() {
          if (norm.includes("FROM scope_members sm INNER JOIN daily_runs p")) {
            let [day_key, scope_type, scope_id, limit] = bound;
            return {results: query_daily_lb(day_key, scope_type, scope_id, limit)};
          }
          if (norm.includes("FROM scope_members sm INNER JOIN user_pbs p")) {
            let [track, difficulty, laps, reverse, scope_type, scope_id, limit] = bound;
            return {results: query_standard_lb(track, difficulty, laps, reverse, scope_type, scope_id, limit)};
          }
          if (norm.includes("FROM daily_subscriptions WHERE enabled = 1")) {
            let [today] = bound;
            let results = [...daily_subscriptions.values()].filter(
              (s) => Number(s.enabled) === 1 && (!s.last_posted_date || s.last_posted_date < today)
            );
            return {results};
          }
          return {results: []};
        },
        async first() {
          if (norm.startsWith("SELECT COUNT(*) AS total FROM scope_members sm INNER JOIN daily_runs")) {
            let [day_key, scope_type, scope_id] = bound;
            return {total: query_daily_lb(day_key, scope_type, scope_id).length};
          }
          if (norm.startsWith("SELECT COUNT(*) AS total")) {
            let [track, difficulty, laps, reverse, scope_type, scope_id] = bound;
            return {total: query_standard_lb(track, difficulty, laps, reverse, scope_type, scope_id).length};
          }
          if (norm.startsWith("SELECT * FROM challenges WHERE challenge_id")) {
            return challenges.get(bound[0]) || null;
          }
          if (norm.startsWith("SELECT * FROM daily_subscriptions WHERE guild_id")) {
            return daily_subscriptions.get(bound[0]) || null;
          }
          if (norm.startsWith("SELECT announce_first FROM daily_subscriptions WHERE guild_id")) {
            let sub = daily_subscriptions.get(bound[0]);
            return sub ? {announce_first: sub.announce_first} : null;
          }
          if (norm.startsWith("SELECT p.challenge_id, p.launch_mode, p.consumed, p.expires_at, p.instance_id")) {
            let [user_id, channel_id] = bound;
            let p = pending_launches.get(`${user_id}|${channel_id}`);
            if (!p) return null;
            let c = challenges.get(p.challenge_id);
            if (!c) return null;
            return {
              challenge_id: p.challenge_id,
              launch_mode: p.launch_mode || "play",
              consumed: p.consumed,
              expires_at: p.expires_at,
              instance_id: p.instance_id || null,
              track: c.track,
              difficulty: c.difficulty,
              laps: c.laps,
              reverse: c.reverse,
              scope_type: c.scope_type,
              scope_id: c.scope_id,
              challenge_type: c.challenge_type,
              day_key: c.day_key,
              kart_rule_type: c.kart_rule_type,
              kart_rule_value: c.kart_rule_value,
            };
          }
          if (norm.startsWith("SELECT p.challenge_id, p.launch_mode, c.track") || norm.startsWith("SELECT p.challenge_id, c.track")) {
            let [user_id, channel_id, now] = bound;
            let p = pending_launches.get(`${user_id}|${channel_id}`);
            if (!p || p.consumed !== 0 || p.expires_at <= now) return null;
            let c = challenges.get(p.challenge_id);
            if (!c) return null;
            return {
              challenge_id: p.challenge_id,
              launch_mode: p.launch_mode || "play",
              track: c.track,
              difficulty: c.difficulty,
              laps: c.laps,
              reverse: c.reverse,
              scope_type: c.scope_type,
              scope_id: c.scope_id,
              challenge_type: c.challenge_type,
              day_key: c.day_key,
              kart_rule_type: c.kart_rule_type,
              kart_rule_value: c.kart_rule_value,
            };
          }
          if (norm.startsWith("SELECT p.r2_key, p.user_id FROM user_pbs p")) {
            let [scope_type, scope_id, run_id] = bound;
            for (let pb of user_pbs.values()) {
              if (pb.run_id === run_id && scope_members.has(`${scope_type}|${scope_id}|${pb.user_id}`)) {
                return {r2_key: pb.r2_key, user_id: pb.user_id};
              }
            }
            return null;
          }
          if (norm.startsWith("SELECT p.r2_key, p.user_id FROM daily_runs p")) {
            let [scope_type, scope_id, run_id] = bound;
            for (let run of daily_runs.values()) {
              if (run.run_id === run_id && scope_members.has(`${scope_type}|${scope_id}|${run.user_id}`)) {
                return {r2_key: run.r2_key, user_id: run.user_id};
              }
            }
            return null;
          }
          if (norm.startsWith("SELECT run_id, time_ms, r2_key FROM user_pbs")) {
            let [user_id, track, difficulty, laps, reverse] = bound;
            return user_pbs.get(pb_key(user_id, track, difficulty, laps, reverse)) || null;
          }
          if (norm.startsWith("SELECT run_id, time_ms, r2_key FROM daily_runs")) {
            let [day_key, user_id] = bound;
            return daily_runs.get(`${day_key}|${user_id}`) || null;
          }
          if (norm.startsWith("SELECT message_id, interaction_token")) {
            let [user_id, channel_id] = bound;
            return pending_launches.get(`${user_id}|${channel_id}`) || null;
          }
          if (norm.includes("FROM challenges WHERE scope_type = ? AND scope_id = ? AND challenge_type = 'daily'")) {
            let [scope_type, scope_id, day_key, exclude_id] = bound;
            let matching = [...challenges.values()].filter(
              (c) =>
                c.scope_type === scope_type &&
                c.scope_id === scope_id &&
                c.challenge_type === "daily" &&
                c.day_key === day_key &&
                c.challenge_id !== exclude_id
            );
            matching.sort((a, b) => b.created_at - a.created_at);
            return matching[0] || null;
          }
          return null;
        },
      };
      return stmt;
    },
  };
}

function create_mock_r2() {
  let blobs = new Map();
  return {
    _blobs: blobs,
    async head(key) {
      return blobs.has(key) ? {key} : null;
    },
    async put(key, data) {
      blobs.set(key, new Uint8Array(data));
    },
    async get(key) {
      let data = blobs.get(key);
      if (!data) return null;
      return {body: data};
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
}

test("Daily end-to-end: /daily -> Play -> submit -> silent all-time PB propagation + isolated R2 + podium badges", async () => {
  let kp = await generate_ed25519_keypair();
  let db = create_daily_mock_db();
  let r2 = create_mock_r2();
  let now_ms = Date.UTC(2026, 11, 2, 12, 0, 0); // 2026-12-02 13:00 Vienna (Daily #2)
  let today_cfg = await generate_daily_challenge("2026-12-02");

  let render_requests = [];
  let discord_calls = [];
  let env = {
    DISCORD_PUBLIC_KEY: kp.publicKeyHex,
    DISCORD_CLIENT_ID: "app_123",
    DISCORD_CLIENT_SECRET: "sec_123",
    DISCORD_BOT_TOKEN: "bot_123",
    JWT_SECRET: TEST_JWT_SECRET,
    TIME_TRIALS_DB: db,
    REPLAYS: r2,
    PODIUM_RENDERER: {
      async fetch(_url, init) {
        render_requests.push(JSON.parse(init.body));
        return new Response(new Uint8Array([137, 80, 78, 71]), {status: 200});
      },
    },
  };
  let fetch_impl = async (url, init = {}) => {
    discord_calls.push({url, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null});
    return new Response(JSON.stringify({id: "msg_resp"}), {status: 200});
  };

  // 1. Run /daily (no options -> today)
  let cmd_req = await make_signed_interaction(
    {
      type: 2,
      token: "tok_daily_1",
      guild_id: "guild_1",
      channel_id: "chan_1",
      member: {user: {id: "u_alice", username: "alice", global_name: "Alice"}},
      data: {name: "daily", options: []},
    },
    kp
  );
  let cmd_resp = await handleInteractions({request: cmd_req, env, fetch_impl, now_ms});
  assert.equal(cmd_resp.status, 200);
  let cmd_body = await cmd_resp.json();
  let embed = cmd_body.data.embeds[0];
  assert.match(embed.title, /Daily #2/);
  assert.equal(embed.color, 0xf59e0b);
  assert.ok(embed.fields.some((f) => f.name === "Kart" && f.value === today_cfg.kart_rule_label));
  assert.ok(embed.fields.some((f) => f.name === "Ends" && f.value.startsWith("<t:")));
  assert.ok(embed.image && embed.image.url.includes("/api/timetrials/podium/"));

  // Check podium-renderer received daily & kart_rule_label
  assert.equal(render_requests.length, 1);
  assert.deepEqual(render_requests[0].daily, {number: 2, date: "2026-12-02"});
  assert.equal(render_requests[0].kart_rule_label, today_cfg.kart_rule_label);

  // Check buttons: Play Daily + Yesterday's Results
  let buttons = cmd_body.data.components[0].components;
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].label, "Play Daily");
  assert.equal(buttons[1].label, "Yesterday's Results");
  assert.equal(buttons[1].custom_id, "tt:daily_results:2026-12-01");

  let challenge_id = buttons[0].custom_id.slice("tt:play:".length);

  // 2. Click Play Daily -> LAUNCH_ACTIVITY
  let btn_req = await make_signed_interaction(
    {
      type: 3,
      token: "tok_btn_1",
      guild_id: "guild_1",
      channel_id: "chan_1",
      message: {id: "msg_daily_1"},
      member: {user: {id: "u_alice", username: "alice", global_name: "Alice"}},
      data: {custom_id: `tt:play:${challenge_id}`},
    },
    kp
  );
  let btn_resp = await handleInteractions({request: btn_req, env, fetch_impl, now_ms});
  assert.equal((await btn_resp.json()).type, 12);

  // 3. /api/token returns pending_time_trial with Daily metadata
  let token_fetch = async (url) => {
    if (url.includes("/oauth2/token")) {
      return new Response(JSON.stringify({access_token: "acc_1"}), {status: 200});
    }
    if (url.includes("/users/@me/guilds/")) {
      return new Response("{}", {status: 403});
    }
    if (url.includes("/users/@me")) {
      return new Response(JSON.stringify({id: "u_alice", username: "alice", global_name: "Alice"}), {status: 200});
    }
    if (url.includes("/activity-instances/")) {
      return new Response(
        JSON.stringify({users: ["u_alice"], location: {guild_id: "guild_1", channel_id: "chan_1"}}),
        {status: 200}
      );
    }
    return new Response("{}", {status: 404});
  };
  let tok_req = new Request("https://example.workers.dev/api/token", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({code: "c1", instance_id: "inst_1"}),
  });
  let tok_resp = await handleTokenExchange({request: tok_req, env, fetch_impl: token_fetch, now_ms});
  let tok_body = await tok_resp.json();
  assert.ok(tok_body.pending_time_trial);
  assert.equal(tok_body.pending_time_trial.is_daily, true);
  assert.equal(tok_body.pending_time_trial.daily_number, 2);
  assert.equal(tok_body.pending_time_trial.day_key, "2026-12-02");
  assert.equal(tok_body.pending_time_trial.kart_rule_type, today_cfg.kart_rule_type);

  // 4. GET /api/timetrials/challenges/:id returns Daily challenge config
  let jwt = tok_body.session_token;
  let get_ch_resp = await handleTimeTrials({
    request: new Request(`https://example.workers.dev/api/timetrials/challenges/${challenge_id}`, {
      headers: {Authorization: `Bearer ${jwt}`},
    }),
    env,
    now_ms,
  });
  let get_ch = await get_ch_resp.json();
  assert.equal(get_ch.challenge.is_daily, true);
  assert.equal(get_ch.challenge.daily_number, 2);
  assert.equal(get_ch.challenge.kart_rule.type, today_cfg.kart_rule_type);

  // 5. Submit Daily run -> updates daily_runs AND silently updates user_pbs with distinct R2 keys
  let form = new FormData();
  form.append(
    "metadata",
    JSON.stringify({challenge_id, kart: "tux", kart_color: 0, time_ms: 65432, replay_version: 4})
  );
  form.append("replay", new Blob([new TextEncoder().encode("version:4\n")], {type: "application/gzip"}));

  let sub_resp = await handleTimeTrials({
    request: new Request("https://example.workers.dev/api/timetrials/runs", {
      method: "POST",
      headers: {Authorization: `Bearer ${jwt}`},
      body: form,
    }),
    env,
    fetch_impl,
    now_ms,
  });
  assert.equal(sub_resp.status, 200);
  let sub_body = await sub_resp.json();
  assert.equal(sub_body.is_new_pb, true);
  assert.equal(sub_body.is_new_alltime_pb, true);
  assert.equal(sub_body.is_new_first, true);
  assert.equal(sub_body.rank, 1);

  // Verify both daily_runs and user_pbs exist with distinct R2 keys
  assert.equal(db._state.daily_runs.size, 1);
  assert.equal(db._state.user_pbs.size, 1);
  let daily_row = [...db._state.daily_runs.values()][0];
  let pb_row = [...db._state.user_pbs.values()][0];
  assert.ok(daily_row.r2_key.startsWith("replays/daily/2026-12-02/"));
  assert.ok(pb_row.r2_key.startsWith(`replays/${today_cfg.track}/`));
  assert.notEqual(daily_row.r2_key, pb_row.r2_key);

  // Verify only ONE #1 announcement was posted (no duplicate standard announcement)
  let announcements = discord_calls.filter((c) => c.method === "POST");
  assert.equal(announcements.length, 1);
  assert.match(announcements[0].body.content, /Daily #2/);

  // Verify Daily replay downloads via /api/timetrials/runs/:run_id/replay
  let dl_resp = await handleTimeTrials({
    request: new Request(`https://example.workers.dev/api/timetrials/runs/${daily_row.run_id}/replay`, {
      headers: {Authorization: `Bearer ${jwt}`},
    }),
    env,
    now_ms,
  });
  assert.equal(dl_resp.status, 200);
});

test("Hard midnight cutoff rejects expired Daily submissions (410) and Play button clicks", async () => {
  let kp = await generate_ed25519_keypair();
  let db = create_daily_mock_db();
  let r2 = create_mock_r2();
  let env = {
    DISCORD_PUBLIC_KEY: kp.publicKeyHex,
    JWT_SECRET: TEST_JWT_SECRET,
    TIME_TRIALS_DB: db,
    REPLAYS: r2,
  };

  let day1_noon = Date.UTC(2026, 11, 1, 12, 0, 0); // 2026-12-01 13:00 Vienna
  let {expires_at_ms} = get_daily_window_ms("2026-12-01");

  // Create Day 1 Daily challenge
  let cmd_req = await make_signed_interaction(
    {
      type: 2,
      token: "tok_1",
      guild_id: "g1",
      channel_id: "c1",
      member: {user: {id: "u1", username: "bob", global_name: "Bob"}},
      data: {name: "daily", options: []},
    },
    kp
  );
  let cmd_body = await (await handleInteractions({request: cmd_req, env, now_ms: day1_noon})).json();
  let challenge_id = cmd_body.data.components[0].components[0].custom_id.slice("tt:play:".length);

  // At exact midnight (00:00:00 Europe/Vienna of 2026-12-02), Play button is rejected
  let late_btn_req = await make_signed_interaction(
    {
      type: 3,
      token: "tok_late_btn",
      guild_id: "g1",
      channel_id: "c1",
      message: {id: "m1"},
      member: {user: {id: "u1", username: "bob", global_name: "Bob"}},
      data: {custom_id: `tt:play:${challenge_id}`},
    },
    kp
  );
  let late_btn_body = await (
    await handleInteractions({request: late_btn_req, env, now_ms: expires_at_ms})
  ).json();
  assert.equal(late_btn_body.type, 4);
  assert.equal(late_btn_body.data.flags, 64);
  assert.match(late_btn_body.data.content, /ended/i);

  // Submitting a run at/after midnight returns 410 daily_expired
  let jwt = await sign_jwt(
    {sub: "u1", username: "bob", display_name: "Bob", scope_type: "guild", scope_id: "g1"},
    TEST_JWT_SECRET
  );
  let form = new FormData();
  form.append("metadata", JSON.stringify({challenge_id, kart: "tux", time_ms: 50000}));
  form.append("replay", new Blob([new Uint8Array([1, 2, 3])], {type: "application/gzip"}));

  let sub_resp = await handleTimeTrials({
    request: new Request("https://example.workers.dev/api/timetrials/runs", {
      method: "POST",
      headers: {Authorization: `Bearer ${jwt}`},
      body: form,
    }),
    env,
    now_ms: expires_at_ms,
  });
  assert.equal(sub_resp.status, 410);
  let sub_body = await sub_resp.json();
  assert.equal(sub_body.error, "daily_expired");
});

test("/daily day:yesterday and Yesterday's Results button return read-only/ephemeral results", async () => {
  let kp = await generate_ed25519_keypair();
  let db = create_daily_mock_db();
  let env = {
    DISCORD_PUBLIC_KEY: kp.publicKeyHex,
    TIME_TRIALS_DB: db,
  };
  let now_ms = Date.UTC(2026, 11, 3, 10, 0, 0); // 2026-12-03

  // Seed a run on yesterday (2026-12-02)
  db._state.users.set("u1", {user_id: "u1", username: "alice", display_name: "Alice", avatar: null});
  db._state.scope_members.set("guild|g1|u1", {guild_nick: null, guild_avatar: null});
  db._state.daily_runs.set("2026-12-02|u1", {
    day_key: "2026-12-02",
    user_id: "u1",
    run_id: "r_yest",
    kart: "tux",
    kart_color: 0,
    time_ms: 71234,
    r2_key: "replays/daily/2026-12-02/r_yest.replay.gz",
    replay_version: 4,
    updated_at: now_ms - 3600000,
  });

  // /daily day:yesterday
  let yest_req = await make_signed_interaction(
    {
      type: 2,
      token: "t1",
      guild_id: "g1",
      channel_id: "c1",
      member: {user: {id: "u1", username: "alice", global_name: "Alice"}},
      data: {name: "daily", options: [{name: "day", value: "yesterday"}]},
    },
    kp
  );
  let yest_body = await (await handleInteractions({request: yest_req, env, now_ms})).json();
  assert.match(yest_body.data.embeds[0].title, /Daily #2.*Final Results/);
  assert.match(yest_body.data.embeds[0].description, /Alice/);
  // Past Daily with runs exposes a Watch Winning Run button (no Play button)
  assert.equal(yest_body.data.components.length, 1);
  assert.equal(yest_body.data.components[0].components.length, 1);
  assert.equal(yest_body.data.components[0].components[0].label, "Watch Winning Run");
  assert.equal(yest_body.data.components[0].components[0].custom_id, "tt:watch_daily:2026-12-02");

  // Clicking Watch Winning Run on expired Daily launches Activity in watch_best mode
  let watch_req = await make_signed_interaction(
    {
      type: 3,
      token: "t_watch",
      guild_id: "g1",
      channel_id: "c1",
      member: {user: {id: "u1", username: "alice", global_name: "Alice"}},
      data: {custom_id: "tt:watch_daily:2026-12-02"},
    },
    kp
  );
  let watch_body = await (await handleInteractions({request: watch_req, env, now_ms})).json();
  assert.equal(watch_body.type, 12); // LAUNCH_ACTIVITY

  // Token exchange allows expired Daily when launch_mode is watch_best
  let watch_tok_env = {
    ...env,
    DISCORD_CLIENT_ID: "app_1",
    DISCORD_CLIENT_SECRET: "sec_1",
    DISCORD_BOT_TOKEN: "bot_1",
    JWT_SECRET: "super-secret-jwt-key-at-least-32-chars!!",
  };
  let watch_tok_req = new Request("https://example.workers.dev/api/token", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({code: "c_watch", instance_id: "inst_watch"}),
  });
  let watch_tok_resp = await handleTokenExchange({
    request: watch_tok_req,
    env: watch_tok_env,
    now_ms,
    fetch_impl: async (url) => {
      if (String(url).includes("/oauth2/token")) {
        return new Response(JSON.stringify({access_token: "at_1"}), {status: 200});
      }
      if (String(url).includes("/users/@me/guilds/")) {
        return new Response(JSON.stringify({nick: "Alice"}), {status: 200});
      }
      if (String(url).includes("/users/@me")) {
        return new Response(JSON.stringify({id: "u1", username: "alice", global_name: "Alice"}), {status: 200});
      }
      if (String(url).includes("/activity-instances/")) {
        return new Response(
          JSON.stringify({users: ["u1"], location: {guild_id: "g1", channel_id: "c1"}}),
          {status: 200}
        );
      }
      return new Response("Not Found", {status: 404});
    },
  });
  let watch_tok_body = await watch_tok_resp.json();
  assert.ok(watch_tok_body.pending_time_trial);
  assert.equal(watch_tok_body.pending_time_trial.watch_best, true);
  assert.equal(watch_tok_body.pending_time_trial.is_expired, true);
  assert.equal(watch_tok_body.pending_time_trial.day_key, "2026-12-02");

  // Clicking Yesterday's Results button returns ephemeral embed (flags: 64)
  let btn_req = await make_signed_interaction(
    {
      type: 3,
      token: "t2",
      guild_id: "g1",
      channel_id: "c1",
      member: {user: {id: "u1", username: "alice", global_name: "Alice"}},
      data: {custom_id: "tt:daily_results:2026-12-02"},
    },
    kp
  );
  let btn_body = await (await handleInteractions({request: btn_req, env, now_ms})).json();
  assert.equal(btn_body.data.flags, 64);
  assert.match(btn_body.data.embeds[0].title, /Daily #2.*Final Results/);
  assert.match(btn_body.data.embeds[0].description, /1:11\.234/);
});

test("/daily-channel enforces MANAGE_CHANNELS + Guild Install and configures announce_first", async () => {
  let kp = await generate_ed25519_keypair();
  let db = create_daily_mock_db();
  let env = {
    DISCORD_PUBLIC_KEY: kp.publicKeyHex,
    DISCORD_BOT_TOKEN: "bot_123",
    TIME_TRIALS_DB: db,
  };
  let fetch_impl = async () => new Response(JSON.stringify({id: "chan_daily"}), {status: 200});

  // 1. Regular member without MANAGE_CHANNELS is rejected
  let denied_req = await make_signed_interaction(
    {
      type: 2,
      token: "t1",
      guild_id: "g1",
      channel_id: "c1",
      authorizing_integration_owners: {"0": "g1"},
      member: {permissions: "0", user: {id: "u1", username: "user", global_name: "User"}},
      data: {name: "daily-channel", options: []},
    },
    kp
  );
  let denied_body = await (await handleInteractions({request: denied_req, env, fetch_impl})).json();
  assert.equal(denied_body.data.flags, 64);
  assert.match(denied_body.data.content, /Manage Channels/i);

  // 2. User-installed context (no guild owner "0") is rejected
  let user_inst_req = await make_signed_interaction(
    {
      type: 2,
      token: "t2",
      guild_id: "g1",
      channel_id: "c1",
      authorizing_integration_owners: {"1": "u1"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {name: "daily-channel", options: []},
    },
    kp
  );
  let user_inst_body = await (await handleInteractions({request: user_inst_req, env, fetch_impl})).json();
  assert.match(user_inst_body.data.content, /install.*server/i);

  // 3. Moderator with MANAGE_CHANNELS configures channel & disables #1 announcements
  let ok_req = await make_signed_interaction(
    {
      type: 2,
      token: "t3",
      guild_id: "g1",
      channel_id: "c1",
      authorizing_integration_owners: {"0": "g1"},
      member: {permissions: "16", user: {id: "u_mod", username: "mod", global_name: "Mod"}},
      data: {
        name: "daily-channel",
        options: [
          {name: "channel", value: "chan_daily"},
          {name: "enabled", value: true},
          {name: "announce_first", value: false},
        ],
      },
    },
    kp
  );
  let ok_body = await (await handleInteractions({request: ok_req, env, fetch_impl})).json();
  assert.equal(ok_body.data.flags, 64);
  assert.match(ok_body.data.content, /<#chan_daily>/);
  assert.match(ok_body.data.content, /off/);

  let sub = db._state.daily_subscriptions.get("g1");
  assert.equal(sub.channel_id, "chan_daily");
  assert.equal(sub.enabled, 1);
  assert.equal(sub.announce_first, 0);
});

test("/daily-channel distinguishes bot-not-in-guild (with guild invite button) vs missing channel permissions", async () => {
  let kp = await generate_ed25519_keypair();
  let db = create_daily_mock_db();
  let env = {
    DISCORD_PUBLIC_KEY: kp.publicKeyHex,
    DISCORD_CLIENT_ID: "1519351150011220199",
    DISCORD_BOT_TOKEN: "bot_123",
    TIME_TRIALS_DB: db,
  };

  let expected_url = build_bot_invite_url("1519351150011220199", "g_server");
  let parsed = new URL(expected_url);
  assert.equal(parsed.origin + parsed.pathname, "https://discord.com/oauth2/authorize");
  assert.equal(parsed.searchParams.get("client_id"), "1519351150011220199");
  assert.equal(parsed.searchParams.get("permissions"), "19456");
  assert.equal(parsed.searchParams.get("integration_type"), "0");
  assert.equal(parsed.searchParams.get("scope"), "bot applications.commands");
  assert.equal(parsed.searchParams.get("guild_id"), "g_server");
  assert.equal(parsed.searchParams.get("disable_guild_select"), "true");

  // 1. User-installed only -> includes pre-filled server invite link button
  let user_inst_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_user",
      guild_id: "g_server",
      channel_id: "c_1",
      authorizing_integration_owners: {"1": "u1"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {name: "daily-channel", options: []},
    },
    kp
  );
  let user_inst_body = await (
    await handleInteractions({request: user_inst_req, env, fetch_impl: async () => new Response("{}", {status: 200})})
  ).json();
  assert.equal(user_inst_body.data.flags, 64);
  assert.equal(user_inst_body.data.components[0].components[0].style, 5);
  assert.equal(user_inst_body.data.components[0].components[0].url, expected_url);

  // 2. Guild-installed without bot scope -> /channels 403 + /guilds 403 -> specific message + invite button
  let no_bot_fetch = async (url) => {
    if (url.includes("/channels/")) return new Response("{}", {status: 403});
    if (url.includes("/guilds/")) return new Response("{}", {status: 403});
    return new Response("{}", {status: 404});
  };
  let no_bot_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_nobot",
      guild_id: "g_server",
      channel_id: "c_1",
      authorizing_integration_owners: {"0": "g_server"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {name: "daily-channel", options: []},
    },
    kp
  );
  let no_bot_body = await (
    await handleInteractions({request: no_bot_req, env, fetch_impl: no_bot_fetch})
  ).json();
  assert.equal(no_bot_body.data.flags, 64);
  assert.match(no_bot_body.data.content, /bot.*hasn't been added yet/i);
  assert.equal(no_bot_body.data.components[0].components[0].style, 5);
  assert.equal(no_bot_body.data.components[0].components[0].url, expected_url);
  assert.equal(db._state.daily_subscriptions.has("g_server"), false);

  // 3. Bot IS in guild, but lacks View Channel in target channel -> /channels 403 + /guilds 200 -> no invite button
  let no_chan_fetch = async (url) => {
    if (url.includes("/channels/")) return new Response("{}", {status: 403});
    if (url.includes("/guilds/")) return new Response(JSON.stringify({id: "g_server"}), {status: 200});
    return new Response("{}", {status: 404});
  };
  let no_chan_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_nochan",
      guild_id: "g_server",
      channel_id: "c_private",
      authorizing_integration_owners: {"0": "g_server"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {name: "daily-channel", options: []},
    },
    kp
  );
  let no_chan_body = await (
    await handleInteractions({request: no_chan_req, env, fetch_impl: no_chan_fetch})
  ).json();
  assert.equal(no_chan_body.data.flags, 64);
  assert.match(no_chan_body.data.content, /bot is in this server/i);
  assert.equal(no_chan_body.data.components, undefined);

  // 4. Bot can view channel (/channels 200), but app_permissions is missing Embed Links
  let missing_embed_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_noembed",
      guild_id: "g_server",
      channel_id: "c_1",
      app_permissions: String(1024 + 2048), // VIEW_CHANNEL + SEND_MESSAGES only
      authorizing_integration_owners: {"0": "g_server"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {name: "daily-channel", options: []},
    },
    kp
  );
  let missing_embed_body = await (
    await handleInteractions({
      request: missing_embed_req,
      env,
      fetch_impl: async () => new Response(JSON.stringify({id: "c_1"}), {status: 200}),
    })
  ).json();
  assert.equal(missing_embed_body.data.flags, 64);
  assert.match(missing_embed_body.data.content, /Embed Links/);
  assert.equal(db._state.daily_subscriptions.has("g_server"), false);

  // 5. Bot has all required permissions (19456) -> succeeds
  let ok_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_ok",
      guild_id: "g_server",
      channel_id: "c_1",
      app_permissions: "19456",
      authorizing_integration_owners: {"0": "g_server"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {name: "daily-channel", options: []},
    },
    kp
  );
  let ok_body = await (
    await handleInteractions({
      request: ok_req,
      env,
      fetch_impl: async () => new Response(JSON.stringify({id: "c_1"}), {status: 200}),
    })
  ).json();
  assert.match(ok_body.data.content, /enabled/i);
  assert.equal(db._state.daily_subscriptions.get("g_server").channel_id, "c_1");
});

test("handleDailyCron locks yesterday, posts recap only when >0 players, posts today, and is idempotent", async () => {
  let db = create_daily_mock_db();
  let r2 = create_mock_r2();
  let now_ms = Date.UTC(2026, 11, 2, 23, 0, 5); // 2026-12-03 00:00:05 Vienna (Daily #3 rollover!)

  // Guild A had 1 player yesterday (2026-12-02)
  db._state.users.set("u1", {user_id: "u1", username: "alice", display_name: "Alice", avatar: null});
  db._state.scope_members.set("guild|g_active|u1", {guild_nick: null, guild_avatar: null});
  db._state.daily_runs.set("2026-12-02|u1", {
    day_key: "2026-12-02",
    user_id: "u1",
    run_id: "r1",
    kart: "tux",
    kart_color: 0,
    time_ms: 60500,
    r2_key: "replays/daily/2026-12-02/r1.replay.gz",
    replay_version: 4,
    updated_at: now_ms - 7200000,
  });
  db._state.daily_subscriptions.set("g_active", {
    guild_id: "g_active",
    channel_id: "ch_active",
    enabled: 1,
    announce_first: 1,
    last_posted_date: "2026-12-02",
    last_challenge_id: "prev_ch_active",
    last_message_id: "prev_msg_active",
    updated_by: "u1",
    updated_at: now_ms - 86400000,
  });

  // Guild B had 0 players yesterday
  db._state.daily_subscriptions.set("g_quiet", {
    guild_id: "g_quiet",
    channel_id: "ch_quiet",
    enabled: 1,
    announce_first: 1,
    last_posted_date: "2026-12-02",
    last_challenge_id: "prev_ch_quiet",
    last_message_id: "prev_msg_quiet",
    updated_by: "u2",
    updated_at: now_ms - 86400000,
  });

  let discord_calls = [];
  let next_msg_id = 100;
  let fetch_impl = async (url, init = {}) => {
    let body = init.body ? JSON.parse(init.body) : null;
    discord_calls.push({url, method: init.method, body});
    return new Response(JSON.stringify({id: `msg_${next_msg_id++}`}), {status: 200});
  };

  let env = {
    DISCORD_BOT_TOKEN: "bot_123",
    PUBLIC_ORIGIN: "https://stk.example.workers.dev",
    TIME_TRIALS_DB: db,
    REPLAYS: r2,
  };

  let first_run = await handleDailyCron({env, now_ms, fetch_impl});
  assert.equal(first_run.today, "2026-12-03");
  assert.equal(first_run.processed, 2);
  assert.equal(first_run.posted, 2);
  assert.equal(first_run.recaps, 1); // Only g_active got a recap; g_quiet skipped!
  assert.equal(first_run.errors, 0);

  // Verify g_active: 1 PATCH (lock yesterday) + 1 POST (recap) + 1 POST (today)
  let active_calls = discord_calls.filter((c) => c.url.includes("/ch_active/"));
  assert.equal(active_calls.length, 3);
  assert.equal(active_calls[0].method, "PATCH");
  assert.equal(active_calls[0].body.components[0].components[0].disabled, true);
  assert.equal(active_calls[1].method, "POST");
  assert.match(active_calls[1].body.embeds[0].title, /Daily #2.*Final Results/);
  assert.equal(active_calls[2].method, "POST");
  assert.match(active_calls[2].body.embeds[0].title, /Daily #3/);
  assert.equal(active_calls[2].body.components[0].components[0].disabled, false);

  // Verify g_quiet: 1 PATCH (lock yesterday) + 1 POST (today only — NO empty recap!)
  let quiet_calls = discord_calls.filter((c) => c.url.includes("/ch_quiet/"));
  assert.equal(quiet_calls.length, 2);
  assert.equal(quiet_calls[0].method, "PATCH");
  assert.equal(quiet_calls[1].method, "POST");
  assert.match(quiet_calls[1].body.embeds[0].title, /Daily #3/);

  // Re-running cron an hour later on the same Vienna date is a complete no-op
  let second_run = await handleDailyCron({env, now_ms: now_ms + 3600000, fetch_impl});
  assert.equal(second_run.processed, 0);
  assert.equal(second_run.posted, 0);
});

test("compute_podium_hash differentiates Daily podiums by day and kart rule from standard podiums", async () => {
  let base = {track: "hacienda", difficulty: 2, laps: 2, reverse: 0};
  let daily_any = {...base, challenge_type: "daily", day_key: "2026-12-01", kart_rule_type: "any", kart_rule_value: null};
  let daily_heavy = {...daily_any, kart_rule_type: "class", kart_rule_value: "heavy"};
  let daily_next = {...daily_any, day_key: shift_day_key("2026-12-01", 1)};

  let h_std = await compute_podium_hash(base, []);
  let h_any = await compute_podium_hash(daily_any, []);
  let h_heavy = await compute_podium_hash(daily_heavy, []);
  let h_next = await compute_podium_hash(daily_next, []);

  assert.notEqual(h_std, h_any);
  assert.notEqual(h_any, h_heavy);
  assert.notEqual(h_any, h_next);
});

test("/daily-channel configures ping_role, offers Mention Everyone OAuth when needed, and clears on disable", async () => {
  let kp = await generate_ed25519_keypair();
  let db = create_daily_mock_db();
  let env = {
    DISCORD_PUBLIC_KEY: kp.publicKeyHex,
    DISCORD_CLIENT_ID: "1519351150011220199",
    DISCORD_BOT_TOKEN: "bot_123",
    TIME_TRIALS_DB: db,
  };
  let fetch_impl = async () => new Response(JSON.stringify({id: "c_daily"}), {status: 200});
  let expected_ping_url = build_bot_invite_url(
    "1519351150011220199",
    "g_ping",
    DAILY_BOT_PING_PERMS
  );
  assert.equal(new URL(expected_ping_url).searchParams.get("permissions"), "150528");

  // 1. Mentionable role without MENTION_EVERYONE -> saved cleanly, no warning or button
  let mentionable_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_m1",
      guild_id: "g_ping",
      channel_id: "c_daily",
      app_permissions: "19456",
      authorizing_integration_owners: {"0": "g_ping"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {
        name: "daily-channel",
        options: [{name: "ping_role", value: "role_ok"}],
        resolved: {roles: {role_ok: {id: "role_ok", name: "Racers", mentionable: true}}},
      },
    },
    kp
  );
  let mentionable_body = await (
    await handleInteractions({request: mentionable_req, env, fetch_impl})
  ).json();
  assert.equal(mentionable_body.data.flags, 64);
  assert.deepEqual(mentionable_body.data.allowed_mentions, {parse: []});
  assert.match(mentionable_body.data.content, /<@&role_ok>/);
  assert.doesNotMatch(mentionable_body.data.content, /Heads-up/i);
  assert.equal(mentionable_body.data.components, undefined);
  assert.equal(db._state.daily_subscriptions.get("g_ping").ping_role_id, "role_ok");

  // 2. Non-mentionable role without MENTION_EVERYONE -> saved + warning + OAuth button
  let unmentionable_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_m2",
      guild_id: "g_ping",
      channel_id: "c_daily",
      app_permissions: "19456",
      authorizing_integration_owners: {"0": "g_ping"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {
        name: "daily-channel",
        options: [{name: "ping_role", value: "role_locked"}],
        resolved: {roles: {role_locked: {id: "role_locked", name: "Daily", mentionable: false}}},
      },
    },
    kp
  );
  let unmentionable_body = await (
    await handleInteractions({request: unmentionable_req, env, fetch_impl})
  ).json();
  assert.equal(db._state.daily_subscriptions.get("g_ping").ping_role_id, "role_locked");
  assert.match(unmentionable_body.data.content, /<@&role_locked>/);
  assert.match(unmentionable_body.data.content, /Allow anyone to @mention this role/i);
  assert.equal(unmentionable_body.data.components[0].components[0].style, 5);
  assert.equal(unmentionable_body.data.components[0].components[0].url, expected_ping_url);

  // 3. Same non-mentionable role when bot ALREADY has MENTION_EVERYONE -> no warning/button
  let granted_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_m3",
      guild_id: "g_ping",
      channel_id: "c_daily",
      app_permissions: "150528",
      authorizing_integration_owners: {"0": "g_ping"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {
        name: "daily-channel",
        options: [{name: "ping_role", value: "role_locked"}],
        resolved: {roles: {role_locked: {id: "role_locked", name: "Daily", mentionable: false}}},
      },
    },
    kp
  );
  let granted_body = await (
    await handleInteractions({request: granted_req, env, fetch_impl})
  ).json();
  assert.doesNotMatch(granted_body.data.content, /Heads-up/i);
  assert.equal(granted_body.data.components, undefined);

  // 4. @everyone role (role_id === guild_id) without MENTION_EVERYONE -> @everyone warning + button
  let everyone_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_m4",
      guild_id: "g_ping",
      channel_id: "c_daily",
      app_permissions: "19456",
      authorizing_integration_owners: {"0": "g_ping"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {
        name: "daily-channel",
        options: [{name: "ping_role", value: "g_ping"}],
        resolved: {roles: {g_ping: {id: "g_ping", name: "@everyone", mentionable: false}}},
      },
    },
    kp
  );
  let everyone_body = await (
    await handleInteractions({request: everyone_req, env, fetch_impl})
  ).json();
  assert.equal(db._state.daily_subscriptions.get("g_ping").ping_role_id, "g_ping");
  assert.match(everyone_body.data.content, /`@everyone`/);
  assert.match(everyone_body.data.content, /Mention @everyone/i);
  assert.equal(everyone_body.data.components[0].components[0].url, expected_ping_url);

  // 5. Updating another option while enabled preserves ping_role_id
  let keep_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_m5",
      guild_id: "g_ping",
      channel_id: "c_daily",
      app_permissions: "150528",
      authorizing_integration_owners: {"0": "g_ping"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {
        name: "daily-channel",
        options: [{name: "announce_first", value: false}],
      },
    },
    kp
  );
  await handleInteractions({request: keep_req, env, fetch_impl});
  assert.equal(db._state.daily_subscriptions.get("g_ping").ping_role_id, "g_ping");

  // 6. Disabling auto-posting clears ping_role_id
  let disable_req = await make_signed_interaction(
    {
      type: 2,
      token: "t_m6",
      guild_id: "g_ping",
      channel_id: "c_daily",
      app_permissions: "150528",
      authorizing_integration_owners: {"0": "g_ping"},
      member: {permissions: "16", user: {id: "u1", username: "mod", global_name: "Mod"}},
      data: {
        name: "daily-channel",
        options: [{name: "enabled", value: false}],
      },
    },
    kp
  );
  let disable_body = await (
    await handleInteractions({request: disable_req, env, fetch_impl})
  ).json();
  assert.equal(db._state.daily_subscriptions.get("g_ping").enabled, 0);
  assert.equal(db._state.daily_subscriptions.get("g_ping").ping_role_id, null);
  assert.match(disable_body.data.content, /cleared/i);
});

test("handleDailyCron pings configured role (or @everyone) only on today's new Daily post", async () => {
  let db = create_daily_mock_db();
  let r2 = create_mock_r2();
  let now_ms = Date.UTC(2026, 11, 2, 23, 0, 5); // 2026-12-03 00:00:05 Vienna

  db._state.users.set("u1", {user_id: "u1", username: "alice", display_name: "Alice", avatar: null});
  db._state.scope_members.set("guild|g_role|u1", {guild_nick: null, guild_avatar: null});
  db._state.daily_runs.set("2026-12-02|u1", {
    day_key: "2026-12-02",
    user_id: "u1",
    run_id: "r1",
    kart: "tux",
    kart_color: 0,
    time_ms: 60500,
    r2_key: "replays/daily/2026-12-02/r1.replay.gz",
    replay_version: 4,
    updated_at: now_ms - 7200000,
  });

  db._state.daily_subscriptions.set("g_role", {
    guild_id: "g_role",
    channel_id: "ch_role",
    enabled: 1,
    announce_first: 1,
    ping_role_id: "999888777",
    last_posted_date: "2026-12-02",
    last_challenge_id: "prev_role",
    last_message_id: "prev_msg_role",
    updated_by: "u1",
    updated_at: now_ms - 86400000,
  });

  db._state.daily_subscriptions.set("g_all", {
    guild_id: "g_all",
    channel_id: "ch_all",
    enabled: 1,
    announce_first: 1,
    ping_role_id: "g_all",
    last_posted_date: null,
    last_challenge_id: null,
    last_message_id: null,
    updated_by: "u2",
    updated_at: now_ms - 86400000,
  });

  let discord_calls = [];
  let next_msg_id = 500;
  let fetch_impl = async (url, init = {}) => {
    let body = init.body ? JSON.parse(init.body) : null;
    discord_calls.push({url, method: init.method, body});
    return new Response(JSON.stringify({id: `msg_${next_msg_id++}`}), {status: 200});
  };

  let env = {
    DISCORD_BOT_TOKEN: "bot_123",
    PUBLIC_ORIGIN: "https://stk.example.workers.dev",
    TIME_TRIALS_DB: db,
    REPLAYS: r2,
  };

  let res = await handleDailyCron({env, now_ms, fetch_impl});
  assert.equal(res.posted, 2);
  assert.equal(res.errors, 0);

  let role_posts = discord_calls.filter(
    (c) => c.url.includes("/ch_role/messages") && c.method === "POST"
  );
  assert.equal(role_posts.length, 2);
  // Recap does NOT ping the role
  assert.equal(role_posts[0].body.content, undefined);
  assert.equal(role_posts[0].body.allowed_mentions, undefined);
  // New Daily post DOES ping the configured role
  assert.equal(role_posts[1].body.content, "<@&999888777>");
  assert.deepEqual(role_posts[1].body.allowed_mentions, {roles: ["999888777"]});

  let all_posts = discord_calls.filter(
    (c) => c.url.includes("/ch_all/messages") && c.method === "POST"
  );
  assert.equal(all_posts.length, 1);
  assert.equal(all_posts[0].body.content, "@everyone");
  assert.deepEqual(all_posts[0].body.allowed_mentions, {parse: ["everyone"]});
});
