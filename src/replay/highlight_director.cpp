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

#include "replay/highlight_director.hpp"

#include "graphics/camera/camera.hpp"
#include "graphics/camera/camera_end.hpp"
#include "graphics/discord_avatar_manager.hpp"
#include "items/projectile_manager.hpp"
#include "karts/controller/ghost_controller.hpp"
#include "karts/ghost_kart.hpp"
#include "karts/kart.hpp"
#include "karts/kart_properties.hpp"
#include "modes/world.hpp"
#include "physics/triangle_mesh.hpp"
#include "race/race_manager.hpp"
#include "replay/replay_play.hpp"
#include "replay/replay_recorder.hpp"
#include "tracks/track.hpp"
#include "tracks/track_object_manager.hpp"
#include "utils/log.hpp"
#include "utils/string_utils.hpp"
#include "utils/translation.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <string>

namespace
{
    const float BIN_DT                = 0.2f;
    const float CLIP_DURATION         = 5.0f;
    const float PEAK_OFFSET_FRACTION  = 0.60f; // 3.0s build-up, 2.0s payoff
    const float FADE_HALF_DURATION    = 0.16f; // ~0.32s total fade through black
    const float MIN_RUN_DURATION      = 8.0f;
    const float START_CLUMP_IGNORE_S  = 4.5f;
    const unsigned int MAX_CLIPS      = 4;

    float clampf(float v, float lo, float hi)
    {
        return v < lo ? lo : (v > hi ? hi : v);
    }

    float yawFromTransform(const btTransform& t)
    {
        btVector3 fwd = t.getBasis().getColumn(2);
        return std::atan2(fwd.x(), fwd.z());
    }

    float angleDiffAbs(float a, float b)
    {
        float d = std::fabs(a - b);
        const float pi = 3.14159265f;
        if (d > pi)
            d = 2.0f * pi - d;
        return d;
    }

    bool isTracksidePreferredEvent(HighlightDirector::EventType evt)
    {
        return evt == HighlightDirector::EVT_BIG_AIR
            || evt == HighlightDirector::EVT_OVERTAKE
            || evt == HighlightDirector::EVT_CLOSE_DUEL
            || evt == HighlightDirector::EVT_FINISH_LINE
            || evt == HighlightDirector::EVT_PHOTO_FINISH;
    }

    float behindAffinityForEvent(HighlightDirector::EventType evt)
    {
        switch (evt)
        {
            case HighlightDirector::EVT_POWER_DRIFT:  return 0.65f;
            case HighlightDirector::EVT_BOOST_CHAIN:  return 0.58f;
            case HighlightDirector::EVT_TOP_SPEED:    return 0.45f;
            case HighlightDirector::EVT_TIME_GAIN:    return 0.38f;
            case HighlightDirector::EVT_CLOSE_DUEL:   return 0.18f;
            case HighlightDirector::EVT_OVERTAKE:     return 0.15f;
            case HighlightDirector::EVT_FINISH_LINE:  return 0.10f;
            case HighlightDirector::EVT_PHOTO_FINISH: return 0.08f;
            case HighlightDirector::EVT_BIG_AIR:      return 0.05f;
            default:                                  return 0.25f;
        }
    }
#ifndef SERVER_ONLY
    const char* eventTypeName(HighlightDirector::EventType evt)
    {
        switch (evt)
        {
            case HighlightDirector::EVT_BIG_AIR:      return "BigAir";
            case HighlightDirector::EVT_BOOST_CHAIN:  return "BoostChain";
            case HighlightDirector::EVT_POWER_DRIFT:  return "PowerDrift";
            case HighlightDirector::EVT_OVERTAKE:     return "Overtake";
            case HighlightDirector::EVT_CLOSE_DUEL:   return "CloseDuel";
            case HighlightDirector::EVT_TIME_GAIN:    return "TimeGain";
            case HighlightDirector::EVT_PHOTO_FINISH: return "PhotoFinish";
            case HighlightDirector::EVT_FINISH_LINE:  return "FinishLine";
            case HighlightDirector::EVT_TOP_SPEED:
            default:                                  return "TopSpeed";
        }
    }
#endif
}   // namespace

// ----------------------------------------------------------------------------
HighlightDirector* HighlightDirector::get()
{
    static HighlightDirector instance;
    return &instance;
}   // get

// ----------------------------------------------------------------------------
HighlightDirector::HighlightDirector()
{
    m_active            = false;
    m_attempted_start   = false;
    m_subject_is_ghost  = false;
    m_subject_kart_id   = -1;
    m_playback_engaged  = false;
    m_camera_just_cut   = false;
    m_current_clip_idx  = 0;
    m_highlight_time    = 0.0f;
    m_fade_phase        = FADE_NONE;
    m_fade_timer        = 0.0f;
    m_fade_alpha        = 0.0f;
    m_clip_elapsed      = 0.0f;
}   // HighlightDirector

// ----------------------------------------------------------------------------
void HighlightDirector::reset()
{
    World* world = World::getWorld();
    if (world && m_active)
    {
        const unsigned int num_karts = world->getNumKarts();
        for (unsigned int i = 0; i < num_karts; i++)
        {
            AbstractKart* k = world->getKart(i);
            if (!k) continue;
            if (k->isGhostKart())
            {
                GhostController* gc =
                    dynamic_cast<GhostController*>(k->getController());
                if (gc)
                    gc->clearReplayTimeOverride();
            }
            else if (Kart* pk = dynamic_cast<Kart*>(k))
            {
                pk->setHighlightReplayMode(false);
            }
        }
    }

    m_active            = false;
    m_attempted_start   = false;
    m_subject_is_ghost  = false;
    m_subject_kart_id   = -1;
    m_playback_engaged  = false;
    m_camera_just_cut   = false;
    m_clips.clear();
    m_current_clip_idx  = 0;
    m_highlight_time    = 0.0f;
    m_fade_phase        = FADE_NONE;
    m_fade_timer        = 0.0f;
    m_fade_alpha        = 0.0f;
    m_clip_elapsed      = 0.0f;
    m_world_player.reset();
}   // reset

// ----------------------------------------------------------------------------
int HighlightDirector::findSubjectKartIndex() const
{
    World* world = World::getWorld();
    if (!world)
        return -1;

    const unsigned int num_karts = world->getNumKarts();
    if (RaceManager::get()->isWatchingReplay())
    {
        for (unsigned int i = 0; i < num_karts; i++)
        {
            AbstractKart* k = world->getKart(i);
            if (k && k->isGhostKart())
                return (int)i;
        }
        return -1;
    }

    // World::init() pushes ghost karts before player karts in m_karts, so the
    // driven player kart is at index num_ghost_karts (not 0) whenever rivals
    // are present. Prefer the local player controller, falling back to the
    // first non-ghost kart.
    int first_non_ghost = -1;
    for (unsigned int i = 0; i < num_karts; i++)
    {
        AbstractKart* k = world->getKart(i);
        if (!k || k->isGhostKart())
            continue;
        if (k->getController() && k->getController()->isPlayerController())
            return (int)i;
        if (first_non_ghost < 0)
            first_non_ghost = (int)i;
    }
    return first_non_ghost;
}   // findSubjectKartIndex

