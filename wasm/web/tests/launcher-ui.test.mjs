import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  LAUNCHER_TRANSLATIONS,
  create_translator,
  resolve_launcher_locale,
} from "../launcher-i18n.js";
import {
  DEFAULT_BACKDROP_URL,
  QUALITY_STORAGE_KEY,
  TT_POPOUT_RESUME_STORAGE_KEY,
  TT_POPOUT_RESUME_TTL_MS,
  TUTORIAL_SEEN_STORAGE_KEY,
  clear_time_trial_popout_hint,
  consume_time_trial_popout_hint,
  describe_launch_mode,
  get_saved_quality,
  has_seen_tutorial,
  mark_tutorial_seen,
  needs_ios_motion_permission,
  resolve_initial_quality,
  resolve_track_backdrop_url,
  save_time_trial_popout_hint,
  set_saved_quality,
} from "../launcher-state.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "..");

function create_memory_storage() {
  let map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

test("resolve_launcher_locale prioritizes ?lang, Discord user/SDK locale, then navigator", () => {
  assert.equal(
    resolve_launcher_locale({
      search: "?lang=de",
      discord_auth: {user: {locale: "fr"}},
      navigator_obj: {language: "es-ES"},
    }),
    "de"
  );

  assert.equal(
    resolve_launcher_locale({
      search: "",
      discord_auth: {user: {locale: "pt-BR"}},
      discord_sdk: {locale: "fr"},
      navigator_obj: {language: "en-US"},
    }),
    "pt"
  );

  assert.equal(
    resolve_launcher_locale({
      search: "",
      discord_auth: null,
      discord_sdk: {locale: "ja"},
      navigator_obj: {language: "en-US"},
    }),
    "ja"
  );

  assert.equal(
    resolve_launcher_locale({
      search: "",
      discord_auth: null,
      discord_sdk: null,
      navigator_obj: {languages: ["xx-YY", "it-IT"]},
    }),
    "it"
  );

  assert.equal(
    resolve_launcher_locale({
      search: "",
      discord_auth: null,
      discord_sdk: null,
      navigator_obj: {language: "sv-SE"},
    }),
    "en"
  );
});

test("all launcher translations cover every English key and avoid middle-dot/bullet characters", () => {
  let en_keys = Object.keys(LAUNCHER_TRANSLATIONS.en);
  let forbidden = ["\u00b7", "\u2022"];

  for (let [lang, dict] of Object.entries(LAUNCHER_TRANSLATIONS)) {
    for (let key of en_keys) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(dict, key),
        `Missing translation key '${key}' in locale '${lang}'`
      );
      let val = dict[key];
      let texts = Array.isArray(val) ? val : [val];
      for (let str of texts) {
        assert.equal(typeof str, "string");
        for (let ch of forbidden) {
          assert.ok(
            !str.includes(ch),
            `Forbidden dot character in locale '${lang}' key '${key}': ${str}`
          );
        }
      }
    }
  }

  let index_html = fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8");
  let launcher_css = fs.readFileSync(path.join(WEB_DIR, "launcher.css"), "utf8");
  for (let bad of ["\u00b7", "\u2022", "&middot;", "&bull;", "&#183;"]) {
    assert.ok(!index_html.includes(bad), `Forbidden dot '${bad}' found in index.html`);
    assert.ok(!launcher_css.includes(bad), `Forbidden dot '${bad}' found in launcher.css`);
  }
  assert.match(
    index_html,
    /<link\s+rel="stylesheet"\s+href="\/launcher\.css">/,
    "index.html must load /launcher.css"
  );
  assert.match(
    launcher_css,
    /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/,
    "launcher.css must enforce [hidden] { display: none !important; } so flex/inline-flex components stay hidden"
  );
});

test("create_translator interpolates placeholders and falls back cleanly", () => {
  let tr = create_translator("de");
  assert.equal(tr.locale, "de");
  assert.equal(tr.t("dailyTag", {num: 42}), "Daily #42");
  assert.equal(tr.t("lobbyCount", {count: 3}), "3 im Rennen");
  assert.ok(tr.getTips().length >= 5);

  let fallback = create_translator("unknown-locale");
  assert.equal(fallback.locale, "en");
  assert.equal(fallback.t("launchLobby"), "Start Racing");
});

