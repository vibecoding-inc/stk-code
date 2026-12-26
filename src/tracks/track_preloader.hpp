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

#ifndef HEADER_TRACK_PRELOADER_HPP
#define HEADER_TRACK_PRELOADER_HPP

#include <cstddef>
#include <string>
#include <vector>

namespace irr
{
    namespace scene { class IMesh; }
    namespace video { class ITexture; }
}

/**
 * Incremental, frame-budgeted preloader for a single track's textures and
 * `.spm` meshes so track entry hits warm Irrlicht/STK caches without stalling
 * the browser main thread during Kart Selection.
 *
 * On `SERVER_ONLY` builds, all methods are safe no-ops.
 */
class TrackPreloader
{
private:
    bool                               m_initialized;
    bool                               m_done;
    std::string                        m_track_root;
    std::string                        m_track_ident;
    std::vector<std::string>           m_texture_queue;
    size_t                             m_texture_idx;
    std::vector<std::string>           m_mesh_queue;
    size_t                             m_mesh_idx;
    std::vector<irr::video::ITexture*> m_preloaded_textures;
    std::vector<irr::scene::IMesh*>    m_preloaded_meshes;
    double                             m_total_ms;

public:
    TrackPreloader();

    /** Prepares the texture/mesh preload queue for `track_ident` (idempotent). */
    void begin(const std::string& track_ident);

    /** Preloads a time-budgeted slice of track textures and meshes per frame. */
    void step(double budget_ms = 6.0);

    int  getPreloadedTextureCount() const { return (int)m_preloaded_textures.size(); }
    int  getPreloadedMeshCount() const { return (int)m_preloaded_meshes.size(); }
    bool isDone() const { return m_done; }
};

#endif // HEADER_TRACK_PRELOADER_HPP
