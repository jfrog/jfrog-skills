#!/usr/bin/env python3
"""Helpers for the Sync Plugins workflow (.github/workflows/sync-plugins.yml).

Usage:
  python3 .github/scripts/jfrog-sync-plugins.py matrix
  python3 .github/scripts/jfrog-sync-plugins.py copy
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

PLUGINS_FILE: Path = Path(".github/plugins.json")
SOURCE: str = "skills"                # directory under jfrog-skills we vendor into each plugin
UPSTREAM_DIR: Path = Path("upstream")  # sibling checkout of jfrog-skills@version (set by the workflow)
PLUGIN_DIR: Path = Path("plugin")      # sibling checkout of the target plugin repo (set by the workflow)
USAGE: str = "usage: jfrog-sync-plugins.py matrix|copy"
HARNESS_FILES: str = "*/references/harness-*.md"  # per-harness skill references, under skills/
COMMON_HARNESS_FILE: str = "harness-common.md"     # shared by every harness, always kept
HARNESS_NAME = re.compile(r"^[a-z0-9][a-z0-9-]*$")
# Inline links `](target)` and reference definitions `[id]: target`, with an
# optional title or a target in <angle brackets>.
MD_LINK = re.compile(
    r"\]\(\s*(?:<([^>]*)>|([^)\s]+))|^\s*\[[^\]]+\]:\s*(?:<([^>]*)>|(\S+))", re.M
)


def fail(msg: str) -> None:
    print(f"::error::{msg}", file=sys.stderr)
    sys.exit(1)


def create_matrix() -> None:
    """Emit a GitHub Actions matrix from .github/plugins.json.

    Optional env:
      PLUGIN  Plugin name to include, or "all" (default). Unknown names fail.

    Writes `matrix=<compact-json>` to $GITHUB_OUTPUT and prints it to stdout.

    Example input (.github/plugins.json):
        { "plugins": [{ "name": "claude-plugin", "dest_prefix": "" }] }

    Example output (appended to $GITHUB_OUTPUT):
        matrix={"include":[{"name":"claude-plugin","dest_prefix":""}]}
    """
    data: dict = json.loads(PLUGINS_FILE.read_text())
    plugins: list[dict] = data["plugins"]
    plugin_filter: str = (os.environ.get("PLUGIN") or "all").strip()
    if plugin_filter and plugin_filter != "all":
        known = [p["name"] for p in plugins]
        plugins = [p for p in plugins if p["name"] == plugin_filter]
        if not plugins:
            fail(f"unknown plugin {plugin_filter!r}; known: {', '.join(known)}")

    matrix: dict = {"include": plugins}

    output_file: str | None = os.environ.get("GITHUB_OUTPUT")
    if output_file:
        with open(output_file, "a", encoding="utf-8") as f:
            f.write(f"matrix={json.dumps(matrix, separators=(',', ':'))}\n")

    print(json.dumps(matrix, indent=2))


def load_json_list(env_name: str) -> list[dict]:
    """Parse a JSON array from an env var; treat missing/empty/null as []."""
    raw: str = os.environ.get(env_name, "[]") or "[]"
    if raw.strip() in ("", "null"):
        return []
    data = json.loads(raw)
    return data if isinstance(data, list) else []


def load_harness() -> list:
    """HARNESS as a list; [] when unset or null. Any other non-list fails, so a
    typo cannot turn the filter off."""
    raw: str = os.environ.get("HARNESS", "").strip()
    if raw in ("", "null"):
        return []
    data = json.loads(raw)
    if not isinstance(data, list):
        fail(f"HARNESS must be a JSON array, got {raw}")
    return data


def resolve_json_parent(data: dict, dotted_path: str) -> tuple[dict | list, str | int]:
    """Walk a dotted JSON path; return (parent, leaf_key) for the final field.

    Numeric path segments are treated as list indices, e.g.
    "plugins.0.version" -> (plugins[0], "version").
    """
    keys: list = [int(p) if p.isdigit() else p for p in dotted_path.split(".")]
    parent: dict | list = data
    for key in keys[:-1]:
        parent = parent[key]
    return parent, keys[-1]


def copy_skills_folder() -> None:
    """Copy skills/ into the plugin at DEST_PREFIX, then update pins and bump
    each configured version file in lock-step — but only bump versions if the
    copy (or pin update) actually produced changes.

    Required env:
      DEST_PREFIX    Prefix inside the plugin, may be empty.
                     e.g. "plugins/jfrog" -> skills/ lands at plugins/jfrog/skills/.

    Optional env:
      VERSION        Tag being synced (e.g. "v0.22.0"). Required when PIN_UPDATES
                     is non-empty; written into each pin field as-is.
      VERSION_BUMPS  JSON array of {file, path} entries.
                     Each entry points to a JSON file inside the plugin and a
                     dotted path to the semver field to patch-bump.
      PIN_UPDATES    JSON array of {file, path} entries.
                     Each entry points to a vendor-pin JSON file (e.g.
                     sync-skills-vendor.json) whose field is set to VERSION.
                     Needed for plugins whose CI re-vendors from the pin.
      HARNESS        JSON array of harness names, e.g. ["claude"]. When
                     non-empty, the copy keeps harness-common.md and
                     harness-<name>.md for each name, and drops every other
                     skills/*/references/harness-*.md (see filter_harness_files).
    """
    dest_prefix: str = os.environ.get("DEST_PREFIX", "").strip("/")
    bumps: list[dict] = load_json_list("VERSION_BUMPS")
    pins: list[dict] = load_json_list("PIN_UPDATES")
    harnesses: list = load_harness()
    version: str = os.environ.get("VERSION", "").strip()

    src: Path = UPSTREAM_DIR / SOURCE
    if not src.exists():
        fail(f"upstream missing {SOURCE}/ at {src}")

    dest: Path = PLUGIN_DIR / dest_prefix / SOURCE if dest_prefix else PLUGIN_DIR / SOURCE
    if dest.exists():
        shutil.rmtree(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(src, dest)
    print(f"Copied {src} -> {dest.relative_to(PLUGIN_DIR)}")

    if harnesses:
        filter_harness_files(dest, harnesses)

    if pins:
        if not version:
            fail("VERSION is required when PIN_UPDATES is set")
        for pin in pins:
            set_json_value(PLUGIN_DIR / pin["file"], pin["path"], version)

    if not bumps:
        return
    if not has_changes(PLUGIN_DIR):
        print("No skill changes detected — skipping version bumps.")
        return
    for bump in bumps:
        bump_patch_version(PLUGIN_DIR / bump["file"], bump["path"])


def filter_harness_files(skills_dir: Path, harnesses: list) -> None:
    """Keep only the listed harnesses' reference files in a plugin's skills copy.

    Some skills hold one reference file per agent harness, next to a shared
    harness-common.md (e.g. skills/jfrog-mcp-management/references/). A plugin
    that runs in one harness only needs that harness's file, so with HARNESS
    set this keeps harness-common.md plus harness-<name>.md for each listed
    name, in every skill, and deletes every other skills/*/references/harness-*.md.

    Fails if a name is not a harness file suffix, if no skill has
    harness-<name>.md, or if a kept .md file links to a deleted file.

    Example: HARNESS=["claude"] keeps harness-common.md and harness-claude.md.
    """
    for name in harnesses:
        if not isinstance(name, str) or not HARNESS_NAME.match(name) or name == "common":
            fail(f"HARNESS: invalid harness name {name!r}")
        if not list(skills_dir.glob(f"*/references/harness-{name}.md")):
            fail(f"HARNESS: no skill has references/harness-{name}.md")

    keep: set[str] = {COMMON_HARNESS_FILE, *(f"harness-{name}.md" for name in harnesses)}
    dropped: set[Path] = set()
    for path in sorted(skills_dir.glob(HARNESS_FILES)):
        if path.name not in keep:
            dropped.add(path.resolve())
            path.unlink()
            print(f"Dropped {path.relative_to(skills_dir.parent)} (harness {', '.join(harnesses)})")

    dangling: list[str] = []
    for md in sorted(skills_dir.rglob("*.md")):
        for match in MD_LINK.finditer(md.read_text(encoding="utf-8")):
            target: str = next(group for group in match.groups() if group).split("#", 1)[0]
            if not target or re.match(r"[a-zA-Z][a-zA-Z0-9+.-]*:", target):
                continue  # same-file anchor or URL
            if (md.parent / target).resolve() in dropped:
                dangling.append(f"{md.relative_to(skills_dir.parent)} -> {target}")
    if dangling:
        fail("kept files link to dropped harness files: " + "; ".join(dangling))


def has_changes(repo_dir: Path) -> bool:
    """Return True if `git status --porcelain` reports any working-tree changes."""
    result = subprocess.run(
        ["git", "status", "--porcelain"],
        cwd=repo_dir,
        capture_output=True,
        text=True,
        check=True,
    )
    return bool(result.stdout.strip())


def set_json_value(file_path: Path, dotted_path: str, value: str) -> None:
    data: dict = json.loads(file_path.read_text())
    parent, leaf_key = resolve_json_parent(data, dotted_path)
    previous = parent[leaf_key]
    parent[leaf_key] = value
    file_path.write_text(json.dumps(data, indent=2) + "\n")
    print(f"Set {file_path.relative_to(PLUGIN_DIR)} {dotted_path}: {previous} -> {value}")


def bump_patch_version(file_path: Path, dotted_path: str) -> None:
    # Patch-only: the sync-plugins PR commit/title must lead with [patch] so each
    # plugin's release workflow ships a release on merge.
    data: dict = json.loads(file_path.read_text())
    parent, leaf_key = resolve_json_parent(data, dotted_path)

    current: str = parent[leaf_key]
    major, minor, patch = current.split(".")
    new_version: str = f"{major}.{minor}.{int(patch) + 1}"
    parent[leaf_key] = new_version

    file_path.write_text(json.dumps(data, indent=2) + "\n")
    print(f"Bumped {file_path.relative_to(PLUGIN_DIR)} {dotted_path}: {current} -> {new_version}")


def main() -> None:
    # sys.argv[0] is the script path; sys.argv[1] is the first real argument.
    # We expect exactly one argument: either "matrix" or "copy".
    command: str = sys.argv[1] if len(sys.argv) == 2 else ""

    if command == "matrix":
        create_matrix()
    elif command == "copy":
        copy_skills_folder()
    else:
        fail(USAGE)


if __name__ == "__main__":
    main()