test("quality persistence saves valid values and rejects invalid ones", () => {
  let storage = create_memory_storage();
  assert.equal(get_saved_quality({storage}), null);
  assert.equal(set_saved_quality("ultra", {storage}), false);
  assert.equal(get_saved_quality({storage}), null);

  assert.equal(set_saved_quality("mid", {storage}), true);
  assert.equal(storage.getItem(QUALITY_STORAGE_KEY), "mid");
  assert.equal(get_saved_quality({storage}), "mid");

  assert.equal(
    resolve_initial_quality({saved_quality: "high", recommended_quality: "low"}),
    "high"
  );
  assert.equal(
    resolve_initial_quality({saved_quality: null, recommended_quality: "mid"}),
    "mid"
  );
  assert.equal(resolve_initial_quality({}), "low");
});

test("first-time tutorial seen flag persists in storage", () => {
  let storage = create_memory_storage();
  assert.equal(has_seen_tutorial({storage}), false);
  assert.equal(mark_tutorial_seen({storage}), true);
  assert.equal(storage.getItem(TUTORIAL_SEEN_STORAGE_KEY), "1");
  assert.equal(has_seen_tutorial({storage}), true);
});

test("resolve_track_backdrop_url returns same-origin presence track image for Time Trials", () => {
  let manifest = {
    tracks: {
      abyss: "tracks/abyss.jpg",
      black_forest: "/tracks/black_forest.jpg",
    },
  };

  assert.equal(
    resolve_track_backdrop_url({track: "abyss"}, manifest),
    "/game/presence/tracks/abyss.jpg"
  );
  assert.equal(
    resolve_track_backdrop_url({track: "black_forest"}, manifest),
    "/game/presence/tracks/black_forest.jpg"
  );
  assert.equal(
    resolve_track_backdrop_url({track: "unknown_track"}, manifest),
    DEFAULT_BACKDROP_URL
  );
  assert.equal(
    resolve_track_backdrop_url(null, manifest),
    DEFAULT_BACKDROP_URL
  );
});

test("needs_ios_motion_permission only triggers on mobile when gyroscope mode is active", () => {
  let ios_scope = {
    DeviceOrientationEvent: {requestPermission: async () => "granted"},
  };
  let android_scope = {
    DeviceOrientationEvent: {},
  };

  assert.equal(
    needs_ios_motion_permission({is_mobile: true, mobile_steer_mode: "gyro", global_scope: ios_scope}),
    true
  );
  assert.equal(
    needs_ios_motion_permission({is_mobile: true, mobile_steer_mode: "arcade", global_scope: ios_scope}),
    false
  );
  assert.equal(
    needs_ios_motion_permission({is_mobile: true, mobile_steer_mode: "wheel", global_scope: ios_scope}),
    false
  );
  assert.equal(
    needs_ios_motion_permission({is_mobile: false, mobile_steer_mode: "gyro", global_scope: ios_scope}),
    false
  );
  assert.equal(
    needs_ios_motion_permission({is_mobile: true, mobile_steer_mode: "gyro", global_scope: android_scope}),
    false
  );
});

test("describe_launch_mode distinguishes Lobby, Daily Time Trial, and regular Time Trial", () => {
  assert.deepEqual(describe_launch_mode(null), {
    kind: "lobby",
    track_name: "",
    laps: null,
    daily_number: null,
    kart_rule_label: "",
    watch_best: false,
  });

  assert.deepEqual(
    describe_launch_mode({
      is_daily: true,
      daily_number: 42,
      track: "abyss",
      track_name: "Abyss",
      laps: 3,
      kart_rule_label: "Light Karts",
    }),
    {
      kind: "daily",
      track_name: "Abyss",
      laps: 3,
      daily_number: 42,
      kart_rule_label: "Light Karts",
      watch_best: false,
    }
  );

  assert.deepEqual(
    describe_launch_mode({
      is_daily: false,
      track: "black_forest",
      track_name: "Black Forest",
      laps: 3,
      watch_best: true,
    }),
    {
      kind: "timetrial",
      track_name: "Black Forest",
      laps: 3,
      daily_number: null,
      kart_rule_label: "",
      watch_best: true,
    }
  );
});

test("all /ui/ asset references in launcher HTML, CSS, and JS exist on disk", () => {
  let files = [
    fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8"),
    fs.readFileSync(path.join(WEB_DIR, "launcher.css"), "utf8"),
    fs.readFileSync(path.join(WEB_DIR, "script.js"), "utf8"),
  ];
  let launcher_dir = path.join(WEB_DIR, "launcher");
  if (fs.existsSync(launcher_dir)) {
    for (let entry of fs.readdirSync(launcher_dir)) {
      if (entry.endsWith(".js")) {
        files.push(fs.readFileSync(path.join(launcher_dir, entry), "utf8"));
      }
    }
  }
  let refs = new Set();
  for (let content of files) {
    for (let match of content.matchAll(/\/ui\/[A-Za-z0-9_.-]+/g)) {
      refs.add(match[0]);
    }
  }
  assert.ok(refs.size >= 10, "Expected at least 10 /ui/ asset references");
  for (let rel of refs) {
    let full = path.join(WEB_DIR, rel.slice(1));
    assert.ok(fs.existsSync(full), `Missing static UI asset: ${rel}`);
  }
});