// ----------------------------------------------------------------------------
bool HighlightDirector::buildSubjectTimeline(TimelineView& out) const
{
    World* world = World::getWorld();
    if (!world || world->getNumKarts() == 0)
        return false;

    const int subj_idx = (m_subject_kart_id >= 0) ? m_subject_kart_id
                                                  : findSubjectKartIndex();
    if (subj_idx < 0 || (unsigned int)subj_idx >= world->getNumKarts())
        return false;

    if (RaceManager::get()->isWatchingReplay())
    {
        GhostKart* gk = dynamic_cast<GhostKart*>(world->getKart((unsigned int)subj_idx));
        if (!gk) return false;
        GhostController* gc = dynamic_cast<GhostController*>(gk->getController());
        if (!gc) return false;

        unsigned int n = (unsigned int)std::min(
            std::min(gk->getAllTransforms().size(), gc->getAllTimes().size()),
            std::min(gk->getAllPhysicInfo().size(), gk->getAllReplayEvents().size()));
        if (n < 4) return false;

        out.m_recorder_transforms = NULL;
        out.m_ghost_transforms    = &gk->getAllTransforms();
        out.m_ghost_times         = &gc->getAllTimes();
        out.m_physic_info         = &gk->getAllPhysicInfo();
        out.m_replay_events       = &gk->getAllReplayEvents();
        out.m_count               = n;
        return true;
    }

    ReplayRecorder* rec = ReplayRecorder::get();
    if (!rec || !rec->isCompleteReplay() || rec->isIncorrectReplay())
        return false;
    if ((unsigned int)subj_idx >= rec->getNumRecordedKarts())
        return false;

    const unsigned int kidx = (unsigned int)subj_idx;
    unsigned int n = std::min(rec->getTransformCount(kidx),
                              (unsigned int)rec->getTransformEvents(kidx).size());
    if (n < 4)
        return false;

    out.m_recorder_transforms = &rec->getTransformEvents(kidx);
    out.m_ghost_transforms    = NULL;
    out.m_ghost_times         = NULL;
    out.m_physic_info         = &rec->getPhysicInfo(kidx);
    out.m_replay_events       = &rec->getKartReplayEvents(kidx);
    out.m_count               = n;
    return true;
}   // buildSubjectTimeline

// ----------------------------------------------------------------------------
bool HighlightDirector::sampleTimeline(const TimelineView& tl, float t,
                                       btTransform& out_trans,
                                       ReplayBase::PhysicInfo& out_pi,
                                       ReplayBase::KartReplayEvent& out_kre) const
{
    if (!tl.valid())
        return false;

    const float t_first = tl.getTime(0);
    const float t_last  = tl.getTime(tl.m_count - 1);

    if (t <= t_first)
    {
        out_trans = tl.getTransform(0);
        out_pi    = (*tl.m_physic_info)[0];
        out_kre   = (*tl.m_replay_events)[0];
        return true;
    }
    if (t >= t_last)
    {
        unsigned int last = tl.m_count - 1;
        out_trans = tl.getTransform(last);
        out_pi    = (*tl.m_physic_info)[last];
        out_kre   = (*tl.m_replay_events)[last];
        return true;
    }

    // Binary search for largest idx with time(idx) <= t
    unsigned int lo = 0;
    unsigned int hi = tl.m_count - 1;
    while (lo + 1 < hi)
    {
        unsigned int mid = lo + (hi - lo) / 2;
        if (tl.getTime(mid) <= t)
            lo = mid;
        else
            hi = mid;
    }

    const float t0 = tl.getTime(lo);
    const float t1 = tl.getTime(hi);
    const float denom = t1 - t0;
    const float alpha = (denom > 1e-5f) ? clampf((t - t0) / denom, 0.0f, 1.0f) : 0.0f;

    const btTransform& tr0 = tl.getTransform(lo);
    const btTransform& tr1 = tl.getTransform(hi);
    out_trans.setOrigin(tr0.getOrigin() * (1.0f - alpha) + tr1.getOrigin() * alpha);
    out_trans.setRotation(tr0.getRotation().slerp(tr1.getRotation(), alpha));

    const ReplayBase::PhysicInfo& p0 = (*tl.m_physic_info)[lo];
    const ReplayBase::PhysicInfo& p1 = (*tl.m_physic_info)[hi];
    out_pi.m_speed = p0.m_speed * (1.0f - alpha) + p1.m_speed * alpha;
    out_pi.m_steer = p0.m_steer * (1.0f - alpha) + p1.m_steer * alpha;
    for (int w = 0; w < 4; w++)
    {
        out_pi.m_suspension_length[w] =
            p0.m_suspension_length[w] * (1.0f - alpha) +
            p1.m_suspension_length[w] * alpha;
    }
    out_pi.m_skidding_state = p0.m_skidding_state;

    const ReplayBase::KartReplayEvent& e0 = (*tl.m_replay_events)[lo];
    const ReplayBase::KartReplayEvent& e1 = (*tl.m_replay_events)[hi];
    out_kre = e0;
    out_kre.m_distance = e0.m_distance * (1.0f - alpha) + e1.m_distance * alpha;
    return true;
}   // sampleTimeline

