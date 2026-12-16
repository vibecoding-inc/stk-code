//  SuperTuxKart - a fun racing game with go-kart
//  Copyright (C) 2015 SuperTuxKart-Team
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

#ifndef SERVER_ONLY
#include "graphics/fixed_pipeline_renderer.hpp"
#include "config/user_config.hpp"
#include "graphics/camera/camera.hpp"
#include "graphics/irr_driver.hpp"
#include "graphics/render_target.hpp"
#include "modes/world.hpp"
#include "physics/physics.hpp"
#include "utils/profiler.hpp"

#include <ISceneManager.h>
#include <IVideoDriver.h>
#ifdef __EMSCRIPTEN__
#include <chrono>
#endif

void FixedPipelineRenderer::onLoadWorld()
{
    
}

void FixedPipelineRenderer::onUnloadWorld()
{
    if (irr_driver && irr_driver->getVideoDriver())
        irr_driver->getVideoDriver()->removeAllHardwareBuffers();
}

void FixedPipelineRenderer::render(float dt, bool is_loading)
{    
    World *world = World::getWorld(); // Never NULL.
#ifdef __EMSCRIPTEN__
    auto elapsed_ms = [](const std::chrono::steady_clock::time_point& start) -> double {
        auto dur = std::chrono::steady_clock::now() - start;
        return std::chrono::duration_cast<std::chrono::nanoseconds>(dur).count() / 1e6;
    };
    auto& wasm_timing = irr_driver->getWasmFrameTiming();
    auto t_begin = std::chrono::steady_clock::now();
#endif

    irr_driver->getVideoDriver()->beginScene(/*backBuffer clear*/ true, 
                                             /*zBuffer*/ true,
                                             irr_driver->getClearColor());
#ifdef __EMSCRIPTEN__
    if (!is_loading)
        wasm_timing.begin_scene_ms += elapsed_ms(t_begin);
#endif
    
    irr_driver->getVideoDriver()->enableMaterial2D();

    RaceGUIBase *rg = world->getRaceGUI();
#ifdef __EMSCRIPTEN__
    auto t_rg_update = std::chrono::steady_clock::now();
#endif
    if (rg) rg->update(dt);
#ifdef __EMSCRIPTEN__
    if (!is_loading)
        wasm_timing.race_gui_ms += elapsed_ms(t_rg_update);
#endif


    for(unsigned int i=0; i<Camera::getNumCameras(); i++)
    {
        Camera *camera = Camera::getCamera(i);

        std::ostringstream oss;
        oss << "drawAll() for kart " << i;
        PROFILER_PUSH_CPU_MARKER(oss.str().c_str(), (i+1)*60,
                                 0x00, 0x00);
        camera->activate();
        rg->preRenderCallback(camera);   // adjusts start referee

#ifdef __EMSCRIPTEN__
        auto t_draw = std::chrono::steady_clock::now();
#endif
        irr_driver->getSceneManager()->drawAll();
#ifdef __EMSCRIPTEN__
        if (!is_loading)
            wasm_timing.draw_all_ms += elapsed_ms(t_draw);
#endif

        PROFILER_POP_CPU_MARKER();

        // Note that drawAll must be called before rendering
        // the bullet debug view, since otherwise the camera
        // is not set up properly. This is only used for
        // the bullet debug view.
        if (UserConfigParams::m_artist_debug_mode)
            Physics::get()->draw();
    }   // for i<world->getNumKarts()

    // For GEVulkanDriver
    irr_driver->getSceneManager()->setActiveCamera(NULL);

    // Set the viewport back to the full screen for race gui
    irr_driver->getVideoDriver()->setViewPort(core::recti(0, 0,
                                              UserConfigParams::m_width,
                                              UserConfigParams::m_height));

    for(unsigned int i=0; i<Camera::getNumCameras(); i++)
    {
        Camera *camera = Camera::getCamera(i);
        irr_driver->getSceneManager()->setActiveCamera(
            camera->getCameraSceneNode());
        std::ostringstream oss;
        oss << "renderPlayerView() for kart " << i;

        PROFILER_PUSH_CPU_MARKER(oss.str().c_str(), 0x00, 0x00, (i+1)*60);
#ifdef __EMSCRIPTEN__
        auto t_rg_view = std::chrono::steady_clock::now();
#endif
        rg->renderPlayerView(camera, dt);
#ifdef __EMSCRIPTEN__
        if (!is_loading)
            wasm_timing.race_gui_ms += elapsed_ms(t_rg_view);
#endif
        PROFILER_POP_CPU_MARKER();

    }  // for i<getNumKarts

    // Either render the gui, or the global elements of the race gui.
#ifdef __EMSCRIPTEN__
    auto t_gui = std::chrono::steady_clock::now();
#endif
    GUIEngine::render(dt, is_loading);
#ifdef __EMSCRIPTEN__
    if (!is_loading)
        wasm_timing.gui_ms += elapsed_ms(t_gui);
#endif

    if (irr_driver->getRenderNetworkDebug() && !is_loading)
        irr_driver->renderNetworkDebug();

    // Render the profiler
    if(UserConfigParams::m_profiler_enabled)
    {
        PROFILER_DRAW();
    }

#ifdef DEBUG
    drawDebugMeshes();
#endif

#ifdef __EMSCRIPTEN__
    auto t_end = std::chrono::steady_clock::now();
#endif
    irr_driver->getVideoDriver()->endScene();
#ifdef __EMSCRIPTEN__
    if (!is_loading)
        wasm_timing.end_scene_ms += elapsed_ms(t_end);
#endif
    
}

std::unique_ptr<RenderTarget> FixedPipelineRenderer::createRenderTarget(const irr::core::dimension2du &dimension,
                                                                        const std::string &name)
{
    return std::unique_ptr<RenderTarget>(new GL1RenderTarget(dimension, name));
}
#endif
