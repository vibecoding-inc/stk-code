//
//  SuperTuxKart - a fun racing game with go-kart
//  Copyright (C) 2026 SuperTuxKart-Team
//
//  This program is free software; you can redistribute it and/or
//  modify it under the terms of the GNU General Public License
//  as published by the Free Software Foundation; either version 3
//  of the License, or (at your option) any later version.
//
//  This program is distributed in the hope that it will be useful,
//  but WITHOUT ANY WARRANTY; without even the implied warranty of
//  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
//  GNU General Public License for more details.
//
//  You should have received a copy of the GNU General Public License
//  along with this program; if not, write to the Free Software
//  Foundation, Inc., 59 Temple Place - Suite 330, Boston, MA  02111-1307, USA.

#include "utils/wasm_bridge.hpp"

#include <cstdlib>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

namespace WasmBridge
{

// ----------------------------------------------------------------------------
void syncIdbfs()
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        if (rt && rt.storage && typeof rt.storage.syncIdbfs === "function")
        {
            rt.storage.syncIdbfs();
        }
        else if (typeof globalThis.sync_idbfs === "function")
        {
            globalThis.sync_idbfs();
        }
    });
#endif
}   // syncIdbfs

// ----------------------------------------------------------------------------
void reloadPage()
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        window.location.reload();
    });
#endif
}   // reloadPage

// ----------------------------------------------------------------------------
bool readViewportMetrics(int out_vp[6])
{
#ifdef __EMSCRIPTEN__
    if (!out_vp)
        return false;
    int ok = EM_ASM_INT({
        var rt = globalThis.stkRuntime;
        var vp = (rt && rt.viewport) || globalThis.stkViewport;
        if (vp && typeof vp.writeMetrics === "function")
        {
            return vp.writeMetrics(HEAP32, $0 >> 2) | 0;
        }
        HEAP32[$0 >> 2] = Math.max(320, window.innerWidth | 0);
        HEAP32[($0 >> 2) + 1] = Math.max(200, window.innerHeight | 0);
        return 1;
    }, out_vp);
    return ok != 0;
#else
    (void)out_vp;
    return false;
#endif
}   // readViewportMetrics

// ----------------------------------------------------------------------------
int getSavedControlMode()
{
#ifdef __EMSCRIPTEN__
    return EM_ASM_INT({
        var rt = globalThis.stkRuntime;
        var ms = (rt && rt.controls && rt.controls.motionSensors) || globalThis.stkMotionSensors;
        if (!ms || typeof ms.getSavedControlMode !== "function")
            return 0;
        return ms.getSavedControlMode() | 0;
    });
#else
    return 0;
#endif
}   // getSavedControlMode

// ----------------------------------------------------------------------------
void setSavedControlMode(int mode)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var ms = (rt && rt.controls && rt.controls.motionSensors) || globalThis.stkMotionSensors;
        if (ms && typeof ms.setSavedControlMode === "function")
            ms.setSavedControlMode($0);
    }, mode);
#else
    (void)mode;
#endif
}   // setSavedControlMode

// ----------------------------------------------------------------------------
int getSavedKeyboardLayout()
{
#ifdef __EMSCRIPTEN__
    return EM_ASM_INT({
        var rt = globalThis.stkRuntime;
        var kl = (rt && rt.controls && rt.controls.keyboardLayout) || globalThis.stkKeyboardLayout;
        if (!kl || typeof kl.getSavedLayout !== "function")
            return 0;
        return kl.getSavedLayout() | 0;
    });
#else
    return 0;
#endif
}   // getSavedKeyboardLayout

// ----------------------------------------------------------------------------
void setSavedKeyboardLayout(int layout)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var kl = (rt && rt.controls && rt.controls.keyboardLayout) || globalThis.stkKeyboardLayout;
        if (kl && typeof kl.setSavedLayout === "function")
            kl.setSavedLayout($0);
    }, layout);
#else
    (void)layout;
#endif
}   // setSavedKeyboardLayout

