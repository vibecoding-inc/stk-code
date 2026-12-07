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

#include "online/wasm_time_trial_bridge.hpp"

#include "config/player_manager.hpp"
#include "graphics/discord_avatar_manager.hpp"
#include "guiengine/message_queue.hpp"
#include "race/race_manager.hpp"
#include "replay/replay_play.hpp"
#include "states_screens/state_manager.hpp"
#include "utils/file_utils.hpp"
#include "utils/log.hpp"
#include "utils/string_utils.hpp"
#include "utils/translation.hpp"

#ifndef SERVER_ONLY
#include "graphics/irr_driver.hpp"
#include "graphics/stk_tex_manager.hpp"
#include "guiengine/engine.hpp"
#include "io/file_manager.hpp"
#include "io/xml_node.hpp"
#include "tracks/track.hpp"
#include "tracks/track_manager.hpp"
#include <IFileSystem.h>
#include <IMesh.h>
#include <ITexture.h>
#endif

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <set>
#include <sstream>
#include <unordered_set>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

namespace
{

// Minimal JSON field extractors for our flat Worker/JS bridge payloads.
// Avoids pulling in an external JSON library or inflating supertuxkart.wasm.
bool extractJsonString(const std::string& json, const std::string& key, std::string& out)
{
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return false;
    pos = json.find(':', pos + needle.size());
    if (pos == std::string::npos) return false;
    pos++;
    while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t' || json[pos] == '\n'))
        pos++;
    if (pos >= json.size() || json[pos] != '"') return false;
    pos++;
    std::string result;
    while (pos < json.size())
    {
        char c = json[pos++];
        if (c == '\\' && pos < json.size())
        {
            char esc = json[pos++];
            if (esc == '"' || esc == '\\' || esc == '/') result.push_back(esc);
            else if (esc == 'n') result.push_back('\n');
            else if (esc == 't') result.push_back('\t');
            else result.push_back(esc);
        }
        else if (c == '"')
        {
            out = result;
            return true;
        }
        else
        {
            result.push_back(c);
        }
    }
    return false;
}

bool extractJsonInt(const std::string& json, const std::string& key, int& out)
{
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return false;
    pos = json.find(':', pos + needle.size());
    if (pos == std::string::npos) return false;
    pos++;
    while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t'))
        pos++;
    char* end = nullptr;
    long val = std::strtol(json.c_str() + pos, &end, 10);
    if (end == json.c_str() + pos) return false;
    out = (int)val;
    return true;
}

bool extractJsonBool(const std::string& json, const std::string& key, bool& out)
{
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return false;
    pos = json.find(':', pos + needle.size());
    if (pos == std::string::npos) return false;
    pos++;
    while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t'))
        pos++;
    if (json.compare(pos, 4, "true") == 0)
    {
        out = true;
        return true;
    }
    if (json.compare(pos, 5, "false") == 0)
    {
        out = false;
        return true;
    }
    return false;
}

bool extractJsonStringArray(const std::string& json, const std::string& key,
                            std::vector<std::string>& out)
{
    std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    if (pos == std::string::npos) return false;
    pos = json.find('[', pos + needle.size());
    if (pos == std::string::npos) return false;
    pos++;
    out.clear();
    while (pos < json.size())
    {
        while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t' ||
                                     json[pos] == '\n' || json[pos] == ','))
            pos++;
        if (pos >= json.size() || json[pos] == ']')
            return true;
        if (json[pos] != '"')
            return false;
        pos++;
        std::string item;
        while (pos < json.size())
        {
            char c = json[pos++];
            if (c == '\\' && pos < json.size())
            {
                item.push_back(json[pos++]);
            }
            else if (c == '"')
            {
                out.push_back(item);
                break;
            }
            else
            {
                item.push_back(c);
            }
        }
    }
    return false;
}

std::string escapeJsonString(const std::string& s)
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
WasmTimeTrialBridge::WasmTimeTrialBridge()
    : m_challenge_mode(false),
      m_difficulty(2),
      m_laps(3),
      m_reverse(false),
      m_is_daily(false),
      m_daily_number(0),
      m_kart_rule_type("any"),
      m_next_req_id(1),
      m_pending_refresh_req_id(0),
      m_pending_submit_req_id(0),
      m_refresh_in_flight(false),
      m_start_in_watch_mode(false),
      m_is_expired(false),
      m_has_selected_kart(false),
      m_has_submitted_run(false),
      m_pending_refresh_action(REFRESH_NONE),
      m_preload_initialized(false),
      m_preload_done(false),
      m_preload_texture_idx(0),
      m_preload_mesh_idx(0),
      m_preload_total_ms(0.0)
{
}   // WasmTimeTrialBridge

