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

#include "states_screens/dialogs/init_android_dialog.hpp"

#include "config/user_config.hpp"
#include "graphics/irr_driver.hpp"
#include "guiengine/widgets/check_box_widget.hpp"
#include "guiengine/widgets/spinner_widget.hpp"
#include "guiengine/widgets/ribbon_widget.hpp"
#include "input/device_manager.hpp"
#include "input/input_manager.hpp"
#include "input/multitouch_device.hpp"
#include "utils/translation.hpp"

#include <IrrlichtDevice.h>
#include <IGUIEnvironment.h>
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

using namespace GUIEngine;
using namespace irr;
using namespace irr::core;
using namespace irr::gui;

namespace
{
void saveControlModeToBrowserStorage(int mode)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        if (globalThis.stkMotionSensors &&
            typeof globalThis.stkMotionSensors.setSavedControlMode === "function")
            globalThis.stkMotionSensors.setSavedControlMode($0);
    }, mode);
#else
    (void)mode;
#endif
}

void saveHorizonRollToBrowserStorage(bool enabled)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        if (globalThis.stkMotionSensors &&
            typeof globalThis.stkMotionSensors.setSavedGyroHorizonRoll === "function")
            globalThis.stkMotionSensors.setSavedGyroHorizonRoll($0 != 0);
    }, enabled ? 1 : 0);
#else
    (void)enabled;
#endif
}
}   // namespace

// -----------------------------------------------------------------------------

InitAndroidDialog::InitAndroidDialog(const float w, const float h)
        : ModalDialog(w, h)
{
}

// -----------------------------------------------------------------------------

InitAndroidDialog::~InitAndroidDialog()
{
}

// -----------------------------------------------------------------------------

void InitAndroidDialog::load()
{
    loadFromFile("android/init_android.stkgui");
}

// -----------------------------------------------------------------------------

void InitAndroidDialog::beforeAddingWidgets()
{
    bool accelerometer_available = false;
    bool gyroscope_available = false;
    
    IrrlichtDevice* irrlicht_device = irr_driver->getDevice();
    accelerometer_available = irrlicht_device->isAccelerometerAvailable();
    gyroscope_available = irrlicht_device->isGyroscopeAvailable() && accelerometer_available;

    RibbonWidget* control_type = getWidget<RibbonWidget>("control_type");
    assert(control_type != NULL);

    if (!gyroscope_available)
    {
        int index = control_type->findItemNamed("gyroscope");
        if (index != -1)
        {
            Widget* gyroscope = &control_type->getChildren()[index];
            gyroscope->setActive(false);
        }
        
        if (UserConfigParams::m_multitouch_controls == MULTITOUCH_CONTROLS_GYROSCOPE)
        {
            UserConfigParams::m_multitouch_controls = MULTITOUCH_CONTROLS_STEERING_WHEEL;
        }
    }

    updateValues();
    getWidget("close")->setFocusForPlayer(PLAYER_ID_GAME_MASTER);
}

// -----------------------------------------------------------------------------

GUIEngine::EventPropagation InitAndroidDialog::processEvent(
                                                const std::string& eventSource)
{
    if (eventSource == "control_type")
    {
        RibbonWidget* control_type = getWidget<RibbonWidget>("control_type");
        assert(control_type != NULL);

        const std::string& selected = control_type->getSelectionIDString(
                                                        PLAYER_ID_GAME_MASTER);
        CheckBoxWidget* auto_accel = getWidget<CheckBoxWidget>("auto_acceleration");
        CheckBoxWidget* horizon_roll = getWidget<CheckBoxWidget>("gyro_horizon_roll");
        if (selected == "steering_wheel")
        {
            auto_accel->setActive(true);
            auto_accel->setState(UserConfigParams::m_multitouch_auto_acceleration);
            horizon_roll->setState(false);
            horizon_roll->setActive(false);
        }
        else
        {
            auto_accel->setState(false);
            auto_accel->setActive(false);
            horizon_roll->setActive(true);
            horizon_roll->setState(UserConfigParams::m_multitouch_gyro_horizon_roll);
        }
    }
    else if (eventSource == "close")
    {
        RibbonWidget* control_type = getWidget<RibbonWidget>("control_type");
        assert(control_type != NULL);
        
        const std::string& selected = control_type->getSelectionIDString(
                                                        PLAYER_ID_GAME_MASTER);
        int index = control_type->getSelection(PLAYER_ID_GAME_MASTER);
        Widget* selected_widget = &control_type->getChildren()[index];
        
        if (!selected_widget->isActivated())
            return GUIEngine::EVENT_BLOCK;
        
        if (selected == "gyroscope")
        {
            UserConfigParams::m_multitouch_controls = MULTITOUCH_CONTROLS_GYROSCOPE;
            UserConfigParams::m_multitouch_gyro_horizon_roll =
                getWidget<CheckBoxWidget>("gyro_horizon_roll")->getState();
            saveHorizonRollToBrowserStorage(UserConfigParams::m_multitouch_gyro_horizon_roll);
        }
        else
        {
            UserConfigParams::m_multitouch_controls = MULTITOUCH_CONTROLS_STEERING_WHEEL;
            UserConfigParams::m_multitouch_auto_acceleration =
                getWidget<CheckBoxWidget>("auto_acceleration")->getState();
        }
        
        saveControlModeToBrowserStorage(UserConfigParams::m_multitouch_controls);
        user_config->saveConfig();
        
        ModalDialog::dismiss();
        return GUIEngine::EVENT_BLOCK;
    }

    return GUIEngine::EVENT_LET;
}   // processEvent

// -----------------------------------------------------------------------------

void InitAndroidDialog::updateValues()
{
    RibbonWidget* control_type = getWidget<RibbonWidget>("control_type");
    assert(control_type != NULL);
    CheckBoxWidget* auto_accel = getWidget<CheckBoxWidget>("auto_acceleration");
    CheckBoxWidget* horizon_roll = getWidget<CheckBoxWidget>("gyro_horizon_roll");
    
    if (UserConfigParams::m_multitouch_controls == MULTITOUCH_CONTROLS_GYROSCOPE)
    {
        int id = control_type->findItemNamed("gyroscope");
        control_type->setSelection(id, PLAYER_ID_GAME_MASTER);
        auto_accel->setState(false);
        auto_accel->setActive(false);
        horizon_roll->setActive(true);
        horizon_roll->setState(UserConfigParams::m_multitouch_gyro_horizon_roll);
    }
    else
    {
        int id = control_type->findItemNamed("steering_wheel");
        control_type->setSelection(id, PLAYER_ID_GAME_MASTER);
        auto_accel->setActive(true);
        auto_accel->setState(UserConfigParams::m_multitouch_auto_acceleration);
        horizon_roll->setState(false);
        horizon_roll->setActive(false);
    }
}

// -----------------------------------------------------------------------------

bool InitAndroidDialog::onEscapePressed()
{
    UserConfigParams::m_multitouch_controls = MULTITOUCH_CONTROLS_STEERING_WHEEL;
    saveControlModeToBrowserStorage(UserConfigParams::m_multitouch_controls);
    user_config->saveConfig();
    ModalDialog::dismiss();
    return true;
}   // onEscapePressed

// -----------------------------------------------------------------------------
