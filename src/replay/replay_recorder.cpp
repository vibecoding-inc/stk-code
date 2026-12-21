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

#include "replay/replay_recorder.hpp"
#include "online/wasm_time_trial_bridge.hpp"

#include "config/stk_config.hpp"
#include "io/file_manager.hpp"
#include "items/attachment.hpp"
#include "items/flyable.hpp"
#include "items/item_manager.hpp"
#include "items/powerup.hpp"
#include "items/powerup_manager.hpp"
#include "items/projectile_manager.hpp"
#include "guiengine/message_queue.hpp"
#include "karts/cannon_animation.hpp"
#include "karts/controller/player_controller.hpp"
#include "karts/ghost_kart.hpp"
#include "karts/kart.hpp"
#include "karts/rescue_animation.hpp"
#include "karts/skidding.hpp"
#include "karts/kart_gfx.hpp"
#include "modes/easter_egg_hunt.hpp"
#include "modes/linear_world.hpp"
#include "modes/world.hpp"
#include "network/network_config.hpp"
#include "network/network_player_profile.hpp"
#include "network/rewind_manager.hpp"
#include "physics/btKart.hpp"
#include "race/race_manager.hpp"
#include "tracks/track.hpp"
#include "utils/string_utils.hpp"
#include "utils/translation.hpp"

#include <algorithm>
#include <stdio.h>
#include <string>
#include <cinttypes>

ReplayRecorder *ReplayRecorder::m_replay_recorder = NULL;

//-----------------------------------------------------------------------------
/** Initialises the Replay engine
 */
ReplayRecorder::ReplayRecorder()
{
    m_complete_replay = false;
    m_incorrect_replay = false;
    m_previous_steer   = 0.0f;
    m_next_proj_id     = 1;
    m_total_proj_frames = 0;

    assert(stk_config->m_replay_max_frames >= 0);
    m_max_frames = stk_config->m_replay_max_frames;
}   // ReplayRecorder

//-----------------------------------------------------------------------------
/** Frees all stored data. */
ReplayRecorder::~ReplayRecorder()
{
}   // ~Replay

//-----------------------------------------------------------------------------
/** Reset the replay recorder. */
void ReplayRecorder::reset()
{
    m_complete_replay = false;
    m_incorrect_replay = false;
    m_transform_events.clear();
    m_physic_info.clear();
    m_bonus_info.clear();
    m_kart_replay_event.clear();
    m_world_events.clear();
    m_prev_squashed.clear();
    m_prev_bubblegum.clear();
    m_prev_bubblegum_nolok.clear();
    m_prev_rescued.clear();
    m_prev_cannon.clear();
    m_next_proj_id      = 1;
    m_total_proj_frames = 0;
    m_proj_id_to_index.clear();
    m_count_transforms.clear();
    m_last_saved_time.clear();

#ifdef DEBUG
    m_count                       = 0;
    m_count_skipped_time          = 0;
    m_count_skipped_interpolation = 0;
#endif
}   // clear

//-----------------------------------------------------------------------------
/** Initialise the replay recorder. It especially allocates memory
 *  to store the replay data.
 */
void ReplayRecorder::init()
{
    reset();
    m_transform_events.resize(RaceManager::get()->getNumberOfKarts());
    m_physic_info.resize(RaceManager::get()->getNumberOfKarts());
    m_bonus_info.resize(RaceManager::get()->getNumberOfKarts());
    m_kart_replay_event.resize(RaceManager::get()->getNumberOfKarts());

    for(unsigned int i=0; i<RaceManager::get()->getNumberOfKarts(); i++)
    {
        m_transform_events[i].resize(m_max_frames);
        m_physic_info[i].resize(m_max_frames);
        m_bonus_info[i].resize(m_max_frames);
        m_kart_replay_event[i].resize(m_max_frames);
    }

    m_count_transforms.resize(RaceManager::get()->getNumberOfKarts(), 0);
    m_last_saved_time.resize(RaceManager::get()->getNumberOfKarts(), -1.0f);
    const unsigned int n_karts = RaceManager::get()->getNumberOfKarts();
    m_prev_squashed.assign(n_karts, 0);
    m_prev_bubblegum.assign(n_karts, 0);
    m_prev_bubblegum_nolok.assign(n_karts, 0);
    m_prev_rescued.assign(n_karts, 0);
    m_prev_cannon.assign(n_karts, 0);

}   // init

//-----------------------------------------------------------------------------
/** Saves the current replay data.
 *  \param ticks Number of physics time steps - should be 1.
 */