// ----------------------------------------------------------------------------
bool WasmTimeTrialBridge::hasKartRestriction() const
{
    if (!m_challenge_mode || !m_is_daily)
        return false;
    return (m_kart_rule_type == "class" || m_kart_rule_type == "kart") &&
           !m_kart_rule_value.empty();
}   // hasKartRestriction

// ----------------------------------------------------------------------------
bool WasmTimeTrialBridge::isKartAllowed(const std::string& kart_ident,
                                        const std::string& kart_type) const
{
    if (!hasKartRestriction())
        return true;
    if (m_kart_rule_type == "class")
        return kart_type == m_kart_rule_value;
    if (m_kart_rule_type == "kart")
        return kart_ident == m_kart_rule_value;
    return true;
}   // isKartAllowed

// ----------------------------------------------------------------------------
WasmTimeTrialBridge* WasmTimeTrialBridge::get()
{
    static WasmTimeTrialBridge instance;
    return &instance;
}   // get

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::parsePreparedJson(const std::string& json)
{
    if (json.empty()) return;

    std::string cid, track;
    if (!extractJsonString(json, "challenge_id", cid) || cid.empty())
        return;
    if (!extractJsonString(json, "track", track) || track.empty())
        return;

    int diff = 2;
    int laps = 3;
    bool rev = false;
    bool is_daily = false;
    int daily_number = 0;
    bool watch_best = false;
    bool is_expired = false;
    std::string day_key;
    std::string kart_rule_type = "any";
    std::string kart_rule_value;
    std::string kart_rule_label;
    extractJsonInt(json, "difficulty", diff);
    extractJsonInt(json, "laps", laps);
    extractJsonBool(json, "reverse", rev);
    extractJsonBool(json, "is_daily", is_daily);
    extractJsonInt(json, "daily_number", daily_number);
    extractJsonBool(json, "watch_best", watch_best);
    extractJsonBool(json, "is_expired", is_expired);
    extractJsonString(json, "day_key", day_key);
    extractJsonString(json, "kart_rule_type", kart_rule_type);
    extractJsonString(json, "kart_rule_value", kart_rule_value);
    extractJsonString(json, "kart_rule_label", kart_rule_label);

    std::vector<std::string> ghosts;
    std::vector<std::string> ghost_user_ids;
    std::vector<std::string> ghost_names;
    std::vector<std::string> ghost_avatars;
    std::vector<std::string> ghost_is_self;
    extractJsonString(json, "self_user_id", m_self_user_id);
    extractJsonString(json, "self_name", m_self_name);
    extractJsonString(json, "self_avatar", m_self_avatar);
    extractJsonStringArray(json, "ghost_files", ghosts);
    extractJsonStringArray(json, "ghost_user_ids", ghost_user_ids);
    extractJsonStringArray(json, "ghost_names", ghost_names);
    extractJsonStringArray(json, "ghost_avatars", ghost_avatars);
    extractJsonStringArray(json, "ghost_is_self", ghost_is_self);

    m_challenge_id = cid;
    m_track = track;
    m_difficulty = std::max(0, std::min(3, diff));
    m_laps = std::max(1, std::min(20, laps));
    m_reverse = rev;
    m_is_daily = is_daily;
    m_daily_number = daily_number;
    m_start_in_watch_mode = watch_best;
    m_is_expired = is_expired;
    m_day_key = std::move(day_key);
    m_kart_rule_type = kart_rule_type.empty() ? "any" : std::move(kart_rule_type);
    m_kart_rule_value = std::move(kart_rule_value);
    m_kart_rule_label = std::move(kart_rule_label);
    m_ghost_files = std::move(ghosts);
    m_ghost_user_ids = std::move(ghost_user_ids);
    m_ghost_names = std::move(ghost_names);
    m_ghost_avatars = std::move(ghost_avatars);
    m_ghost_is_self = std::move(ghost_is_self);
    m_challenge_mode = true;

    Log::info("WasmTimeTrialBridge",
              "Loaded %s challenge '%s' (track=%s, laps=%d, diff=%d, reverse=%d, kart_rule=%s:%s, ghosts=%u).",
              m_is_daily ? "Daily Time Trial" : "Time Trial",
              m_challenge_id.c_str(), m_track.c_str(), m_laps, m_difficulty,
              (int)m_reverse, m_kart_rule_type.c_str(),
              m_kart_rule_value.c_str(), (unsigned)m_ghost_files.size());
}   // parsePreparedJson

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::initFromJS()
{
#ifdef __EMSCRIPTEN__
    char* raw = (char*)EM_ASM_PTR({
        if (!globalThis.stkTimeTrials ||
            typeof globalThis.stkTimeTrials.getPreparedChallengeJson !== "function")
            return 0;
        var s = globalThis.stkTimeTrials.getPreparedChallengeJson();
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
        parsePreparedJson(json);
    }
#endif
}   // initFromJS

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::startChallengeRace()
{
#ifndef SERVER_ONLY
    if (!m_challenge_mode) return;

    if (!ReplayPlay::get())
        ReplayPlay::create();

    ReplayPlay* rp = ReplayPlay::get();
    rp->clearReplayFileList();
    DiscordAvatarManager::get()->clearReplayMappings();

    if (!m_self_user_id.empty())
    {
        DiscordAvatarManager::get()->registerUser(
            m_self_user_id, m_self_name, m_self_avatar);
    }

    std::vector<unsigned int> active_indices;
    unsigned int failed_count = 0;
    for (size_t i = 0; i < m_ghost_files.size(); i++)
    {
        const std::string& path = m_ghost_files[i];
        if (rp->addReplayFile(path, /*custom_replay*/ true))
        {
            active_indices.push_back(rp->getNumReplayFile() - 1);
            std::string uid = i < m_ghost_user_ids.size() ? m_ghost_user_ids[i] : "";
            std::string name = i < m_ghost_names.size() ? m_ghost_names[i] : "";
            std::string avatar = i < m_ghost_avatars.size() ? m_ghost_avatars[i] : "";
            bool is_self = i < m_ghost_is_self.size() && m_ghost_is_self[i] == "1";
            if (!uid.empty())
            {
                DiscordAvatarManager::get()->registerUser(uid, name, avatar);
                std::string controller_name = "<@" + uid + ">";
                if (is_self)
                {
                    // I18N: Label appended to the player's own Personal Best ghost kart (%s is player name)
                    controller_name = StringUtils::wideToUtf8(
                        _("%s (PB)", StringUtils::utf8ToWide(controller_name)));
                }
                DiscordAvatarManager::get()->registerReplayControllerName(
                    path, controller_name);
            }
            else if (!name.empty())
            {
                std::string controller_name = is_self
                    ? StringUtils::wideToUtf8(
                        _("%s (PB)", StringUtils::utf8ToWide(name)))
                    : name;
                DiscordAvatarManager::get()->registerReplayControllerName(
                    path, controller_name);
            }
        }
        else
        {
            failed_count++;
            Log::warn("WasmTimeTrialBridge",
                      "Failed to load ghost replay file '%s'.", path.c_str());
        }
    }
    if (failed_count > 0)
    {
        Log::warn("WasmTimeTrialBridge",
                  "Ghost load summary: %u loaded, %u failed.",
                  (unsigned)active_indices.size(), failed_count);
    }
    rp->setActiveReplayFiles(active_indices);

    m_has_selected_kart = true;

    RaceManager::get()->setMajorMode(RaceManager::MAJOR_MODE_SINGLE);
    RaceManager::get()->setMinorMode(RaceManager::MINOR_MODE_TIME_TRIAL);
    RaceManager::get()->setDifficulty((RaceManager::Difficulty)m_difficulty);
    RaceManager::get()->setReverseTrack(m_reverse);
    RaceManager::get()->setRecordRace(true);
    RaceManager::get()->setWatchingReplay(false);
    RaceManager::get()->setRaceGhostKarts(!active_indices.empty());
    RaceManager::get()->setNumKarts(RaceManager::get()->getNumLocalPlayers());

    if (PlayerManager::getCurrentPlayer())
        PlayerManager::getCurrentPlayer()->setCurrentChallenge("");

    RaceManager::get()->startSingleRace(m_track, m_laps, false);

    if (!active_indices.empty())
    {
        // I18N: Notification shown at the start of a Time Trial race with ghost karts
        MessageQueue::add(MessageQueue::MT_GENERIC,
                          _P("Racing against %d ghost",
                             "Racing against %d ghosts",
                             (int)active_indices.size()));
    }
#endif
}   // startChallengeRace

// ----------------------------------------------------------------------------
bool WasmTimeTrialBridge::startWatchBestReplay()
{
#ifndef SERVER_ONLY
    if (!m_challenge_mode || m_ghost_files.empty())
        return false;

    if (!ReplayPlay::get())
        ReplayPlay::create();

    ReplayPlay* rp = ReplayPlay::get();
    rp->clearReplayFileList();
    DiscordAvatarManager::get()->clearReplayMappings();

    if (!m_self_user_id.empty())
    {
        DiscordAvatarManager::get()->registerUser(
            m_self_user_id, m_self_name, m_self_avatar);
    }

    std::vector<unsigned int> active_indices;
    std::string best_display_name;
    for (size_t i = 0; i < m_ghost_files.size(); i++)
    {
        const std::string& path = m_ghost_files[i];
        if (!rp->addReplayFile(path, /*custom_replay*/ true))
        {
            Log::warn("WasmTimeTrialBridge",
                      "Failed to load best replay file '%s'.", path.c_str());
            continue;
        }
        active_indices.push_back(rp->getNumReplayFile() - 1);
        std::string uid = i < m_ghost_user_ids.size() ? m_ghost_user_ids[i] : "";
        std::string name = i < m_ghost_names.size() ? m_ghost_names[i] : "";
        std::string avatar = i < m_ghost_avatars.size() ? m_ghost_avatars[i] : "";
        best_display_name = name;
        if (!uid.empty())
        {
            DiscordAvatarManager::get()->registerUser(uid, name, avatar);
            DiscordAvatarManager::get()->registerReplayControllerName(
                path, "<@" + uid + ">");
        }
        else if (!name.empty())
        {
            DiscordAvatarManager::get()->registerReplayControllerName(path, name);
        }
        break;
    }

    if (active_indices.empty())
        return false;

    rp->setActiveReplayFiles(active_indices);
    if (rp->getNumGhostKart() == 0)
        return false;

    RaceManager::get()->setMajorMode(RaceManager::MAJOR_MODE_SINGLE);
    RaceManager::get()->setMinorMode(RaceManager::MINOR_MODE_TIME_TRIAL);
    RaceManager::get()->setDifficulty((RaceManager::Difficulty)m_difficulty);
    RaceManager::get()->setReverseTrack(m_reverse);
    RaceManager::get()->setRecordRace(false);
    RaceManager::get()->setWatchingReplay(true);
    RaceManager::get()->setRaceGhostKarts(true);

    if (PlayerManager::getCurrentPlayer())
        PlayerManager::getCurrentPlayer()->setCurrentChallenge("");

    RaceManager::get()->startWatchingReplay(m_track, m_laps);

    if (!best_display_name.empty())
    {
        MessageQueue::add(MessageQueue::MT_GENERIC,
                          _("Watching best run: %s",
                            StringUtils::utf8ToWide(best_display_name)));
    }
    else
    {
        MessageQueue::add(MessageQueue::MT_GENERIC, _("Watching best run"));
    }
    return true;
#else
    return false;
#endif
}   // startWatchBestReplay

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::submitCompletedRun(const std::string& replay_full_path,
                                             const std::string& kart_ident,
                                             float kart_color,
                                             float finish_time_sec,
                                             int replay_version)
{
#ifdef __EMSCRIPTEN__
    if (!m_challenge_mode || m_challenge_id.empty()) return;
    m_has_submitted_run = true;

    FILE* fd = FileUtils::fopenU8Path(replay_full_path, "rb");
    if (!fd)
    {
        Log::warn("WasmTimeTrialBridge", "Could not open replay '%s' for upload.",
                  replay_full_path.c_str());
        return;
    }

    std::fseek(fd, 0, SEEK_END);
    long fsize = std::ftell(fd);
    std::fseek(fd, 0, SEEK_SET);
    if (fsize <= 0 || fsize > 4 * 1024 * 1024)
    {
        std::fclose(fd);
        Log::warn("WasmTimeTrialBridge", "Replay '%s' size (%ld) out of bounds.",
                  replay_full_path.c_str(), fsize);
        return;
    }

    std::vector<uint8_t> bytes((size_t)fsize);
    size_t nread = std::fread(bytes.data(), 1, bytes.size(), fd);
    std::fclose(fd);
    if (nread == 0) return;

    int time_ms = (int)std::llround((double)finish_time_sec * 1000.0);
    if (time_ms <= 0) return;

    std::ostringstream meta;
    meta << "{"
         << "\"challenge_id\":\"" << escapeJsonString(m_challenge_id) << "\","
         << "\"kart\":\"" << escapeJsonString(kart_ident) << "\","
         << "\"kart_color\":" << kart_color << ","
         << "\"time_ms\":" << time_ms << ","
         << "\"replay_version\":" << replay_version
         << "}";
    std::string meta_str = meta.str();

    uint32_t req_id = m_next_req_id++;
    m_pending_submit_req_id = req_id;

    EM_ASM({
        if (globalThis.stkTimeTrials &&
            typeof globalThis.stkTimeTrials.requestSubmitRun === "function")
        {
            var meta = UTF8ToString($1);
            globalThis.stkTimeTrials.requestSubmitRun($0, meta, $2, $3);
        }
    }, req_id, meta_str.c_str(), bytes.data(), (int)nread);
#else
    (void)replay_full_path;
    (void)kart_ident;
    (void)kart_color;
    (void)finish_time_sec;
    (void)replay_version;
#endif
}   // submitCompletedRun

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::requestGhostRefresh(PendingRefreshAction action)
{
#ifndef SERVER_ONLY
    if (!m_challenge_mode) return;
    if (m_refresh_in_flight) return;

    m_pending_refresh_action = action;

#ifdef __EMSCRIPTEN__
    m_refresh_in_flight = true;
    uint32_t req_id = m_next_req_id++;
    m_pending_refresh_req_id = req_id;

    MessageQueue::add(MessageQueue::MT_GENERIC,
                      action == REFRESH_WATCH_BEST
                          ? _("Loading best replay...")
                          : _("Loading latest ghosts..."));

    EM_ASM({
        if (globalThis.stkTimeTrials &&
            typeof globalThis.stkTimeTrials.requestRefreshGhosts === "function")
        {
            var cid = UTF8ToString($1);
            globalThis.stkTimeTrials.requestRefreshGhosts($0, cid);
        }
        else if (typeof _stk_tt_on_ghosts_ready === "function")
        {
            _stk_tt_on_ghosts_ready($0, 0, 0);
        }
    }, req_id, m_challenge_id.c_str());
#else
    if (action == REFRESH_WATCH_BEST)
    {
        if (m_ghost_files.empty())
        {
            MessageQueue::add(MessageQueue::MT_ERROR, _("No replay available yet."));
            return;
        }
        StateManager::get()->popMenu();
        RaceManager::get()->exitRace();
        startWatchBestReplay();
    }
    else
    {
        StateManager::get()->popMenu();
        RaceManager::get()->exitRace();
        startChallengeRace();
    }
#endif
#else
    (void)action;
#endif
}   // requestGhostRefresh

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::refreshGhostsAndRestart()
{
    requestGhostRefresh(REFRESH_START_RACE);
}   // refreshGhostsAndRestart

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::refreshGhostsAndWatchBest()
{
    requestGhostRefresh(REFRESH_WATCH_BEST);
}   // refreshGhostsAndWatchBest

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::onGhostsReady(uint32_t req_id, int http_status,
                                        const std::string& json)
{
#ifndef SERVER_ONLY
    if (req_id != m_pending_refresh_req_id) return;
    m_refresh_in_flight = false;
    PendingRefreshAction action = m_pending_refresh_action;
    m_pending_refresh_action = REFRESH_NONE;

    if (http_status == 200 && !json.empty())
    {
        extractJsonString(json, "self_user_id", m_self_user_id);
        extractJsonString(json, "self_name", m_self_name);
        extractJsonString(json, "self_avatar", m_self_avatar);
        bool is_expired = m_is_expired;
        if (extractJsonBool(json, "is_expired", is_expired))
            m_is_expired = is_expired;
        std::vector<std::string> ghosts;
        if (extractJsonStringArray(json, "ghost_files", ghosts))
        {
            m_ghost_files = std::move(ghosts);
            m_ghost_user_ids.clear();
            m_ghost_names.clear();
            m_ghost_avatars.clear();
            m_ghost_is_self.clear();
            extractJsonStringArray(json, "ghost_user_ids", m_ghost_user_ids);
            extractJsonStringArray(json, "ghost_names", m_ghost_names);
            extractJsonStringArray(json, "ghost_avatars", m_ghost_avatars);
            extractJsonStringArray(json, "ghost_is_self", m_ghost_is_self);
        }
    }

    if (action == REFRESH_WATCH_BEST)
    {
        if (m_ghost_files.empty())
        {
            MessageQueue::add(MessageQueue::MT_ERROR, _("No replay available yet."));
            return;
        }
        StateManager::get()->popMenu();
        RaceManager::get()->exitRace();
        if (!startWatchBestReplay())
        {
            MessageQueue::add(MessageQueue::MT_ERROR, _("Could not load best replay."));
        }
        return;
    }

    StateManager::get()->popMenu();
    RaceManager::get()->exitRace();
    startChallengeRace();
#else
    (void)req_id;
    (void)http_status;
    (void)json;
#endif
}   // onGhostsReady

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::onSubmitResult(uint32_t req_id, int http_status,
                                         const std::string& json)
{
#ifndef SERVER_ONLY
    if (req_id != m_pending_submit_req_id) return;

    if (http_status == 410)
    {
        // I18N: Notification shown when submitting a Daily Time Trial run after midnight cutoff
        MessageQueue::add(MessageQueue::MT_ERROR,
                          _("Today's Daily Time Trial has ended!"));
        return;
    }

    if (http_status != 200 || json.empty())
    {
        MessageQueue::add(MessageQueue::MT_ERROR,
                          _("Could not upload Time Trial result."));
        return;
    }

    bool is_new_pb = false;
    bool is_new_first = false;
    int rank = 0;
    int total = 0;
    extractJsonBool(json, "is_new_pb", is_new_pb);
    extractJsonBool(json, "is_new_first", is_new_first);
    extractJsonInt(json, "rank", rank);
    extractJsonInt(json, "total_players", total);

    if (is_new_first)
    {
        MessageQueue::add(MessageQueue::MT_ACHIEVEMENT,
                          _("New 1st Place! (#1 of %d)", total));
    }
    else if (is_new_pb && rank > 0)
    {
        MessageQueue::add(MessageQueue::MT_ACHIEVEMENT,
                          _("New Personal Best! (#%d of %d)", rank, total));
    }
    else if (rank > 0)
    {
        MessageQueue::add(MessageQueue::MT_GENERIC,
                          _("Time Trial rank: #%d of %d", rank, total));
    }
#else
    (void)req_id;
    (void)http_status;
    (void)json;
#endif
}   // onSubmitResult

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::beginTrackPreload()
{
#ifndef SERVER_ONLY
    if (!m_challenge_mode || m_preload_initialized || m_track.empty() ||
        GUIEngine::isNoGraphics())
        return;

    m_preload_initialized = true;

    Track* track = track_manager ? track_manager->getTrack(m_track) : NULL;
    if (!track)
    {
        m_preload_done = true;
        return;
    }

    // Keep track materials/assets cached across restarts, Watch Best, and kart changes.
    track->preloadSharedMaterials();

    m_preload_track_root = track->getRoot();
    m_preload_track_ident = track->getIdent();

    std::unordered_set<std::string> seen_textures;
    std::unordered_set<std::string> seen_meshes;
    std::unordered_set<std::string> seen_libs;

    auto hasExtension = [](const std::string& path, const char* ext) -> bool
    {
        std::string lc = StringUtils::toLowerCase(path);
        size_t ext_len = std::strlen(ext);
        return lc.size() >= ext_len &&
               lc.compare(lc.size() - ext_len, ext_len, ext) == 0;
    };

    auto enqueueTextureAbs = [&](const std::string& raw_path)
    {
        if (raw_path.empty()) return;
        std::string abs_path = file_manager->getFileSystem()
            ->getAbsolutePath(raw_path.c_str()).c_str();
        if (abs_path.empty() || seen_textures.count(abs_path))
            return;
        seen_textures.insert(abs_path);
        m_preload_texture_queue.push_back(abs_path);
    };

    auto enqueueTexturesInDir = [&](const std::string& dir)
    {
        if (dir.empty()) return;
        std::set<std::string> files;
        file_manager->listFiles(files, dir, false);
        std::string prefix = dir;
        if (!prefix.empty() && prefix.back() != '/')
            prefix.push_back('/');
        for (const std::string& fname : files)
        {
            std::string lc = StringUtils::toLowerCase(fname);
            if (lc == "screenshot.jpg" || lc == "screenshot.png" ||
                lc == "screenshot.jpeg")
                continue;
            if (hasExtension(lc, ".jpg") || hasExtension(lc, ".jpeg") ||
                hasExtension(lc, ".png"))
            {
                enqueueTextureAbs(prefix + fname);
            }
        }
    };

    auto enqueueMesh = [&](const std::string& mesh_key)
    {
        if (mesh_key.empty() || !hasExtension(mesh_key, ".spm"))
            return;
        if (seen_meshes.count(mesh_key))
            return;
        seen_meshes.insert(mesh_key);
        m_preload_mesh_queue.push_back(mesh_key);
    };

    // 1) All textures in the track directory itself.
    enqueueTexturesInDir(m_preload_track_root);

    // 2) Inspect scene.xml to discover skybox textures, referenced library
    //    directories, and .spm models using the exact MeshCache keys STK uses.
    std::string scene_path = m_preload_track_root + "scene.xml";
    XMLNode* root = file_manager->createXMLTree(scene_path);
    if (root && root->getName() == "scene")
    {
        std::string unique_id = StringUtils::insertValues(
            "tracks/%s", m_preload_track_ident.c_str());
        file_manager->pushTextureSearchPath(m_preload_track_root, unique_id);

        for (unsigned int i = 0; i < root->getNumNodes(); i++)
        {
            const XMLNode* node = root->getNode(i);
            const std::string& name = node->getName();
            if (name == "track")
            {
                std::string model;
                if (node->get("model", &model) && !model.empty())
                    enqueueMesh(m_preload_track_root + model);

                for (unsigned int j = 0; j < node->getNumNodes(); j++)
                {
                    const XMLNode* child = node->getNode(j);
                    if (child->getName() != "static-object")
                        continue;
                    bool lod_instance = false;
                    child->get("lod_instance", &lod_instance);
                    if (lod_instance)
                        continue;
                    std::string child_model;
                    if (child->get("model", &child_model) && !child_model.empty())
                        enqueueMesh(m_preload_track_root + child_model);
                }
            }
            else if (name == "lod")
            {
                for (unsigned int j = 0; j < node->getNumNodes(); j++)
                {
                    const XMLNode* grp = node->getNode(j);
                    for (unsigned int k = 0; k < grp->getNumNodes(); k++)
                    {
                        const XMLNode* lod_obj = grp->getNode(k);
                        std::string lod_model;
                        if (lod_obj->get("model", &lod_model) && !lod_model.empty())
                            enqueueMesh(lod_model);
                    }
                }
            }
            else if (name == "object")
            {
                std::string obj_model;
                if (node->get("model", &obj_model) && !obj_model.empty())
                    enqueueMesh(obj_model);
            }
            else if (name == "sky-box")
            {
                std::string tex_list;
                if (node->get("texture", &tex_list) && !tex_list.empty())
                {
                    std::vector<std::string> tokens =
                        StringUtils::split(tex_list, ' ');
                    for (const std::string& tok : tokens)
                    {
                        if (tok.empty()) continue;
                        std::string rel = file_manager->searchTexture(tok);
                        if (!rel.empty())
                            enqueueTextureAbs(rel);
                    }
                }
            }
            else if (name == "library")
            {
                std::string lib_name;
                if (node->get("name", &lib_name) && !lib_name.empty() &&
                    !seen_libs.count(lib_name))
                {
                    seen_libs.insert(lib_name);
                    std::string local_dir =
                        m_preload_track_root + "library/" + lib_name;
                    if (file_manager->fileExists(local_dir + "/node.xml"))
                    {
                        enqueueTexturesInDir(local_dir);
                    }
                    else
                    {
                        std::string global_dir =
                            file_manager->getAsset(FileManager::LIBRARY, lib_name);
                        if (!global_dir.empty() &&
                            file_manager->fileExists(global_dir + "/node.xml"))
                        {
                            enqueueTexturesInDir(global_dir);
                        }
                    }
                }
            }
        }

        file_manager->popTextureSearchPath();
    }
    delete root;

    if (m_preload_texture_queue.empty() && m_preload_mesh_queue.empty())
    {
        m_preload_done = true;
    }
    else
    {
        Log::info("WasmTimeTrialBridge",
                  "Prepared preload queue for '%s' (%u textures, %u spm meshes).",
                  m_preload_track_ident.c_str(),
                  (unsigned)m_preload_texture_queue.size(),
                  (unsigned)m_preload_mesh_queue.size());
    }
#endif
}   // beginTrackPreload

// ----------------------------------------------------------------------------
void WasmTimeTrialBridge::stepTrackPreload(double budget_ms)
{
#ifndef SERVER_ONLY
    if (!m_challenge_mode || !m_preload_initialized || m_preload_done ||
        GUIEngine::isNoGraphics())
        return;

    const auto start = std::chrono::steady_clock::now();
    auto elapsedMs = [&]() -> double
    {
        return std::chrono::duration<double, std::milli>(
            std::chrono::steady_clock::now() - start).count();
    };

    // Phase 1: Decode and upload textures incrementally so mesh loads hit cache.
    while (m_preload_texture_idx < m_preload_texture_queue.size())
    {
        const std::string& tex_path =
            m_preload_texture_queue[m_preload_texture_idx++];
        irr::video::ITexture* tex =
            STKTexManager::getInstance()->getTexture(tex_path);
        if (tex)
        {
            tex->grab();
            m_preloaded_textures.push_back(tex);
        }
        if (elapsedMs() >= budget_ms)
            break;
    }

    // Phase 2: Parse .spm meshes into Irrlicht's MeshCache once textures are warm.
    if (m_preload_texture_idx >= m_preload_texture_queue.size() &&
        m_preload_mesh_idx < m_preload_mesh_queue.size() &&
        elapsedMs() < budget_ms)
    {
        std::string unique_id = StringUtils::insertValues(
            "tracks/%s", m_preload_track_ident.c_str());
        file_manager->pushTextureSearchPath(m_preload_track_root, unique_id);
        file_manager->pushModelSearchPath(m_preload_track_root);

        while (m_preload_mesh_idx < m_preload_mesh_queue.size())
        {
            const std::string& mesh_key =
                m_preload_mesh_queue[m_preload_mesh_idx++];
            irr::scene::IMesh* mesh = irr_driver->getMesh(mesh_key);
            if (mesh)
            {
                mesh->grab();
                irr_driver->grabAllTextures(mesh);
                m_preloaded_meshes.push_back(mesh);
            }
            if (elapsedMs() >= budget_ms)
                break;
        }

        file_manager->popModelSearchPath();
        file_manager->popTextureSearchPath();
    }

    m_preload_total_ms += elapsedMs();

    if (m_preload_texture_idx >= m_preload_texture_queue.size() &&
        m_preload_mesh_idx >= m_preload_mesh_queue.size())
    {
        m_preload_done = true;
        Log::info("WasmTimeTrialBridge",
                  "Finished preloading '%s' (%u textures, %u meshes in %.1f ms).",
                  m_preload_track_ident.c_str(),
                  (unsigned)m_preloaded_textures.size(),
                  (unsigned)m_preloaded_meshes.size(),
                  m_preload_total_ms);
    }
#else
    (void)budget_ms;
#endif
}   // stepTrackPreload

// ----------------------------------------------------------------------------
#ifdef __EMSCRIPTEN__
extern "C"
{

EMSCRIPTEN_KEEPALIVE void* stk_tt_alloc(size_t size)
{
    return std::malloc(size);
}

EMSCRIPTEN_KEEPALIVE void stk_tt_free(void* ptr)
{
    std::free(ptr);
}

EMSCRIPTEN_KEEPALIVE void stk_tt_on_ghosts_ready(uint32_t req_id, int http_status,
                                                 const char* json_utf8)
{
    WasmTimeTrialBridge::get()->onGhostsReady(
        req_id, http_status, json_utf8 ? std::string(json_utf8) : std::string());
}

EMSCRIPTEN_KEEPALIVE void stk_tt_on_submit_result(uint32_t req_id, int http_status,
                                                  const char* json_utf8)
{
    WasmTimeTrialBridge::get()->onSubmitResult(
        req_id, http_status, json_utf8 ? std::string(json_utf8) : std::string());
}

}   // extern "C"
#endif
