//  SuperTuxKart - a fun racing game with go-kart
//  Copyright (C) 2014-2015 SuperTuxKart-Team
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

#include "states_screens/race_gui_multitouch.hpp"

using namespace irr;

#include <algorithm>
#include <cmath>

#include "config/user_config.hpp"
#include "graphics/camera/camera.hpp"
#include "graphics/camera/camera_debug.hpp"
#include "graphics/2dutils.hpp"
#include "graphics/irr_driver.hpp"
#include "graphics/material.hpp"
#include "guiengine/scalable_font.hpp"
#include "input/device_manager.hpp"
#include "input/multitouch_device.hpp"
#include "items/powerup.hpp"
#include "karts/abstract_kart.hpp"
#include "karts/controller/kart_control.hpp"
#include "modes/world.hpp"
#include "network/protocols/client_lobby.hpp"
#include "race/race_manager.hpp"
#include "states_screens/race_gui_base.hpp"

#include <IrrlichtDevice.h>

//-----------------------------------------------------------------------------
/** The multitouch GUI constructor
 */
RaceGUIMultitouch::RaceGUIMultitouch(RaceGUIBase* race_gui)
{
    m_race_gui = race_gui;
    m_gui_action = false;
    m_is_spectator_mode = false;
    m_is_tilt_mode = false;
    m_height = 0;
    m_steering_wheel_tex = NULL;
    m_steering_wheel_tex_mask_up = NULL;
    m_steering_wheel_tex_mask_down = NULL;
    m_accelerator_tex = NULL;
    m_accelerator_handle_tex = NULL;
    m_pause_tex = NULL;
    m_nitro_tex = NULL;
    m_nitro_empty_tex = NULL;
    m_wing_mirror_tex = NULL;
    m_thunderbird_reset_tex = NULL;
    m_drift_tex = NULL;
    m_gyro_tex = NULL;
    m_bg_button_tex = NULL;
    m_bg_button_focus_tex = NULL;
    m_gui_action_tex = NULL;
    m_up_tex = NULL;
    m_down_tex = NULL;
    m_screen_tex = NULL;

    m_device = input_manager->getDeviceManager()->getMultitouchDevice();

    init();
}   // RaceGUIMultitouch

//-----------------------------------------------------------------------------
/** The multitouch GUI destructor
 */
RaceGUIMultitouch::~RaceGUIMultitouch()
{
    close();
}   // ~RaceGUIMultitouch

//-----------------------------------------------------------------------------
/** Sets the multitouch race gui to its initial state
 */
void RaceGUIMultitouch::reset()
{
    if (m_device != NULL)
    {
        m_device->reset();
    }
}   // reset

//-----------------------------------------------------------------------------
/** Recreate multitouch race gui when config was changed
 */
void RaceGUIMultitouch::recreate()
{
    close();
    reset();
    init();
}   // recreate


//-----------------------------------------------------------------------------
/** Clears all previously created buttons in the multitouch device
 */
void RaceGUIMultitouch::close()
{
    if (m_device != NULL)
    {
        m_device->clearButtons();
    }
    
    if (m_device->isAccelerometerActive())
    {
        m_device->deactivateAccelerometer();
    }

    if (m_device->isGyroscopeActive())
    {
        m_device->deactivateGyroscope();
    }
}   // close

//-----------------------------------------------------------------------------
/** Initializes multitouch race gui
 */
void RaceGUIMultitouch::init()
{
    if (UserConfigParams::m_multitouch_scale > 1.6f)
    {
        UserConfigParams::m_multitouch_scale = 1.6f;
    }
    else if (UserConfigParams::m_multitouch_scale < 0.8f)
    {
        UserConfigParams::m_multitouch_scale = 0.8f;
    }
    
    m_steering_wheel_tex = irr_driver->getTexture(FileManager::GUI_ICON, 
                                                  "android/steering_wheel.png");
    m_accelerator_tex = irr_driver->getTexture(FileManager::GUI_ICON,
                                               "android/accelerator.png");
    m_accelerator_handle_tex = irr_driver->getTexture(FileManager::GUI_ICON,
                                               "android/accelerator_handle.png");
    m_pause_tex = irr_driver->getTexture(FileManager::GUI_ICON, "android/pause.png");
    m_nitro_tex = irr_driver->getTexture(FileManager::GUI_ICON, "android/nitro.png");
    m_nitro_empty_tex = irr_driver->getTexture(FileManager::GUI_ICON, 
                                                     "android/nitro_empty.png");
    m_wing_mirror_tex = irr_driver->getTexture(FileManager::GUI_ICON, 
                                                     "android/wing_mirror.png");
    m_thunderbird_reset_tex = irr_driver->getTexture(FileManager::GUI_ICON, 
                                               "android/thunderbird_reset.png");
    m_drift_tex = irr_driver->getTexture(FileManager::GUI_ICON, "android/drift.png");
    m_gyro_tex = irr_driver->getTexture(FileManager::GUI_ICON, "android/gyroscope_icon.png");
    m_bg_button_tex = irr_driver->getTexture(FileManager::GUI_ICON, 
                                                  "android/blur_bg_button.png");
    m_bg_button_focus_tex = irr_driver->getTexture(FileManager::GUI_ICON, 
                                            "android/blur_bg_button_focus.png");
    m_gui_action_tex = irr_driver->getTexture(FileManager::GUI_ICON,"challenge.png");
    m_up_tex = irr_driver->getTexture(FileManager::GUI_ICON, "up.png");
    m_down_tex = irr_driver->getTexture(FileManager::GUI_ICON, "down.png");
    m_screen_tex = irr_driver->getTexture(FileManager::GUI_ICON, "screen_other.png");
    m_steering_wheel_tex_mask_up = irr_driver->getTexture(FileManager::GUI_ICON,
                                        "android/steering_wheel_mask_up.png");
    m_steering_wheel_tex_mask_down = irr_driver->getTexture(FileManager::GUI_ICON,
                                        "android/steering_wheel_mask_down.png");

    auto cl = LobbyProtocol::get<ClientLobby>();

    if (RaceManager::get()->isWatchingReplay())
    {
        createReplayWatchGUI();
        m_is_spectator_mode = true;
        m_is_tilt_mode = false;
    }
    else if (cl && cl->isSpectator())
    {
        createSpectatorGUI();
        m_is_spectator_mode = true;
        m_is_tilt_mode = false;
    }
    else
    {
        m_is_spectator_mode = false;
        createRaceGUI();
    }
}

