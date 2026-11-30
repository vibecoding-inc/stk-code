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

#include "states_screens/dialogs/init_keyboard_dialog.hpp"

#include "guiengine/widgets/label_widget.hpp"
#include "guiengine/widgets/ribbon_widget.hpp"
#include "input/device_manager.hpp"
#include "input/input_manager.hpp"
#include "input/keyboard_config.hpp"
#include "utils/string_utils.hpp"
#include "utils/translation.hpp"

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

using namespace GUIEngine;

namespace
{
void saveKeyboardLayoutToBrowserStorage(int layout)
{
#ifdef __EMSCRIPTEN__
    EM_ASM({
        if (globalThis.stkKeyboardLayout &&
            typeof globalThis.stkKeyboardLayout.setSavedLayout === "function")
            globalThis.stkKeyboardLayout.setSavedLayout($0);
    }, layout);
#else
    (void)layout;
#endif
}
}   // namespace

// -----------------------------------------------------------------------------

InitKeyboardDialog::InitKeyboardDialog(const float w, const float h)
        : ModalDialog(w, h)
{
}

// -----------------------------------------------------------------------------

InitKeyboardDialog::~InitKeyboardDialog()
{
}

// -----------------------------------------------------------------------------

void InitKeyboardDialog::load()
{
    loadFromFile("init_keyboard_dialog.stkgui");
}

// -----------------------------------------------------------------------------

void InitKeyboardDialog::updateSummary(const std::string& selected)
{
    LabelWidget* summary = getWidget<LabelWidget>("layout_summary");
    if (!summary) return;

    if (selected == "wasd")
    {
        summary->setText(
            _("WASD: Drive  |  Space: Item  |  Q: Nitro  |  E: Look back  |  Shift: Drift"),
            false);
    }
    else
    {
        summary->setText(
            _("Arrows: Drive  |  Space: Item  |  N: Nitro  |  V: Drift  |  B: Look back"),
            false);
    }
}

// -----------------------------------------------------------------------------

void InitKeyboardDialog::beforeAddingWidgets()
{
    RibbonWidget* layout = getWidget<RibbonWidget>("keyboard_layout");
    assert(layout != NULL);

    DeviceManager* dm = input_manager->getDeviceManager();
    bool is_wasd = dm && dm->getActiveKeyboardLayoutPreset() == KEYBOARD_LAYOUT_WASD;
    const std::string initial = is_wasd ? "wasd" : "default";

    int id = layout->findItemNamed(initial.c_str());
    if (id != -1)
        layout->setSelection(id, PLAYER_ID_GAME_MASTER);

    updateSummary(initial);
    getWidget("close")->setFocusForPlayer(PLAYER_ID_GAME_MASTER);
}

// -----------------------------------------------------------------------------

GUIEngine::EventPropagation InitKeyboardDialog::processEvent(
                                                const std::string& eventSource)
{
    if (eventSource == "keyboard_layout")
    {
        RibbonWidget* layout = getWidget<RibbonWidget>("keyboard_layout");
        assert(layout != NULL);
        const std::string& selected =
            layout->getSelectionIDString(PLAYER_ID_GAME_MASTER);
        updateSummary(selected);
    }
    else if (eventSource == "close")
    {
        RibbonWidget* layout = getWidget<RibbonWidget>("keyboard_layout");
        assert(layout != NULL);
        const std::string& selected =
            layout->getSelectionIDString(PLAYER_ID_GAME_MASTER);

        KeyboardLayoutPreset preset = (selected == "wasd")
            ? KEYBOARD_LAYOUT_WASD
            : KEYBOARD_LAYOUT_DEFAULT;

        DeviceManager* dm = input_manager->getDeviceManager();
        if (dm)
            dm->applyKeyboardLayoutPreset(preset);
        saveKeyboardLayoutToBrowserStorage((int)preset);

        ModalDialog::dismiss();
        return GUIEngine::EVENT_BLOCK;
    }

    return GUIEngine::EVENT_LET;
}   // processEvent

// -----------------------------------------------------------------------------

bool InitKeyboardDialog::onEscapePressed()
{
    DeviceManager* dm = input_manager->getDeviceManager();
    if (dm)
        dm->applyKeyboardLayoutPreset(KEYBOARD_LAYOUT_DEFAULT);
    saveKeyboardLayoutToBrowserStorage((int)KEYBOARD_LAYOUT_DEFAULT);
    ModalDialog::dismiss();
    return true;
}   // onEscapePressed

// -----------------------------------------------------------------------------