test("Time Trial pop-out resume hint is single-use, channel-scoped, TTL-bounded, and fail-open", () => {
  let storage = create_memory_storage();
  let t0 = 1_700_000_000_000;

  assert.equal(
    save_time_trial_popout_hint(
      {
        challenge_id: "ch_abc",
        channel_id: "chan_1",
        instance_id: "inst_1",
        unloaded_at: t0,
        preview: {
          track: "abyss",
          track_name: "Abyss",
          laps: 3,
          is_daily: true,
          daily_number: 7,
          kart_rule_label: "Light Karts",
          watch_best: false,
        },
      },
      {storage, now_ms: t0}
    ),
    true
  );

  // Another channel cannot consume or delete chan_1's hint
  assert.equal(consume_time_trial_popout_hint({channel_id: "chan_2", storage, now_ms: t0 + 500}), null);
  assert.ok(storage.getItem(TT_POPOUT_RESUME_STORAGE_KEY));

  // Matching channel within TTL consumes once and removes the key
  let consumed = consume_time_trial_popout_hint({channel_id: "chan_1", storage, now_ms: t0 + 1200});
  assert.deepEqual(consumed, {
    challenge_id: "ch_abc",
    channel_id: "chan_1",
    instance_id: "inst_1",
    preview: {
      track: "abyss",
      track_name: "Abyss",
      laps: 3,
      is_daily: true,
      daily_number: 7,
      kart_rule_label: "Light Karts",
      watch_best: false,
    },
    had_unload: true,
    age_ms: 1200,
  });
  assert.equal(storage.getItem(TT_POPOUT_RESUME_STORAGE_KEY), null);
  assert.equal(consume_time_trial_popout_hint({channel_id: "chan_1", storage, now_ms: t0 + 1500}), null);

  // Heartbeat-only hint (pop-out iframe booted before old pagehide fired) works within TTL
  save_time_trial_popout_hint(
    {challenge_id: "ch_live", channel_id: "chan_1", instance_id: "inst_1"},
    {storage, now_ms: t0}
  );
  let overlap = consume_time_trial_popout_hint({channel_id: "chan_1", storage, now_ms: t0 + 2000});
  assert.equal(overlap.challenge_id, "ch_live");
  assert.equal(overlap.had_unload, false);

  // Expired hint returns null and clears storage
  save_time_trial_popout_hint(
    {challenge_id: "ch_old", channel_id: "chan_1", unloaded_at: t0},
    {storage, now_ms: t0}
  );
  assert.equal(
    consume_time_trial_popout_hint({
      channel_id: "chan_1",
      storage,
      now_ms: t0 + TT_POPOUT_RESUME_TTL_MS + 1,
    }),
    null
  );
  assert.equal(storage.getItem(TT_POPOUT_RESUME_STORAGE_KEY), null);

  // clear_time_trial_popout_hint only clears matching channel
  save_time_trial_popout_hint({challenge_id: "ch_keep", channel_id: "chan_1"}, {storage, now_ms: t0});
  assert.equal(clear_time_trial_popout_hint({channel_id: "chan_2", storage}), false);
  assert.ok(storage.getItem(TT_POPOUT_RESUME_STORAGE_KEY));
  assert.equal(clear_time_trial_popout_hint({channel_id: "chan_1", storage}), true);
  assert.equal(storage.getItem(TT_POPOUT_RESUME_STORAGE_KEY), null);

  // Malformed JSON and throwing storage fail open cleanly
  storage.setItem(TT_POPOUT_RESUME_STORAGE_KEY, "{not-json");
  assert.equal(consume_time_trial_popout_hint({channel_id: "chan_1", storage, now_ms: t0}), null);
  assert.equal(storage.getItem(TT_POPOUT_RESUME_STORAGE_KEY), null);

  let broken_storage = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
    removeItem() { throw new Error("blocked"); },
  };
  assert.equal(save_time_trial_popout_hint({challenge_id: "ch_x", channel_id: "chan_1"}, {storage: broken_storage}), false);
  assert.equal(consume_time_trial_popout_hint({channel_id: "chan_1", storage: broken_storage}), null);
  assert.equal(clear_time_trial_popout_hint({channel_id: "chan_1", storage: broken_storage}), false);
});
