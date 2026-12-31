"""Check that a changed Bunri Pocket bundle comes with a higher version.

Whoever uses a clone of the main branch installs whatever bundle is on it, so
two different bundles must never go by the same version there. This compares
the bundle in the working tree with the one in an earlier commit:

    python3 scripts/check_pocket_bundle_version.py --base origin/main

Only the files count: a bundle that merely names another wrangler version
needs no new version of its own. An empty `--base` stands for "there is no
earlier commit" and passes with a note; one that cannot be read fails.

It needs the standard library and git, nothing else.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = "src/bunri/pocket/bundle/manifest.json"
VERSION = re.compile(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)")


class CheckError(Exception):
    pass


def _git(*arguments: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(["git", "-C", str(ROOT), *arguments], capture_output=True, stdin=subprocess.DEVNULL)


def _base_manifest(base: str) -> bytes | None:
    """The manifest in the commit `base`; None if that commit has no bundle."""
    resolved = _git("rev-parse", "--verify", "--quiet", "--end-of-options", base + "^{commit}")
    if resolved.returncode != 0:
        raise CheckError(f"比べる相手の commit を読み取れません: {base}")
    commit = resolved.stdout.decode("ascii").strip()
    listed = _git("ls-tree", "-z", "--full-tree", commit, "--", MANIFEST)
    if listed.returncode != 0:
        raise CheckError(f"比べる相手の commit の中を読み取れません: {base}")
    if not listed.stdout:
        return None
    shown = _git("cat-file", "blob", f"{commit}:{MANIFEST}")
    if shown.returncode != 0:
        raise CheckError(f"比べる相手の一式の manifest.json を読み取れません: {base}")
    return shown.stdout


def _current_manifest() -> bytes | None:
    try:
        return (ROOT / MANIFEST).read_bytes()
    except FileNotFoundError:
        return None


def _parse(raw: bytes, whose: str) -> tuple[Any, str]:
    """The files a manifest lists, and the version it gives them."""
    try:
        manifest = json.loads(raw.decode("utf-8"))
        files, version = manifest["files"], manifest["app"]["version"]
    except (ValueError, KeyError, TypeError):
        raise CheckError(f"{whose}一式の manifest.json の形が違います") from None
    if not isinstance(version, str) or VERSION.fullmatch(version) is None:
        raise CheckError(f"{whose}一式のバージョンが X.Y.Z の形ではありません")
    return files, version


def _key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def check(base: str) -> str:
    """Return what was found; raise CheckError if it must not be merged."""
    if not base:
        return "注記: 比べる相手の commit が無いため、バージョンの上げ忘れは確かめていません"
    before, now = _base_manifest(base), _current_manifest()
    if now is None:
        if before is not None:
            raise CheckError("比べる相手に有る Bunri Pocket の一式が、今はありません")
        return "Bunri Pocket の一式は、まだ入っていません"
    new_files, new_version = _parse(now, "今の")
    if before is None:
        return f"最初の一式です: {new_version}"
    old_files, old_version = _parse(before, "比べる相手の")
    if new_files == old_files:
        return f"一式のファイルは変わっていません: {new_version}"
    if _key(new_version) <= _key(old_version):
        raise CheckError(
            f"一式のファイルが変わっていますが、バージョンが上がっていません({old_version} → {new_version})。"
            "pocket/ で npm version X.Y.Z --no-git-tag-version を実行してバージョンを上げ、make pocket-bundle で作り直します"
        )
    return f"一式のファイルが変わり、バージョンも上がっています: {old_version} → {new_version}"


def main() -> int:
    parser = argparse.ArgumentParser(description="Bunri Pocket の一式が変わったときに、バージョンも上がっていることを確かめます。")
    parser.add_argument("--base", required=True, help="比べる相手の commit。空なら比べずに合格する")
    args = parser.parse_args()
    try:
        print(check(args.base))
    except CheckError as exc:
        print(exc, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
