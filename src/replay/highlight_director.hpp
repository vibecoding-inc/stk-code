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

#ifndef HEADER_HIGHLIGHT_DIRECTOR_HPP
#define HEADER_HIGHLIGHT_DIRECTOR_HPP

#include "replay/replay_base.hpp"
#include "replay/replay_world_player.hpp"
#include "utils/no_copy.hpp"
#include "utils/vec3.hpp"

#include <irrString.h>
#include <vector>

class AbstractKart;
class GhostKart;

/**
 * Selects and plays back highlight clips from a completed Time Trial / Daily
 * run (or Watch Best replay) in the background during RESULT_DISPLAY_PHASE.
 */
class HighlightDirector : public NoCopy
{
public:
    enum EventType
    {
        EVT_TOP_SPEED = 0,
        EVT_BIG_AIR,
        EVT_BOOST_CHAIN,
        EVT_POWER_DRIFT,
        EVT_OVERTAKE,
        EVT_CLOSE_DUEL,
        EVT_TIME_GAIN,
        EVT_FINISH_LINE,
        EVT_PHOTO_FINISH
    };

    enum CameraStyle
    {
        CAM_TRACKSIDE_TV = 0,
        CAM_FOLLOW_BEHIND
    };

    struct HighlightClip
    {
        float              m_start_time   = 0.0f;
        float              m_end_time     = 0.0f;
        float              m_peak_time    = 0.0f;
        float              m_score        = 0.0f;
        EventType          m_event_type   = EVT_TOP_SPEED;
        CameraStyle        m_camera_style = CAM_TRACKSIDE_TV;
        Vec3               m_camera_pos   = Vec3(0.0f, 0.0f, 0.0f);
        int                m_lap          = 1;
        irr::core::stringw m_rival_name;
        float              m_time_gain_sec = 0.0f;
    };

private:
    enum FadePhase
    {
        FADE_NONE = 0,
        FADE_OUT_TO_FIRST,
        FADE_OUT,
        FADE_IN
    };

    bool                       m_active;
    bool                       m_attempted_start;
    bool                       m_subject_is_ghost;
    int                        m_subject_kart_id;
    bool                       m_playback_engaged;
    bool                       m_camera_just_cut;

    std::vector<HighlightClip> m_clips;
    unsigned int               m_current_clip_idx;
    float                      m_highlight_time;

    FadePhase                  m_fade_phase;
    float                      m_fade_timer;
    float                      m_fade_alpha;
    float                      m_clip_elapsed;
    ReplayWorldPlayer          m_world_player;

    // Unified view over either ReplayRecorder (driven run) or GhostKart (Watch Best)
    struct TimelineView
    {
        const std::vector<ReplayBase::TransformEvent>* m_recorder_transforms = NULL;
        const std::vector<btTransform>*                m_ghost_transforms    = NULL;
        const std::vector<float>*                      m_ghost_times         = NULL;
        const std::vector<ReplayBase::PhysicInfo>*     m_physic_info         = NULL;
        const std::vector<ReplayBase::KartReplayEvent>* m_replay_events      = NULL;
        unsigned int                                   m_count               = 0;

        bool valid() const { return m_count >= 2 && m_physic_info && m_replay_events; }
        float getTime(unsigned int i) const
        {
            return m_recorder_transforms ? (*m_recorder_transforms)[i].m_time
                                         : (*m_ghost_times)[i];
        }
        const btTransform& getTransform(unsigned int i) const
        {
            return m_recorder_transforms ? (*m_recorder_transforms)[i].m_transform
                                         : (*m_ghost_transforms)[i];
        }
    };

    HighlightDirector();
    ~HighlightDirector() {}

    int  findSubjectKartIndex() const;
    bool buildSubjectTimeline(TimelineView& out) const;
    bool sampleTimeline(const TimelineView& tl, float t,
                        btTransform& out_trans,
                        ReplayBase::PhysicInfo& out_pi,
                        ReplayBase::KartReplayEvent& out_kre) const;
    bool buildHighlights(const TimelineView& subject);
    void assignCameras(const TimelineView& subject);
    bool findTracksideCameraPos(const TimelineView& subject,
                                const HighlightClip& clip,
                                Vec3& out_pos) const;
    bool hasClearLineOfSight(const Vec3& from, const Vec3& to) const;
    void beginClipPlayback(unsigned int clip_idx);
    void applyFrameAtTime(const TimelineView& subject, float t, float dt);

public:
    static HighlightDirector* get();

    /** Resets all highlight state (call on World::reset() and ~World()). */
    void reset();

    /** Attempts to analyze the finished run and begin highlight playback.
     *  Safe to call repeatedly; only analyzes once per race. */
    bool tryStart();

    /** Advances the highlight clock, fade transition, and scrubs all karts. */
    void update(float dt);

    bool isActive() const           { return m_active; }
    bool isPlaybackEngaged() const  { return m_active && m_playback_engaged; }
    float getFadeAlpha() const      { return m_active ? m_fade_alpha : 0.0f; }
    float getBannerAlpha() const;

    const HighlightClip* getCurrentClip() const;
    unsigned int getCurrentClipIndex() const { return m_current_clip_idx; }
    unsigned int getNumClips() const { return (unsigned int)m_clips.size(); }

    /** Returns true once immediately after a clip cut so the camera snaps. */
    bool consumeCameraCut();

    /** Localized short lap tag (ASCII only, e.g. "Lap 2"). */
    irr::core::stringw getCurrentLapLabel() const;

    /** Localized short event description (ASCII separators only). */
    irr::core::stringw getCurrentEventLabel() const;
};

#endif
