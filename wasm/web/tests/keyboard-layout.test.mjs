import assert from "node:assert/strict";
import test from "node:test";

import {
  KEYBOARD_LAYOUT_DEFAULT,
  KEYBOARD_LAYOUT_STORAGE_KEY,
  KEYBOARD_LAYOUT_UNDEFINED,
  KEYBOARD_LAYOUT_WASD,
  create_keyboard_layout_store,
} from "../keyboard-layout.js";

test("create_keyboard_layout_store reads and writes desktop keyboard layout in localStorage", () => {
  let map = new Map();
  let fake_storage = {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
  };
  let store = create_keyboard_layout_store({
    global_scope: {localStorage: fake_storage},
  });

  // Unset initially -> UNDEFINED (triggers first-run picker)
  assert.equal(store.getSavedLayout(), KEYBOARD_LAYOUT_UNDEFINED);

  assert.equal(store.setSavedLayout(KEYBOARD_LAYOUT_WASD), true);
  assert.equal(map.get(KEYBOARD_LAYOUT_STORAGE_KEY), "wasd");
  assert.equal(store.getSavedLayout(), KEYBOARD_LAYOUT_WASD);

  assert.equal(store.setSavedLayout(KEYBOARD_LAYOUT_DEFAULT), true);
  assert.equal(map.get(KEYBOARD_LAYOUT_STORAGE_KEY), "default");
  assert.equal(store.getSavedLayout(), KEYBOARD_LAYOUT_DEFAULT);

  // String form also accepted; unknown values rejected.
  assert.equal(store.setSavedLayout("wasd"), true);
  assert.equal(store.getSavedLayout(), KEYBOARD_LAYOUT_WASD);
  assert.equal(store.setSavedLayout("invalid"), false);
  assert.equal(store.getSavedLayout(), KEYBOARD_LAYOUT_WASD);
});

test("create_keyboard_layout_store fails open when localStorage is unavailable or throws", () => {
  let missing = create_keyboard_layout_store({global_scope: {}});
  assert.equal(missing.getSavedLayout(), KEYBOARD_LAYOUT_UNDEFINED);
  assert.equal(missing.setSavedLayout(KEYBOARD_LAYOUT_WASD), false);

  let throwing = create_keyboard_layout_store({
    storage: {
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("SecurityError");
      },
    },
  });
  assert.equal(throwing.getSavedLayout(), KEYBOARD_LAYOUT_UNDEFINED);
  assert.equal(throwing.setSavedLayout(KEYBOARD_LAYOUT_DEFAULT), false);
});
