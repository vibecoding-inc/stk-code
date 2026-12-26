#!/usr/bin/env python3
"""Deterministic, fail-fast post-link JS patcher for Emscripten's supertuxkart.js.

Each fragment file in `fragments_dir` contains one or more hunks formatted as:

    /* <MODE>
    <REGEX>
    */
    <REPLACEMENT TEXT>

Supported modes: DELETE, REPLACE, INSERT, INSERT_BEFORE.
Exits non-zero if a fragment contains no valid hunks, uses an unknown mode, or
if any hunk regex matches zero locations in the target JS file.
"""

import pathlib
import re
import sys

MATCH_REGEX = re.compile(r"/\* (.+?)\n(.+?)\n\*/\n(.*?)(\n\n|$)", re.S)
VALID_MODES = {"DELETE", "REPLACE", "INSERT", "INSERT_BEFORE"}


def apply_patch_hunk(target_text: str, mode: str, patch_regex: str, patch_text: str,
                     *, source: str, hunk_index: int) -> tuple[str, int]:
  if mode not in VALID_MODES:
    raise ValueError(
        f"{source} hunk #{hunk_index}: unknown patch mode {mode!r} "
        f"(expected one of {sorted(VALID_MODES)})"
    )

  compiled = re.compile(patch_regex)
  if mode == "DELETE":
    new_text, count = compiled.subn("", target_text)
  elif mode == "REPLACE":
    new_text, count = compiled.subn(lambda _m: patch_text, target_text)
  elif mode == "INSERT":
    new_text, count = compiled.subn(lambda m: m.group(0) + patch_text, target_text)
  elif mode == "INSERT_BEFORE":
    new_text, count = compiled.subn(lambda m: patch_text + m.group(0), target_text)
  else:  # pragma: no cover
    raise AssertionError(f"unhandled mode: {mode}")

  if count == 0:
    raise RuntimeError(
        f"{source} hunk #{hunk_index} ({mode}): regex did not match anything: {patch_regex!r}"
    )

  return new_text, count


def patch_file(fragments_dir: pathlib.Path, target_path: pathlib.Path) -> int:
  if not fragments_dir.is_dir():
    raise FileNotFoundError(f"fragments directory does not exist: {fragments_dir}")
  if not target_path.is_file():
    raise FileNotFoundError(f"target JS file does not exist: {target_path}")

  fragment_files = sorted(
      p for p in fragments_dir.iterdir()
      if p.is_file() and not p.name.startswith(".")
  )
  if not fragment_files:
    raise RuntimeError(f"no patch fragment files found in {fragments_dir}")

  target_text = target_path.read_text(encoding="utf-8")
  total_hunks = 0

  for fragment_file in fragment_files:
    print(f"applying patch from {fragment_file.name}")
    fragment_text = fragment_file.read_text(encoding="utf-8")
    matches = MATCH_REGEX.findall(fragment_text)
    if not matches:
      raise RuntimeError(
          f"{fragment_file.name}: no valid patch hunks found"
      )

    for idx, (mode, patch_regex, patch_text, _) in enumerate(matches, start=1):
      target_text, count = apply_patch_hunk(
          target_text,
          mode,
          patch_regex,
          patch_text,
          source=fragment_file.name,
          hunk_index=idx,
      )
      total_hunks += 1
      print(f"  [{mode}] matched {count} occurrence(s)")

  target_path.write_text(target_text, encoding="utf-8")
  return total_hunks


def main(argv: list[str]) -> int:
  if len(argv) != 3:
    print(f"usage: {argv[0]} <fragments_dir> <target_js_file>", file=sys.stderr)
    return 2

  try:
    total = patch_file(pathlib.Path(argv[1]), pathlib.Path(argv[2]))
  except Exception as exc:
    print(f"patch_js.py error: {exc}", file=sys.stderr)
    return 1

  print(f"applied {total} patch hunk(s) successfully")
  return 0


if __name__ == "__main__":
  sys.exit(main(sys.argv))