void ReplayRecorder::update(int ticks)
{
    if (m_incorrect_replay || m_complete_replay) return;
    if (RewindManager::get() && RewindManager::get()->isRewinding()) return;

    World *world = World::getWorld();
    const bool single_player = RaceManager::get()->getNumPlayers() == 1;
    unsigned int num_karts = world->getNumKarts();

    float time = world->getTime();
    for(unsigned int i=0; i<num_karts; i++)
    {
        AbstractKart *kart = world->getKart(i);
        // If a single player give up in game menu, stop recording
        if (kart->isEliminated() && single_player) return;

        if (kart->isGhostKart()) continue;

        // Track edge-triggered transient kart states every tick (Phase 2) so
        // short states aren't missed between adaptive transform keyframes.
        if (i < m_prev_squashed.size() &&
            (!NetworkConfig::get()->isNetworking() || NetworkConfig::get()->isServer()))
        {
            const uint8_t cur_squashed = kart->isSquashed() ? 1 : 0;
            if (cur_squashed != m_prev_squashed[i])
            {
                m_prev_squashed[i] = cur_squashed;
                recordKartState((int)i, FxReplayEvent::KSE_SQUASH,
                                cur_squashed ? 1.0f : 0.0f);
            }

            const Kart* concrete_kart = dynamic_cast<const Kart*>(kart);
            const uint8_t cur_goo =
                (concrete_kart && concrete_kart->isAffectedByBubblegum()) ? 1 : 0;
            const uint8_t cur_goo_nolok =
                (cur_goo && concrete_kart->hasCaughtNolokBubblegum()) ? 1 : 0;
            if (cur_goo != m_prev_bubblegum[i] ||
                (cur_goo && cur_goo_nolok != m_prev_bubblegum_nolok[i]))
            {
                const int goo_code = (cur_goo ? cur_goo_nolok : m_prev_bubblegum_nolok[i])
                    ? FxReplayEvent::KSE_BUBBLEGUM_GOO_NOLOK
                    : FxReplayEvent::KSE_BUBBLEGUM_GOO;
                m_prev_bubblegum[i]       = cur_goo;
                m_prev_bubblegum_nolok[i] = cur_goo_nolok;
                recordKartState((int)i, goo_code, cur_goo ? 1.0f : 0.0f);
            }

            const AbstractKartAnimation* ka = kart->getKartAnimation();
            const uint8_t cur_rescued =
                (ka && dynamic_cast<const RescueAnimation*>(ka) != NULL) ? 1 : 0;
            if (cur_rescued != m_prev_rescued[i])
            {
                m_prev_rescued[i] = cur_rescued;
                recordKartState((int)i, FxReplayEvent::KSE_RESCUE,
                                cur_rescued ? 1.0f : 0.0f);
            }

            const uint8_t cur_cannon =
                (ka && dynamic_cast<const CannonAnimation*>(ka) != NULL) ? 1 : 0;
            if (cur_cannon != m_prev_cannon[i])
            {
                m_prev_cannon[i] = cur_cannon;
                recordKartState((int)i, FxReplayEvent::KSE_CANNON,
                                cur_cannon ? 1.0f : 0.0f);
            }
        }

        // Keep replay timestamps strictly monotonic across network rewinds
        if (m_last_saved_time[i] >= 0.0f && time <= m_last_saved_time[i])
            continue;
#ifdef DEBUG
        m_count++;
#endif
        // If one of the tracked kart data has significantly changed
        // for the kart, update sooner than the usual dt
        bool force_update = false;

        // Don't save directly the enum value, because any change
        // to it would break the reading of old replays
        int attachment = enumToCode(kart->getAttachment()->getType());
        int powerup_type = enumToCode(kart->getPowerup()->getType());
        int special_value = 0;

        // In egg hunt mode, use store the number of eggs found so far
        // This assumes that egg hunt mode is only available in single-player
        if (RaceManager::get()->isEggHuntMode())
        {
            EasterEggHunt *easterworld = dynamic_cast<EasterEggHunt*>(World::getWorld());
            special_value = easterworld->numberOfEggsFound();
        }

        if (attachment == -1)
        {
            Log::error("ReplayRecorder", "Unknown attachment type");
            return;
        }
        if (powerup_type == -1)
        {
            Log::error("ReplayRecorder", "Unknown powerup type");
            return;
        }

        if (m_count_transforms[i] >= 2)
        {
            BonusInfo *b_prev       = &(m_bonus_info[i][m_count_transforms[i]-1]);
            BonusInfo *b_prev2      = &(m_bonus_info[i][m_count_transforms[i]-2]);
            PhysicInfo *q_prev      = &(m_physic_info[i][m_count_transforms[i]-1]);

            // If the kart changes its steering
            if (fabsf(kart->getControls().getSteer() - m_previous_steer) >
                                            stk_config->m_replay_delta_steering)
                force_update = true;

            // If the kart starts or stops skidding
            if (kart->getSkidding()->getSkidState() != q_prev->m_skidding_state)
                force_update = true;
            // If the kart changes speed significantly
            float speed_change = fabsf(kart->getSpeed() - q_prev->m_speed);
            if ( speed_change > stk_config->m_replay_delta_speed )
            {
                if (speed_change > 4*stk_config->m_replay_delta_speed)
                    force_update = true;
                else if (speed_change > 2*stk_config->m_replay_delta_speed &&
                         time - m_last_saved_time[i] > (stk_config->m_replay_dt/8.0f))
                    force_update = true;
                else if (time - m_last_saved_time[i] > (stk_config->m_replay_dt/3.0f))
                    force_update = true;
            }

            // If the attachment has changed
            if (attachment != b_prev->m_attachment)
                  force_update = true;
    
            // If the item amount has changed
            if (kart->getNumPowerup() != b_prev->m_item_amount)
                force_update = true;

            // If the item type has changed
            if (powerup_type != b_prev->m_item_type)
                force_update = true;

            // In egg-hunt mode, if an egg has been collected
            // In battle mode, if a live has been lost/gained
            if (special_value != b_prev->m_special_value)
                force_update = true;

            // If nitro starts being used or is collected
            if (kart->getEnergy() != b_prev->m_nitro_amount &&
                b_prev->m_nitro_amount == b_prev2->m_nitro_amount)
                force_update = true;

            // If nitro stops being used
            // (also generates an extra transform on collection,
            //  should be negligible and better than heavier checks)
            if (kart->getEnergy() == b_prev->m_nitro_amount &&
                b_prev->m_nitro_amount != b_prev2->m_nitro_amount)
                force_update = true;

            // If close to the end of the race, reduce the time step
            // for extra precision
            // TODO : fast updates when close to the last egg in egg hunt
            if (RaceManager::get()->isLinearRaceMode())
            {
                float full_distance = RaceManager::get()->getNumLaps()
                        * Track::getCurrentTrack()->getTrackLength();

                const LinearWorld *linearworld = dynamic_cast<LinearWorld*>(World::getWorld());
                if (full_distance + DISTANCE_MAX_UPDATES >= linearworld->getOverallDistance(i) &&
                    full_distance <= linearworld->getOverallDistance(i) + DISTANCE_FAST_UPDATES)
                {
                    if (fabsf(full_distance - linearworld->getOverallDistance(i)) < DISTANCE_MAX_UPDATES)
                        force_update = true;
                    else if (time - m_last_saved_time[i] > (stk_config->m_replay_dt/5.0f))
                        force_update = true;
                }
            }
        }


        if ( time - m_last_saved_time[i] < (stk_config->m_replay_dt - stk_config->ticks2Time(1)) &&
            !force_update)
        {
#ifdef DEBUG
            m_count_skipped_time++;
#endif
            continue;
        }

        m_previous_steer = kart->getControls().getSteer();
        m_last_saved_time[i] = time;
        m_count_transforms[i]++;
        if (m_count_transforms[i] >= m_transform_events[i].size())
        {
            // Only print this message once.
            if (m_count_transforms[i] == m_transform_events[i].size())
            {
                Log::warn("ReplayRecorder", "Can't store more events for kart %s.",
                    kart->getIdent().c_str());
                m_incorrect_replay = single_player;
            }
            continue;
        }
        TransformEvent *p      = &(m_transform_events[i][m_count_transforms[i]-1]);
        PhysicInfo *q          = &(m_physic_info[i][m_count_transforms[i]-1]);
        BonusInfo *b           = &(m_bonus_info[i][m_count_transforms[i]-1]);
        KartReplayEvent *r     = &(m_kart_replay_event[i][m_count_transforms[i]-1]);

        p->m_time              = World::getWorld()->getTime();
        p->m_transform.setOrigin(kart->getXYZ());
        p->m_transform.setRotation(kart->getVisualRotation());

        q->m_speed             = kart->getSpeed();
        q->m_steer             = kart->getSteerPercent();
        const int num_wheels = kart->getVehicle()->getNumWheels();
        for (int j = 0; j < 4; j++)
        {
            if (j > num_wheels || num_wheels == 0)
                q->m_suspension_length[j] = 0.0f;
            else
            {
                q->m_suspension_length[j] = kart->getVehicle()
                    ->getWheelInfo(j).m_raycastInfo.m_suspensionLength;
            }
        }
        q->m_skidding_state    = kart->getSkidding()->getSkidState();

        b->m_attachment        = attachment;
        b->m_nitro_amount      = kart->getEnergy();
        b->m_item_amount       = kart->getNumPowerup();
        b->m_item_type         = powerup_type;
        b->m_special_value     = special_value;

        //Only saves distance if recording a linear race
        if (RaceManager::get()->isLinearRaceMode())
        {
            const LinearWorld *linearworld = dynamic_cast<LinearWorld*>(World::getWorld());
            r->m_distance = linearworld->getOverallDistance(kart->getWorldKartId());
        }
        else
            r->m_distance = 0.0f;

        if (kart->getKartGFX())
        {
            kart->getKartGFX()->getGFXStatus(&(r->m_nitro_usage),
                &(r->m_zipper_usage), &(r->m_skidding_effect), &(r->m_red_skidding));
        }
        else
        {
            r->m_nitro_usage = 0;
            r->m_zipper_usage = false;
            r->m_skidding_effect = 0;
            r->m_red_skidding = false;
        }
        r->m_jumping = kart->isJumping();
    }   // for i

    if (!NetworkConfig::get()->isServer() &&
        world->getPhase() == World::RESULT_DISPLAY_PHASE && !m_complete_replay)
    {
        m_complete_replay = true;
        save();
    }
}   // update

