// Desktop keyboard layout persistence bridge for SuperTuxKart WASM.
//
// Stores the user's chosen desktop keyboard preset in localStorage so the
// first-run layout picker is shown once per browser profile and switching
// layouts in the pause menu persists reliably across sessions.

export const KEYBOARD_LAYOUT_STORAGE_KEY = "stk_desktop_keyboard_layout";
export const KEYBOARD_LAYOUT_UNDEFINED = 0;
export const KEYBOARD_LAYOUT_DEFAULT = 1;
export const KEYBOARD_LAYOUT_WASD = 2;

export function create_keyboard_layout_store({
  global_scope = typeof globalThis !== "undefined" ? globalThis : {},
  storage,
} = {}) {
  let scope = global_scope || {};

  function resolve_storage() {
    if (storage !== undefined) return storage;
    try {
      return scope && scope.localStorage ? scope.localStorage : null;
    }
    catch {
      return null;
    }
  }

  function getSavedLayout() {
    try {
      let store = resolve_storage();
      if (!store || typeof store.getItem !== "function") {
        return KEYBOARD_LAYOUT_UNDEFINED;
      }
      let raw = store.getItem(KEYBOARD_LAYOUT_STORAGE_KEY);
      if (raw === "wasd") return KEYBOARD_LAYOUT_WASD;
      if (raw === "default") return KEYBOARD_LAYOUT_DEFAULT;
    }
    catch {}
    return KEYBOARD_LAYOUT_UNDEFINED;
  }

  function setSavedLayout(layout) {
    try {
      let store = resolve_storage();
      if (!store || typeof store.setItem !== "function") return false;
      let value = null;
      if (layout === KEYBOARD_LAYOUT_WASD || layout === "wasd") {
        value = "wasd";
      }
      else if (layout === KEYBOARD_LAYOUT_DEFAULT || layout === "default") {
        value = "default";
      }
      if (!value) return false;
      store.setItem(KEYBOARD_LAYOUT_STORAGE_KEY, value);
      return true;
    }
    catch {
      return false;
    }
  }

  return {
    getSavedLayout,
    setSavedLayout,
  };
}
