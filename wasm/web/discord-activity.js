export const LAYOUT_MODE = Object.freeze({
  UNHANDLED: -1,
  FOCUSED: 0,
  PIP: 1,
  GRID: 2,
});

function format_error_message(err) {
  if (!err) return "";
  if (typeof err === "string") return err;
  if (typeof err.message === "string" && err.message.length > 0) return err.message;
  try {
    return JSON.stringify(err);
  }
  catch {
    return String(err);
  }
}

export function classify_discord_auth_error(err, stage = "unknown") {
  let message = format_error_message(err);
  let code = err && typeof err === "object" && (typeof err.code === "number" || typeof err.code === "string")
    ? err.code
    : null;

  if (stage === "authorize") {
    let declined_by_code = code === 5000 || code === 4000 || code === "5000" || code === "4000";
    let declined_by_msg = /access_denied|cancel|declin|denied|reject|dismiss|user\s+closed/i.test(message);
    if (declined_by_code || declined_by_msg) {
      return {
        ok: false,
        reason: "oauth_declined",
        stage,
        code,
        message: message || "User canceled Discord authorization.",
        retryable: true,
      };
    }
    return {
      ok: false,
      reason: "authorize_failed",
      stage,
      code,
      message: message || "Discord authorization failed.",
      retryable: true,
    };
  }

  return {
    ok: false,
    reason: `${stage}_failed`,
    stage,
    code,
    message: message || `Discord ${stage} failed.`,
    retryable: true,
  };
}

export async function init_discord_activity({
  config,
  search,
  create_discord_sdk,
  fetch_impl,
  logger,
  global_scope,
  on_token_result = null,
  on_sdk_ready = null,
  on_error = null,
  resume_challenge_id = null,
  reuse_sdk = true,
}) {
  let stage = "init";
  try {
    if (!new URLSearchParams(search).has("frame_id")) {
      global_scope.discordAuthStatus = {
        ok: false,
        reason: "not_in_discord",
        stage: "init",
        code: null,
        message: null,
        retryable: false,
      };
      return;
    }
    if (!config.discord_client_id) {
      let msg = "Discord Activity login skipped: discord_client_id is not configured.";
      logger.warn(msg);
      global_scope.discordAuthStatus = {
        ok: false,
        reason: "missing_client_id",
        stage: "config",
        code: null,
        message: msg,
        retryable: true,
      };
      if (typeof on_error === "function") {
        try { on_error(global_scope.discordAuthStatus, null); } catch {}
      }
      return;
    }

    let discord_sdk = reuse_sdk && global_scope.discordSdk && global_scope.__stkDiscordSdkReady
      ? global_scope.discordSdk
      : null;
    let hw_accel_promise = null;

    if (!discord_sdk) {
      stage = "ready";
      discord_sdk = create_discord_sdk(config.discord_client_id);
      await discord_sdk.ready();
      global_scope.discordSdk = discord_sdk;
      global_scope.__stkDiscordSdkReady = true;

      if (typeof on_sdk_ready === "function") {
        try {
          on_sdk_ready(discord_sdk);
        }
        catch (cb_err) {
          logger.warn("Discord on_sdk_ready callback failed.", cb_err);
        }
      }

      // Start hardware acceleration prompt synchronously (preserving command
      // order after ready) without blocking OAuth authorize().
      if (
        discord_sdk.commands &&
        typeof discord_sdk.commands.encourageHardwareAcceleration === "function"
      ) {
        try {
          hw_accel_promise = Promise.resolve(
            discord_sdk.commands.encourageHardwareAcceleration()
          )
            .then((result) => {
              let enabled = Boolean(result && result.enabled);
              global_scope.discordHardwareAccelerationEnabled = enabled;
              logger.log(
                `Discord Hardware Acceleration is ${enabled ? "enabled" : "disabled"}.`
              );
            })
            .catch((err) => {
              logger.warn("Discord encourageHardwareAcceleration failed.", err);
            });
        }
        catch (err) {
          logger.warn("Discord encourageHardwareAcceleration failed.", err);
        }
      }
    }

    stage = "authorize";
    let {code} = await discord_sdk.commands.authorize({
      client_id: config.discord_client_id,
      response_type: "code",
      state: "",
      prompt: "none",
      scope: ["identify", "guilds.members.read", "rpc.activities.write"],
    });

    stage = "token";
    let token_payload = {code};
    if (discord_sdk.instanceId) {
      token_payload.instance_id = discord_sdk.instanceId;
    }
    if (typeof resume_challenge_id === "string" && resume_challenge_id.length > 0) {
      token_payload.resume_challenge_id = resume_challenge_id;
    }
    let response = await fetch_impl("/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(token_payload),
    });
    let result = await response.json();
    if (!response.ok || !result.access_token) {
      let err = new Error(result.error || "Discord token exchange failed.");
      err.code = response.status;
      throw err;
    }

    global_scope.discordSdk = discord_sdk;
    global_scope.discordAccessToken = result.access_token;
    global_scope.discordSessionToken = result.session_token || null;
    global_scope.discordGuildMember = result.guild_member || null;
    global_scope.stkPendingTimeTrial = result.pending_time_trial || null;
    global_scope.stkTimeTrialResumeSource = result.time_trial_resume_source || null;
    global_scope.stkPublicOrigin = result.public_origin || null;

    if (typeof on_token_result === "function") {
      try {
        on_token_result(result);
      }
      catch (cb_err) {
        logger.warn("Discord on_token_result callback failed.", cb_err);
      }
    }

    stage = "authenticate";
    let auth_promise = discord_sdk.commands.authenticate({access_token: result.access_token});
    let [auth] = await Promise.all([auth_promise, hw_accel_promise]);
    global_scope.discordAuth = auth;
    global_scope.discordAuthStatus = {
      ok: true,
      reason: "authenticated",
      stage: "authenticate",
      code: null,
      message: null,
      retryable: false,
    };
    logger.log(`Discord login succeeded for ${auth.user.username}.`);
    return auth;
  }
  catch (err) {
    let status = classify_discord_auth_error(err, stage);
    global_scope.discordAuthStatus = status;
    logger.warn("Discord Activity login failed.", err);
    if (typeof on_error === "function") {
      try {
        on_error(status, err);
      }
      catch (cb_err) {
        logger.warn("Discord on_error callback failed.", cb_err);
      }
    }
  }
}