// ----------------------------------------------------------------------------
bool HighlightDirector::tryStart()
{
#ifdef SERVER_ONLY
    return false;
#else
    if (m_active)
        return true;
    if (m_attempted_start)
        return false;

    World* world = World::getWorld();
    if (!world || !RaceManager::get()->isTimeTrialMode())
        return false;
    if (world->getPhase() != WorldStatus::RESULT_DISPLAY_PHASE)
        return false;

    // For driven runs, wait until ReplayRecorder finishes saving on the first
    // RESULT_DISPLAY_PHASE tick so we never read partial data or mutate the save.
    const bool watching_replay = RaceManager::get()->isWatchingReplay();
    if (!watching_replay)
    {
        ReplayRecorder* rec = ReplayRecorder::get();
        if (!RaceManager::get()->isRecordingRace() || !rec)
        {
            m_attempted_start = true;
            Log::warn("HighlightDirector",
                      "Skipped highlights: race recording inactive "
                      "(recording=%d, recorder=%d, num_karts=%u).",
                      (int)RaceManager::get()->isRecordingRace(),
                      rec ? 1 : 0, world->getNumKarts());
            return false;
        }
        if (rec->isIncorrectReplay())
        {
            m_attempted_start = true;
            const int subj_idx = findSubjectKartIndex();
            const unsigned int frames =
                (subj_idx >= 0) ? rec->getTransformCount((unsigned int)subj_idx) : 0;
            Log::warn("HighlightDirector",
                      "Skipped highlights: replay marked incorrect/incomplete "
                      "(subject_kart=%d, num_karts=%u, frames=%u).",
                      subj_idx, world->getNumKarts(), frames);
            return false;
        }
        if (!rec->isCompleteReplay())
            return false;
    }

    m_attempted_start  = true;
    m_subject_is_ghost = watching_replay;
    m_subject_kart_id  = findSubjectKartIndex();

    if (m_subject_kart_id < 0)
    {
        Log::warn("HighlightDirector",
                  "Skipped highlights: no subject kart found "
                  "(watching_replay=%d, num_karts=%u).",
                  (int)watching_replay, world->getNumKarts());
        return false;
    }

    TimelineView subject;
    if (!buildSubjectTimeline(subject))
    {
        ReplayRecorder* rec = ReplayRecorder::get();
        const unsigned int rec_frames =
            (!watching_replay && rec && m_subject_kart_id >= 0)
            ? rec->getTransformCount((unsigned int)m_subject_kart_id)
            : 0;
        Log::warn("HighlightDirector",
                  "Skipped highlights: failed to build subject timeline "
                  "(watching_replay=%d, subject_kart=%d, num_karts=%u, "
                  "rec_karts=%u, rec_frames=%u).",
                  (int)watching_replay, m_subject_kart_id, world->getNumKarts(),
                  rec ? rec->getNumRecordedKarts() : 0, rec_frames);
        return false;
    }

    if (!buildHighlights(subject))
        return false;

    assignCameras(subject);

    m_active           = true;
    m_playback_engaged = false;
    m_current_clip_idx = 0;
    m_fade_phase       = FADE_OUT_TO_FIRST;
    m_fade_timer       = 0.0f;
    m_fade_alpha       = 0.0f;
    m_clip_elapsed     = 0.0f;

    unsigned int rival_ghosts = 0;
    for (unsigned int i = 0; i < world->getNumKarts(); i++)
    {
        if ((int)i == m_subject_kart_id)
            continue;
        if (world->getKart(i) && world->getKart(i)->isGhostKart())
            rival_ghosts++;
    }

    std::string clip_summary;
    for (size_t i = 0; i < m_clips.size(); i++)
    {
        if (i > 0)
            clip_summary += ", ";
        char buf[96];
        std::snprintf(buf, sizeof(buf), "L%d:%s@%.1fs(%s)",
                      m_clips[i].m_lap,
                      eventTypeName(m_clips[i].m_event_type),
                      m_clips[i].m_peak_time,
                      m_clips[i].m_camera_style == CAM_TRACKSIDE_TV ? "tv" : "follow");
        clip_summary += buf;
    }

    const float run_dur = subject.getTime(subject.m_count - 1) - subject.getTime(0);
    Log::info("HighlightDirector",
              "Prepared %u highlight clips for Time Trial "
              "(watching_replay=%d, subject_kart=%d/%u, rivals=%u, "
              "frames=%u, dur=%.1fs, clips=[%s]).",
              (unsigned int)m_clips.size(),
              (int)watching_replay, m_subject_kart_id, world->getNumKarts(),
              rival_ghosts, subject.m_count, run_dur, clip_summary.c_str());
    return true;
#endif
}   // tryStart