//-----------------------------------------------------------------------------
void ReplayRecorder::pruneFutureItemEvents(float time)
{
    auto& events = m_world_events.m_item_events;
    while (!events.empty() && events.back().m_time > time)
        events.pop_back();
}   // pruneFutureItemEvents

//-----------------------------------------------------------------------------
void ReplayRecorder::recordItemCollect(int item_id, int world_kart_id,
                                       ItemState::ItemType type,
                                       float return_sec)
{
    if (m_incorrect_replay || m_complete_replay) return;
    if (RewindManager::get() && RewindManager::get()->isRewinding()) return;
    World* world = World::getWorld();
    if (!world) return;

    const int code = enumToCode(type);
    if (code < 0) return;

    const float time = world->getTime();
    pruneFutureItemEvents(time);
    if (m_world_events.m_item_events.size() >= MAX_REPLAY_ITEM_EVENTS)
        return;

    ItemReplayEvent ev;
    ev.m_type       = ItemReplayEvent::IRE_COLLECT;
    ev.m_time       = time;
    ev.m_item_id    = item_id;
    ev.m_kart_index = world_kart_id;
    ev.m_item_code  = code;
    ev.m_duration   = return_sec;
    m_world_events.m_item_events.push_back(ev);
}   // recordItemCollect

//-----------------------------------------------------------------------------
void ReplayRecorder::recordItemDrop(int item_id, int world_kart_id,
                                    ItemState::ItemType type,
                                    const Vec3& xyz, const Vec3& normal)
{
    if (m_incorrect_replay || m_complete_replay) return;
    if (RewindManager::get() && RewindManager::get()->isRewinding()) return;
    World* world = World::getWorld();
    if (!world) return;

    const int code = enumToCode(type);
    if (code < 0) return;

    const float time = world->getTime();
    pruneFutureItemEvents(time);
    if (m_world_events.m_item_events.size() >= MAX_REPLAY_ITEM_EVENTS)
        return;

    ItemReplayEvent ev;
    ev.m_type       = ItemReplayEvent::IRE_DROP;
    ev.m_time       = time;
    ev.m_item_id    = item_id;
    ev.m_kart_index = world_kart_id;
    ev.m_item_code  = code;
    ev.m_xyz        = xyz;
    ev.m_normal     = normal;
    m_world_events.m_item_events.push_back(ev);
}   // recordItemDrop

