//
//  SuperTuxKart - a fun racing game with go-kart
//  Copyright (C) 2012-2015 Joerg Henrichs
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

#ifndef HEADER_REPLAY_BASE_HPP
#define HEADER_REPLAY_BASE_HPP

#include "LinearMath/btTransform.h"
#include "utils/no_copy.hpp"
#include "utils/vec3.hpp"

#include <cstdint>
#include <stdio.h>
#include <string>
#include <vector>

/**
  * \ingroup race
  */
class ReplayBase : public NoCopy
{
    // Needs access to KartReplayEvent
    friend class GhostKart;

public:
    /** Stores a transform event, i.e. a position and rotation of a kart
     *  at a certain time. */
    struct TransformEvent
    {
        /** Time at which this event happens. */
        float               m_time;
        /** The transform at a certain time. */
        btTransform         m_transform;
    };   // TransformEvent

    // ------------------------------------------------------------------------
    struct PhysicInfo
    {
        /** The speed at a certain time. */
        float               m_speed;
        /** The steering at a certain time. */
        float               m_steer;
        /** The suspension length of 4 wheels at a certain time. */
        float               m_suspension_length[4];
        /** The skidding state */
        int                 m_skidding_state;
    };   // PhysicInfo

    // ------------------------------------------------------------------------
    struct BonusInfo
    {
        /** The attachment. This is stored using a custom format
            0 = none ; 1 = parachute ; 2 = anvil ; 3 = bomb ;
            4 = swatter ; 5 = bubblegum
            This is necessary so replay files are not broken if the
            game internal attachment format/ordering is changed. */
        int                 m_attachment;
        /** The nitro amount at a certain time. */
        float               m_nitro_amount;
        /** The number of items at a certain time. */
        int                 m_item_amount;
        /** The type of item at a certain time. */
        int                 m_item_type;
        /** Used to store mode-specific values : eggs in egg-hunt,
            number of lives in battle-mode. */
        int                 m_special_value;
    };   // StateInfo


    // ------------------------------------------------------------------------
    /** Records all other events. */
    struct KartReplayEvent
    {
        /** distance on track for the kart recorded. */
        float  m_distance;
        /** Nitro usage for the kart recorded. */
        int    m_nitro_usage;
        /** Zipper usage for the kart recorded. */
        bool   m_zipper_usage;
        /** Skidding effect for the kart recorded. */
        int    m_skidding_effect;
        /** Kart skidding showing red flame or not. */
        bool   m_red_skidding;
        /** True if the kart recorded is jumping. */
        bool        m_jumping;
    };   // KartReplayEvent

    // ------------------------------------------------------------------------
    /** Version of the trailing v4 extension container written after kart data. */
    static constexpr unsigned int REPLAY_EXT_VERSION = 1;

    /** Safety cap on recorded item events per replay. */
    static constexpr unsigned int MAX_REPLAY_ITEM_EVENTS       = 8192;
    static constexpr unsigned int MAX_REPLAY_FX_EVENTS         = 4096;
    static constexpr unsigned int MAX_REPLAY_PROJECTILES       = 1024;
    static constexpr unsigned int MAX_REPLAY_PROJECTILE_FRAMES = 32768;

    // ------------------------------------------------------------------------
    /** Records an ItemManager world mutation (collect, drop bubblegum, switch). */
    struct ItemReplayEvent
    {
        enum Type : uint8_t
        {
            IRE_COLLECT = 0,
            IRE_DROP    = 1,
            IRE_SWITCH  = 2
        };

        Type  m_type       = IRE_COLLECT;
        float m_time       = 0.0f;
        int   m_item_id    = -1;
        /** World kart id during recording; dense recorded kart index on disk / playback (-1 if none). */
        int   m_kart_index = -1;
        /** Stable item type code (see ReplayRecorder::enumToCode(ItemState::ItemType)). */
        int   m_item_code  = 0;
        /** return_sec for IRE_COLLECT (<0 = deleted, 0 = kept, >0 = respawn delay),
         *  or duration_sec for IRE_SWITCH (>0 = switched for duration, <=0 = switched back). */
        float m_duration   = 0.0f;
        Vec3  m_xyz        = Vec3(0.0f, 0.0f, 0.0f);
        Vec3  m_normal     = Vec3(0.0f, 1.0f, 0.0f);
    };   // ItemReplayEvent