// ----------------------------------------------------------------------------
bool HighlightDirector::buildHighlights(const TimelineView& subject)
{
    World* world = World::getWorld();
    Track* track = Track::getCurrentTrack();
    if (!world || !track)
    {
        Log::warn("HighlightDirector",
                  "Skipped highlights: missing world/track (world=%d, track=%d).",
                  world ? 1 : 0, track ? 1 : 0);
        return false;
    }

    const float t_first = subject.getTime(0);
    float finish_time   = subject.getTime(subject.m_count - 1);
    AbstractKart* subj_kart =
        (m_subject_kart_id >= 0 && (unsigned int)m_subject_kart_id < world->getNumKarts())
        ? world->getKart((unsigned int)m_subject_kart_id)
        : NULL;
    if (!subj_kart)
    {
        Log::warn("HighlightDirector",
                  "Skipped highlights: invalid subject kart index %d (num_karts=%u).",
                  m_subject_kart_id, world->getNumKarts());
        return false;
    }

    if (!m_subject_is_ghost && subj_kart->hasFinishedRace() &&
        subj_kart->getFinishTime() > t_first + 2.0f)
    {
        finish_time = std::min(finish_time, subj_kart->getFinishTime() + 0.6f);
    }

    const float total_dur = finish_time - t_first;
    if (total_dur < MIN_RUN_DURATION)
    {
        Log::warn("HighlightDirector",
                  "Skipped highlights: run too short (dur=%.2fs < %.2fs, "
                  "t_first=%.2fs, finish=%.2fs, frames=%u).",
                  total_dur, MIN_RUN_DURATION, t_first, finish_time, subject.m_count);
        return false;
    }

    const float track_len = std::max(1.0f, track->getTrackLength());
    const int num_laps = std::max(1, RaceManager::get()->getNumLaps());
    const float base_max_speed =
        (subj_kart->getKartProperties() &&
         subj_kart->getKartProperties()->getEngineMaxSpeed() > 1.0f)
        ? subj_kart->getKartProperties()->getEngineMaxSpeed()
        : 22.0f;

    // Collect rival ghosts (all GhostKarts except kart 0 in Watch Best)
    struct RivalInfo
    {
        GhostKart*        kart        = NULL;
        TimelineView      tl;
        float             finish_time = -1.0f;
        float             weight      = 1.0f;
        irr::core::stringw display_name;
    };

    std::vector<RivalInfo> rivals;
    const unsigned int num_karts = world->getNumKarts();
    for (unsigned int i = 0; i < num_karts; i++)
    {
        if ((int)i == m_subject_kart_id)
            continue;
        GhostKart* gk = dynamic_cast<GhostKart*>(world->getKart(i));
        if (!gk) continue;
        GhostController* gc = dynamic_cast<GhostController*>(gk->getController());
        if (!gc) continue;

        unsigned int gn = (unsigned int)std::min(
            std::min(gk->getAllTransforms().size(), gc->getAllTimes().size()),
            std::min(gk->getAllPhysicInfo().size(), gk->getAllReplayEvents().size()));
        if (gn < 4) continue;

        RivalInfo ri;
        ri.kart = gk;
        ri.tl.m_ghost_transforms = &gk->getAllTransforms();
        ri.tl.m_ghost_times      = &gc->getAllTimes();
        ri.tl.m_physic_info      = &gk->getAllPhysicInfo();
        ri.tl.m_replay_events    = &gk->getAllReplayEvents();
        ri.tl.m_count            = gn;
        ri.finish_time           = gk->getGhostFinishTime();
        if (ri.finish_time <= 0.0f)
            ri.finish_time = gc->getAllTimes().back();

        irr::core::stringw raw_name = gc->getName();
        ri.display_name = DiscordAvatarManager::get()->resolveMentions(raw_name);
        rivals.push_back(ri);
    }

    // Weight rivals: fastest (#1) and closest finisher to subject get higher weight
    int fastest_rival_idx = -1;
    int closest_rival_idx = -1;
    float best_rival_time = 1e9f;
    float smallest_gap    = 1e9f;
    for (size_t r = 0; r < rivals.size(); r++)
    {
        if (rivals[r].finish_time > 0.0f && rivals[r].finish_time < best_rival_time)
        {
            best_rival_time = rivals[r].finish_time;
            fastest_rival_idx = (int)r;
        }
        float gap = std::fabs(rivals[r].finish_time - finish_time);
        if (gap < smallest_gap)
        {
            smallest_gap = gap;
            closest_rival_idx = (int)r;
        }
    }
    for (size_t r = 0; r < rivals.size(); r++)
    {
        if ((int)r == fastest_rival_idx) rivals[r].weight = 1.6f;
        else if ((int)r == closest_rival_idx) rivals[r].weight = 1.5f;
        else rivals[r].weight = 0.85f;
    }

    // Discretize the run into BIN_DT buckets
    const int num_bins = (int)std::ceil(total_dur / BIN_DT);
    if (num_bins < 15)
    {
        Log::warn("HighlightDirector",
                  "Skipped highlights: too few timeline bins (%d < 15, dur=%.2fs).",
                  num_bins, total_dur);
        return false;
    }

    struct BinSample
    {
        float t                = 0.0f;
        Vec3  pos              = Vec3(0, 0, 0);
        float speed            = 0.0f;
        float dist             = 0.0f;
        float yaw              = 0.0f;
        float yaw_rate         = 0.0f;
        bool  jumping          = false;
        bool  red_skid         = false;
        bool  skidding         = false;
        bool  zipper           = false;
        bool  nitro            = false;
        float susp_avg         = 0.0f;

        float score_air        = 0.0f;
        float score_boost      = 0.0f;
        float score_drift      = 0.0f;
        float score_overtake   = 0.0f;
        float score_duel       = 0.0f;
        float score_gain       = 0.0f;
        float score_finish     = 0.0f;
        float score_speed      = 0.0f;
        float penalty          = 0.0f;
        float total_score      = 0.0f;

        int   best_rival_idx   = -1;
        float sector_gain_sec  = 0.0f;
    };

    std::vector<BinSample> bins(num_bins);
    std::vector<float> speeds_for_median;
    speeds_for_median.reserve(num_bins);

    // Estimate resting/max suspension length from the run so we can spot big air
    float max_susp_seen = 0.0f;

    for (int b = 0; b < num_bins; b++)
    {
        BinSample& bs = bins[b];
        bs.t = t_first + (b + 0.5f) * BIN_DT;

        btTransform tr;
        ReplayBase::PhysicInfo pi;
        ReplayBase::KartReplayEvent kre;
        sampleTimeline(subject, bs.t, tr, pi, kre);

        bs.pos      = Vec3(tr.getOrigin());
        bs.speed    = pi.m_speed;
        bs.dist     = kre.m_distance;
        bs.yaw      = yawFromTransform(tr);
        bs.jumping  = kre.m_jumping;
        bs.red_skid = kre.m_red_skidding;
        bs.skidding = (pi.m_skidding_state != 0) || (kre.m_skidding_effect != 0);
        bs.zipper   = kre.m_zipper_usage;
        bs.nitro    = (kre.m_nitro_usage != 0);
        bs.susp_avg = 0.25f * (pi.m_suspension_length[0] + pi.m_suspension_length[1] +
                               pi.m_suspension_length[2] + pi.m_suspension_length[3]);
        if (bs.susp_avg > max_susp_seen)
            max_susp_seen = bs.susp_avg;

        if (bs.t > t_first + 2.5f && bs.speed > 1.0f)
            speeds_for_median.push_back(bs.speed);
    }

    float median_speed = base_max_speed * 0.85f;
    if (!speeds_for_median.empty())
    {
        std::sort(speeds_for_median.begin(), speeds_for_median.end());
        median_speed = std::max(8.0f, speeds_for_median[speeds_for_median.size() / 2]);
    }

    // Track yaw rate, bad-moment veto mask, and per-signal scores
    std::vector<bool> bad_mask(num_bins, false);
    for (int b = 0; b < num_bins; b++)
    {
        BinSample& bs = bins[b];
        if (b > 0)
        {
            bs.yaw_rate = angleDiffAbs(bs.yaw, bins[b - 1].yaw) / BIN_DT;

            // Detect wall crashes / rescues / sudden stalls after initial launch
            if (bs.t > t_first + 3.0f)
            {
                float speed_drop = bins[b - 1].speed - bs.speed;
                bool hard_crash  = (bins[b - 1].speed > median_speed * 0.6f &&
                                    speed_drop > median_speed * 0.38f);
                bool stalled     = (bs.speed < median_speed * 0.38f);
                // Rescues often jump vertically while near-stationary or moving backwards
                bool went_back   = (bs.dist < bins[b - 1].dist - 1.5f);
                if (hard_crash || stalled || went_back)
                {
                    int pad = (int)std::ceil(2.4f / BIN_DT);
                    for (int k = std::max(0, b - pad); k <= std::min(num_bins - 1, b + pad); k++)
                        bad_mask[k] = true;
                }
            }
        }
    }

    // Score solo driving signals
    int air_streak = 0;
    for (int b = 0; b < num_bins; b++)
    {
        BinSample& bs = bins[b];
        const float rel_t = bs.t - t_first;

        // 1. Speed & Boost chains
        const float speed_ratio = bs.speed / base_max_speed;
        if (speed_ratio > 0.92f)
            bs.score_speed = (speed_ratio - 0.88f) * 3.5f;

        bool has_zipper = bs.zipper;
        bool has_nitro  = bs.nitro;
        bool has_red    = bs.red_skid;
        float boost_pts = 0.0f;
        if (has_zipper) boost_pts += 3.2f;
        if (has_nitro)  boost_pts += 1.6f;
        if (speed_ratio > 1.12f) boost_pts += (speed_ratio - 1.05f) * 4.5f;

        // Combo bonus: check if multiple boost sources fired within +/- 1.4s
        int combo_rad = (int)std::round(1.4f / BIN_DT);
        bool near_zip = false, near_nit = false, near_red = false;
        for (int k = std::max(0, b - combo_rad); k <= std::min(num_bins - 1, b + combo_rad); k++)
        {
            if (bins[k].zipper)   near_zip = true;
            if (bins[k].nitro)    near_nit = true;
            if (bins[k].red_skid) near_red = true;
        }
        int boost_kinds = (near_zip ? 1 : 0) + (near_nit ? 1 : 0) + (near_red ? 1 : 0);
        if (boost_kinds >= 2 && boost_pts > 0.0f)
            boost_pts *= (boost_kinds >= 3 ? 1.85f : 1.45f);
        bs.score_boost = boost_pts;

        // 2. Power drift / tight cornering
        float lateral_g = bs.speed * std::min(bs.yaw_rate, 3.0f) / base_max_speed;
        if (bs.red_skid)
            bs.score_drift = 3.2f + lateral_g * 2.2f;
        else if (bs.skidding && lateral_g > 0.55f)
            bs.score_drift = lateral_g * 1.9f;

        // 3. Big air / jumps (unloaded wheels or jumping flag while moving fast)
        bool looks_airborne = bs.jumping ||
            (max_susp_seen > 0.05f && bs.susp_avg >= max_susp_seen * 0.96f &&
             b > 0 && std::fabs(bs.pos.getY() - bins[b - 1].pos.getY()) > 0.35f);
        if (looks_airborne && bs.speed > median_speed * 0.6f && !bad_mask[b])
            air_streak++;
        else
            air_streak = 0;

        if (air_streak >= 2)
        {
            float vy = (b > 0) ? std::fabs(bs.pos.getY() - bins[b - 1].pos.getY()) / BIN_DT : 0.0f;
            bs.score_air = (2.2f + 0.9f * std::min(air_streak, 8) + 0.25f * vy)
                         * clampf(speed_ratio, 0.7f, 1.4f);
        }

        // Ignore the initial launch clump for general scoring
        if (rel_t < 2.2f)
        {
            bs.score_speed *= 0.2f;
            bs.score_boost *= 0.3f;
            bs.score_drift *= 0.2f;
        }
    }

    // Score ghost duels, overtakes, and biggest sector time gain vs key rival
    const int key_rival = (fastest_rival_idx >= 0) ? fastest_rival_idx : closest_rival_idx;
    std::vector<float> prev_dist_diff(rivals.size(), 0.0f);
    std::vector<bool>  has_prev_diff(rivals.size(), false);
    std::vector<float> key_gap_m(num_bins, 0.0f);

    for (int b = 0; b < num_bins; b++)
    {
        BinSample& bs = bins[b];
        const float rel_t = bs.t - t_first;

        for (size_t r = 0; r < rivals.size(); r++)
        {
            const RivalInfo& ri = rivals[r];
            if (bs.t > ri.finish_time + 0.3f)
            {
                has_prev_diff[r] = false;
                continue;
            }

            btTransform rtr;
            ReplayBase::PhysicInfo rpi;
            ReplayBase::KartReplayEvent rkre;
            sampleTimeline(ri.tl, bs.t, rtr, rpi, rkre);

            float dist_diff = bs.dist - rkre.m_distance;
            if ((int)r == key_rival)
                key_gap_m[b] = dist_diff;

            // Ignore the first few seconds where all ghosts launch together
            if (rel_t >= START_CLUMP_IGNORE_S)
            {
                float d3d = (bs.pos - Vec3(rtr.getOrigin())).length();
                if (d3d < 15.0f && bs.speed > median_speed * 0.55f)
                {
                    float duel_pts = (1.0f - d3d / 15.0f) * 4.5f * ri.weight;
                    if (duel_pts > bs.score_duel)
                    {
                        bs.score_duel = duel_pts;
                        if (bs.best_rival_idx < 0 || duel_pts > bs.score_overtake)
                            bs.best_rival_idx = (int)r;
                    }
                }

                // Overtake: subject moves from behind rival to ahead of rival
                if (has_prev_diff[r] && prev_dist_diff[r] < -0.5f && dist_diff >= 0.2f &&
                    d3d < 22.0f && bs.speed > median_speed * 0.55f)
                {
                    float overtake_pts = 11.0f * ri.weight;
                    if (overtake_pts > bs.score_overtake)
                    {
                        bs.score_overtake = overtake_pts;
                        bs.best_rival_idx = (int)r;
                    }
                }
            }

            prev_dist_diff[r] = dist_diff;
            has_prev_diff[r]  = true;
        }
    }

    // Sector time-gain window vs key rival (#1 or closest) over ~3.4s
    if (key_rival >= 0)
    {
        const int gain_bins = (int)std::round(3.4f / BIN_DT);
        const float key_end = rivals[key_rival].finish_time;
        for (int b = gain_bins; b < num_bins; b++)
        {
            if (bins[b].t < t_first + START_CLUMP_IGNORE_S + 2.0f) continue;
            if (bins[b].t > key_end) continue;
            if (bad_mask[b]) continue;

            float gained_m = key_gap_m[b] - key_gap_m[b - gain_bins];
            float gain_sec = gained_m / std::max(10.0f, median_speed);
            if (gain_sec > 0.22f && gain_sec < 4.0f)
            {
                bins[b].score_gain      = std::min(gain_sec * 9.0f, 8.5f);
                bins[b].sector_gain_sec = gain_sec;
            }
        }
    }

    // Finish line / photo finish bonus
    bool close_finish = (closest_rival_idx >= 0 && smallest_gap <= 0.85f);
    bool beat_fastest = (fastest_rival_idx >= 0 && finish_time <= best_rival_time + 0.05f);
    for (int b = 0; b < num_bins; b++)
    {
        float time_to_end = finish_time - bins[b].t;
        if (time_to_end >= 0.0f && time_to_end <= 2.6f)
        {
            float prox = 1.0f - std::fabs(time_to_end - 0.9f) / 1.8f;
            prox = clampf(prox, 0.0f, 1.0f);
            float base_fin = close_finish ? 9.5f : (beat_fastest ? 7.5f : 5.2f);
            bins[b].score_finish = base_fin * prox;
        }
    }

    // Combine bin scores and apply bad-moment veto
    for (int b = 0; b < num_bins; b++)
    {
        BinSample& bs = bins[b];
        if (bad_mask[b])
        {
            bs.penalty     = -12.0f;
            bs.total_score = -12.0f;
        }
        else
        {
            bs.total_score = bs.score_air
                           + bs.score_boost
                           + bs.score_drift
                           + bs.score_overtake
                           + bs.score_duel
                           + bs.score_gain
                           + bs.score_finish
                           + bs.score_speed;
        }
    }

    // Decide how many clips fit cleanly in this run
    unsigned int target_clips = MAX_CLIPS;
    if (total_dur < 18.0f)      target_clips = 1;
    else if (total_dur < 32.0f) target_clips = 2;
    else if (total_dur < 52.0f) target_clips = 3;

    const float clip_len = std::min(CLIP_DURATION, std::max(3.6f, total_dur * 0.45f));
    const int win_bins   = std::max(5, (int)std::round(clip_len / BIN_DT));

    // Greedily pick non-overlapping windows with track-position variety
    std::vector<HighlightClip> picked;
    std::vector<bool> used_bin(num_bins, false);
    std::vector<float> picked_track_pos;

    for (unsigned int c = 0; c < target_clips; c++)
    {
        int best_center = -1;
        float best_win_score = -1e9f;

        for (int center = 0; center < num_bins; center++)
        {
            if (used_bin[center]) continue;

            float t_peak  = bins[center].t;
            float t_start = clampf(t_peak - clip_len * PEAK_OFFSET_FRACTION,
                                   t_first + 0.5f,
                                   std::max(t_first + 0.5f, finish_time - clip_len));
            float t_end   = std::min(finish_time, t_start + clip_len);
            if (t_end - t_start < 3.0f) continue;

            int b0 = clampf((t_start - t_first) / BIN_DT, 0.0f, (float)(num_bins - 1));
            int b1 = clampf((t_end   - t_first) / BIN_DT, 0.0f, (float)(num_bins - 1));

            // Ensure no overlap with previously picked clips
            bool overlaps = false;
            for (const auto& pc : picked)
            {
                if (!(t_end <= pc.m_start_time - 1.0f || t_start >= pc.m_end_time + 1.0f))
                {
                    overlaps = true;
                    break;
                }
            }
            if (overlaps) continue;

            // Weighted window sum (higher weight near the peak)
            float sum = 0.0f;
            float wsum = 0.0f;
            int bad_count = 0;
            for (int k = b0; k <= b1; k++)
            {
                if (bad_mask[k]) bad_count++;
                float rel = (float)(k - center) / (float)win_bins;
                float w = 1.0f / (1.0f + 4.0f * rel * rel);
                sum  += bins[k].total_score * w;
                wsum += w;
            }
            if (wsum <= 0.0f) continue;
            float avg_score = sum / wsum;

            // Heavily penalize windows containing crashes/rescues
            if (bad_count > 0)
                avg_score -= 4.0f * (float)bad_count;

            // Soft spatial diversity penalty so we show different corners across laps
            float mod_dist = std::fmod(std::max(0.0f, bins[center].dist), track_len);
            for (float prev_mod : picked_track_pos)
            {
                float d = std::fabs(mod_dist - prev_mod);
                d = std::min(d, track_len - d);
                if (d < track_len * 0.14f)
                    avg_score *= 0.62f;
            }

            if (avg_score > best_win_score)
            {
                best_win_score = avg_score;
                best_center = center;
            }
        }

        if (best_center < 0)
            break;

        // Classify dominant event inside the chosen window
        float t_peak  = bins[best_center].t;
        float t_start = clampf(t_peak - clip_len * PEAK_OFFSET_FRACTION,
                               t_first + 0.5f,
                               std::max(t_first + 0.5f, finish_time - clip_len));
        float t_end   = std::min(finish_time, t_start + clip_len);

        int b0 = (int)clampf((t_start - t_first) / BIN_DT, 0.0f, (float)(num_bins - 1));
        int b1 = (int)clampf((t_end   - t_first) / BIN_DT, 0.0f, (float)(num_bins - 1));

        float sum_air = 0, sum_boost = 0, sum_drift = 0;
        float sum_overtake = 0, sum_duel = 0, sum_gain = 0, sum_finish = 0;
        int best_rival = -1;
        float best_rival_score = 0.0f;
        float best_gain_sec = 0.0f;
        int actual_peak_bin = best_center;
        float max_bin_score = -1e9f;

        for (int k = b0; k <= b1; k++)
        {
            sum_air      += bins[k].score_air;
            sum_boost    += bins[k].score_boost;
            sum_drift    += bins[k].score_drift;
            sum_overtake += bins[k].score_overtake;
            sum_duel     += bins[k].score_duel;
            sum_gain     += bins[k].score_gain;
            sum_finish   += bins[k].score_finish;

            float rscore = bins[k].score_overtake + bins[k].score_duel;
            if (bins[k].best_rival_idx >= 0 && rscore > best_rival_score)
            {
                best_rival_score = rscore;
                best_rival = bins[k].best_rival_idx;
            }
            if (bins[k].sector_gain_sec > best_gain_sec)
                best_gain_sec = bins[k].sector_gain_sec;
            if (bins[k].total_score > max_bin_score)
            {
                max_bin_score = bins[k].total_score;
                actual_peak_bin = k;
            }
        }

        HighlightClip clip;
        clip.m_start_time = t_start;
        clip.m_end_time   = t_end;
        clip.m_peak_time  = bins[actual_peak_bin].t;
        clip.m_score      = best_win_score;

        int lap = (int)(std::max(0.0f, bins[actual_peak_bin].dist) / track_len) + 1;
        clip.m_lap = std::max(1, std::min(num_laps, lap));

        // Pick dominant event label
        struct CandidateTag { EventType evt; float score; };
        CandidateTag tags[] = {
            { close_finish ? EVT_PHOTO_FINISH : EVT_FINISH_LINE,
              (t_end >= finish_time - 0.8f) ? sum_finish * 1.45f : 0.0f },
            { EVT_OVERTAKE,    sum_overtake * 1.35f },
            { EVT_BIG_AIR,     sum_air      * 1.15f },
            { EVT_CLOSE_DUEL,  sum_duel     * 1.05f },
            { EVT_TIME_GAIN,   sum_gain     * 0.95f },
            { EVT_BOOST_CHAIN, sum_boost    * 0.95f },
            { EVT_POWER_DRIFT, sum_drift    * 0.90f }
        };

        EventType dom_evt = EVT_TOP_SPEED;
        float dom_score   = 4.5f; // threshold before falling back to Top Speed
        for (const auto& ct : tags)
        {
            if (ct.score > dom_score)
            {
                dom_score = ct.score;
                dom_evt   = ct.evt;
            }
        }
        clip.m_event_type = dom_evt;

        if ((dom_evt == EVT_OVERTAKE || dom_evt == EVT_CLOSE_DUEL) &&
            best_rival >= 0 && best_rival < (int)rivals.size())
        {
            clip.m_rival_name = rivals[best_rival].display_name;
        }
        if (dom_evt == EVT_TIME_GAIN)
        {
            clip.m_time_gain_sec = best_gain_sec;
        }

        picked.push_back(clip);
        picked_track_pos.push_back(std::fmod(std::max(0.0f, bins[best_center].dist), track_len));

        int block_pad = (int)std::ceil((clip_len + 1.5f) / BIN_DT);
        for (int k = std::max(0, best_center - block_pad);
             k <= std::min(num_bins - 1, best_center + block_pad); k++)
        {
            used_bin[k] = true;
        }
    }

    if (picked.empty())
    {
        Log::warn("HighlightDirector",
                  "Skipped highlights: no valid highlight windows selected "
                  "(dur=%.2fs, bins=%d, rivals=%u).",
                  total_dur, num_bins, (unsigned int)rivals.size());
        return false;
    }

    // Sort chronologically so the reel tells the story of the race lap by lap
    std::sort(picked.begin(), picked.end(),
              [](const HighlightClip& a, const HighlightClip& b) {
                  return a.m_start_time < b.m_start_time;
              });

    m_clips = std::move(picked);
    return true;
}   // buildHighlights