export function create_pip_controller({
  get_discord_sdk = () => globalThis.discordSdk || null,
  document_obj = typeof document !== "undefined" ? document : null,
  on_state_change = null,
  logger = console,
  on_lifecycle = () => {},
} = {}) {
  let layout_mode = LAYOUT_MODE.FOCUSED;
  let document_hidden = Boolean(document_obj && document_obj.hidden);
  let subscribed_sdk = null;
  let visibility_attached = false;
  let last_emitted = null;

  function compute_state() {
    let in_pip = layout_mode === LAYOUT_MODE.PIP;
    let should_pause = in_pip || document_hidden;
    return {
      layout_mode,
      in_pip,
      document_hidden,
      should_pause,
    };
  }

  function emit_if_changed(source) {
    let next = compute_state();
    if (
      last_emitted &&
      last_emitted.layout_mode === next.layout_mode &&
      last_emitted.in_pip === next.in_pip &&
      last_emitted.document_hidden === next.document_hidden &&
      last_emitted.should_pause === next.should_pause
    ) {
      return next;
    }
    let prev = last_emitted;
    last_emitted = next;
    try {
      on_lifecycle("layout_mode_changed", {
        source,
        layout_mode: next.layout_mode,
        in_pip: next.in_pip,
        document_hidden: next.document_hidden,
        should_pause: next.should_pause,
      });
    }
    catch {}
    if (typeof on_state_change === "function") {
      try {
        on_state_change(next, prev);
      }
      catch (err) {
        if (logger && typeof logger.warn === "function") {
          logger.warn("PIP state change handler failed:", err);
        }
      }
    }
    return next;
  }

  function on_layout_mode_update(event) {
    let next_mode = event && typeof event.layout_mode === "number"
      ? event.layout_mode
      : LAYOUT_MODE.FOCUSED;
    layout_mode = next_mode;
    emit_if_changed("sdk");
  }

  function on_visibility_change() {
    document_hidden = Boolean(document_obj && document_obj.hidden);
    emit_if_changed("visibility");
  }

  async function attach() {
    if (
      !visibility_attached &&
      document_obj &&
      typeof document_obj.addEventListener === "function"
    ) {
      try {
        document_obj.addEventListener("visibilitychange", on_visibility_change);
        visibility_attached = true;
      }
      catch (err) {
        if (logger && typeof logger.warn === "function") {
          logger.warn("Failed to attach visibilitychange listener:", err);
        }
      }
    }

    let sdk = typeof get_discord_sdk === "function" ? get_discord_sdk() : null;
    if (!sdk || typeof sdk.subscribe !== "function" || subscribed_sdk === sdk) {
      return false;
    }
    try {
      await sdk.subscribe("ACTIVITY_LAYOUT_MODE_UPDATE", on_layout_mode_update);
      subscribed_sdk = sdk;
      return true;
    }
    catch (err) {
      if (logger && typeof logger.warn === "function") {
        logger.warn("Subscribe to ACTIVITY_LAYOUT_MODE_UPDATE failed:", err);
      }
      try {
        on_lifecycle("layout_mode_subscribe_failed", {
          message: format_error_message(err),
        });
      }
      catch {}
      return false;
    }
  }

  function dispose() {
    if (subscribed_sdk && typeof subscribed_sdk.unsubscribe === "function") {
      try {
        subscribed_sdk.unsubscribe("ACTIVITY_LAYOUT_MODE_UPDATE", on_layout_mode_update);
      }
      catch (err) {
        if (logger && typeof logger.warn === "function") {
          logger.warn("Unsubscribe from ACTIVITY_LAYOUT_MODE_UPDATE failed:", err);
        }
      }
    }
    subscribed_sdk = null;
    if (
      visibility_attached &&
      document_obj &&
      typeof document_obj.removeEventListener === "function"
    ) {
      try {
        document_obj.removeEventListener("visibilitychange", on_visibility_change);
      }
      catch {}
    }
    visibility_attached = false;
  }

  return {
    attach,
    dispose,
    getState: compute_state,
  };
}