//-----------------------------------------------------------------------------
void ReplayRecorder::recordItemSwitch(float duration_sec)
{
    if (m_incorrect_replay || m_complete_replay) return;
    if (RewindManager::get() && RewindManager::get()->isRewinding()) return;
    World* world = World::getWorld();
    if (!world) return;

    const float time = world->getTime();
    pruneFutureItemEvents(time);
    if (m_world_events.m_item_events.size() >= MAX_REPLAY_ITEM_EVENTS)
        return;

    ItemReplayEvent ev;
    ev.m_type     = ItemReplayEvent::IRE_SWITCH;
    ev.m_time     = time;
    ev.m_duration = duration_sec;
    m_world_events.m_item_events.push_back(ev);
}   // recordItemSwitch

//-----------------------------------------------------------------------------
void ReplayRecorder::pruneFutureFxEvents(float time)
{
    auto& events = m_world_events.m_fx_events;
    while (!events.empty() && events.back().m_time > time)
        events.pop_back();
}   // pruneFutureFxEvents

//-----------------------------------------------------------------------------
void ReplayRecorder::recordWorldFx(int fx_code, const Vec3& xyz)
{
    if (m_incorrect_replay || m_complete_replay) return;
    if (RewindManager::get() && RewindManager::get()->isRewinding()) return;
    World* world = World::getWorld();
    if (!world) return;

    const float time = world->getTime();
    pruneFutureFxEvents(time);
    if (m_world_events.m_fx_events.size() >= MAX_REPLAY_FX_EVENTS)
        return;

    FxReplayEvent ev;
    ev.m_kind = FxReplayEvent::FXK_WORLD_FX;
    ev.m_time = time;
    ev.m_code = fx_code;
    ev.m_xyz  = xyz;
    m_world_events.m_fx_events.push_back(ev);
}   // recordWorldFx

//-----------------------------------------------------------------------------
void ReplayRecorder::recordKartState(int world_kart_id, int state_code,
                                     float param)
{
    if (m_incorrect_replay || m_complete_replay) return;
    if (RewindManager::get() && RewindManager::get()->isRewinding()) return;
    World* world = World::getWorld();
    if (!world) return;

    const float time = world->getTime();
    pruneFutureFxEvents(time);
    if (m_world_events.m_fx_events.size() >= MAX_REPLAY_FX_EVENTS)
        return;

    FxReplayEvent ev;
    ev.m_kind       = FxReplayEvent::FXK_KART_STATE;
    ev.m_time       = time;
    ev.m_kart_index = world_kart_id;
    ev.m_code       = state_code;
    ev.m_param      = param;
    m_world_events.m_fx_events.push_back(ev);
}   // recordKartState

//-----------------------------------------------------------------------------
uint32_t ReplayRecorder::recordProjectileSpawn(PowerupManager::PowerupType type,
                                               int world_kart_id,
                                               const Vec3& xyz,
                                               const btQuaternion& rot)
{
    if (m_incorrect_replay || m_complete_replay) return 0;
    if (RewindManager::get() && RewindManager::get()->isRewinding()) return 0;
    World* world = World::getWorld();
    if (!world) return 0;

    const int powerup_code = enumToCode(type);
    if (powerup_code <= 0) return 0;
    if (m_world_events.m_projectiles.size() >= MAX_REPLAY_PROJECTILES ||
        m_total_proj_frames >= MAX_REPLAY_PROJECTILE_FRAMES)
        return 0;

    const float time = world->getTime();
    const uint32_t pid = m_next_proj_id++;

    ProjectileReplayTrack track;
    track.m_proj_id      = pid;
    track.m_powerup_code = powerup_code;
    track.m_owner_kart   = world_kart_id;
    track.m_spawn_time   = time;
    track.m_end_time     = time;
    track.m_end_reason   = ProjectileReplayTrack::END_EXPIRED;
    track.m_ended        = false;

    ProjectileReplayFrame f;
    f.m_time = time;
    f.m_xyz  = xyz;
    f.m_rot  = rot;
    track.m_frames.push_back(f);
    m_total_proj_frames++;

    const size_t idx = m_world_events.m_projectiles.size();
    m_world_events.m_projectiles.push_back(std::move(track));
    m_proj_id_to_index[pid] = idx;
    return pid;
}   // recordProjectileSpawn

//-----------------------------------------------------------------------------
void ReplayRecorder::sampleProjectiles()
{
    if (m_incorrect_replay || m_complete_replay) return;
    if (RewindManager::get() && RewindManager::get()->isRewinding()) return;
    if (NetworkConfig::get()->isNetworking() && !NetworkConfig::get()->isServer())
        return;

    World* world = World::getWorld();
    ProjectileManager* pm = ProjectileManager::get();
    if (!world || !pm) return;

    const float time = world->getTime();
    // ~15 Hz keyframe sampling for smooth projectile playback at low size cost.
    const float PROJ_SAMPLE_DT = 1.0f / 15.0f;

    const auto& active = pm->getActiveProjectiles();
    for (const auto& kv : active)
    {
        const std::shared_ptr<Flyable>& fly = kv.second;
        if (!fly || !fly->hasServerState())
            continue;
        const uint32_t pid = fly->getReplayProjId();
        if (pid == 0)
            continue;

        auto it = m_proj_id_to_index.find(pid);
        if (it == m_proj_id_to_index.end())
            continue;

        ProjectileReplayTrack& track = m_world_events.m_projectiles[it->second];
        if (track.m_ended)
            continue;
        if (m_total_proj_frames >= MAX_REPLAY_PROJECTILE_FRAMES)
            break;

        if (!track.m_frames.empty())
        {
            const float last_t = track.m_frames.back().m_time;
            if (time <= last_t || (time - last_t) < PROJ_SAMPLE_DT)
                continue;
        }

        ProjectileReplayFrame f;
        f.m_time = time;
        f.m_xyz  = fly->getXYZ();
        f.m_rot  = fly->getRotation();
        track.m_frames.push_back(f);
        track.m_end_time = time;
        m_total_proj_frames++;
    }
}   // sampleProjectiles