//-----------------------------------------------------------------------------
/** Determines the look of multitouch race GUI interface
 */
void RaceGUIMultitouch::createRaceGUI()
{
    if (m_device == NULL)
        return;
        
    bool use_tilt = false;
    if (UserConfigParams::m_multitouch_controls == MULTITOUCH_CONTROLS_ACCELEROMETER)
    {
        m_device->activateAccelerometer();
        use_tilt = m_device->isAccelerometerActive();
    }
    else if (UserConfigParams::m_multitouch_controls == MULTITOUCH_CONTROLS_GYROSCOPE)
    {
        m_device->activateAccelerometer();
        m_device->activateGyroscope();
        use_tilt = m_device->isAccelerometerActive() && m_device->isGyroscopeActive();
        if (!use_tilt)
        {
            m_device->deactivateAccelerometer();
            m_device->deactivateGyroscope();
        }
    }

    const float scale = UserConfigParams::m_multitouch_scale;
    const bool use_arcade =
        (UserConfigParams::m_multitouch_controls == MULTITOUCH_CONTROLS_ARCADE);
    m_is_tilt_mode = use_tilt;

    const int full_w = irr_driver->getActualScreenSize().Width;
    const int right_padding = std::max(0, (int)irr_driver->getDevice()->getRightPadding());
    int w = full_w;
    if (w - right_padding > 0)
        w -= right_padding;

    const int h = irr_driver->getActualScreenSize().Height;
    const int top_padding = std::max(0, (int)irr_driver->getDevice()->getTopPadding());
    const int bottom_padding = std::max(0, (int)irr_driver->getDevice()->getBottomPadding());
    const int h_bottom = std::max(1, h - bottom_padding);
    const float btn_size = 0.125f * h * scale;
    const float btn2_size = 0.35f * h * scale;
    const float margin = 0.075f * h * scale;
    const float margin_top = 0.3f * h;
    const float col_size = (btn_size + margin);

    const float small_ratio = 0.75f;
    const float btn_small_size = small_ratio * btn_size;
    const float margin_small = small_ratio * margin;
    const float col_small_size = small_ratio * col_size;

    float left_padding = 0.0f;
    if (irr_driver->getDevice()->getLeftPadding() > 0)
        left_padding = irr_driver->getDevice()->getLeftPadding();

    if (use_arcade)
    {
        const float usable_w = (float)std::max(1, w - (int)left_padding);
        const float edge_margin = 0.45f * margin;
        const float gap = 0.55f * margin;

        // Large side-by-side steering pads with zero dead gap between them
        const float steer_w = std::min(0.20f * h * scale, usable_w * 0.21f);
        const float steer_h = std::min(0.22f * h * scale, (float)h_bottom * 0.36f);
        const float steer_y = h_bottom - edge_margin - steer_h;

        // Ergonomic right-hand L-arc: large Drift at corner, Nitro above,
        // Fire/Zipper beside Drift.
        const float drift_size = std::min(btn_size * 1.35f, usable_w * 0.16f);
        const float action_size = std::min(btn_size * 1.15f, usable_w * 0.14f);

        float left_x = left_padding + edge_margin;
        float right_x = left_x + steer_w;
        float drift_x = w - margin - drift_size;
        float drift_y = h_bottom - edge_margin - drift_size;
        float nitro_x = w - margin - action_size;
        float nitro_y = drift_y - gap - action_size;
        float fire_x = drift_x - gap - action_size;
        float fire_y = h_bottom - edge_margin - action_size;

        if (UserConfigParams::m_multitouch_inverted)
        {
            left_x = w - edge_margin - 2.0f * steer_w;
            right_x = left_x + steer_w;
            drift_x = left_padding + margin;
            nitro_x = left_padding + margin;
            fire_x = drift_x + drift_size + gap;
        }

        const int hit_pad_y = (int)(steer_h * 0.30f);
        const int hit_pad_outer = (int)(steer_w * 0.25f);
        const int steer_hit_top = std::max(0, (int)steer_y - hit_pad_y);
        const int steer_hit_h = std::max(1, h - steer_hit_top);
        const int split_x = (int)right_x;

        m_device->addButton(BUTTON_LEFT,
                            int(left_x), int(steer_y),
                            int(steer_w), int(steer_h));
        if (!UserConfigParams::m_multitouch_inverted)
        {
            m_device->setLastButtonHitbox(0, steer_hit_top,
                                          std::max(1, split_x), steer_hit_h);
        }
        else
        {
            const int hit_left = std::max(0, (int)left_x - hit_pad_outer);
            m_device->setLastButtonHitbox(hit_left, steer_hit_top,
                                          std::max(1, split_x - hit_left),
                                          steer_hit_h);
        }

        m_device->addButton(BUTTON_RIGHT,
                            int(right_x), int(steer_y),
                            int(steer_w), int(steer_h));
        if (!UserConfigParams::m_multitouch_inverted)
        {
            const int hit_right = std::min(full_w, (int)(right_x + steer_w) + hit_pad_outer);
            m_device->setLastButtonHitbox(split_x, steer_hit_top,
                                          std::max(1, hit_right - split_x),
                                          steer_hit_h);
        }
        else
        {
            m_device->setLastButtonHitbox(split_x, steer_hit_top,
                                          std::max(1, full_w - split_x),
                                          steer_hit_h);
        }

        // Countdown-only startup boost button in lower-center
        const float boost_size = std::min(btn_size * 1.30f, usable_w * 0.16f);
        const float boost_x = left_padding + (usable_w - boost_size) * 0.5f;
        const float boost_y = h_bottom - edge_margin - boost_size;
        const int boost_pad = (int)(boost_size * 0.25f);
        m_device->addButton(BUTTON_UP,
                            int(boost_x), int(boost_y),
                            int(boost_size), int(boost_size));
        m_device->setLastButtonHitbox(std::max(0, int(boost_x) - boost_pad),
                                      std::max(0, int(boost_y) - boost_pad),
                                      int(boost_size) + 2 * boost_pad,
                                      int(boost_size) + 2 * boost_pad);

        // Top bar: Pause, Rescue, and Look Back (out of thumb zone)
        const float top_x = std::max(margin_top, left_padding + margin_small);
        m_device->addButton(BUTTON_ESCAPE,
                            int(top_x), int(top_padding + margin_small),
                            int(btn_small_size), int(btn_small_size));
        m_device->addButton(BUTTON_RESCUE,
                            int(top_x + col_small_size), int(top_padding + margin_small),
                            int(btn_small_size), int(btn_small_size));
        m_device->addButton(BUTTON_LOOK_BACKWARDS,
                            int(top_x + 2 * col_small_size), int(top_padding + margin_small),
                            int(btn_small_size), int(btn_small_size));

        // Right-hand (or inverted left-hand) action cluster with generous,
        // non-overlapping hitboxes meeting seamlessly at the gaps.
        const int action_pad = (int)(gap * 0.5f);
        const int mid_y = (int)(nitro_y + action_size + gap * 0.5f);
        const int mid_x = !UserConfigParams::m_multitouch_inverted
            ? (int)(fire_x + action_size + gap * 0.5f)
            : (int)(drift_x + drift_size + gap * 0.5f);

        m_device->addButton(BUTTON_NITRO,
                            int(nitro_x), int(nitro_y),
                            int(action_size), int(action_size));
        {
            const int hx = !UserConfigParams::m_multitouch_inverted
                ? std::max(0, int(nitro_x) - action_pad)
                : 0;
            const int hy = std::max(0, int(nitro_y) - action_pad);
            const int hr = !UserConfigParams::m_multitouch_inverted
                ? full_w
                : std::min(full_w, int(nitro_x + action_size) + action_pad);
            m_device->setLastButtonHitbox(hx, hy,
                                          std::max(1, hr - hx),
                                          std::max(1, mid_y - hy));
        }

        m_device->addButton(BUTTON_SKIDDING,
                            int(drift_x), int(drift_y),
                            int(drift_size), int(drift_size));
        {
            const int hx = !UserConfigParams::m_multitouch_inverted ? mid_x : 0;
            const int hr = !UserConfigParams::m_multitouch_inverted ? full_w : mid_x;
            m_device->setLastButtonHitbox(hx, mid_y,
                                          std::max(1, hr - hx),
                                          std::max(1, h - mid_y));
        }

        m_device->addButton(BUTTON_FIRE,
                            int(fire_x), int(fire_y),
                            int(action_size), int(action_size));
        {
            const int hx = !UserConfigParams::m_multitouch_inverted
                ? std::max(0, int(fire_x) - action_pad)
                : mid_x;
            const int hy = std::max(0, int(fire_y) - action_pad);
            const int hr = !UserConfigParams::m_multitouch_inverted
                ? mid_x
                : std::min(full_w, int(fire_x + action_size) + action_pad);
            m_device->setLastButtonHitbox(hx, hy,
                                          std::max(1, hr - hx),
                                          std::max(1, h - hy));
        }

        m_height = (unsigned int)std::max(0, h - int(nitro_y)) +
                   (unsigned int)(margin * 0.5f);
        return;
    }

    if (use_tilt)
    {
        // Two-thumb split Gyroscope / Tilt HUD with auto-gas:
        // Left thumb = large Drift (+ compact Brake above),
        // Right thumb = large Nitro + Fire/Zipper side-by-side,
        // Lower-center = countdown-only start boost (replaced by tilt bar in race),
        // Top bar = Pause, Rescue, Look Back, and 1-tap Gyro Recenter.
        const float usable_w = (float)std::max(1, w - (int)left_padding);
        const float edge_margin = 0.45f * margin;
        const float gap = 0.55f * margin;

        const float drift_size = std::min(btn_size * 1.45f, usable_w * 0.18f);
        const float brake_size = std::min(btn_small_size * 1.15f, usable_w * 0.12f);
        const float nitro_size = std::min(btn_size * 1.35f, usable_w * 0.16f);
        const float fire_size  = std::min(btn_size * 1.25f, usable_w * 0.15f);

        float drift_x = left_padding + margin;
        float drift_y = h_bottom - edge_margin - drift_size;
        float brake_x = drift_x + (drift_size - brake_size) * 0.5f;
        float brake_y = drift_y - gap - brake_size;

        float nitro_x = w - margin - nitro_size;
        float nitro_y = h_bottom - margin - nitro_size;
        float fire_x  = nitro_x - gap - fire_size;
        float fire_y  = h_bottom - margin - fire_size;

        if (UserConfigParams::m_multitouch_inverted)
        {
            drift_x = w - margin - drift_size;
            brake_x = drift_x + (drift_size - brake_size) * 0.5f;
            nitro_x = left_padding + margin;
            fire_x  = nitro_x + nitro_size + gap;
        }

        const int action_pad = (int)(gap * 0.5f);
        const int mid_brake_y = (int)(brake_y + brake_size + gap * 0.5f);
        const int mid_right_x = !UserConfigParams::m_multitouch_inverted
            ? (int)(fire_x + fire_size + gap * 0.5f)
            : (int)(nitro_x + nitro_size + gap * 0.5f);

        // Left thumb: huge Drift + compact Brake above
        m_device->addButton(BUTTON_SKIDDING,
                            int(drift_x), int(drift_y),
                            int(drift_size), int(drift_size));
        {
            const int hx = !UserConfigParams::m_multitouch_inverted
                ? 0
                : std::max(0, int(drift_x) - action_pad);
            const int hr = !UserConfigParams::m_multitouch_inverted
                ? std::min(full_w, int(drift_x + drift_size) + action_pad)
                : full_w;
            m_device->setLastButtonHitbox(hx, mid_brake_y,
                                          std::max(1, hr - hx),
                                          std::max(1, h - mid_brake_y));
        }

        m_device->addButton(BUTTON_DOWN,
                            int(brake_x), int(brake_y),
                            int(brake_size), int(brake_size));
        {
            const int hx = !UserConfigParams::m_multitouch_inverted
                ? 0
                : std::max(0, int(brake_x) - action_pad);
            const int hy = std::max(0, int(brake_y) - action_pad);
            const int hr = !UserConfigParams::m_multitouch_inverted
                ? std::min(full_w, int(brake_x + brake_size) + action_pad)
                : full_w;
            m_device->setLastButtonHitbox(hx, hy,
                                          std::max(1, hr - hx),
                                          std::max(1, mid_brake_y - hy));
        }

        // Right thumb: large Nitro + Fire/Zipper side-by-side
        m_device->addButton(BUTTON_NITRO,
                            int(nitro_x), int(nitro_y),
                            int(nitro_size), int(nitro_size));
        {
            const int hx = !UserConfigParams::m_multitouch_inverted ? mid_right_x : 0;
            const int hy = std::max(0, int(nitro_y) - action_pad);
            const int hr = !UserConfigParams::m_multitouch_inverted ? full_w : mid_right_x;
            m_device->setLastButtonHitbox(hx, hy,
                                          std::max(1, hr - hx),
                                          std::max(1, h - hy));
        }

        m_device->addButton(BUTTON_FIRE,
                            int(fire_x), int(fire_y),
                            int(fire_size), int(fire_size));
        {
            const int hx = !UserConfigParams::m_multitouch_inverted
                ? std::max(0, int(fire_x) - action_pad)
                : mid_right_x;
            const int hy = std::max(0, int(fire_y) - action_pad);
            const int hr = !UserConfigParams::m_multitouch_inverted
                ? mid_right_x
                : std::min(full_w, int(fire_x + fire_size) + action_pad);
            m_device->setLastButtonHitbox(hx, hy,
                                          std::max(1, hr - hx),
                                          std::max(1, h - hy));
        }

        // Countdown-only startup boost button in lower-center
        const float boost_size = std::min(btn_size * 1.30f, usable_w * 0.16f);
        const float boost_x = left_padding + (usable_w - boost_size) * 0.5f;
        const float boost_y = h_bottom - edge_margin - boost_size;
        const int boost_pad = (int)(boost_size * 0.25f);
        m_device->addButton(BUTTON_UP,
                            int(boost_x), int(boost_y),
                            int(boost_size), int(boost_size));
        m_device->setLastButtonHitbox(std::max(0, int(boost_x) - boost_pad),
                                      std::max(0, int(boost_y) - boost_pad),
                                      int(boost_size) + 2 * boost_pad,
                                      int(boost_size) + 2 * boost_pad);

        // Top bar: Pause, Rescue, Look Back, and 1-tap Gyro Recenter
        const float top_x = std::max(margin_top, left_padding + margin_small);
        m_device->addButton(BUTTON_ESCAPE,
                            int(top_x), int(top_padding + margin_small),
                            int(btn_small_size), int(btn_small_size));
        m_device->addButton(BUTTON_RESCUE,
                            int(top_x + col_small_size), int(top_padding + margin_small),
                            int(btn_small_size), int(btn_small_size));
        m_device->addButton(BUTTON_LOOK_BACKWARDS,
                            int(top_x + 2 * col_small_size), int(top_padding + margin_small),
                            int(btn_small_size), int(btn_small_size));
        if (UserConfigParams::m_multitouch_controls == MULTITOUCH_CONTROLS_GYROSCOPE)
        {
            m_device->addButton(BUTTON_CUSTOM,
                                int(top_x + 3 * col_small_size), int(top_padding + margin_small),
                                int(btn_small_size), int(btn_small_size),
                                onRecenterGyroPress);
        }

        const float right_top_y = std::min(nitro_y, fire_y);
        m_height = (unsigned int)std::max(0, h - int(right_top_y)) +
                   (unsigned int)(margin * 0.5f);
        return;
    }

    float first_column_x = w - 2 * col_size;
    float second_column_x = w - 1 * col_size;
    float steering_wheel_margin = 0.6f * margin;
    float steering_wheel_x = steering_wheel_margin;
    steering_wheel_x += left_padding;
    float steering_wheel_y = h_bottom - steering_wheel_margin - btn2_size;

    if (UserConfigParams::m_multitouch_inverted)
    {
        first_column_x = margin + 1 * col_size + left_padding;
        second_column_x = margin + left_padding;
        steering_wheel_x = w - btn2_size - steering_wheel_margin;
    }

    m_height = (unsigned int)(2 * col_size + margin / 2) + bottom_padding;

    m_device->addButton(BUTTON_STEERING,
                        int(steering_wheel_x), int(steering_wheel_y),
                        int(btn2_size), int(btn2_size));

    m_device->addButton(BUTTON_ESCAPE,
                        int(margin_top), int(top_padding + margin_small),
                        int(btn_small_size), int(btn_small_size));
    m_device->addButton(BUTTON_RESCUE,
                        int(margin_top + col_small_size), int(top_padding + margin_small),
                        int(btn_small_size), int(btn_small_size));
    m_device->addButton(BUTTON_NITRO,
                        int(second_column_x), int(h_bottom - 2 * col_size),
                        int(btn_size), int(btn_size));
    m_device->addButton(BUTTON_SKIDDING,
                        int(second_column_x), int(h_bottom - 1 * col_size),
                        int(btn_size), int(btn_size));
    m_device->addButton(BUTTON_FIRE,
                        int(first_column_x),  int(h_bottom - 2 * col_size),
                        int(btn_size), int(btn_size));
    m_device->addButton(BUTTON_LOOK_BACKWARDS,
                        int(first_column_x), int(h_bottom - 1 * col_size),
                        int(btn_size), int(btn_size));
} // createRaceGUI

