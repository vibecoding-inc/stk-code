#!/bin/bash
#
# Pack lightweight overlays that run independently of wasm/pack_assets.sh so
# .stkgui, shader, and translation (.po) edits never invalidate the heavy
# stk-assets cache in CI or bust players' 100+ MB IndexedDB asset caches:
#   1. wasm/web/game/data_gui.tar.gz (~60 KB): data/gui/screens + data/gui/dialogs + data/shaders
#   2. wasm/web/game/data_po.tar.gz (~2.6 MB) + data_po_version.txt: data/po/*.po
#      (cached separately in IndexedDB by data_po_version.txt)

set -euo pipefail

BASE_DIR="$(realpath "$(dirname "$0")")"
SRC_DIR="$(dirname "$BASE_DIR")"
OUT_DIR="$BASE_DIR/web/game"
OUT_PATH="$OUT_DIR/data_gui.tar.gz"
PO_OUT_PATH="$OUT_DIR/data_po.tar.gz"
PO_VERSION_PATH="$OUT_DIR/data_po_version.txt"

mkdir -p "$OUT_DIR"
# Pack with leading "./" so entries match pack_assets.sh's layout
# (./gui/screens/..., ./gui/dialogs/..., ./shaders/...) when untarred over /data.
tar -cf - -C "$SRC_DIR/data" ./gui/screens ./gui/dialogs ./shaders | gzip -9 -n - > "$OUT_PATH"
echo "Packed GUI overlay ($(du -h "$OUT_PATH" | cut -f1)) to $OUT_PATH"

# Pack translation catalogs (.po only). Derive data_po_version.txt from the
# sorted .po file contents so it stays identical across CI checkouts (which
# have fresh mtimes) unless a translation actually changes.
(cd "$SRC_DIR/data" && LC_ALL=C tar -cf - ./po/*.po) | gzip -9 -n - > "$PO_OUT_PATH"
(cd "$SRC_DIR/data" && LC_ALL=C sha256sum ./po/*.po) | sha256sum | cut -c1-16 > "$PO_VERSION_PATH"
echo "Packed PO overlay ($(du -h "$PO_OUT_PATH" | cut -f1), version $(cat "$PO_VERSION_PATH")) to $PO_OUT_PATH"