//-----------------------------------------------------------------------------
void ReplayRecorder::recordProjectileEnd(uint32_t proj_id, int end_reason,
                                         const Vec3& xyz,
                                         const btQuaternion& rot)
{
    if (proj_id == 0 || m_incorrect_replay || m_complete_replay) return;
    if (RewindManager::get() && RewindManager::get()->isRewinding()) return;
    World* world = World::getWorld();
    if (!world) return;

    auto it = m_proj_id_to_index.find(proj_id);
    if (it == m_proj_id_to_index.end())
        return;

    ProjectileReplayTrack& track = m_world_events.m_projectiles[it->second];
    if (track.m_ended)
        return;

    const float time = world->getTime();
    track.m_end_time   = std::max(track.m_spawn_time, time);
    track.m_end_reason = end_reason;
    track.m_ended      = true;

    if (track.m_frames.empty() || track.m_frames.back().m_time < track.m_end_time)
    {
        if (m_total_proj_frames < MAX_REPLAY_PROJECTILE_FRAMES)
        {
            ProjectileReplayFrame f;
            f.m_time = track.m_end_time;
            f.m_xyz  = xyz;
            f.m_rot  = rot;
            track.m_frames.push_back(f);
            m_total_proj_frames++;
        }
    }
    else
    {
        track.m_frames.back().m_xyz = xyz;
        track.m_frames.back().m_rot = rot;
    }
}   // recordProjectileEnd

//-----------------------------------------------------------------------------
/** Compute the replay's UID ; partly based on race data ; partly randomly
 */
uint64_t ReplayRecorder::computeUID(float min_time)
{
    uint64_t unique_identifier = 0;

    // First store some basic replay data
    int min_time_uid = (int) (min_time*1000);
    min_time_uid = min_time_uid%60000;

    int day, month, year;
    StkTime::getDate(&day, &month, &year);
    uint64_t date_uid = year%10;
    date_uid = date_uid*12 + (month-1);;
    date_uid = date_uid*31 + (day-1);

    int reverse = RaceManager::get()->getReverseTrack() ? 1 : 0;
    unique_identifier += reverse;
    unique_identifier += RaceManager::get()->getDifficulty()*2;
    unique_identifier += (RaceManager::get()->getNumLaps()-1)*8;
    unique_identifier += min_time_uid*160;
    unique_identifier += date_uid*9600000;

    // Add a random value to make sure the identifier is unique
    // and use it to make the non-random part non-obvious
    // using magic and arbitrary constants

    int random = rand()%9998 + 2; //avoid 0 and 1
    unique_identifier += random*47;
    unique_identifier *= random*10000;
    unique_identifier += (10000-random);

    return unique_identifier;
}

//-----------------------------------------------------------------------------
/** Shared replay file writer used by both client save() and server saveToFile().
 */