//-----------------------------------------------------------------------------
/** Determines the look of spectator GUI interface
 */
void RaceGUIMultitouch::createSpectatorGUI()
{
    if (m_device == NULL)
        return;
        
    const float scale = UserConfigParams::m_multitouch_scale;

    const int h = irr_driver->getActualScreenSize().Height;
    const int top_padding = std::max(0, (int)irr_driver->getDevice()->getTopPadding());
    const int bottom_padding = std::max(0, (int)irr_driver->getDevice()->getBottomPadding());
    const int left_padding = std::max(0, (int)irr_driver->getDevice()->getLeftPadding());
    const int h_bottom = std::max(1, h - bottom_padding);
    const float btn_size = 0.125f * h * scale;
    const float margin = 0.075f * h * scale;
    const float margin_top = 0.3f * h;

    const float small_ratio = 0.75f;
    const float btn_small_size = small_ratio * btn_size;
    const float margin_small = small_ratio * margin;
    
    m_height = (unsigned int)(btn_size + 2 * margin) + bottom_padding;
    
    m_device->addButton(BUTTON_ESCAPE,
                        int(margin_top), int(top_padding + margin_small),
                        int(btn_small_size), int(btn_small_size));
                        
    m_device->addButton(BUTTON_CUSTOM,
                    int(left_padding + margin), int(h_bottom - margin - btn_size),
                    int(btn_size), int(btn_size), onCustomButtonPress);
    
    m_device->addButton(BUTTON_CUSTOM,
                    int(left_padding + margin * 2 + btn_size), int(h_bottom - margin - btn_size),
                    int(btn_size), int(btn_size), onCustomButtonPress);
                    
    m_device->addButton(BUTTON_CUSTOM,
                    int(left_padding + margin * 3 + btn_size * 2), int(h_bottom - margin - btn_size),
                    int(btn_size), int(btn_size), onCustomButtonPress);

    m_device->addButton(BUTTON_CUSTOM,
                    int(left_padding + margin * 4 + btn_size * 3), int(h_bottom - margin - btn_size),
                    int(btn_size), int(btn_size), onCustomButtonPress);
} // createSpectatorGUI