// ----------------------------------------------------------------------------
bool HighlightDirector::hasClearLineOfSight(const Vec3& from, const Vec3& to) const
{
    Track* track = Track::getCurrentTrack();
    if (!track) return true;

    btVector3 hit_point;
    btVector3 hit_normal;
    const Material* mat = NULL;

    const TriangleMesh* tm = track->getPtrTriangleMesh();
    if (tm && tm->castRay(from, to, &hit_point, &mat, &hit_normal))
    {
        return false;
    }

    TrackObjectManager* tom = track->getTrackObjectManager();
    if (tom && tom->castRay(from, to, &hit_point, &mat, &hit_normal))
    {
        return false;
    }

    return true;
}   // hasClearLineOfSight

// ----------------------------------------------------------------------------
bool HighlightDirector::findTracksideCameraPos(const TimelineView& subject,
                                               const HighlightClip& clip,
                                               Vec3& out_pos) const
{
    btTransform tr_peak, tr_ahead, tr_before;
    ReplayBase::PhysicInfo pi;
    ReplayBase::KartReplayEvent kre;

    sampleTimeline(subject, clip.m_peak_time, tr_peak, pi, kre);
    float t_ahead  = std::min(clip.m_end_time, clip.m_peak_time + 1.15f);
    float t_before = std::max(clip.m_start_time, clip.m_peak_time - 0.65f);
    sampleTimeline(subject, t_ahead, tr_ahead, pi, kre);
    sampleTimeline(subject, t_before, tr_before, pi, kre);

    Vec3 peak_pos(tr_peak.getOrigin());
    Vec3 ahead_pos(tr_ahead.getOrigin());
    Vec3 before_pos(tr_before.getOrigin());

    Vec3 peak_eye   = peak_pos   + Vec3(0.0f, 1.0f, 0.0f);
    Vec3 ahead_eye  = ahead_pos  + Vec3(0.0f, 1.0f, 0.0f);
    Vec3 before_eye = before_pos + Vec3(0.0f, 1.0f, 0.0f);

    // 1. Check author-placed track end-cameras first
    const std::vector<Vec3> author_cams = CameraEnd::getStaticEndCameraPositions();
    float best_author_dist = 1e9f;
    Vec3  best_author_pos(0, 0, 0);
    bool  found_author = false;

    for (const Vec3& cp : author_cams)
    {
        float d = (cp - peak_pos).length();
        if (d < 8.0f || d > 46.0f) continue;
        if ((cp - ahead_pos).length() < 4.5f) continue;

        if (hasClearLineOfSight(peak_eye, cp) &&
            hasClearLineOfSight(ahead_eye, cp))
        {
            // Prefer ideal ~18-24m broadcast distance
            float score_dist = std::fabs(d - 20.0f);
            if (score_dist < best_author_dist)
            {
                best_author_dist = score_dist;
                best_author_pos  = cp;
                found_author     = true;
            }
        }
    }

    if (found_author)
    {
        out_pos = best_author_pos;
        return true;
    }

    // 2. Procedural trackside broadcast spot ahead of peak
    Vec3 fwd = ahead_pos - peak_pos;
    fwd.setY(0.0f);
    if (fwd.length2() < 1.0f)
    {
        btVector3 basis_fwd = tr_peak.getBasis().getColumn(2);
        fwd = Vec3(basis_fwd.x(), 0.0f, basis_fwd.z());
    }
    if (fwd.length2() < 0.01f)
        return false;
    fwd.normalize();

    Vec3 right = Vec3(fwd.getZ(), 0.0f, -fwd.getX()); // perpendicular on XZ plane

    // Slightly lower camera height on Big Air so jump height feels dramatic
    const float h_main = (clip.m_event_type == EVT_BIG_AIR) ? 2.4f : 3.8f;
    const float h_alt  = (clip.m_event_type == EVT_BIG_AIR) ? 4.0f : 2.6f;

    // Pick which side of the road to try first based on turn direction
    Vec3 in_vec = peak_pos - before_pos;
    in_vec.setY(0.0f);
    float cross_y = in_vec.getZ() * fwd.getX() - in_vec.getX() * fwd.getZ();
    float side_sign = (cross_y >= 0.0f) ? 1.0f : -1.0f;

    struct CandidateOffset { float side; float height; float along; };
    const CandidateOffset candidates[] = {
        {  8.5f * side_sign, h_main,  0.0f },
        { -8.5f * side_sign, h_main,  0.0f },
        {  6.2f * side_sign, h_main,  3.0f },
        { -6.2f * side_sign, h_main,  3.0f },
        {  5.0f * side_sign, h_alt,  -2.0f },
        { -5.0f * side_sign, h_alt,  -2.0f },
        {  4.0f * side_sign, 2.5f,    4.0f },
        { -4.0f * side_sign, 2.5f,    4.0f }
    };

    for (const auto& c : candidates)
    {
        Vec3 cam_pos = ahead_pos + right * c.side + fwd * c.along + Vec3(0.0f, c.height, 0.0f);
        if ((cam_pos - peak_pos).length() < 5.0f) continue;
        if ((cam_pos - ahead_pos).length() < 3.5f) continue;

        // Require clear line-of-sight to peak, ahead, and before-peak
        if (hasClearLineOfSight(peak_eye, cam_pos) &&
            hasClearLineOfSight(ahead_eye, cam_pos) &&
            hasClearLineOfSight(before_eye, cam_pos))
        {
            out_pos = cam_pos;
            return true;
        }
    }

    return false;
}   // findTracksideCameraPos