export function detect_mobile_touch({
  search = typeof window !== "undefined" && window.location ? window.location.search : "",
  global_scope = globalThis,
  navigator_obj = typeof navigator !== "undefined" ? navigator : null,
} = {}) {
  // 1. Authoritative Discord Activity SDK platform ("mobile" vs "desktop").
  let sdk_platform = global_scope && global_scope.discordSdk && global_scope.discordSdk.platform;
  if (typeof sdk_platform === "string" && sdk_platform.length > 0) {
    return sdk_platform.toLowerCase() === "mobile";
  }

  // 2. Authoritative Discord Activity URL query param (?platform=mobile|desktop).
  try {
    let params = new URLSearchParams(search || "");
    let query_platform = params.get("platform");
    if (query_platform) {
      return query_platform.toLowerCase() === "mobile";
    }
    if (params.has("frame_id")) {
      return false;
    }
  }
  catch {}

  // 3. Standalone browser fallback (outside Discord): mobile UA only so desktop
  //    touchscreen laptops are not misclassified as mobile.
  try {
    if (navigator_obj) {
      if (navigator_obj.userAgentData && typeof navigator_obj.userAgentData.mobile === "boolean") {
        return navigator_obj.userAgentData.mobile;
      }
      if (typeof navigator_obj.userAgent === "string") {
        return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator_obj.userAgent);
      }
    }
  }
  catch {}

  return false;
}

export function can_open_invite_dialog(global_scope = globalThis) {
  let sdk = global_scope && global_scope.discordSdk;
  return Boolean(
    sdk &&
    sdk.guildId &&
    sdk.commands &&
    typeof sdk.commands.openInviteDialog === "function"
  );
}

export async function open_discord_invite_dialog({
  global_scope = globalThis,
  logger = console,
} = {}) {
  if (!can_open_invite_dialog(global_scope)) {
    return false;
  }
  try {
    await global_scope.discordSdk.commands.openInviteDialog();
    return true;
  }
  catch (err) {
    logger.warn("Discord openInviteDialog failed.", err);
    return false;
  }
}