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

#include "online/wasm_achievements_bridge.hpp"

#include "config/stk_config.hpp"
#include "karts/abstract_kart.hpp"
#include "karts/controller/controller.hpp"
#include "modes/linear_world.hpp"
#include "modes/world.hpp"
#include "race/race_manager.hpp"
#include "tracks/track.hpp"
#include "tracks/track_manager.hpp"

#include <algorithm>
#include <cmath>
#include <iomanip>
#include <sstream>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

namespace
{

std::string escapeJson(const std::string& s)
{
    std::string out;
    out.reserve(s.size() + 8);
    for (char c : s)
    {
        if (c == '"' || c == '\\')
        {
            out.push_back('\\');
            out.push_back(c);
        }
        else if (c == '\n') out += "\\n";
        else if (c == '\r') out += "\\r";
        else if (c == '\t') out += "\\t";
        else out.push_back(c);
    }
    return out;
}

}   // namespace

// ----------------------------------------------------------------------------
WasmAchievementsBridge::WasmAchievementsBridge()
    : m_red_skids(0),
      m_nitro_used(0.0),
      m_powerups_used(0),
      m_bananas_hit(0),
      m_rescues(0),
      m_item_hits(0),
      m_entered_final_lap_position(0),
      m_reported_current_race(false)
{
}   // WasmAchievementsBridge

// ----------------------------------------------------------------------------
WasmAchievementsBridge* WasmAchievementsBridge::get()
{
    static WasmAchievementsBridge instance;
    return &instance;
}   // get

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::onRaceStart()
{
    m_red_skids = 0;
    m_nitro_used = 0.0;
    m_powerups_used = 0;
    m_bananas_hit = 0;
    m_rescues = 0;
    m_item_hits = 0;
    m_hits_by_kart.clear();
    m_lap_finish_ticks.clear();
    m_entered_final_lap_position = 0;
    m_reported_current_race = false;
}   // onRaceStart

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::recordRedSkid()
{
    m_red_skids++;
}   // recordRedSkid

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::recordNitroUsed(float amount)
{
    if (amount > 0.0f)
        m_nitro_used += (double)amount;
}   // recordNitroUsed

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::recordPowerupUsed()
{
    m_powerups_used++;
}   // recordPowerupUsed

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::recordBananaHit()
{
    m_bananas_hit++;
}   // recordBananaHit

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::recordRescue()
{
    m_rescues++;
}   // recordRescue

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::recordOpponentHit(unsigned int target_kart_id)
{
    m_item_hits++;
    m_hits_by_kart[target_kart_id]++;
}   // recordOpponentHit

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::recordLapCompleted(int lap_number, int world_ticks)
{
    if (lap_number >= 1 && world_ticks > 0)
        m_lap_finish_ticks[lap_number] = world_ticks;
}   // recordLapCompleted

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::recordEnteredFinalLap(int position)
{
    if (position >= 1)
        m_entered_final_lap_position = position;
}   // recordEnteredFinalLap