// ----------------------------------------------------------------------------
void HighlightDirector::assignCameras(const TimelineView& subject)
{
    if (m_clips.empty())
        return;

    // Target ~25% behind-the-kart (typically 1 clip in a 3-4 clip reel),
    // given to the clip whose event type benefits most from a behind-kart angle.
    int best_behind_idx = -1;
    float best_behind_affinity = 0.30f; // only assign behind-kart if event fits it

    if (m_clips.size() >= 2)
    {
        for (size_t i = 0; i < m_clips.size(); i++)
        {
            float aff = behindAffinityForEvent(m_clips[i].m_event_type);
            if (!isTracksidePreferredEvent(m_clips[i].m_event_type) &&
                aff > best_behind_affinity)
            {
                best_behind_affinity = aff;
                best_behind_idx = (int)i;
            }
        }
    }

    for (size_t i = 0; i < m_clips.size(); i++)
    {
        HighlightClip& clip = m_clips[i];
        if ((int)i == best_behind_idx)
        {
            clip.m_camera_style = CAM_FOLLOW_BEHIND;
            continue;
        }

        Vec3 cam_pos;
        if (findTracksideCameraPos(subject, clip, cam_pos))
        {
            clip.m_camera_style = CAM_TRACKSIDE_TV;
            clip.m_camera_pos   = cam_pos;
        }
        else
        {
            // Clean fallback in tunnels or obstructed corners
            clip.m_camera_style = CAM_FOLLOW_BEHIND;
        }
    }
}   // assignCameras

