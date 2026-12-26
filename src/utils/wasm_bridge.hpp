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

#ifndef HEADER_WASM_BRIDGE_HPP
#define HEADER_WASM_BRIDGE_HPP

#include <cstdint>
#include <string>

/**
 * Centralized, typed C++ -> JS interop facade for the Emscripten / Discord
 * Activity runtime.
 *
 * All EM_ASM calls in `src/` live in `wasm_bridge.cpp` and talk to the
 * `globalThis.stkRuntime` namespace (with fallback to legacy `globalThis.stk*`
 * properties). On non-Emscripten / SERVER_ONLY builds, every function compiles
 * to a safe no-op or default return value.
 */
namespace WasmBridge
{
    // --- Storage & Page Lifecycle ---
    void syncIdbfs();
    void reloadPage();

    // --- Viewport ---
    bool readViewportMetrics(int out_vp[6]);

    // --- Input / Controls Persistence ---
    int  getSavedControlMode();
    void setSavedControlMode(int mode);
    int  getSavedKeyboardLayout();
    void setSavedKeyboardLayout(int layout);

    // --- Discord Presence, Participants, Invites & Sharing ---
    void syncDiscordParticipants();
    void updateDiscordPresence(const std::string& json_payload, bool force);
    bool isDiscordInviteAvailable();
    void openDiscordInviteDialog();
    bool isDiscordShareAvailable();
    void shareScoreboard();

    // --- Race Transition Overlay ---
    void showRaceTransition();
    void hideRaceTransition();

    // --- Multiplayer LAN Bridge & Telemetry ---
    bool        isLanBridgeAvailable();
    std::string getLanBridgeStateJson();
    void        requestLanReconnect(uint32_t req_id);
    void        recordTelemetryError(const std::string& message);

    // --- Time Trials & Achievements ---
    std::string getPreparedTimeTrialJson();
    void        requestSubmitTimeTrialRun(uint32_t req_id,
                                          const std::string& meta_json,
                                          const void* replay_data,
                                          int replay_len);
    void        requestRefreshTimeTrialGhosts(uint32_t req_id,
                                              const std::string& challenge_id);
    void        reportFinishedRace(const std::string& json_payload);

    // --- Performance Telemetry ---
    struct EngineSpikeReport
    {
        double cpu_ms = 0.0;
        double render_ms = 0.0;
        double resize_ms = 0.0;
        double begin_scene_ms = 0.0;
        double draw_all_ms = 0.0;
        double race_gui_ms = 0.0;
        double gui_ms = 0.0;
        double end_scene_ms = 0.0;
        double input_gui_ms = 0.0;
        double sfx_ms = 0.0;
        double physics_ms = 0.0;
        int    physics_steps = 0;
        double device_run_ms = 0.0;
        bool   did_resize = false;
        bool   in_pip = false;
    };

    struct EngineSampleReport
    {
        int    frames = 0;
        double cpu_ms_sum = 0.0;
        double cpu_ms_max = 0.0;
        double render_ms_sum = 0.0;
        double render_ms_max = 0.0;
        double physics_ms_sum = 0.0;
        int    physics_steps_sum = 0;
        int    physics_steps_max = 0;
        double enet_rtt_ms = -1.0;
        double enet_rtt_var_ms = -1.0;
        double enet_packet_loss_pct = -1.0;
    };

    struct TrackLoadReport
    {
        std::string track_ident;
        int  track_load_ms = 0;
        int  model_load_ms = 0;
        int  karts_load_ms = 0;
        int  total_karts = 0;
        bool in_multiplayer = false;
        int  materials_ms = 0;
        int  graph_ms = 0;
        int  main_mesh_ms = 0;
        int  physics_bvh_ms = 0;
        int  objects_ms = 0;
        int  sky_ms = 0;
        int  preload_textures = 0;
        int  preload_meshes = 0;
        bool preload_done = false;
    };

    void recordEngineSpike(const EngineSpikeReport& report);
    void recordEngineSample(const EngineSampleReport& report);
    void recordTrackLoad(const TrackLoadReport& report);

}   // namespace WasmBridge

#endif // HEADER_WASM_BRIDGE_HPP
