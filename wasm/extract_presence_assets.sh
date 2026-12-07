#!/bin/bash
# Extract track screenshots and kart icons from the packed low-quality WASM
# bundles (split data_low.json + data_low_core.tar.gz.* + tracks_low/*, or
# legacy monolithic data_low.tar.gz.*) into wasm/web/game/presence/ +
# manifest.json so Discord Rich Presence and the launcher backdrop can serve
# thumbnails directly from Cloudflare Workers static assets.

set -euo pipefail

BASE_DIR="$(realpath "$(dirname "$0")")"
GAME_DIR="${STK_GAME_DIR:-$BASE_DIR/web/game}"
OUT_DIR="$GAME_DIR/presence"

if [ ! -f "$GAME_DIR/data_low.json" ]; then
  shopt -s nullglob
  LEGACY_CHUNKS=("$GAME_DIR"/data_low.tar.gz.[0-9]*)
  shopt -u nullglob
  if [ "${#LEGACY_CHUNKS[@]}" -eq 0 ]; then
    echo "extract_presence_assets: no data_low.json or data_low.tar.gz.* found in $GAME_DIR; skipping."
    exit 0
  fi
fi

python3 - "$GAME_DIR" "$OUT_DIR" <<'PY'
import glob
import io
import json
import os
import posixpath
import shutil
import sys
import tarfile
import xml.etree.ElementTree as ET

game_dir = sys.argv[1]
out_dir = sys.argv[2]

track_xmls = {}
kart_xmls = {}
# Map lowercase normalized path -> image bytes (only for tracks/ and karts/ images)
images_by_path = {}
images_by_dir_stem = {}


def scan_tar_chunks(chunk_paths):
    buf = io.BytesIO()
    for chunk_path in chunk_paths:
        with open(chunk_path, "rb") as fh:
            shutil.copyfileobj(fh, buf)
    buf.seek(0)
    with tarfile.open(fileobj=buf, mode="r:gz") as tf:
        for m in tf.getmembers():
            if not m.isfile():
                continue
            norm = posixpath.normpath(m.name).lstrip("./")
            parts = norm.split("/")
            if len(parts) < 3:
                continue
            root, ident, rest = parts[0], parts[1], "/".join(parts[2:])
            if root not in ("tracks", "karts"):
                continue
            if root == "tracks" and rest == "track.xml":
                f = tf.extractfile(m)
                if f:
                    track_xmls[ident] = f.read()
            elif root == "karts" and rest == "kart.xml":
                f = tf.extractfile(m)
                if f:
                    kart_xmls[ident] = f.read()
            elif norm.lower().endswith((".jpg", ".jpeg", ".png")):
                f = tf.extractfile(m)
                if not f:
                    continue
                img_bytes = f.read()
                ext = posixpath.splitext(norm)[1].lower()
                images_by_path[norm.lower()] = (ext, img_bytes)
                dirname = posixpath.dirname(norm).lower()
                stem = posixpath.splitext(posixpath.basename(norm))[0].lower()
                key = (dirname, stem)
                if key not in images_by_dir_stem:
                    images_by_dir_stem[key] = (ext, img_bytes)


manifest_json_path = os.path.join(game_dir, "data_low.json")
if os.path.isfile(manifest_json_path):
    with open(manifest_json_path, "r", encoding="utf-8") as mf:
        data_manifest = json.load(mf)
    core_chunks = [os.path.join(game_dir, c) for c in data_manifest.get("core", {}).get("chunks", [])]
    if core_chunks:
        scan_tar_chunks(core_chunks)
    for _track_id, info in sorted(data_manifest.get("tracks", {}).items()):
        t_chunks = [os.path.join(game_dir, c) for c in info.get("chunks", [])]
        if t_chunks:
            scan_tar_chunks(t_chunks)
else:
    legacy_chunks = sorted(glob.glob(os.path.join(game_dir, "data_low.tar.gz.[0-9]*")))
    if legacy_chunks:
        scan_tar_chunks(legacy_chunks)


def resolve_image(root_dir, ident, rel_file):
    if not rel_file:
        return None
    candidate = posixpath.normpath(posixpath.join(root_dir, ident, rel_file)).lower()
    if candidate in images_by_path:
        return images_by_path[candidate]
    dirname = posixpath.dirname(candidate)
    stem = posixpath.splitext(posixpath.basename(candidate))[0]
    return images_by_dir_stem.get((dirname, stem))


if os.path.exists(out_dir):
    shutil.rmtree(out_dir)
os.makedirs(os.path.join(out_dir, "tracks"), exist_ok=True)
os.makedirs(os.path.join(out_dir, "karts"), exist_ok=True)

manifest = {"tracks": {}, "karts": {}}

for ident, xml_bytes in sorted(track_xmls.items()):
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        continue
    if root.attrib.get("internal", "").lower() in ("y", "yes", "true", "1"):
        continue
    screenshot = root.attrib.get("screenshot", "").strip()
    found = resolve_image("tracks", ident, screenshot)
    if not found:
        continue
    ext, img_bytes = found
    ext = ext or ".jpg"
    rel_out = f"tracks/{ident}{ext}"
    with open(os.path.join(out_dir, rel_out), "wb") as out_f:
        out_f.write(img_bytes)
    manifest["tracks"][ident] = rel_out

for ident, xml_bytes in sorted(kart_xmls.items()):
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        continue
    icon_file = root.attrib.get("icon-file", "").strip()
    found = resolve_image("karts", ident, icon_file)
    if not found:
        continue
    ext, img_bytes = found
    ext = ext or ".png"
    rel_out = f"karts/{ident}{ext}"
    with open(os.path.join(out_dir, rel_out), "wb") as out_f:
        out_f.write(img_bytes)
    manifest["karts"][ident] = rel_out

with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as mf:
    json.dump(manifest, mf, separators=(",", ":"), sort_keys=True)

print(
    f"extract_presence_assets: extracted {len(manifest['tracks'])} track(s) "
    f"and {len(manifest['karts'])} kart(s) into {out_dir}"
)
PY