    // ------------------------------------------------------------------------
    /** Records a discrete world FX event ('E') or kart transient state ('K'). */
    struct FxReplayEvent
    {
        enum Kind : uint8_t
        {
            FXK_WORLD_FX   = 0,
            FXK_KART_STATE = 1
        };

        enum WorldFxCode : int
        {
            FX_EXPLOSION      = 0,
            FX_CAKE_EXPLOSION = 1,
            FX_BOMB_EXPLOSION = 2,
            FX_SHIELD_POP     = 3
        };

        enum KartStateCode : int
        {
            KSE_SQUASH              = 0,
            KSE_BUBBLEGUM_GOO       = 1,
            KSE_RESCUE              = 2,
            KSE_CANNON              = 3,
            KSE_SHIELD_POP          = 4,
            KSE_BUBBLEGUM_GOO_NOLOK = 5
        };

        Kind  m_kind       = FXK_WORLD_FX;
        float m_time       = 0.0f;
        int   m_code       = 0;
        int   m_kart_index = -1;
        float m_param      = 0.0f;
        Vec3  m_xyz        = Vec3(0.0f, 0.0f, 0.0f);
    };   // FxReplayEvent

    // ------------------------------------------------------------------------
    /** A single sampled transform keyframe of a Flyable projectile. */
    struct ProjectileReplayFrame
    {
        float        m_time = 0.0f;
        Vec3         m_xyz  = Vec3(0.0f, 0.0f, 0.0f);
        btQuaternion m_rot  = btQuaternion(0.0f, 0.0f, 0.0f, 1.0f);
    };   // ProjectileReplayFrame

    // ------------------------------------------------------------------------
    /** Keyframed visual-only track for a fired projectile (cake, bowling,
     *  plunger, rubber ball). */
    struct ProjectileReplayTrack
    {
        enum EndReason : int
        {
            END_EXPIRED   = 0,
            END_HIT_KART  = 1,
            END_HIT_TRACK = 2
        };

        uint32_t m_proj_id      = 0;
        int      m_powerup_code = 0;
        int      m_owner_kart   = -1;
        float    m_spawn_time   = 0.0f;
        float    m_end_time     = 0.0f;
        int      m_end_reason   = END_EXPIRED;
        bool     m_ended        = false;
        std::vector<ProjectileReplayFrame> m_frames;
    };   // ProjectileReplayTrack

    // ------------------------------------------------------------------------
    /** Container for trailing v4 world-event sections shared by ReplayRecorder
     *  and ReplayPlay (also consumed by HighlightDirector). */
    struct WorldReplayEvents
    {
        bool                               m_has_item_seed = false;
        uint32_t                           m_item_seed     = 0;
        std::vector<ItemReplayEvent>       m_item_events;
        std::vector<FxReplayEvent>         m_fx_events;
        std::vector<ProjectileReplayTrack> m_projectiles;

        void clear()
        {
            m_has_item_seed = false;
            m_item_seed     = 0;
            m_item_events.clear();
            m_fx_events.clear();
            m_projectiles.clear();
        }

        bool empty() const
        {
            return !m_has_item_seed && m_item_events.empty() &&
                   m_fx_events.empty() && m_projectiles.empty();
        }
    };   // WorldReplayEvents

protected:

    // ------------------------------------------------------------------------
    FILE *openReplayFile(bool writeable, bool full_path = false, int replay_file_number=1);
    // ------------------------------------------------------------------------
    /** Returns the filename that was opened. */
    virtual const std::string& getReplayFilename(int replay_file_number = 1) const = 0;
    // ------------------------------------------------------------------------
    /** Returns the version number of the replay file recorderd by this executable.
     *  This is also used as a maximum supported version by this exexcutable. */
    unsigned int getCurrentReplayVersion() const { return 4; }

    // ------------------------------------------------------------------------
    /** This is used to check that a loaded replay file can still
     *  be understood by this executable. */
    unsigned int getMinSupportedReplayVersion() const { return 3; }

public:
             ReplayBase();
    virtual ~ReplayBase() {};
};   // ReplayBase

#endif