//-----------------------------------------------------------------------------
/** Minimal touch HUD for watch-only replay mode: only exposes Pause so
 *  mobile players get an unobstructed replay view and can jump to Race Now.
 */
void RaceGUIMultitouch::createReplayWatchGUI()
{
    if (m_device == NULL)
        return;

    const float scale = UserConfigParams::m_multitouch_scale;
    const int h = irr_driver->getActualScreenSize().Height;
    const int top_padding = std::max(0, (int)irr_driver->getDevice()->getTopPadding());
    const float btn_size = 0.125f * h * scale;
    const float margin = 0.075f * h * scale;
    const float margin_top = 0.3f * h;
    const float small_ratio = 0.75f;
    const float btn_small_size = small_ratio * btn_size;
    const float margin_small = small_ratio * margin;

    m_height = 0;

    m_device->addButton(BUTTON_ESCAPE,
                        int(margin_top), int(top_padding + margin_small),
                        int(btn_small_size), int(btn_small_size));
} // createReplayWatchGUI

//-----------------------------------------------------------------------------
/** Callback function when custom button is pressed
 */
void RaceGUIMultitouch::onCustomButtonPress(unsigned int button_id, 
                                            bool pressed)
{
    if (!pressed)
        return;
        
    auto cl = LobbyProtocol::get<ClientLobby>();
    
    if (!cl || !cl->isSpectator())
        return;

    switch (button_id)
    {
    case 1:
        cl->changeSpectateTarget(PA_STEER_LEFT, Input::MAX_VALUE,
                                 Input::IT_KEYBOARD);
        break;
    case 2:
        cl->changeSpectateTarget(PA_STEER_RIGHT, Input::MAX_VALUE,
                                 Input::IT_KEYBOARD);
        break;
    case 3:
        cl->changeSpectateTarget(PA_LOOK_BACK, Input::MAX_VALUE,
                                 Input::IT_KEYBOARD);
        break;
    case 4:
        cl->changeSpectateTarget(PA_ACCEL, Input::MAX_VALUE,
                                 Input::IT_KEYBOARD);
        break;
    }
}