// ----------------------------------------------------------------------------
void syncDiscordParticipants()
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var p = (rt && rt.discord && rt.discord.participants) || globalThis.stkDiscordParticipants;
        if (p && typeof p.flushToWasm === "function")
        {
            p.flushToWasm();
        }
    });
#endif
}   // syncDiscordParticipants

// ----------------------------------------------------------------------------
void updateDiscordPresence(const std::string& json_payload, bool force)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var pr = (rt && rt.discord && rt.discord.presence) || globalThis.stkDiscordPresence;
        if (pr && typeof pr.update === "function")
        {
            try
            {
                var data = JSON.parse(UTF8ToString($0));
                pr.update(data, { force: Boolean($1) });
            }
            catch (e) {}
        }
    }, json_payload.c_str(), force ? 1 : 0);
#else
    (void)json_payload;
    (void)force;
#endif
}   // updateDiscordPresence

// ----------------------------------------------------------------------------
bool isDiscordInviteAvailable()
{
#ifdef __EMSCRIPTEN__
    return EM_ASM_INT({
        var rt = globalThis.stkRuntime;
        var inv = (rt && rt.discord && rt.discord.invite) || globalThis.stkDiscordInvite;
        return (inv && typeof inv.isAvailable === "function" && inv.isAvailable()) ? 1 : 0;
    }) != 0;
#else
    return false;
#endif
}   // isDiscordInviteAvailable

// ----------------------------------------------------------------------------
void openDiscordInviteDialog()
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var inv = (rt && rt.discord && rt.discord.invite) || globalThis.stkDiscordInvite;
        if (inv && typeof inv.open === "function")
        {
            inv.open();
        }
    });
#endif
}   // openDiscordInviteDialog

// ----------------------------------------------------------------------------
bool isDiscordShareAvailable()
{
#ifdef __EMSCRIPTEN__
    return EM_ASM_INT({
        var rt = globalThis.stkRuntime;
        if (rt && rt.discord && rt.discord.share &&
            typeof rt.discord.share.isAvailable === "function")
        {
            return rt.discord.share.isAvailable() ? 1 : 0;
        }
        return (typeof globalThis.stkIsDiscordShareAvailable === "function" &&
                globalThis.stkIsDiscordShareAvailable()) ? 1 : 0;
    }) != 0;
#else
    return false;
#endif
}   // isDiscordShareAvailable

// ----------------------------------------------------------------------------
void shareScoreboard()
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        if (rt && rt.discord && rt.discord.share &&
            typeof rt.discord.share.captureAndShare === "function")
        {
            rt.discord.share.captureAndShare();
        }
        else if (typeof globalThis.stkShareScoreboard === "function")
        {
            globalThis.stkShareScoreboard();
        }
    });
#endif
}   // shareScoreboard

// ----------------------------------------------------------------------------
void showRaceTransition()
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var tr = (rt && rt.transition) || globalThis.stkRaceTransition;
        if (tr && typeof tr.show === "function")
        {
            tr.show();
        }
    });
#endif
}   // showRaceTransition

// ----------------------------------------------------------------------------
void hideRaceTransition()
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var tr = (rt && rt.transition) || globalThis.stkRaceTransition;
        if (tr && typeof tr.hide === "function")
        {
            tr.hide();
        }
    });
#endif
}   // hideRaceTransition

// ----------------------------------------------------------------------------
bool isLanBridgeAvailable()
{
#ifdef __EMSCRIPTEN__
    return EM_ASM_INT({
        var rt = globalThis.stkRuntime;
        var lan = (rt && rt.lan && rt.lan.bridge) || globalThis.stkLanBridge;
        return (lan && typeof lan.isAvailable === "function" && lan.isAvailable()) ? 1 : 0;
    }) != 0;
#else
    return false;
#endif
}   // isLanBridgeAvailable