// ----------------------------------------------------------------------------
void HighlightDirector::beginClipPlayback(unsigned int clip_idx)
{
    if (m_clips.empty()) return;
    m_current_clip_idx = clip_idx % (unsigned int)m_clips.size();
    const HighlightClip& clip = m_clips[m_current_clip_idx];
    m_highlight_time   = clip.m_start_time;
    m_clip_elapsed     = 0.0f;
    m_playback_engaged = true;
    m_camera_just_cut  = true;

    if (Camera::getNumCameras() > 0 &&
        Camera::getCamera(0)->getType() != Camera::CM_TYPE_END)
    {
        Camera::changeCamera(0, Camera::CM_TYPE_END);
    }

    World* world = World::getWorld();
    if (world && !m_subject_is_ghost &&
        m_subject_kart_id >= 0 && (unsigned int)m_subject_kart_id < world->getNumKarts())
    {
        if (Kart* pk = dynamic_cast<Kart*>(world->getKart((unsigned int)m_subject_kart_id)))
        {
            pk->setHighlightReplayMode(true);
            pk->clearSkidMarks();
        }
    }

    const ReplayBase::WorldReplayEvents* world_events = NULL;
    if (m_subject_is_ghost && ReplayPlay::get())
        world_events = &ReplayPlay::get()->getWorldEvents();
    else if (!m_subject_is_ghost && ReplayRecorder::get())
        world_events = &ReplayRecorder::get()->getWorldEvents();

    if (world_events && !world_events->empty())
    {
        m_world_player.seekToTime(m_highlight_time, *world_events);
    }

    TimelineView subject;
    if (buildSubjectTimeline(subject))
    {
        applyFrameAtTime(subject, m_highlight_time, 0.0f);
    }
}   // beginClipPlayback

