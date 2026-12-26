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

#include "tracks/track_preloader.hpp"

#ifndef SERVER_ONLY
#include "graphics/irr_driver.hpp"
#include "graphics/stk_tex_manager.hpp"
#include "guiengine/engine.hpp"
#include "io/file_manager.hpp"
#include "io/xml_node.hpp"
#include "tracks/track.hpp"
#include "tracks/track_manager.hpp"
#include "utils/log.hpp"
#include "utils/string_utils.hpp"
#include <IFileSystem.h>
#include <IMesh.h>
#include <ITexture.h>

#include <chrono>
#include <cstring>
#include <set>
#include <unordered_set>
#endif

// ----------------------------------------------------------------------------
TrackPreloader::TrackPreloader()
    : m_initialized(false),
      m_done(false),
      m_texture_idx(0),
      m_mesh_idx(0),
      m_total_ms(0.0)
{
}   // TrackPreloader

// ----------------------------------------------------------------------------
void TrackPreloader::begin(const std::string& track_ident)
{
#ifndef SERVER_ONLY
    if (m_initialized || track_ident.empty() || GUIEngine::isNoGraphics())
        return;

    m_initialized = true;

    Track* track = track_manager ? track_manager->getTrack(track_ident) : NULL;
    if (!track)
    {
        m_done = true;
        return;
    }

    // Keep track materials/assets cached across restarts, Watch Best, and kart changes.
    track->preloadSharedMaterials();

    m_track_root = track->getRoot();
    m_track_ident = track->getIdent();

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
        m_texture_queue.push_back(abs_path);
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
        m_mesh_queue.push_back(mesh_key);
    };

    // 1) All textures in the track directory itself.
    enqueueTexturesInDir(m_track_root);

    // 2) Inspect scene.xml to discover skybox textures, referenced library
    //    directories, and .spm models using the exact MeshCache keys STK uses.
    std::string scene_path = m_track_root + "scene.xml";
    XMLNode* root = file_manager->createXMLTree(scene_path);
    if (root && root->getName() == "scene")
    {
        std::string unique_id = StringUtils::insertValues(
            "tracks/%s", m_track_ident.c_str());
        file_manager->pushTextureSearchPath(m_track_root, unique_id);

        for (unsigned int i = 0; i < root->getNumNodes(); i++)
        {
            const XMLNode* node = root->getNode(i);
            const std::string& name = node->getName();
            if (name == "track")
            {
                std::string model;
                if (node->get("model", &model) && !model.empty())
                    enqueueMesh(m_track_root + model);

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
                        enqueueMesh(m_track_root + child_model);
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
                        m_track_root + "library/" + lib_name;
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

    if (m_texture_queue.empty() && m_mesh_queue.empty())
    {
        m_done = true;
    }
    else
    {
        Log::info("TrackPreloader",
                  "Prepared preload queue for '%s' (%u textures, %u spm meshes).",
                  m_track_ident.c_str(),
                  (unsigned)m_texture_queue.size(),
                  (unsigned)m_mesh_queue.size());
    }
#else
    (void)track_ident;
#endif
}   // begin

// ----------------------------------------------------------------------------
void TrackPreloader::step(double budget_ms)
{
#ifndef SERVER_ONLY
    if (!m_initialized || m_done || GUIEngine::isNoGraphics())
        return;

    const auto start = std::chrono::steady_clock::now();
    auto elapsedMs = [&]() -> double
    {
        return std::chrono::duration<double, std::milli>(
            std::chrono::steady_clock::now() - start).count();
    };

    // Phase 1: Decode and upload textures incrementally so mesh loads hit cache.
    while (m_texture_idx < m_texture_queue.size())
    {
        const std::string& tex_path = m_texture_queue[m_texture_idx++];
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
    if (m_texture_idx >= m_texture_queue.size() &&
        m_mesh_idx < m_mesh_queue.size() &&
        elapsedMs() < budget_ms)
    {
        std::string unique_id = StringUtils::insertValues(
            "tracks/%s", m_track_ident.c_str());
        file_manager->pushTextureSearchPath(m_track_root, unique_id);
        file_manager->pushModelSearchPath(m_track_root);

        while (m_mesh_idx < m_mesh_queue.size())
        {
            const std::string& mesh_key = m_mesh_queue[m_mesh_idx++];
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

    m_total_ms += elapsedMs();

    if (m_texture_idx >= m_texture_queue.size() &&
        m_mesh_idx >= m_mesh_queue.size())
    {
        m_done = true;
        Log::info("TrackPreloader",
                  "Finished preloading '%s' (%u textures, %u meshes in %.1f ms).",
                  m_track_ident.c_str(),
                  (unsigned)m_preloaded_textures.size(),
                  (unsigned)m_preloaded_meshes.size(),
                  m_total_ms);
    }
#else
    (void)budget_ms;
#endif
}   // step
