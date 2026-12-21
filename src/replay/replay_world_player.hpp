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

#ifndef HEADER_REPLAY_WORLD_PLAYER_HPP
#define HEADER_REPLAY_WORLD_PLAYER_HPP

#include "replay/replay_base.hpp"

#include <cstddef>
#include <cstdint>
#include <unordered_map>

namespace irr
{
    namespace scene { class ISceneNode; }
}

/**
 * Applies recorded WorldReplayEvents (item pickups, dropped bubblegums,
 * item switches, explosions/FX, transient kart states, and keyframed
 * projectiles) during watch-only replay playback and HighlightDirector
 * time-scrubbing.
 */
class ReplayWorldPlayer
{
private:
    size_t m_next_item_event_idx;
    size_t m_next_fx_event_idx;
    float  m_last_time;

    /** Active visual-only Irrlicht scene nodes for replay projectiles, keyed by proj_id. */
    std::unordered_map<uint32_t, irr::scene::ISceneNode*> m_proj_nodes;

    void applyItemEvent(const ReplayBase::ItemReplayEvent& ev,
                        bool play_sfx);
    void playPickupSFX(int item_code, int kart_index);

    void applyFxEvent(const ReplayBase::FxReplayEvent& ev,
                      bool play_sfx);
    void applyKartState(int kart_index, int state_code, bool active);
    void resetAllKartReplayStates();

    void updateProjectiles(
        float time,
        float prev_time,
        const std::vector<ReplayBase::ProjectileReplayTrack>& tracks,
        bool trigger_end_fx);
    void triggerProjectileEndFx(
        const ReplayBase::ProjectileReplayTrack& track);
    void clearProjectileNodes();

public:
    ReplayWorldPlayer();
    ~ReplayWorldPlayer();

    void reset();

    /** Advances or scrubs world replay state to \p time.
     *  Automatically performs a full deterministic seekToTime() on backward
     *  jumps, large forward cuts, or the first call after reset(). */
    void update(float time,
                const ReplayBase::WorldReplayEvents& events,
                bool play_sfx);

    /** Deterministically reconstructs ItemManager, kart state, and active
     *  projectile visuals at \p target_time. */
    void seekToTime(float target_time,
                    const ReplayBase::WorldReplayEvents& events);
};

#endif