// ----------------------------------------------------------------------------
std::string getLanBridgeStateJson()
{
#ifdef __EMSCRIPTEN__
    char* raw = (char*)EM_ASM_PTR({
        try {
            var rt = globalThis.stkRuntime;
            var lan = (rt && rt.lan && rt.lan.bridge) || globalThis.stkLanBridge;
            if (!lan || typeof lan.getState !== "function")
                return 0;
            var s = JSON.stringify(lan.getState());
            var bytes = new TextEncoder().encode(s);
            var ptr = _malloc(bytes.length + 1);
            if (!ptr) return 0;
            HEAPU8.set(bytes, ptr);
            HEAPU8[ptr + bytes.length] = 0;
            return ptr;
        } catch (_) {
            return 0;
        }
    });
    if (raw)
    {
        std::string out(raw);
        std::free(raw);
        return out;
    }
#endif
    return "null";
}   // getLanBridgeStateJson

// ----------------------------------------------------------------------------
void requestLanReconnect(uint32_t req_id)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        if (rt && rt.lan && typeof rt.lan.reconnect === "function") {
            rt.lan.reconnect($0);
        } else if (typeof globalThis.stkReconnectLanBridge === "function") {
            globalThis.stkReconnectLanBridge($0);
        } else if (typeof Module !== "undefined" && typeof Module._stk_reconnect_on_done === "function") {
            Module._stk_reconnect_on_done($0, 0, 0);
        }
    }, req_id);
#else
    (void)req_id;
#endif
}   // requestLanReconnect

// ----------------------------------------------------------------------------
void recordTelemetryError(const std::string& message)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        try {
            var msg = UTF8ToString($0);
            var rt = globalThis.stkRuntime;
            var tel = (rt && rt.telemetry) || globalThis.telemetry;
            if (tel && typeof tel.record === "function") {
                tel.record({level: "error", source: "error", message: msg});
                if (typeof tel.flush === "function") {
                    tel.flush();
                }
            }
        } catch (_) {}
    }, message.c_str());
#else
    (void)message;
#endif
}   // recordTelemetryError

// ----------------------------------------------------------------------------
std::string getPreparedTimeTrialJson()
{
#ifdef __EMSCRIPTEN__
    char* raw = (char*)EM_ASM_PTR({
        var rt = globalThis.stkRuntime;
        var tt = (rt && rt.timeTrials) || globalThis.stkTimeTrials;
        if (!tt || typeof tt.getPreparedChallengeJson !== "function")
            return 0;
        var s = tt.getPreparedChallengeJson();
        if (!s) return 0;
        var bytes = new TextEncoder().encode(s);
        var ptr = _malloc(bytes.length + 1);
        if (!ptr) return 0;
        HEAPU8.set(bytes, ptr);
        HEAPU8[ptr + bytes.length] = 0;
        return ptr;
    });
    if (raw)
    {
        std::string json(raw);
        std::free(raw);
        return json;
    }
#endif
    return std::string();
}   // getPreparedTimeTrialJson

// ----------------------------------------------------------------------------
void requestSubmitTimeTrialRun(uint32_t req_id,
                               const std::string& meta_json,
                               const void* replay_data,
                               int replay_len)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var tt = (rt && rt.timeTrials) || globalThis.stkTimeTrials;
        if (tt && typeof tt.requestSubmitRun === "function")
        {
            var meta = UTF8ToString($1);
            tt.requestSubmitRun($0, meta, $2, $3);
        }
    }, req_id, meta_json.c_str(), replay_data, replay_len);
#else
    (void)req_id;
    (void)meta_json;
    (void)replay_data;
    (void)replay_len;
#endif
}   // requestSubmitTimeTrialRun

// ----------------------------------------------------------------------------
void requestRefreshTimeTrialGhosts(uint32_t req_id,
                                   const std::string& challenge_id)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var tt = (rt && rt.timeTrials) || globalThis.stkTimeTrials;
        if (tt && typeof tt.requestRefreshGhosts === "function")
        {
            var cid = UTF8ToString($1);
            tt.requestRefreshGhosts($0, cid);
        }
        else if (typeof _stk_tt_on_ghosts_ready === "function")
        {
            _stk_tt_on_ghosts_ready($0, 0, 0);
        }
    }, req_id, challenge_id.c_str());
#else
    (void)req_id;
    (void)challenge_id;
#endif
}   // requestRefreshTimeTrialGhosts

