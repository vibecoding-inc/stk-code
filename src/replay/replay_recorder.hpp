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

#ifndef HEADER_REPLAY_RECORDER_HPP
#define HEADER_REPLAY_RECORDER_HPP

#include "items/attachment.hpp"
#include "items/item.hpp"
#include "items/powerup_manager.hpp"
#include "karts/controller/kart_control.hpp"
#include "replay/replay_base.hpp"

#include <unordered_map>
#include <vector>

/**
  * \ingroup replay
  */
class ReplayRecorder : public ReplayBase
{
private:
    std::string m_filename;

    /** A separate vector of Replay Events for all transforms. */
    std::vector< std::vector<TransformEvent> > m_transform_events;

    /** A separate vector of Replay Events for all physic info. */
    std::vector< std::vector<PhysicInfo> > m_physic_info;

    /** A separate vector of Replay Events for all item/nitro info. */
    std::vector< std::vector<BonusInfo> > m_bonus_info;

    /** A separate vector of Replay Events for all other events. */
    std::vector< std::vector<KartReplayEvent> > m_kart_replay_event;

    /** Trailing v4 world events (items, FX/kart states, projectiles). */
    WorldReplayEvents m_world_events;

    /** Per-kart edge-detection state for Phase 2 transient kart states. */
    std::vector<uint8_t> m_prev_squashed;
    std::vector<uint8_t> m_prev_bubblegum;
    std::vector<uint8_t> m_prev_bubblegum_nolok;
    std::vector<uint8_t> m_prev_rescued;
    std::vector<uint8_t> m_prev_cannon;

    /** Phase 3 projectile tracking state. */
    uint32_t                              m_next_proj_id;
    size_t                                m_total_proj_frames;
    std::unordered_map<uint32_t, size_t>  m_proj_id_to_index;

    void pruneFutureItemEvents(float time);
    void pruneFutureFxEvents(float time);

    /** Time at which a transform was saved for the last time. */
    std::vector<float> m_last_saved_time;

    /** Counts the number of transform events for each kart. */
    std::vector<unsigned int> m_count_transforms;

    /** Static pointer to the one instance of the replay object. */
    static ReplayRecorder *m_replay_recorder;

    bool  m_complete_replay;

    bool  m_incorrect_replay;

    unsigned int m_max_frames;

    // Stores the steering value at the previous transform.
    // Used to trigger the recording of new transforms.
    float m_previous_steer = 0.0f;

    const float DISTANCE_FAST_UPDATES = 10.0f;

    const float DISTANCE_MAX_UPDATES = 1.0f;

    uint64_t m_last_uid;

#ifdef DEBUG
    /** Counts overall number of events stored. */
    unsigned int m_count;

    /** Counts number of events skipped due to minimum time between events. */
    unsigned int m_count_skipped_time;

    /** Counts number of events skipped due to interpolation. */
    unsigned int m_count_skipped_interpolation;
#endif

    /** Compute the replay's UID ; partly based on race data ; partly randomly */
    uint64_t computeUID(float min_time);

    /** Shared implementation that writes the current replay buffers to disk. */
    bool  writeReplayFile(bool full_path, float* out_min_time = NULL);


          ReplayRecorder();
         ~ReplayRecorder();
public:
    void  init();
    void  reset();
    void  save();
    /** Saves the current replay buffers directly to \p full_path (used by
     *  headless multiplayer servers). Returns true if the file was written. */
    bool  saveToFile(const std::string& full_path);
    void  update(int ticks);

    unsigned int getReplayVersion() const { return getCurrentReplayVersion(); }
    const uint64_t getLastUID() { return m_last_uid; }
    bool isCompleteReplay() const { return m_complete_replay; }
    bool isIncorrectReplay() const { return m_incorrect_replay; }
    unsigned int getNumRecordedKarts() const
                            { return (unsigned int)m_count_transforms.size(); }
    unsigned int getTransformCount(unsigned int kart_index) const
    {
        return kart_index < m_count_transforms.size()
             ? m_count_transforms[kart_index] : 0;
    }
    const std::vector<TransformEvent>& getTransformEvents(unsigned int kart_index) const
                                         { return m_transform_events[kart_index]; }
    const std::vector<PhysicInfo>& getPhysicInfo(unsigned int kart_index) const
                                              { return m_physic_info[kart_index]; }
    const std::vector<BonusInfo>& getBonusInfo(unsigned int kart_index) const
                                               { return m_bonus_info[kart_index]; }
    const std::vector<KartReplayEvent>& getKartReplayEvents(unsigned int kart_index) const
                                        { return m_kart_replay_event[kart_index]; }
    const WorldReplayEvents& getWorldEvents() const
                                        { return m_world_events; }

    void recordItemCollect(int item_id, int world_kart_id,
                           ItemState::ItemType type, float return_sec);
    void recordItemDrop(int item_id, int world_kart_id,
                        ItemState::ItemType type,
                        const Vec3& xyz, const Vec3& normal);
    void recordItemSwitch(float duration_sec);

    void recordWorldFx(int fx_code, const Vec3& xyz);
    void recordKartState(int world_kart_id, int state_code, float param);

    uint32_t recordProjectileSpawn(PowerupManager::PowerupType type,
                                   int world_kart_id,
                                   const Vec3& xyz,
                                   const btQuaternion& rot);
    void sampleProjectiles();
    void recordProjectileEnd(uint32_t proj_id, int end_reason,
                             const Vec3& xyz, const btQuaternion& rot);

    /** Functions to encode and decode attahcments and item types,
        so that the stored value is independent from internal
        representation and resilient to such changes. */
    static int enumToCode (Attachment::AttachmentType type);
    static int enumToCode (PowerupManager::PowerupType type);
    static int enumToCode (ItemState::ItemType type);
    static Attachment::AttachmentType codeToEnumAttach (int code);
    static PowerupManager::PowerupType codeToEnumItem (int code);
    static ItemState::ItemType codeToEnumTrackItem (int code);

    // ------------------------------------------------------------------------
    /** Creates a new instance of the replay object. */
    static void create() {
        assert(!m_replay_recorder);
        m_replay_recorder = new ReplayRecorder();
    }
    // ------------------------------------------------------------------------
    /** Returns the instance of the replay object. Returns NULL if no
     *  recorder is available, i.e. recording can be disabled. */
    static ReplayRecorder *get() { return m_replay_recorder; }
    // ------------------------------------------------------------------------
    /** Delete the instance of the replay object. */
    static void destroy() { delete m_replay_recorder; m_replay_recorder=NULL; }
    // ------------------------------------------------------------------------
    /** Returns the filename that was opened. */
    virtual const std::string& getReplayFilename(int replay_file_number = 1) const { return m_filename; }
    // ------------------------------------------------------------------------
};   // ReplayRecorder

#endif

