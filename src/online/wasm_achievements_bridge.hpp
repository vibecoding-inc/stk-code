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

#ifndef HEADER_WASM_ACHIEVEMENTS_BRIDGE_HPP
#define HEADER_WASM_ACHIEVEMENTS_BRIDGE_HPP

#include <map>
#include <string>

class World;

/**
 * Collects per-race telemetry for the local player and forwards a compact JSON
 * summary to JS (`globalThis.stkAchievements.reportRace`) on race completion
 * so the Cloudflare Worker can persist cross-device stats & achievements in D1.
 *
 * On non-Emscripten / server-only builds, `reportFinishedRace()` is a safe no-op.
 */
class WasmAchievementsBridge
{
private:
    int                        m_red_skids;
    double                     m_nitro_used;
    int                        m_powerups_used;
    int                        m_bananas_hit;
    int                        m_rescues;
    int                        m_item_hits;
    std::map<unsigned int, int> m_hits_by_kart;
    std::map<int, int>         m_lap_finish_ticks;
    int                        m_entered_final_lap_position;
    bool                       m_reported_current_race;

    WasmAchievementsBridge();

public:
    static WasmAchievementsBridge* get();

    /** Clears all per-race counters when a race starts or restarts. */
    void onRaceStart();

    void recordRedSkid();
    void recordNitroUsed(float amount);
    void recordPowerupUsed();
    void recordBananaHit();
    void recordRescue();
    void recordOpponentHit(unsigned int target_kart_id);
    void recordLapCompleted(int lap_number, int world_ticks);
    void recordEnteredFinalLap(int position);

    /** Builds and sends the finished race telemetry summary to JS (Emscripten only). */
    void reportFinishedRace(World* world);
};

#endif