// ----------------------------------------------------------------------------
void reportFinishedRace(const std::string& json_payload)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var ach = (rt && rt.achievements) || globalThis.stkAchievements;
        if (ach && typeof ach.reportRace === "function")
        {
            ach.reportRace(UTF8ToString($0));
        }
    }, json_payload.c_str());
#else
    (void)json_payload;
#endif
}   // reportFinishedRace

// ----------------------------------------------------------------------------
void recordEngineSpike(const EngineSpikeReport& r)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var pm = (rt && rt.perf) || globalThis.stkPerfMonitor;
        if (pm && typeof pm.recordEngineSpike === "function")
        {
            pm.recordEngineSpike({
                cpu_ms: $0,
                render_ms: $1,
                resize_ms: $2,
                begin_scene_ms: $3,
                draw_all_ms: $4,
                race_gui_ms: $5,
                gui_ms: $6,
                end_scene_ms: $7,
                input_gui_ms: $8,
                sfx_ms: $9,
                physics_ms: $10,
                physics_steps: $11,
                device_run_ms: $12,
                did_resize: $13 !== 0,
                in_pip: $14 !== 0,
            });
        }
    },
    r.cpu_ms,
    r.render_ms,
    r.resize_ms,
    r.begin_scene_ms,
    r.draw_all_ms,
    r.race_gui_ms,
    r.gui_ms,
    r.end_scene_ms,
    r.input_gui_ms,
    r.sfx_ms,
    r.physics_ms,
    r.physics_steps,
    r.device_run_ms,
    r.did_resize ? 1 : 0,
    r.in_pip ? 1 : 0);
#else
    (void)r;
#endif
}   // recordEngineSpike

// ----------------------------------------------------------------------------
void recordEngineSample(const EngineSampleReport& r)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var pm = (rt && rt.perf) || globalThis.stkPerfMonitor;
        if (pm && typeof pm.recordEngineSample === "function")
        {
            pm.recordEngineSample({
                frames: $0,
                cpu_ms_sum: $1,
                cpu_ms_max: $2,
                render_ms_sum: $3,
                render_ms_max: $4,
                physics_ms_sum: $5,
                physics_steps_sum: $6,
                physics_steps_max: $7,
                enet_rtt_ms: $8,
                enet_rtt_var_ms: $9,
                enet_packet_loss_pct: $10,
            });
        }
    },
    r.frames,
    r.cpu_ms_sum,
    r.cpu_ms_max,
    r.render_ms_sum,
    r.render_ms_max,
    r.physics_ms_sum,
    r.physics_steps_sum,
    r.physics_steps_max,
    r.enet_rtt_ms,
    r.enet_rtt_var_ms,
    r.enet_packet_loss_pct);
#else
    (void)r;
#endif
}   // recordEngineSample

// ----------------------------------------------------------------------------
void recordTrackLoad(const TrackLoadReport& r)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        var rt = globalThis.stkRuntime;
        var pm = (rt && rt.perf) || globalThis.stkPerfMonitor;
        if (pm && typeof pm.recordTrackLoad === "function")
        {
            pm.recordTrackLoad({
                track_ident: UTF8ToString($0),
                track_load_ms: $1,
                model_load_ms: $2,
                karts_load_ms: $3,
                total_karts: $4,
                in_multiplayer: Boolean($5),
                materials_ms: $6,
                graph_ms: $7,
                main_mesh_ms: $8,
                physics_bvh_ms: $9,
                objects_ms: $10,
                sky_ms: $11,
                preload_textures: $12,
                preload_meshes: $13,
                preload_done: Boolean($14),
            });
        }
    },
    r.track_ident.c_str(),
    r.track_load_ms,
    r.model_load_ms,
    r.karts_load_ms,
    r.total_karts,
    r.in_multiplayer ? 1 : 0,
    r.materials_ms,
    r.graph_ms,
    r.main_mesh_ms,
    r.physics_bvh_ms,
    r.objects_ms,
    r.sky_ms,
    r.preload_textures,
    r.preload_meshes,
    r.preload_done ? 1 : 0);
#else
    (void)r;
#endif
}   // recordTrackLoad

}   // namespace WasmBridge