//-----------------------------------------------------------------------------
/** Callback function when the top-bar gyro recenter button is pressed.
 */
void RaceGUIMultitouch::onRecenterGyroPress(unsigned int button_id,
                                            bool pressed)
{
    (void)button_id;
    if (!pressed)
        return;

    MultitouchDevice* device = input_manager->getDeviceManager()->getMultitouchDevice();
    if (device != NULL)
    {
        device->recenterOrientation();
    }
}

//-----------------------------------------------------------------------------
/** Draws the buttons for multitouch race GUI.
 *  \param kart The kart for which to show the data.
 *  \param viewport The viewport to use.
 *  \param scaling Which scaling to apply to the buttons.
 */
void RaceGUIMultitouch::draw(const AbstractKart* kart,
                             const core::recti &viewport,
                             const core::vector2df &scaling)
{
#ifndef SERVER_ONLY
    if (m_device == NULL)
        return;

    for (unsigned int i = 0; i < m_device->getButtonsCount(); i++)
    {
        MultitouchButton* button = m_device->getButton(i);

        core::rect<s32> btn_pos(button->x, button->y, button->x + button->width,
                                button->y + button->height);
                                
        core::rect<s32> btn_pos_bg((int)(button->x - button->width * 0.2f),
                                   (int)(button->y - button->height * 0.2f),
                                   (int)(button->x + button->width * 1.2f),
                                   (int)(button->y + button->height * 1.2f));
                                   
        const core::position2d<s32> pos_zero = core::position2d<s32>(0,0);

        if (button->type == MultitouchButtonType::BUTTON_STEERING)
        {
            video::SColor color((unsigned)-1);
            video::ITexture* btn_texture = m_steering_wheel_tex;
            core::rect<s32> coords(pos_zero, btn_texture->getSize());
            draw2DImageRotationColor(btn_texture, btn_pos, coords, NULL,
                (button->axis_y >= 0 ? -1 : 1) * button->axis_x, color);
            AbstractKart* k = NULL;
            Camera* c = Camera::getActiveCamera();
            if (c)
                k = c->getKart();
            if (k)
            {
                float accel = k->getControls().getAccel();
                core::rect<s32> mask_coords(pos_zero, m_steering_wheel_tex_mask_up->getSize());
                color.setAlpha(core::clamp((int)(accel >= 0.0f ? accel * 128.0f : 0), 0, 255));
                draw2DImageRotationColor(m_steering_wheel_tex_mask_up, btn_pos, mask_coords, NULL,
                    (button->axis_y >= 0 ? -1 : 1) * button->axis_x, color);
                color.setAlpha(k->getControls().getBrake() ? 128 : 0);
                draw2DImageRotationColor(m_steering_wheel_tex_mask_down, btn_pos, mask_coords, NULL,
                    (button->axis_y >= 0 ? -1 : 1) * button->axis_x, color);
            }
            // float x = (float)(button->x) + (float)(button->width) / 2.0f *
            //                                          (button->axis_x + 1.0f);
            // float y = (float)(button->y) + (float)(button->height) / 2.0f *
            //                                          (button->axis_y + 1.0f);
            // float w = (float)(button->width) / 20.0f;
            // float h = (float)(button->height) / 20.0f;

            // core::rect<s32> pos2(int(round(x - w)), int(round(y - h)),
            //                      int(round(x + w)), int(round(y + h)));

            // draw2DImage(btn_texture, pos2, coords, NULL, NULL, true);
        }
        else if (button->type == MultitouchButtonType::BUTTON_UP_DOWN)
        {
            video::ITexture* btn_texture = m_accelerator_tex;
            core::rect<s32> coords(pos_zero, btn_texture->getSize());
            draw2DImage(btn_texture, btn_pos, coords, NULL, NULL, true);
            AbstractKart* k = NULL;
            Camera* c = Camera::getActiveCamera();
            if (c)
                k = c->getKart();
            if (k)
            {
                float upper_corner;
                if (k->getControls().getBrake())
                {
                    upper_corner = button->y + button->height - button->width / 2;
                }
                else
                {
                    upper_corner = button->y + button->height / 2 - button->width / 4;
                    upper_corner -= (int)((float)(button->height / 2 - button->width / 4) * (k->getControls().getAccel()));
                }
                core::rect<s32> handle_pos(button->x, upper_corner, button->x + button->width / 2,
                                           upper_corner + button->width / 2);
                core::rect<s32> handle_coords(pos_zero, m_accelerator_handle_tex->getSize());
                draw2DImage(m_accelerator_handle_tex, handle_pos, handle_coords, NULL, NULL, true);
            }
        }
        else if (button->type == MultitouchButtonType::BUTTON_LEFT ||
                 button->type == MultitouchButtonType::BUTTON_RIGHT)
        {
            video::ITexture* btn_bg = button->pressed ?
                m_bg_button_focus_tex : m_bg_button_tex;
            core::rect<s32> coords_bg(pos_zero, btn_bg->getSize());
            core::rect<s32> pad_bg((int)(button->x - button->width * 0.06f),
                                   (int)(button->y - button->height * 0.06f),
                                   (int)(button->x + button->width * 1.06f),
                                   (int)(button->y + button->height * 1.06f));
            draw2DImage(btn_bg, pad_bg, coords_bg, NULL, NULL, true);

            const int icon_side = (int)(std::min(button->width, button->height) * 0.72f);
            const int cx = button->x + button->width / 2;
            const int cy = button->y + button->height / 2;
            core::rect<s32> icon_pos(cx - icon_side / 2, cy - icon_side / 2,
                                     cx + icon_side / 2, cy + icon_side / 2);
            core::rect<s32> icon_coords(pos_zero, m_up_tex->getSize());
            const float rot = (button->type == MultitouchButtonType::BUTTON_LEFT)
                ? -float(M_PI * 0.5)
                :  float(M_PI * 0.5);
            video::SColor tint(button->pressed ? 255 : 210, 255, 255, 255);
            draw2DImageRotationColor(m_up_tex, icon_pos, icon_coords, NULL, rot, tint);
        }
        else if (button->type == MultitouchButtonType::BUTTON_UP)
        {
            // Countdown-only startup boost button in Arcade and Tilt modes
            World* world = World::getWorld();
            const bool is_auto_accel =
                UserConfigParams::m_multitouch_controls == MULTITOUCH_CONTROLS_ARCADE ||
                UserConfigParams::m_multitouch_controls == MULTITOUCH_CONTROLS_GYROSCOPE ||
                UserConfigParams::m_multitouch_controls == MULTITOUCH_CONTROLS_ACCELEROMETER;
            if (is_auto_accel && (!world || !world->isStartPhase()))
            {
                continue;
            }
            const bool is_set_phase =
                (world && world->getPhase() == WorldStatus::SET_PHASE);
            video::ITexture* btn_bg = (button->pressed || is_set_phase) ?
                m_bg_button_focus_tex : m_bg_button_tex;
            core::rect<s32> coords_bg(pos_zero, btn_bg->getSize());
            draw2DImage(btn_bg, btn_pos_bg, coords_bg, NULL, NULL, true);

            core::rect<s32> icon_coords(pos_zero, m_up_tex->getSize());
            video::SColor tint = button->pressed
                ? video::SColor(255, 255, 255, 160)
                : (is_set_phase ? video::SColor(255, 255, 235, 110)
                                : video::SColor(185, 255, 255, 255));
            draw2DImageRotationColor(m_up_tex, btn_pos, icon_coords, NULL, 0.0f, tint);
        }
        else
        {
            bool can_be_pressed = true;
            video::ITexture* btn_texture = NULL;

            switch (button->type)
            {
            case MultitouchButtonType::BUTTON_ESCAPE:
                btn_texture = m_pause_tex;
                break;
            case MultitouchButtonType::BUTTON_FIRE:
            {
                const Powerup* powerup = kart->getPowerup();
                if (m_gui_action == true)
                {
                    btn_texture = m_gui_action_tex;
                }
                else if (powerup->getType() != PowerupManager::POWERUP_NOTHING
                         && !kart->hasFinishedRace())
                {
                    btn_texture = powerup->getIcon()->getTexture();
                }
                else
                {
                    can_be_pressed = false;
                    btn_texture = NULL;
                }
                break;
            }
            case MultitouchButtonType::BUTTON_NITRO:
            {
                if (kart->getEnergy() > 0)
                {
                    btn_texture = m_nitro_tex;
                }
                else
                {
                    can_be_pressed = false;
                    btn_texture = m_nitro_empty_tex;
                }
                break;
            }
            case MultitouchButtonType::BUTTON_LOOK_BACKWARDS:
                btn_texture = m_wing_mirror_tex;
                break;
            case MultitouchButtonType::BUTTON_RESCUE:
                btn_texture = m_thunderbird_reset_tex;
                break;
            case MultitouchButtonType::BUTTON_SKIDDING:
                btn_texture = m_drift_tex;
                break;
            case MultitouchButtonType::BUTTON_DOWN:
                btn_texture = m_down_tex;
                break;
            case MultitouchButtonType::BUTTON_CUSTOM:
                if (!m_is_spectator_mode)
                {
                    btn_texture = m_gyro_tex;
                }
                else if (button->id == 1)
                {
                    btn_texture = m_up_tex;
                }
                else if (button->id == 2)
                {
                    btn_texture = m_down_tex;
                }
                else if (button->id == 3)
                {
                    btn_texture = m_wing_mirror_tex;
                }
                else if (button->id == 4)
                {
                    btn_texture = m_screen_tex;
                }
                break;
            default:
                break;
            }

            if (btn_texture)
            {
                video::ITexture* btn_bg = (can_be_pressed && button->pressed) ?
                                                        m_bg_button_focus_tex : 
                                                        m_bg_button_tex;
                core::rect<s32> coords_bg(pos_zero, btn_bg->getSize());
                draw2DImage(btn_bg, btn_pos_bg, coords_bg, NULL, NULL, true);                

                core::rect<s32> coords(pos_zero, btn_texture->getSize());
                draw2DImage(btn_texture, btn_pos, coords, NULL, NULL, true);
            }

            if (button->type == MultitouchButtonType::BUTTON_NITRO &&
                m_race_gui != NULL)
            {
                float scale = UserConfigParams::m_multitouch_scale *
                    (float)(irr_driver->getActualScreenSize().Height) / 760.0f;

                m_race_gui->drawEnergyMeter(int(button->x + button->width * 1.15f),
                                            int(button->y + button->height * 1.15f),
                                            kart, viewport,
                                            core::vector2df(scale, scale));
            }
            else if (button->type == MultitouchButtonType::BUTTON_FIRE &&
                     kart->getPowerup()->getNum() > 1 && 
                     !kart->hasFinishedRace() &&
                     m_gui_action == false)
            {
                gui::ScalableFont* font = GUIEngine::getHighresDigitFont();
                core::rect<s32> pos((int)(button->x),
                                    (int)(button->y),
                                    (int)(button->x + button->width/2),
                                    (int)(button->y + button->height/2));
                font->setScale(UserConfigParams::m_multitouch_scale);
                font->setBlackBorder(true);
                font->draw(core::stringw(kart->getPowerup()->getNum()), pos,
                           video::SColor(255, 255, 255, 255));
                font->setScale(1.0f);
                font->setBlackBorder(false);
            }
        }
    }

    // Subtle visual tilt indicator bar at bottom-center during active race
    if (m_is_tilt_mode && !m_is_spectator_mode)
    {
        World* world = World::getWorld();
        if (world && !world->isStartPhase())
        {
            const int full_w = irr_driver->getActualScreenSize().Width;
            const int full_h = irr_driver->getActualScreenSize().Height;
            const int left_pad = std::max(0, (int)irr_driver->getDevice()->getLeftPadding());
            const int right_pad = std::max(0, (int)irr_driver->getDevice()->getRightPadding());
            const int bottom_pad = std::max(0, (int)irr_driver->getDevice()->getBottomPadding());
            const int usable_w = std::max(1, full_w - left_pad - right_pad);

            const int bar_w = std::max(80, (int)(usable_w * 0.24f));
            const int bar_h = std::max(6, (int)(full_h * 0.015f));
            const int bar_x = left_pad + (usable_w - bar_w) / 2;
            const int bar_y = full_h - bottom_pad - std::max(12, (int)(full_h * 0.045f)) - bar_h;
            const int center_x = bar_x + bar_w / 2;

            // Dark translucent track backdrop
            GL32_draw2DRectangle(video::SColor(135, 18, 22, 32),
                core::rect<s32>(bar_x - 2, bar_y - 2,
                                bar_x + bar_w + 2, bar_y + bar_h + 2));

            // Center 0-degree tick mark
            GL32_draw2DRectangle(video::SColor(175, 255, 255, 255),
                core::rect<s32>(center_x - 1, bar_y - 4,
                                center_x + 1, bar_y + bar_h + 4));

            // Live curved steering fill from center to current tilt
            const float steer = core::clamp(m_device->getSteerIndicator(), -1.0f, 1.0f);
            const int tip_x = center_x + (int)(steer * (bar_w * 0.5f));
            const bool full_lock = (fabsf(steer) >= 0.95f);
            const video::SColor fill_color = full_lock
                ? video::SColor(245, 255, 195, 55)
                : video::SColor(225, 70, 210, 255);

            if (tip_x > center_x)
            {
                GL32_draw2DRectangle(fill_color,
                    core::rect<s32>(center_x, bar_y, tip_x, bar_y + bar_h));
            }
            else if (tip_x < center_x)
            {
                GL32_draw2DRectangle(fill_color,
                    core::rect<s32>(tip_x, bar_y, center_x, bar_y + bar_h));
            }

            // Crisp pip at the active steering point
            GL32_draw2DRectangle(video::SColor(245, 255, 255, 255),
                core::rect<s32>(tip_x - 2, bar_y - 3,
                                tip_x + 2, bar_y + bar_h + 3));
        }
    }
#endif
} // draw
