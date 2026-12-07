#!/usr/bin/env python3
"""Split SuperTuxKart WASM asset bundles into a shared core archive plus
independent per-track archives so Time Trial / Daily launches only download
the selected track while Multiplayer Lobby launches can load all playable maps.

Subcommands:
  list-playable-tracks <assets_dir>
      Prints space-separated track directory names whose track.xml does not
      mark internal="Y" (excludes overworld, cutscenes, tutorial, etc.).

  pack --data-dir <dir> --quality <q> --out-dir <game_dir>
       [--chunk-bytes 20971520] [--version-parts <file>]
      Packs <data-dir> (everything except tracks/) into chunked
      data_<q>_core.tar.gz.NN files, packs each playable track directory into
      tracks_<q>/<track_id>.tar.gz (splitting into .NN chunks if larger than
      --chunk-bytes), and writes data_<q>.json.
"""

import argparse
import gzip
import hashlib
import json
import os
import posixpath
import shutil
import sys
import tarfile
import tempfile
import xml.etree.ElementTree as ET

DEFAULT_CHUNK_BYTES = 20 * 1024 * 1024  # 20 MiB (< Cloudflare 25 MiB limit)
INTERNAL_TRUE_VALUES = {"y", "yes", "true", "1"}


def is_internal_track(track_dir):
    """Return True if track_dir/track.xml marks internal='Y' (or is missing)."""
    xml_path = os.path.join(track_dir, "track.xml")
    if not os.path.isfile(xml_path):
        return True
    try:
        tree = ET.parse(xml_path)
        root = tree.getroot()
        val = (root.attrib.get("internal") or "").strip().lower()
        return val in INTERNAL_TRUE_VALUES
    except ET.ParseError:
        return False


def list_playable_tracks(tracks_root):
    """Return sorted list of playable track directory names under tracks_root."""
    if not os.path.isdir(tracks_root):
        return []
    playable = []
    for entry in sorted(os.listdir(tracks_root)):
        full = os.path.join(tracks_root, entry)
        if not os.path.isdir(full):
            continue
        if is_internal_track(full):
            continue
        playable.append(entry)
    return playable


def normalize_tarinfo(ti):
    ti.uid = 0
    ti.gid = 0
    ti.uname = ""
    ti.gname = ""
    ti.mtime = 0
    return ti


def add_tree_to_tar(tf, fs_root, arc_prefix, exclude_top_subdirs=None):
    """Deterministically add fs_root into open TarFile under arc_prefix."""
    exclude_top_subdirs = set(exclude_top_subdirs or ())
    for dirpath, dirnames, filenames in os.walk(fs_root):
        dirnames.sort()
        filenames.sort()
        rel_dir = os.path.relpath(dirpath, fs_root)
        if rel_dir == ".":
            dirnames[:] = [d for d in dirnames if d not in exclude_top_subdirs]
            arc_dir = arc_prefix
        else:
            rel_posix = rel_dir.replace(os.sep, "/")
            arc_dir = posixpath.join(arc_prefix, rel_posix)
            ti = tf.gettarinfo(dirpath, arcname=arc_dir)
            tf.addfile(normalize_tarinfo(ti))

        for fname in filenames:
            full_path = os.path.join(dirpath, fname)
            if not os.path.isfile(full_path) and not os.path.islink(full_path):
                continue
            arc_name = posixpath.join(arc_dir, fname)
            ti = tf.gettarinfo(full_path, arcname=arc_name)
            normalize_tarinfo(ti)
            if ti.isfile():
                with open(full_path, "rb") as fh:
                    tf.addfile(ti, fh)
            else:
                tf.addfile(ti)


def hash_and_size(path):
    h = hashlib.sha256()
    size = 0
    with open(path, "rb") as fh:
        while True:
            buf = fh.read(1024 * 1024)
            if not buf:
                break
            h.update(buf)
            size += len(buf)
    return size, h.hexdigest()


def split_file_if_needed(src_path, out_dir, rel_base, chunk_bytes, always_split=False):
    """Move or split src_path into out_dir under rel_base (or rel_base.NN).

    Returns (size, sha256_hex, [relative_chunk_paths...]).
    """
    size, digest = hash_and_size(src_path)
    target_path = os.path.join(out_dir, rel_base)
    os.makedirs(os.path.dirname(target_path), exist_ok=True)

    if not always_split and size <= chunk_bytes:
        shutil.move(src_path, target_path)
        return size, digest, [rel_base.replace(os.sep, "/")]

    chunks = []
    idx = 0
    with open(src_path, "rb") as fh:
        while True:
            remaining = chunk_bytes
            chunk_rel = f"{rel_base}.{idx:02d}".replace(os.sep, "/")
            chunk_abs = os.path.join(out_dir, chunk_rel)
            written = 0
            with open(chunk_abs, "wb") as out_fh:
                while remaining > 0:
                    buf = fh.read(min(1024 * 1024, remaining))
                    if not buf:
                        break
                    out_fh.write(buf)
                    written += len(buf)
                    remaining -= len(buf)
            if written == 0:
                os.remove(chunk_abs)
                if idx == 0:
                    # Preserve an empty .00 chunk if archive was somehow empty.
                    with open(chunk_abs, "wb"):
                        pass
                    chunks.append(chunk_rel)
                break
            chunks.append(chunk_rel)
            idx += 1

    os.remove(src_path)
    return size, digest, chunks


