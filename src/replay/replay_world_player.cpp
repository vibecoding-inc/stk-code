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

#include "replay/replay_world_player.hpp"

#include "audio/sfx_manager.hpp"
#include "config/stk_config.hpp"
#include "graphics/camera/camera.hpp"
#include "guiengine/engine.hpp"
#include "items/item_manager.hpp"
#include "karts/abstract_kart.hpp"
#include "modes/world.hpp"
#include "replay/replay_recorder.hpp"
#include "tracks/track.hpp"

#include <algorithm>

namespace
{
    const float SEEK_FORWARD_THRESHOLD_SEC = 0.5f;
}

// ----------------------------------------------------------------------------
ReplayWorldPlayer::ReplayWorldPlayer()
    : m_next_item_event_idx(0), m_last_time(-1.0f)
{
}   // ReplayWorldPlayer

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::reset()
{
    m_next_item_event_idx = 0;
    m_last_time           = -1.0f;
}   // reset

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::playPickupSFX(int item_code, int kart_index)
{
#ifndef SERVER_ONLY
    if (GUIEngine::isNoGraphics())
        return;

    World* world = World::getWorld();
    if (!world)
        return;

    // Only play pickup SFX for the kart the primary camera is following so
    // multi-kart replays don't spam chimes from off-screen karts.
    if (Camera::getNumCameras() > 0 && kart_index >= 0)
    {
        Camera* cam = Camera::getCamera(0);
        if (cam && cam->getKart() &&
            (int)cam->getKart()->getWorldKartId() != kart_index)
        {
            return;
        }
    }

    const ItemState::ItemType type =
        ReplayRecorder::codeToEnumTrackItem(item_code);
    switch (type)
    {
        case ItemState::ITEM_BANANA:
            SFXManager::get()->quickSound("ugh");
            break;
        case ItemState::ITEM_BUBBLEGUM:
        case ItemState::ITEM_BUBBLEGUM_NOLOK:
            SFXManager::get()->quickSound("goo");
            break;
        default:
            SFXManager::get()->quickSound("grab_collectable");
            break;
    }
#else
    (void)item_code;
    (void)kart_index;
#endif
}   // playPickupSFX

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::applyItemEvent(const ReplayBase::ItemReplayEvent& ev,
                                       bool play_sfx)
{
    Track* track = Track::getCurrentTrack();
    ItemManager* im = track ? track->getItemManager() : NULL;
    if (!im)
        return;

    switch (ev.m_type)
    {
        case ReplayBase::ItemReplayEvent::IRE_COLLECT:
            im->applyReplayCollect(ev.m_item_id, ev.m_duration,
                                   /*sync_was_available*/ false);
            if (play_sfx)
                playPickupSFX(ev.m_item_code, ev.m_kart_index);
            break;

        case ReplayBase::ItemReplayEvent::IRE_DROP:
        {
            const AbstractKart* owner = NULL;
            World* world = World::getWorld();
            if (world && ev.m_kart_index >= 0 &&
                (unsigned int)ev.m_kart_index < world->getNumKarts())
            {
                owner = world->getKart((unsigned int)ev.m_kart_index);
            }
            im->applyReplayDrop(ev.m_item_id,
                                ReplayRecorder::codeToEnumTrackItem(ev.m_item_code),
                                ev.m_xyz, ev.m_normal, owner);
            break;
        }

        case ReplayBase::ItemReplayEvent::IRE_SWITCH:
        {
            int switch_ticks = (ev.m_duration > 0.0f)
                ? std::max(1, stk_config->time2Ticks(ev.m_duration))
                : -1;
            im->applyReplaySwitch(switch_ticks);
            break;
        }
    }
}   // applyItemEvent

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::seekToTime(float target_time,
                                   const ReplayBase::WorldReplayEvents& events)
{
    Track* track = Track::getCurrentTrack();
    ItemManager* im = track ? track->getItemManager() : NULL;
    if (!im)
        return;

    im->reset();

    const auto& list = events.m_item_events;
    if (list.empty())
    {
        m_next_item_event_idx = 0;
        m_last_time           = target_time;
        return;
    }

    // Reconstruct active switch state at target_time.
    float switch_end_time = -1.0f;
    for (const auto& ev : list)
    {
        if (ev.m_time > target_time)
            break;
        if (ev.m_type != ReplayBase::ItemReplayEvent::IRE_SWITCH)
            continue;
        if (ev.m_duration > 0.0f)
            switch_end_time = ev.m_time + ev.m_duration;
        else
            switch_end_time = -1.0f;
    }

    // Replay all drop and collect events chronologically up to target_time so
    // reused dynamic item slots (bubblegums) resolve identically to live play.
    World* world = World::getWorld();
    size_t idx = 0;
    while (idx < list.size() && list[idx].m_time <= target_time)
    {
        const auto& ev = list[idx];
        if (ev.m_type == ReplayBase::ItemReplayEvent::IRE_DROP)
        {
            const AbstractKart* owner = NULL;
            if (world && ev.m_kart_index >= 0 &&
                (unsigned int)ev.m_kart_index < world->getNumKarts())
            {
                owner = world->getKart((unsigned int)ev.m_kart_index);
            }
            im->applyReplayDrop(ev.m_item_id,
                                ReplayRecorder::codeToEnumTrackItem(ev.m_item_code),
                                ev.m_xyz, ev.m_normal, owner);
        }
        else if (ev.m_type == ReplayBase::ItemReplayEvent::IRE_COLLECT)
        {
            if (ev.m_duration < 0.0f)
            {
                im->applyReplayCollect(ev.m_item_id, -1.0f,
                                       /*sync_was_available*/ true);
            }
            else if (ev.m_duration > 0.0f)
            {
                float remaining = ev.m_duration - (target_time - ev.m_time);
                if (remaining > 0.0f)
                {
                    im->applyReplayCollect(ev.m_item_id, remaining,
                                           /*sync_was_available*/ true);
                }
            }
        }
        idx++;
    }

    if (switch_end_time > target_time)
    {
        int rem_ticks = std::max(1, stk_config->time2Ticks(switch_end_time - target_time));
        im->applyReplaySwitch(rem_ticks);
    }

    m_next_item_event_idx = idx;
    m_last_time           = target_time;
}   // seekToTime

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::update(float time,
                               const ReplayBase::WorldReplayEvents& events,
                               bool play_sfx)
{
    if (events.m_item_events.empty())
    {
        m_last_time = time;
        return;
    }

    const bool need_seek = (m_last_time < 0.0f)
                        || (time < m_last_time)
                        || (time - m_last_time > SEEK_FORWARD_THRESHOLD_SEC);
    if (need_seek)
    {
        if (m_last_time < 0.0f && time <= 0.0f && m_next_item_event_idx == 0)
        {
            m_last_time = time;
        }
        else
        {
            seekToTime(time, events);
            return;
        }
    }

    const auto& list = events.m_item_events;
    while (m_next_item_event_idx < list.size() &&
           list[m_next_item_event_idx].m_time <= time)
    {
        applyItemEvent(list[m_next_item_event_idx], play_sfx);
        m_next_item_event_idx++;
    }

    m_last_time = time;
}   // update