// ----------------------------------------------------------------------------
void HighlightDirector::applyFrameAtTime(const TimelineView& subject,
                                         float t, float dt)
{
    World* world = World::getWorld();
    if (!world) return;

    const unsigned int num_karts = world->getNumKarts();
    int fake_ticks = std::max(1, (int)std::round(dt * 120.0f));

    for (unsigned int i = 0; i < num_karts; i++)
    {
        AbstractKart* k = world->getKart(i);
        if (!k) continue;

        if (k->isGhostKart())
        {
            GhostController* gc =
                dynamic_cast<GhostController*>(k->getController());
            if (gc)
            {
                gc->setReplayTimeOverride(t);
                k->update(fake_ticks);
            }
        }
        else if (!m_subject_is_ghost && (int)i == m_subject_kart_id)
        {
            if (Kart* pk = dynamic_cast<Kart*>(k))
            {
                btTransform tr;
                ReplayBase::PhysicInfo pi;
                ReplayBase::KartReplayEvent kre;
                if (sampleTimeline(subject, t, tr, pi, kre))
                {
                    pk->applyHighlightReplayFrame(dt, tr, pi, kre);
                }
            }
        }
    }

    const ReplayBase::WorldReplayEvents* world_events = NULL;
    if (m_subject_is_ghost && ReplayPlay::get())
        world_events = &ReplayPlay::get()->getWorldEvents();
    else if (!m_subject_is_ghost && ReplayRecorder::get())
        world_events = &ReplayRecorder::get()->getWorldEvents();
    if (world_events && !world_events->empty())
    {
        m_world_player.update(t, *world_events, /*play_sfx*/ false);
    }

    if (ProjectileManager::get())
    {
        ProjectileManager::get()->update(fake_ticks);
    }
}   // applyFrameAtTime

// ----------------------------------------------------------------------------
void HighlightDirector::update(float dt)
{
    if (!m_active || m_clips.empty())
        return;

    // Clamp dt so a frame hiccup doesn't skip an entire fade or clip
    dt = clampf(dt, 0.0f, 0.05f);

    if (m_fade_phase == FADE_OUT_TO_FIRST)
    {
        m_fade_timer += dt;
        m_fade_alpha = clampf(m_fade_timer / FADE_HALF_DURATION, 0.0f, 1.0f);
        if (m_fade_timer >= FADE_HALF_DURATION)
        {
            beginClipPlayback(0);
            m_fade_phase = FADE_IN;
            m_fade_timer = 0.0f;
            m_fade_alpha = 1.0f;
        }
        return;
    }

    const HighlightClip& clip = m_clips[m_current_clip_idx];
    m_highlight_time += dt;
    m_clip_elapsed   += dt;

    if (m_fade_phase == FADE_IN)
    {
        m_fade_timer += dt;
        m_fade_alpha = 1.0f - clampf(m_fade_timer / FADE_HALF_DURATION, 0.0f, 1.0f);
        if (m_fade_timer >= FADE_HALF_DURATION)
        {
            m_fade_phase = FADE_NONE;
            m_fade_timer = 0.0f;
            m_fade_alpha = 0.0f;
        }
    }
    else if (m_fade_phase == FADE_NONE)
    {
        if (m_highlight_time >= clip.m_end_time - FADE_HALF_DURATION)
        {
            m_fade_phase = FADE_OUT;
            m_fade_timer = 0.0f;
        }
    }
    else if (m_fade_phase == FADE_OUT)
    {
        m_fade_timer += dt;
        m_fade_alpha = clampf(m_fade_timer / FADE_HALF_DURATION, 0.0f, 1.0f);
        if (m_fade_timer >= FADE_HALF_DURATION)
        {
            beginClipPlayback(m_current_clip_idx + 1);
            m_fade_phase = FADE_IN;
            m_fade_timer = 0.0f;
            m_fade_alpha = 1.0f;
            return;
        }
    }

    TimelineView subject;
    if (buildSubjectTimeline(subject))
    {
        applyFrameAtTime(subject, m_highlight_time, dt);
    }
}   // update

// ----------------------------------------------------------------------------
float HighlightDirector::getBannerAlpha() const
{
    if (!m_active || !m_playback_engaged || m_clips.empty())
        return 0.0f;

    const HighlightClip& clip = m_clips[m_current_clip_idx];
    const float clip_dur = std::max(0.5f, clip.m_end_time - clip.m_start_time);

    // Gently fade the lower-third in right after the scene fade-in and out before cut
    const float in_start  = FADE_HALF_DURATION * 0.6f;
    const float in_dur    = 0.25f;
    const float out_dur   = 0.25f;

    float a_in  = clampf((m_clip_elapsed - in_start) / in_dur, 0.0f, 1.0f);
    float a_out = clampf((clip_dur - FADE_HALF_DURATION - m_clip_elapsed) / out_dur, 0.0f, 1.0f);
    return std::min(a_in, a_out);
}   // getBannerAlpha

// ----------------------------------------------------------------------------
const HighlightDirector::HighlightClip* HighlightDirector::getCurrentClip() const
{
    if (!m_active || m_clips.empty() || m_current_clip_idx >= m_clips.size())
        return NULL;
    return &m_clips[m_current_clip_idx];
}   // getCurrentClip

// ----------------------------------------------------------------------------
bool HighlightDirector::consumeCameraCut()
{
    if (!m_camera_just_cut)
        return false;
    m_camera_just_cut = false;
    return true;
}   // consumeCameraCut

// ----------------------------------------------------------------------------
irr::core::stringw HighlightDirector::getCurrentLapLabel() const
{
    const HighlightClip* clip = getCurrentClip();
    if (!clip)
        return L"";
    //I18N: Short lap tag in the post-race highlight lower-third banner
    return _("Lap %d", clip->m_lap);
}   // getCurrentLapLabel

// ----------------------------------------------------------------------------
irr::core::stringw HighlightDirector::getCurrentEventLabel() const
{
    const HighlightClip* clip = getCurrentClip();
    if (!clip)
        return L"";

    switch (clip->m_event_type)
    {
        case EVT_BIG_AIR:
            //I18N: Post-race highlight caption for a big jump
            return _("Big Air");
        case EVT_BOOST_CHAIN:
            //I18N: Post-race highlight caption for chained speed boosts
            return _("Boost Chain");
        case EVT_POWER_DRIFT:
            //I18N: Post-race highlight caption for an intense red-spark drift
            return _("Power Drift");
        case EVT_OVERTAKE:
            if (!clip->m_rival_name.empty())
            {
                //I18N: Post-race highlight caption when overtaking a ghost rival (%s = rival name)
                return _("Overtake - %s", clip->m_rival_name);
            }
            //I18N: Post-race highlight caption for overtaking a ghost rival
            return _("Overtake");
        case EVT_CLOSE_DUEL:
            if (!clip->m_rival_name.empty())
            {
                //I18N: Post-race highlight caption for wheel-to-wheel racing (%s = rival name)
                return _("Close Duel - %s", clip->m_rival_name);
            }
            //I18N: Post-race highlight caption for wheel-to-wheel racing
            return _("Close Duel");
        case EVT_TIME_GAIN:
        {
            char buf[32];
            std::snprintf(buf, sizeof(buf), "-%.2fs", clip->m_time_gain_sec);
            //I18N: Post-race highlight caption for biggest time gain sector (%s = e.g. -0.42s)
            return _("Time Gain (%s)", buf);
        }
        case EVT_PHOTO_FINISH:
            //I18N: Post-race highlight caption for a very close finish
            return _("Photo Finish");
        case EVT_FINISH_LINE:
            //I18N: Post-race highlight caption for crossing the finish line
            return _("Finish Line");
        case EVT_TOP_SPEED:
        default:
            //I18N: Post-race highlight caption for a fast clean section
            return _("Top Speed");
    }
}   // getCurrentEventLabel