def write_gzip_tar(out_gz_path, populate_fn):
    with open(out_gz_path, "wb") as raw_fh:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_fh, compresslevel=9, mtime=0) as gz_fh:
            with tarfile.open(fileobj=gz_fh, mode="w", format=tarfile.PAX_FORMAT) as tf:
                populate_fn(tf)


def clean_previous_outputs(out_dir, quality):
    if not os.path.isdir(out_dir):
        return
    prefixes = (
        f"data_{quality}.tar.gz.",
        f"data_{quality}_core.tar.gz.",
    )
    exact_files = (
        f"data_{quality}.tar.gz",
        f"data_{quality}_core.tar.gz",
        f"data_{quality}.json",
    )
    for name in os.listdir(out_dir):
        full = os.path.join(out_dir, name)
        if name in exact_files or name.startswith(prefixes):
            if os.path.isfile(full) or os.path.islink(full):
                os.remove(full)
    tracks_out_dir = os.path.join(out_dir, f"tracks_{quality}")
    if os.path.isdir(tracks_out_dir):
        shutil.rmtree(tracks_out_dir)


def pack_quality(data_dir, quality, out_dir, chunk_bytes, version_parts_path=None):
    os.makedirs(out_dir, exist_ok=True)
    clean_previous_outputs(out_dir, quality)

    tracks_root = os.path.join(data_dir, "tracks")
    playable_tracks = list_playable_tracks(tracks_root)

    with tempfile.TemporaryDirectory(prefix=f"stk_split_{quality}_") as tmp_dir:
        # 1. Core bundle: everything in data_dir except tracks/*, plus empty ./tracks dir.
        core_tmp = os.path.join(tmp_dir, f"data_{quality}_core.tar.gz")

        def populate_core(tf):
            add_tree_to_tar(tf, data_dir, ".", exclude_top_subdirs={"tracks"})
            tracks_ti = tarfile.TarInfo(name="./tracks")
            tracks_ti.type = tarfile.DIRTYPE
            tracks_ti.mode = 0o755
            tf.addfile(normalize_tarinfo(tracks_ti))

        write_gzip_tar(core_tmp, populate_core)
        core_size, core_sha, core_chunks = split_file_if_needed(
            core_tmp,
            out_dir,
            f"data_{quality}_core.tar.gz",
            chunk_bytes,
            always_split=True,
        )

        # 2. Per-track bundles: ./tracks/<track_id>/...
        tracks_manifest = {}
        tracks_total_size = 0
        for track_id in playable_tracks:
            track_dir = os.path.join(tracks_root, track_id)
            track_tmp = os.path.join(tmp_dir, f"{track_id}.tar.gz")

            def populate_track(tf, td=track_dir, tid=track_id):
                dir_ti = tarfile.TarInfo(name=f"./tracks/{tid}")
                dir_ti.type = tarfile.DIRTYPE
                dir_ti.mode = 0o755
                tf.addfile(normalize_tarinfo(dir_ti))
                add_tree_to_tar(tf, td, f"./tracks/{tid}")

            write_gzip_tar(track_tmp, populate_track)
            t_size, t_sha, t_chunks = split_file_if_needed(
                track_tmp,
                out_dir,
                os.path.join(f"tracks_{quality}", f"{track_id}.tar.gz"),
                chunk_bytes,
                always_split=False,
            )
            tracks_manifest[track_id] = {
                "size": t_size,
                "sha256": t_sha,
                "chunks": t_chunks,
            }
            tracks_total_size += t_size

    manifest = {
        "format": 2,
        "quality": quality,
        "core": {
            "size": core_size,
            "sha256": core_sha,
            "chunks": core_chunks,
        },
        "tracks": tracks_manifest,
        "total_size": core_size + tracks_total_size,
    }

    manifest_path = os.path.join(out_dir, f"data_{quality}.json")
    manifest_bytes = (json.dumps(manifest, separators=(",", ":"), sort_keys=True) + "\n").encode("utf-8")
    with open(manifest_path, "wb") as mf:
        mf.write(manifest_bytes)

    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
    if version_parts_path:
        with open(version_parts_path, "a", encoding="utf-8") as vf:
            vf.write(manifest_sha + "\n")

    print(
        f"split_pack_data: quality={quality} core={core_size / (1024 * 1024):.1f} MiB "
        f"({len(core_chunks)} chunk(s)), tracks={len(playable_tracks)} "
        f"({tracks_total_size / (1024 * 1024):.1f} MiB), "
        f"total={(core_size + tracks_total_size) / (1024 * 1024):.1f} MiB"
    )
    return manifest


def main():
    parser = argparse.ArgumentParser(description="Split STK WASM asset packer")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_list = sub.add_parser("list-playable-tracks")
    p_list.add_argument("assets_dir")

    p_pack = sub.add_parser("pack")
    p_pack.add_argument("--data-dir", required=True)
    p_pack.add_argument("--quality", required=True)
    p_pack.add_argument("--out-dir", required=True)
    p_pack.add_argument("--chunk-bytes", type=int, default=DEFAULT_CHUNK_BYTES)
    p_pack.add_argument("--version-parts", default=None)

    args = parser.parse_args()

    if args.cmd == "list-playable-tracks":
        tracks = list_playable_tracks(os.path.join(args.assets_dir, "tracks"))
        print(" ".join(tracks))
        return 0

    if args.cmd == "pack":
        pack_quality(
            data_dir=args.data_dir,
            quality=args.quality,
            out_dir=args.out_dir,
            chunk_bytes=args.chunk_bytes,
            version_parts_path=args.version_parts,
        )
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