// ----------------------------------------------------------------------------
void WasmAchievementsBridge::reportFinishedRace(World* world)
{
#ifndef __EMSCRIPTEN__
    (void)world;
    return;
#else
    if (!world || m_reported_current_race)
        return;

    Track* track = Track::getCurrentTrack();
    if (!track || track->isInternal())
        return;

    // Locate the local human player kart that actually finished the race.
    // Watch-only replays, cutscenes, demos, and eliminated/DNF players have no
    // qualifying kart here and are skipped automatically.
    AbstractKart* local_kart = NULL;
    unsigned int local_kart_idx = 0;
    const unsigned int kart_count = world->getNumKarts();
    for (unsigned int i = 0; i < kart_count; i++)
    {
        AbstractKart* k = world->getKart(i);
        if (!k || !k->getController())
            continue;
        if (k->getController()->canGetAchievements() &&
            k->hasFinishedRace() &&
            !k->isEliminated())
        {
            local_kart = k;
            local_kart_idx = i;
            break;
        }
    }
    if (!local_kart)
        return;

    m_reported_current_race = true;

    RaceManager* rm = RaceManager::get();
    const std::string track_ident = track->getIdent();
    const std::string kart_ident = local_kart->getIdent();
    const bool reverse = rm->getReverseTrack();
    const bool is_network = world->isNetworkWorld();
    const int laps = rm->modeHasLaps() ? rm->getNumLaps() : 0;
    const int default_laps = track->getDefaultNumberOfLaps();
    const int rank = local_kart->getPosition();

    // Distance driven (in meters)
    int distance_m = 0;
    LinearWorld* lw = dynamic_cast<LinearWorld*>(world);
    if (lw)
    {
        float d = lw->getOverallDistance(local_kart_idx);
        if (d <= 0.0f && laps > 0 && track->getTrackLength() > 0.0f)
            d = laps * track->getTrackLength();
        if (d > 0.0f)
            distance_m = (int)std::round(d);
    }

    // Finish time in milliseconds
    float finish_sec = local_kart->getFinishTime();
    if (finish_sec <= 0.0f)
        finish_sec = world->getTime();
    int race_time_ms = finish_sec > 0.0f ? (int)std::round(finish_sec * 1000.0f) : 0;

    // Count human opponents, AI opponents, and calculate human win margin if 1st
    int human_opponents = 0;
    int ai_opponents = 0;
    int win_margin_ms = -1;
    for (unsigned int i = 0; i < kart_count; i++)
    {
        if (i == local_kart_idx)
            continue;
        RaceManager::KartType kt = rm->getKartType(i);
        if (kt == RaceManager::KT_NETWORK_PLAYER || kt == RaceManager::KT_PLAYER)
        {
            human_opponents++;
            if (rank == 1 && finish_sec > 0.0f)
            {
                AbstractKart* other = world->getKart(i);
                if (other && other->hasFinishedRace() && !other->isEliminated())
                {
                    float other_sec = other->getFinishTime();
                    if (other_sec > finish_sec)
                    {
                        int margin = (int)std::round((other_sec - finish_sec) * 1000.0f);
                        if (margin > 0 && (win_margin_ms < 0 || margin < win_margin_ms))
                            win_margin_ms = margin;
                    }
                }
            }
        }
        else if (kt == RaceManager::KT_AI)
        {
            ai_opponents++;
        }
    }

    // Minimum consecutive lap duration difference (ms) for Metronome (3+ laps)
    int min_consecutive_lap_diff_ms = -1;
    if (laps >= 3 && (int)m_lap_finish_ticks.size() >= 2)
    {
        int prev_lap_num = 0;
        int prev_tick = 0;
        int prev_dur_ms = -1;
        for (const auto& entry : m_lap_finish_ticks)
        {
            int lap_num = entry.first;
            int tick = entry.second;
            if (lap_num == prev_lap_num + 1 && tick > prev_tick)
            {
                int dur_ms = (int)std::round(stk_config->ticks2Time(tick - prev_tick) * 1000.0f);
                if (prev_dur_ms >= 0)
                {
                    int diff = std::abs(dur_ms - prev_dur_ms);
                    if (min_consecutive_lap_diff_ms < 0 || diff < min_consecutive_lap_diff_ms)
                        min_consecutive_lap_diff_ms = diff;
                }
                prev_dur_ms = dur_ms;
            }
            else
            {
                prev_dur_ms = -1;
            }
            prev_lap_num = lap_num;
            prev_tick = tick;
        }
    }

    // Max hits against a single opponent in this race (for Arch Enemy)
    int max_hits_same_kart = 0;
    for (const auto& kv : m_hits_by_kart)
    {
        if (kv.second > max_hits_same_kart)
            max_hits_same_kart = kv.second;
    }

    const bool powerups_enabled =
        !rm->isTimeTrialMode() &&
        !rm->isEggHuntMode() &&
        !rm->isSoccerMode();

    std::ostringstream json;
    json << std::fixed << std::setprecision(2);
    json << "{"
         << "\"track\":\"" << escapeJson(track_ident) << "\","
         << "\"kart\":\"" << escapeJson(kart_ident) << "\","
         << "\"reverse\":" << (reverse ? "true" : "false") << ","
         << "\"laps\":" << laps << ","
         << "\"default_laps\":" << default_laps << ","
         << "\"distance_m\":" << distance_m << ","
         << "\"race_time_ms\":" << race_time_ms << ","
         << "\"red_skids\":" << m_red_skids << ","
         << "\"nitro_used\":" << m_nitro_used << ","
         << "\"item_hits\":" << m_item_hits << ","
         << "\"max_hits_same_kart\":" << max_hits_same_kart << ","
         << "\"powerups_used\":" << m_powerups_used << ","
         << "\"bananas_hit\":" << m_bananas_hit << ","
         << "\"rescues\":" << m_rescues << ","
         << "\"human_opponents\":" << human_opponents << ","
         << "\"ai_opponents\":" << ai_opponents << ","
         << "\"rank\":" << rank << ","
         << "\"entered_final_lap_position\":" << m_entered_final_lap_position << ","
         << "\"powerups_enabled\":" << (powerups_enabled ? "true" : "false") << ","
         << "\"is_network_world\":" << (is_network ? "true" : "false");

    if (min_consecutive_lap_diff_ms >= 0)
        json << ",\"min_consecutive_lap_diff_ms\":" << min_consecutive_lap_diff_ms;
    if (win_margin_ms >= 0)
        json << ",\"win_margin_ms\":" << win_margin_ms;
    json << "}";

    std::string payload = json.str();

    EM_ASM({
        if (globalThis.stkAchievements &&
            typeof globalThis.stkAchievements.reportRace === "function")
        {
            globalThis.stkAchievements.reportRace(UTF8ToString($0));
        }
    }, payload.c_str());
#endif
}   // reportFinishedRace