bool ReplayRecorder::writeReplayFile(bool full_path, float* out_min_time)
{
    const World *world = World::getWorld();
    if (!world || !Track::getCurrentTrack())
        return false;

    const unsigned int num_karts = world->getNumKarts();
    float min_time = 99999.99f;
    bool found_finish_time = false;
    for (unsigned int k = 0; k < num_karts; k++)
    {
        const AbstractKart *kart = world->getKart(k);
        if (kart->isGhostKart()) continue;
        float cur_time = kart->getFinishTime();
        if (kart->hasFinishedRace() && !kart->isEliminated() && cur_time > 0.0f && cur_time < min_time)
        {
            min_time = cur_time;
            found_finish_time = true;
        }
    }
    if (!found_finish_time)
    {
        // Fallback for non-linear / all-DNF races so min_time is still valid
        for (unsigned int k = 0; k < num_karts; k++)
        {
            const AbstractKart *kart = world->getKart(k);
            if (kart->isGhostKart()) continue;
            float cur_time = kart->getFinishTime();
            if (cur_time > 0.0f && cur_time < min_time)
                min_time = cur_time;
        }
        if (min_time >= 99999.98f)
            min_time = std::max(0.0f, world->getTime());
    }

    if (out_min_time)
        *out_min_time = min_time;

    FILE *fd = openReplayFile(/*writeable*/true, full_path);
    if (!fd)
    {
        Log::error("ReplayRecorder", "Can't open '%s' for writing - "
            "can't save replay data.", getReplayFilename().c_str());
        return false;
    }

    fprintf(fd, "version: %d\n", getCurrentReplayVersion());
    fprintf(fd, "stk_version: %s\n", STK_VERSION);

    unsigned int player_count = 0;
    for (unsigned int real_karts = 0; real_karts < num_karts; real_karts++)
    {
        const AbstractKart *kart = world->getKart(real_karts);
        if (kart->isGhostKart()) continue;

        // XML encode the username to handle Unicode
        fprintf(fd, "kart: %s %s\n", kart->getIdent().c_str(),
                StringUtils::xmlEncode(kart->getController()->getName()).c_str());

        float kart_color = 0.0f;
        bool has_npp_color = false;
        int global_player_id = RaceManager::get()->getKartGlobalPlayerId(real_karts);
        if (global_player_id >= 0 &&
            (unsigned int)global_player_id < RaceManager::get()->getNumPlayers())
        {
            if (auto npp = RaceManager::get()->getKartInfo((unsigned int)global_player_id)
                    .getNetworkPlayerProfile().lock())
            {
                kart_color = npp->getDefaultKartColor();
                has_npp_color = true;
            }
        }
        if (!has_npp_color && kart->getController()->isPlayerController())
        {
            if (StateManager::get()->getActivePlayer(player_count) &&
                StateManager::get()->getActivePlayer(player_count)->getConstProfile())
            {
                kart_color = StateManager::get()->getActivePlayer(player_count)
                    ->getConstProfile()->getDefaultKartColor();
            }
            player_count++;
        }
        fprintf(fd, "kart_color: %f\n", kart_color);
    }

    m_last_uid = computeUID(min_time);

    int num_laps = RaceManager::get()->getNumLaps();
    if (num_laps == 9999) num_laps = 0; // no lap in that race mode

    fprintf(fd, "kart_list_end\n");
    fprintf(fd, "reverse: %d\n",    (int)RaceManager::get()->getReverseTrack());
    fprintf(fd, "difficulty: %d\n", RaceManager::get()->getDifficulty());
    fprintf(fd, "mode: %s\n",       RaceManager::get()->getMinorModeName().c_str());
    fprintf(fd, "track: %s\n",      Track::getCurrentTrack()->getIdent().c_str());
    fprintf(fd, "laps: %d\n",       num_laps);
    fprintf(fd, "min_time: %f\n",   min_time);
    fprintf(fd, "replay_uid: %" PRIu64 "\n", m_last_uid);

    for (unsigned int k = 0; k < num_karts; k++)
    {
        if (world->getKart(k)->isGhostKart()) continue;

        const unsigned int num_transforms =
            (k < m_count_transforms.size())
                ? std::min(m_max_frames, m_count_transforms[k])
                : 0;

        fprintf(fd, "size:     %d\n", num_transforms);

        for (unsigned int i = 0; i < num_transforms; i++)
        {
            const TransformEvent *p  = &(m_transform_events[k][i]);
            const PhysicInfo *q      = &(m_physic_info[k][i]);
            const BonusInfo *b      = &(m_bonus_info[k][i]);
            const KartReplayEvent *r = &(m_kart_replay_event[k][i]);
            fprintf(fd, "%f  %f %f %f  %f %f %f %f  %f  %f  %f %f %f %f %d  %d %f %d %d %d  %f %d %d %d %d %d\n",
                    p->m_time,
                    p->m_transform.getOrigin().getX(),
                    p->m_transform.getOrigin().getY(),
                    p->m_transform.getOrigin().getZ(),
                    p->m_transform.getRotation().getX(),
                    p->m_transform.getRotation().getY(),
                    p->m_transform.getRotation().getZ(),
                    p->m_transform.getRotation().getW(),
                    q->m_speed,
                    q->m_steer,
                    q->m_suspension_length[0],
                    q->m_suspension_length[1],
                    q->m_suspension_length[2],
                    q->m_suspension_length[3],
                    q->m_skidding_state,
                    b->m_attachment,
                    b->m_nitro_amount,
                    b->m_item_amount,
                    b->m_item_type,
                    b->m_special_value,
                    r->m_distance,
                    r->m_nitro_usage,
                    (int)r->m_zipper_usage,
                    r->m_skidding_effect,
                    (int)r->m_red_skidding,
                    (int)r->m_jumping
                );
        }   // for i
    }

    // Write optional v4 trailing extension sections (ignored by legacy v4 readers).
    const ItemManager* im = Track::getCurrentTrack()->getItemManager();
    if (im && im->usedRandomArenaItems())
    {
        m_world_events.m_has_item_seed = true;
        m_world_events.m_item_seed     = ItemManager::getRandomSeed();
    }

    if (!m_world_events.empty())
    {
        // Map world kart ids to dense 0-based recorded kart indices.
        std::vector<int> world_to_recorded(num_karts, -1);
        int rec_idx = 0;
        for (unsigned int k = 0; k < num_karts; k++)
        {
            if (world->getKart(k)->isGhostKart()) continue;
            world_to_recorded[k] = rec_idx++;
        }

        fprintf(fd, "ext_version: %u\n", REPLAY_EXT_VERSION);

        const size_t item_line_count =
            (m_world_events.m_has_item_seed ? 1 : 0) +
            m_world_events.m_item_events.size();
        if (item_line_count > 0)
        {
            fprintf(fd, "section: item_events %u\n", (unsigned int)item_line_count);
            if (m_world_events.m_has_item_seed)
            {
                fprintf(fd, "R %u\n", (unsigned int)m_world_events.m_item_seed);
            }
            for (const auto& ev : m_world_events.m_item_events)
            {
                int mapped_kart = -1;
                if (ev.m_kart_index >= 0 &&
                    (unsigned int)ev.m_kart_index < world_to_recorded.size())
                {
                    mapped_kart = world_to_recorded[ev.m_kart_index];
                }

                switch (ev.m_type)
                {
                    case ItemReplayEvent::IRE_COLLECT:
                        fprintf(fd, "C %f %d %d %d %f\n",
                                ev.m_time, ev.m_item_id, mapped_kart,
                                ev.m_item_code, ev.m_duration);
                        break;
                    case ItemReplayEvent::IRE_DROP:
                        fprintf(fd, "D %f %d %d %d %f %f %f %f %f %f\n",
                                ev.m_time, ev.m_item_code, ev.m_item_id,
                                mapped_kart,
                                ev.m_xyz.getX(), ev.m_xyz.getY(), ev.m_xyz.getZ(),
                                ev.m_normal.getX(), ev.m_normal.getY(), ev.m_normal.getZ());
                        break;
                    case ItemReplayEvent::IRE_SWITCH:
                        fprintf(fd, "S %f %f\n", ev.m_time, ev.m_duration);
                        break;
                }
            }
        }

        if (!m_world_events.m_fx_events.empty())
        {
            fprintf(fd, "section: fx_events %u\n",
                    (unsigned int)m_world_events.m_fx_events.size());
            for (const auto& ev : m_world_events.m_fx_events)
            {
                if (ev.m_kind == FxReplayEvent::FXK_WORLD_FX)
                {
                    fprintf(fd, "E %f %d %f %f %f\n",
                            ev.m_time, ev.m_code,
                            ev.m_xyz.getX(), ev.m_xyz.getY(), ev.m_xyz.getZ());
                }
                else
                {
                    int mapped_kart = -1;
                    if (ev.m_kart_index >= 0 &&
                        (unsigned int)ev.m_kart_index < world_to_recorded.size())
                    {
                        mapped_kart = world_to_recorded[ev.m_kart_index];
                    }
                    fprintf(fd, "K %f %d %d %f\n",
                            ev.m_time, mapped_kart, ev.m_code, ev.m_param);
                }
            }
        }

        size_t proj_line_count = 0;
        for (const auto& tr : m_world_events.m_projectiles)
        {
            if (!tr.m_frames.empty())
                proj_line_count += 1 + tr.m_frames.size();
        }
        if (proj_line_count > 0)
        {
            fprintf(fd, "section: projectiles %u\n",
                    (unsigned int)proj_line_count);
            for (const auto& tr : m_world_events.m_projectiles)
            {
                if (tr.m_frames.empty())
                    continue;
                int mapped_owner = -1;
                if (tr.m_owner_kart >= 0 &&
                    (unsigned int)tr.m_owner_kart < world_to_recorded.size())
                {
                    mapped_owner = world_to_recorded[tr.m_owner_kart];
                }
                const float end_t = tr.m_ended
                    ? tr.m_end_time
                    : tr.m_frames.back().m_time;
                const int end_r = tr.m_ended
                    ? tr.m_end_reason
                    : (int)ProjectileReplayTrack::END_EXPIRED;
                fprintf(fd, "P %u %d %d %f %f %d\n",
                        (unsigned int)tr.m_proj_id,
                        tr.m_powerup_code,
                        mapped_owner,
                        tr.m_spawn_time,
                        end_t,
                        end_r);
                for (const auto& f : tr.m_frames)
                {
                    fprintf(fd, "F %u %f %f %f %f %f %f %f %f\n",
                            (unsigned int)tr.m_proj_id,
                            f.m_time,
                            f.m_xyz.getX(), f.m_xyz.getY(), f.m_xyz.getZ(),
                            f.m_rot.getX(), f.m_rot.getY(),
                            f.m_rot.getZ(), f.m_rot.getW());
                }
            }
        }
    }

    fclose(fd);
    return true;
}   // writeReplayFile

