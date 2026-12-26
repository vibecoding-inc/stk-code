// Launcher telemetry wiring, lifecycle logging, environment diagnostics, and iOS sensor probes.

import {
  init_telemetry,
  collect_environment_diagnostics,
  probe_motion_sensors,
  recommend_quality,
} from "../telemetry.js";
import { needs_ios_motion_permission } from "../launcher-state.js";

export function create_diagnostics({
  store,
  global_scope = globalThis,
  get_module = () => (typeof global_scope.Module !== "undefined" ? global_scope.Module : undefined),
  is_mobile_ui = () => false,
  on_quality_recommended = null,
  on_prefetch_manifest = null,
} = {}) {
  let telemetry = null;
  let gesture_sensor_probe_started = false;

  function telemetry_metadata() {
    let meta = {};
    try {
      let nav = global_scope.navigator;
      if (nav && typeof nav.userAgent === "string") {
        meta.user_agent = nav.userAgent;
      }
      if (nav && typeof nav.deviceMemory === "number") {
        meta.memory_mb = Math.round(nav.deviceMemory * 1024);
      }
      let perf = global_scope.performance;
      if (perf && typeof perf.now === "function") {
        meta.load_ms = Math.round(perf.now());
      }
    }
    catch {}
    return meta;
  }

  function init_telemetry_collector() {
    if (telemetry) return telemetry;
    try {
      telemetry = init_telemetry({
        module: get_module(),
        get_metadata: telemetry_metadata,
      });
      global_scope.telemetry = telemetry;
    }
    catch {}
    return telemetry;
  }

  function get_telemetry() {
    return telemetry;
  }

  function log_lifecycle(event_name, details = {}) {
    try {
      if (!telemetry) return;
      let perf = global_scope.performance;
      let t_ms = perf && typeof perf.now === "function" ? Math.round(perf.now()) : 0;
      let payload = {
        event: event_name,
        t_ms,
        ...details,
      };
      telemetry.record({
        level: "info",
        source: "console",
        message: `[lifecycle] ${JSON.stringify(payload)}`,
      });
    }
    catch {}
  }

  function emit_motion_sensor_probe({trigger = "load", request_permission = false} = {}) {
    try {
      let promise = probe_motion_sensors({
        global_scope,
        trigger,
        request_permission,
      });
      promise.then((report) => {
        if (global_scope.stkMotionSensors &&
            typeof global_scope.stkMotionSensors.recordProbeResult === "function") {
          global_scope.stkMotionSensors.recordProbeResult(report);
        }
        if (telemetry) {
          telemetry.record({
            level: "info",
            source: "console",
            message: `[sensor_probe] ${JSON.stringify(report)}`,
          });
          telemetry.flush();
        }
      }).catch(() => {});
    }
    catch {}
  }

  function maybe_probe_motion_sensors_on_gesture() {
    if (gesture_sensor_probe_started) return;
    if (!needs_ios_motion_permission({
      is_mobile: is_mobile_ui(),
      mobile_steer_mode: store.active_mobile_steer,
      global_scope,
    })) {
      return;
    }
    gesture_sensor_probe_started = true;
    emit_motion_sensor_probe({trigger: "user_gesture", request_permission: true});
  }

  async function emit_environment_diagnostics() {
    try {
      let diag = await collect_environment_diagnostics({global_scope});
      let recommended = recommend_quality(diag);
      store.recommended_quality = recommended;
      diag.recommended_quality = recommended;

      if (!store.saved_initial_quality && !store.is_preparing && !store.is_ready_to_launch && !store.game_launched) {
        store.selected_quality = recommended;
        store.draft_quality = recommended;
        if (typeof on_quality_recommended === "function") {
          on_quality_recommended(recommended);
        }
        if (typeof on_prefetch_manifest === "function") {
          on_prefetch_manifest(store.selected_quality);
        }
      }

      if (telemetry) {
        telemetry.enrich({
          quality: store.selected_quality,
          webgl_renderer: typeof diag.webgl_renderer === "string" ? diag.webgl_renderer : "",
          platform_kind: diag.is_mobile ? "mobile" : "desktop",
        });
        telemetry.record({
          level: "info",
          source: "console",
          message: `[env] ${JSON.stringify(diag)}`,
        });
        telemetry.flush();
      }

      emit_motion_sensor_probe({trigger: "load", request_permission: false});
    }
    catch {}
  }

  return {
    init_telemetry_collector,
    get_telemetry,
    log_lifecycle,
    emit_environment_diagnostics,
    emit_motion_sensor_probe,
    maybe_probe_motion_sensors_on_gesture,
    telemetry_metadata,
  };
}
