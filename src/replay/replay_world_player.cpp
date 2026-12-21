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
#include "graphics/explosion.hpp"
#include "graphics/hit_sfx.hpp"
#include "graphics/irr_driver.hpp"
#include "guiengine/engine.hpp"
#include "items/flyable.hpp"
#include "items/item_manager.hpp"
#include "items/projectile_manager.hpp"
#include "karts/abstract_kart.hpp"
#include "karts/ghost_kart.hpp"
#include "karts/kart.hpp"
#include "modes/world.hpp"
#include "replay/replay_recorder.hpp"
#include "tracks/track.hpp"
#include "utils/string_utils.hpp"

#include <ISceneNode.h>
#include <algorithm>
#include <map>

namespace
{
    const float SEEK_FORWARD_THRESHOLD_SEC = 0.5f;
}

// ----------------------------------------------------------------------------
ReplayWorldPlayer::ReplayWorldPlayer()
    : m_next_item_event_idx(0),
      m_next_fx_event_idx(0),
      m_last_time(-1.0f)
{
}   // ReplayWorldPlayer

// ----------------------------------------------------------------------------
ReplayWorldPlayer::~ReplayWorldPlayer()
{
    clearProjectileNodes();
}   // ~ReplayWorldPlayer

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::clearProjectileNodes()
{
#ifndef SERVER_ONLY
    if (irr_driver)
    {
        for (auto& kv : m_proj_nodes)
        {
            if (kv.second)
                irr_driver->removeNode(kv.second);
        }
    }
#endif
    m_proj_nodes.clear();
}   // clearProjectileNodes

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::reset()
{
    clearProjectileNodes();
    resetAllKartReplayStates();
    m_next_item_event_idx = 0;
    m_next_fx_event_idx   = 0;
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
void ReplayWorldPlayer::resetAllKartReplayStates()
{
    World* world = World::getWorld();
    if (!world)
        return;

    const unsigned int num_karts = world->getNumKarts();
    for (unsigned int i = 0; i < num_karts; i++)
    {
        AbstractKart* k = world->getKart(i);
        if (!k)
            continue;
        if (GhostKart* gk = dynamic_cast<GhostKart*>(k))
            gk->resetReplayStates();
        else if (Kart* pk = dynamic_cast<Kart*>(k))
            pk->unsetSquash();
    }
}   // resetAllKartReplayStates

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::applyKartState(int kart_index, int state_code,
                                       bool active)
{
    World* world = World::getWorld();
    if (!world || kart_index < 0 ||
        (unsigned int)kart_index >= world->getNumKarts())
    {
        return;
    }

    AbstractKart* k = world->getKart((unsigned int)kart_index);
    if (!k)
        return;

    GhostKart* gk = dynamic_cast<GhostKart*>(k);
    Kart*      pk = dynamic_cast<Kart*>(k);

    switch (state_code)
    {
        case ReplayBase::FxReplayEvent::KSE_SQUASH:
            if (gk)
                gk->setReplaySquashed(active);
            else if (pk)
            {
                if (active)
                    pk->setSquashGraphics();
                else
                    pk->unsetSquash();
            }
            break;

        case ReplayBase::FxReplayEvent::KSE_BUBBLEGUM_GOO:
            if (gk)
                gk->setReplayBubblegum(active, /*nolok*/ false);
            break;

        case ReplayBase::FxReplayEvent::KSE_BUBBLEGUM_GOO_NOLOK:
            if (gk)
                gk->setReplayBubblegum(active, /*nolok*/ true);
            break;

        case ReplayBase::FxReplayEvent::KSE_RESCUE:
            if (gk)
                gk->setReplayRescued(active);
            break;

        case ReplayBase::FxReplayEvent::KSE_CANNON:
            if (gk)
                gk->setReplayInCannon(active);
            break;

        default:
            break;
    }
}   // applyKartState

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::applyFxEvent(const ReplayBase::FxReplayEvent& ev,
                                     bool play_sfx)
{
    if (ev.m_kind == ReplayBase::FxReplayEvent::FXK_KART_STATE)
    {
        applyKartState(ev.m_kart_index, ev.m_code, ev.m_param > 0.0f);
        return;
    }

#ifndef SERVER_ONLY
    if (GUIEngine::isNoGraphics())
        return;
    ProjectileManager* pm = ProjectileManager::get();
    if (!pm)
        return;

    switch (ev.m_code)
    {
        case ReplayBase::FxReplayEvent::FX_EXPLOSION:
            pm->addHitEffect(new Explosion(ev.m_xyz, "explosion",
                                           "explosion.xml"));
            break;

        case ReplayBase::FxReplayEvent::FX_CAKE_EXPLOSION:
            pm->addHitEffect(new Explosion(ev.m_xyz, "explosion",
                                           "explosion_cake.xml"));
            break;

        case ReplayBase::FxReplayEvent::FX_BOMB_EXPLOSION:
            pm->addHitEffect(new Explosion(ev.m_xyz, "explosion",
                                           "explosion_bomb.xml"));
            break;

        case ReplayBase::FxReplayEvent::FX_SHIELD_POP:
            if (play_sfx)
                pm->addHitEffect(new HitSFX(ev.m_xyz, "bubblegum_explode"));
            break;

        default:
            break;
    }
#else
    (void)play_sfx;
#endif
}   // applyFxEvent

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::triggerProjectileEndFx(
    const ReplayBase::ProjectileReplayTrack& track)
{
#ifndef SERVER_ONLY
    if (GUIEngine::isNoGraphics() || track.m_frames.empty())
        return;
    ProjectileManager* pm = ProjectileManager::get();
    if (!pm)
        return;

    const Vec3& pos = track.m_frames.back().m_xyz;
    const PowerupManager::PowerupType pt =
        ReplayRecorder::codeToEnumItem(track.m_powerup_code);

    if (pt == PowerupManager::POWERUP_BOWLING)
    {
        if (track.m_end_reason == ReplayBase::ProjectileReplayTrack::END_HIT_KART)
            pm->addHitEffect(new HitSFX(pos, "strike"));
        else if (track.m_end_reason == ReplayBase::ProjectileReplayTrack::END_HIT_TRACK)
            pm->addHitEffect(new HitSFX(pos, "crash"));
    }
    else if (pt == PowerupManager::POWERUP_CAKE ||
             pt == PowerupManager::POWERUP_RUBBERBALL)
    {
        if (track.m_end_reason != ReplayBase::ProjectileReplayTrack::END_EXPIRED)
            pm->addHitEffect(new Explosion(pos, "explosion", "explosion_cake.xml"));
    }
#else
    (void)track;
#endif
}   // triggerProjectileEndFx

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::updateProjectiles(
    float time,
    float prev_time,
    const std::vector<ReplayBase::ProjectileReplayTrack>& tracks,
    bool trigger_end_fx)
{
    if (tracks.empty())
        return;

    for (const auto& track : tracks)
    {
        if (track.m_frames.empty())
            continue;

        const bool active = (time >= track.m_spawn_time && time <= track.m_end_time);
        if (!active)
        {
            auto it = m_proj_nodes.find(track.m_proj_id);
            if (it != m_proj_nodes.end())
            {
#ifndef SERVER_ONLY
                if (irr_driver && it->second)
                    irr_driver->removeNode(it->second);
#endif
                m_proj_nodes.erase(it);
            }

            if (trigger_end_fx && prev_time >= 0.0f &&
                prev_time <= track.m_end_time && time > track.m_end_time &&
                track.m_end_reason != ReplayBase::ProjectileReplayTrack::END_EXPIRED)
            {
                triggerProjectileEndFx(track);
            }
            continue;
        }

#ifndef SERVER_ONLY
        if (GUIEngine::isNoGraphics() || !irr_driver)
            continue;

        irr::scene::ISceneNode* node = NULL;
        auto it = m_proj_nodes.find(track.m_proj_id);
        if (it != m_proj_nodes.end())
        {
            node = it->second;
        }
        else
        {
            const PowerupManager::PowerupType pt =
                ReplayRecorder::codeToEnumItem(track.m_powerup_code);
            irr::scene::IMesh* mesh = Flyable::getModel(pt);
            if (mesh)
            {
                node = irr_driver->addMesh(
                    mesh,
                    StringUtils::insertValues("replay_proj_%u",
                                              (unsigned int)track.m_proj_id));
                m_proj_nodes[track.m_proj_id] = node;
            }
        }
        if (!node)
            continue;

        // Interpolate position and rotation at time.
        const auto& frames = track.m_frames;
        Vec3 pos = frames.front().m_xyz;
        btQuaternion rot = frames.front().m_rot;

        if (time >= frames.back().m_time || frames.size() == 1)
        {
            pos = frames.back().m_xyz;
            rot = frames.back().m_rot;
        }
        else if (time > frames.front().m_time)
        {
            auto upper = std::upper_bound(
                frames.begin(), frames.end(), time,
                [](float t, const ReplayBase::ProjectileReplayFrame& f)
                {
                    return t < f.m_time;
                });
            size_t idx = (upper == frames.begin())
                ? 0 : (size_t)(upper - frames.begin()) - 1;
            if (idx + 1 < frames.size())
            {
                const auto& a = frames[idx];
                const auto& b = frames[idx + 1];
                const float denom = b.m_time - a.m_time;
                float alpha = (denom > 0.0f) ? (time - a.m_time) / denom : 0.0f;
                if (alpha < 0.0f) alpha = 0.0f;
                if (alpha > 1.0f) alpha = 1.0f;
                pos = (1.0f - alpha) * a.m_xyz + alpha * b.m_xyz;
                rot = a.m_rot.slerp(b.m_rot, alpha);
            }
            else
            {
                pos = frames.back().m_xyz;
                rot = frames.back().m_rot;
            }
        }

        node->setVisible(true);
        node->setPosition(pos.toIrrVector());
        Vec3 hpr;
        hpr.setHPR(rot);
        node->setRotation(hpr.toIrrHPR());
#endif
    }
}   // updateProjectiles

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::seekToTime(float target_time,
                                   const ReplayBase::WorldReplayEvents& events)
{
    Track* track = Track::getCurrentTrack();
    ItemManager* im = track ? track->getItemManager() : NULL;
    if (im)
    {
        im->reset();

        const auto& list = events.m_item_events;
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
                im->applyReplayDrop(
                    ev.m_item_id,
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
            int rem_ticks = std::max(
                1, stk_config->time2Ticks(switch_end_time - target_time));
            im->applyReplaySwitch(rem_ticks);
        }
        m_next_item_event_idx = idx;
    }
    else
    {
        m_next_item_event_idx = 0;
    }

    // Reconstruct active kart transient states at target_time without
    // re-firing past one-shot world explosions.
    resetAllKartReplayStates();
    std::map<std::pair<int, int>, bool> active_states;
    const auto& fx_list = events.m_fx_events;
    size_t fx_idx = 0;
    while (fx_idx < fx_list.size() && fx_list[fx_idx].m_time <= target_time)
    {
        const auto& ev = fx_list[fx_idx];
        if (ev.m_kind == ReplayBase::FxReplayEvent::FXK_KART_STATE &&
            ev.m_code != ReplayBase::FxReplayEvent::KSE_SHIELD_POP)
        {
            int group_code = ev.m_code;
            if (group_code == ReplayBase::FxReplayEvent::KSE_BUBBLEGUM_GOO_NOLOK)
                active_states[{ev.m_kart_index, ReplayBase::FxReplayEvent::KSE_BUBBLEGUM_GOO}] = false;
            else if (group_code == ReplayBase::FxReplayEvent::KSE_BUBBLEGUM_GOO)
                active_states[{ev.m_kart_index, ReplayBase::FxReplayEvent::KSE_BUBBLEGUM_GOO_NOLOK}] = false;
            active_states[{ev.m_kart_index, group_code}] = (ev.m_param > 0.0f);
        }
        fx_idx++;
    }
    for (const auto& kv : active_states)
    {
        if (kv.second)
            applyKartState(kv.first.first, kv.first.second, true);
    }
    m_next_fx_event_idx = fx_idx;

    // Reconstruct in-flight projectiles at target_time without triggering past impact FX.
    updateProjectiles(target_time, -1.0f, events.m_projectiles,
                      /*trigger_end_fx*/ false);

    m_last_time = target_time;
}   // seekToTime

// ----------------------------------------------------------------------------
void ReplayWorldPlayer::update(float time,
                               const ReplayBase::WorldReplayEvents& events,
                               bool play_sfx)
{
    if (events.empty())
    {
        m_last_time = time;
        return;
    }

    const float prev_time = m_last_time;
    const bool need_seek = (m_last_time < 0.0f)
                        || (time < m_last_time)
                        || (time - m_last_time > SEEK_FORWARD_THRESHOLD_SEC);
    if (need_seek)
    {
        if (m_last_time < 0.0f && time <= 0.0f &&
            m_next_item_event_idx == 0 && m_next_fx_event_idx == 0)
        {
            m_last_time = time;
        }
        else
        {
            seekToTime(time, events);
            return;
        }
    }

    const auto& item_list = events.m_item_events;
    while (m_next_item_event_idx < item_list.size() &&
           item_list[m_next_item_event_idx].m_time <= time)
    {
        applyItemEvent(item_list[m_next_item_event_idx], play_sfx);
        m_next_item_event_idx++;
    }

    const auto& fx_list = events.m_fx_events;
    while (m_next_fx_event_idx < fx_list.size() &&
           fx_list[m_next_fx_event_idx].m_time <= time)
    {
        applyFxEvent(fx_list[m_next_fx_event_idx], play_sfx);
        m_next_fx_event_idx++;
    }

    updateProjectiles(time, prev_time, events.m_projectiles,
                      /*trigger_end_fx*/ true);

    m_last_time = time;
}   // update