//-----------------------------------------------------------------------------
/** Saves the replay data directly to an explicit full path (for headless servers).
 */
bool ReplayRecorder::saveToFile(const std::string& full_path)
{
    if (full_path.empty() || !World::getWorld())
        return false;

    bool has_frames = false;
    for (unsigned int count : m_count_transforms)
    {
        if (count > 0)
        {
            has_frames = true;
            break;
        }
    }
    if (!has_frames)
        return false;

    m_filename = full_path;
    bool ok = writeReplayFile(/*full_path*/true);
    if (ok)
        m_complete_replay = true;
    return ok;
}   // saveToFile

//-----------------------------------------------------------------------------
/** Saves the replay data stored in the internal data structures.
 */
void ReplayRecorder::save()
{
    if (m_incorrect_replay || !m_complete_replay)
    {
        MessageQueue::add(MessageQueue::MT_ERROR,
            _("Incomplete replay file will not be saved."));
        return;
    }

#ifdef DEBUG
    Log::debug("ReplayRecorder", "%d frames, %d removed because of"
        "frequency compression", m_count, m_count_skipped_time);
#endif
    const World *world           = World::getWorld();
    const unsigned int num_karts = world->getNumKarts();
    float min_time = 99999.99f;
    for (unsigned int k = 0; k < num_karts; k++)
    {
        if (world->getKart(k)->isGhostKart()) continue;
        float cur_time = world->getKart(k)->getFinishTime();
        if (cur_time < min_time)
            min_time = cur_time;
    }

    int day, month, year;
    StkTime::getDate(&day, &month, &year);
    std::string time = StringUtils::toString(min_time);
    std::replace(time.begin(), time.end(), '.', '_');
    std::ostringstream oss;
    oss << Track::getCurrentTrack()->getIdent() << "_" << year << month << day
        << "_" << num_karts << "_" << time << ".replay";
    m_filename = oss.str();

    if (!writeReplayFile(/*full_path*/false, &min_time))
        return;

    if (WasmTimeTrialBridge::get()->isChallengeMode())
    {
        std::string player_kart;
        float player_kart_color = 0.0f;
        for (unsigned int k = 0; k < num_karts; k++)
        {
            const AbstractKart *kart = world->getKart(k);
            if (kart->isGhostKart()) continue;
            player_kart = kart->getIdent();
            if (kart->getController()->isPlayerController() &&
                StateManager::get()->getActivePlayer(0) &&
                StateManager::get()->getActivePlayer(0)->getConstProfile())
            {
                player_kart_color = StateManager::get()->getActivePlayer(0)
                    ->getConstProfile()->getDefaultKartColor();
            }
            break;
        }
        if (!player_kart.empty())
        {
            WasmTimeTrialBridge::get()->submitCompletedRun(
                file_manager->getReplayDir() + getReplayFilename(),
                player_kart,
                player_kart_color,
                min_time,
                (int)getCurrentReplayVersion());
        }
    }
    else
    {
        core::stringw msg = _("Replay saved in \"%s\".",
            StringUtils::utf8ToWide(file_manager->getReplayDir() + getReplayFilename()));
        MessageQueue::add(MessageQueue::MT_GENERIC, msg);
    }
}   // save

/* Returns an encoding value for a given attachment type.
 * The internal values of the enum for attachments may change if attachments
 * are introduced, removed or even reordered. To avoid compatibility issues
 * with previous replay files, we add a layer to encode an enum semantical
 * value the same way, independently of its internal value.
 * \param type : the type of attachment to encode */

int ReplayRecorder::enumToCode (Attachment::AttachmentType type)
{
    int code =
        (type == Attachment::ATTACH_NOTHING)          ? 0 :
        (type == Attachment::ATTACH_PARACHUTE)        ? 1 :
        (type == Attachment::ATTACH_ANVIL)            ? 2 :
        (type == Attachment::ATTACH_BOMB)             ? 3 :
        (type == Attachment::ATTACH_SWATTER)          ? 4 :
        (type == Attachment::ATTACH_BUBBLEGUM_SHIELD) ? 5 :
                                                       -1 ;

    return code;
} // enumToCode

/* Returns an encoding value for a given item type
 * \param type : the type of item to encode */

int ReplayRecorder::enumToCode (PowerupManager::PowerupType type)
{
    int code =
        (type == PowerupManager::POWERUP_NOTHING)    ? 0 :
        (type == PowerupManager::POWERUP_BUBBLEGUM)  ? 1 :
        (type == PowerupManager::POWERUP_CAKE)       ? 2 :
        (type == PowerupManager::POWERUP_BOWLING)    ? 3 :
        (type == PowerupManager::POWERUP_ZIPPER)     ? 4 :
        (type == PowerupManager::POWERUP_PLUNGER)    ? 5 :
        (type == PowerupManager::POWERUP_SWITCH)     ? 6 :
        (type == PowerupManager::POWERUP_SWATTER)    ? 7 :
        (type == PowerupManager::POWERUP_RUBBERBALL) ? 8 :
        (type == PowerupManager::POWERUP_PARACHUTE)  ? 9 :
                                                      -1 ;

    return code;
} // enumToCode

/* Returns the attachment enum value for a given replay code */
Attachment::AttachmentType ReplayRecorder::codeToEnumAttach (int code)
{
    Attachment::AttachmentType type =
        (code == 0) ? Attachment::ATTACH_NOTHING          :
        (code == 1) ? Attachment::ATTACH_PARACHUTE        :
        (code == 2) ? Attachment::ATTACH_ANVIL            :
        (code == 3) ? Attachment::ATTACH_BOMB             :
        (code == 4) ? Attachment::ATTACH_SWATTER          :
        (code == 5) ? Attachment::ATTACH_BUBBLEGUM_SHIELD :
                      Attachment::ATTACH_NOTHING ;

    return type;
} // codeToEnumAttach

/* Returns the item enum value for a given replay code */
PowerupManager::PowerupType ReplayRecorder::codeToEnumItem (int code)
{
    PowerupManager::PowerupType type =
        (code == 0) ? PowerupManager::POWERUP_NOTHING    :
        (code == 1) ? PowerupManager::POWERUP_BUBBLEGUM  :
        (code == 2) ? PowerupManager::POWERUP_CAKE       :
        (code == 3) ? PowerupManager::POWERUP_BOWLING    :
        (code == 4) ? PowerupManager::POWERUP_ZIPPER     :
        (code == 5) ? PowerupManager::POWERUP_PLUNGER    :
        (code == 6) ? PowerupManager::POWERUP_SWITCH     :
        (code == 7) ? PowerupManager::POWERUP_SWATTER    :
        (code == 8) ? PowerupManager::POWERUP_RUBBERBALL :
        (code == 9) ? PowerupManager::POWERUP_PARACHUTE  :
                      PowerupManager::POWERUP_NOTHING ;

    return type;
} // codeToEnumItem

/* Returns an encoding value for a given track ItemState::ItemType */
int ReplayRecorder::enumToCode (ItemState::ItemType type)
{
    int code =
        (type == ItemState::ITEM_BONUS_BOX)       ? 0 :
        (type == ItemState::ITEM_BANANA)          ? 1 :
        (type == ItemState::ITEM_NITRO_BIG)       ? 2 :
        (type == ItemState::ITEM_NITRO_SMALL)     ? 3 :
        (type == ItemState::ITEM_BUBBLEGUM)       ? 4 :
        (type == ItemState::ITEM_BUBBLEGUM_NOLOK) ? 5 :
        (type == ItemState::ITEM_EASTER_EGG)      ? 6 :
                                                   -1 ;
    return code;
} // enumToCode(ItemState::ItemType)

/* Returns the ItemState::ItemType enum value for a given replay code */
ItemState::ItemType ReplayRecorder::codeToEnumTrackItem (int code)
{
    ItemState::ItemType type =
        (code == 0) ? ItemState::ITEM_BONUS_BOX       :
        (code == 1) ? ItemState::ITEM_BANANA          :
        (code == 2) ? ItemState::ITEM_NITRO_BIG       :
        (code == 3) ? ItemState::ITEM_NITRO_SMALL     :
        (code == 4) ? ItemState::ITEM_BUBBLEGUM       :
        (code == 5) ? ItemState::ITEM_BUBBLEGUM_NOLOK :
        (code == 6) ? ItemState::ITEM_EASTER_EGG      :
                      ItemState::ITEM_BONUS_BOX ;
    return type;
} // codeToEnumTrackItem
