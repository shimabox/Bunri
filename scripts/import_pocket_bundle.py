"""Import the files a Bunri Pocket is deployed from into this repository.

A Bunri Pocket release publishes a deploy bundle and, separately, the SHA-256
of its manifest. This script checks one against the other, then replaces
`src/bunri/pocket/bundle/` and records where it came from.

    uv run python scripts/import_pocket_bundle.py bunri-pocket-deploy-v0.5.1.tar.gz --manifest-sha256 <64 hex digits>
    uv run python scripts/import_pocket_bundle.py --check

`--check` applies the same rules to the bundle already imported. Nothing is
changed unless every check passes.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import sys
import tarfile
import tempfile
from pathlib import Path

from bunri.pocket.deploy.bundle import (
    MANIFEST_NAME,
    MAX_FILES,
    MAX_MANIFEST_BYTES,
    MAX_TOTAL_BYTES,
    Bundle,
    BundleError,
    copy_files,
    is_safe_path,
    load_bundled,
    source_record,
    verify_bundle,
)
from bunri.pocket.deploy.messages import DeployError
from bunri.pocket.deploy.tools import locked_node_minimum, locked_wrangler_version

POCKET_DIR = Path(__file__).resolve().parent.parent / "src" / "bunri" / "pocket"
BUNDLE_DIR = POCKET_DIR / "bundle"
BUNDLE_SOURCE = POCKET_DIR / "bundle-source.json"


def _extract(archive: Path, destination: Path) -> Path:
    """Unpack plain files only and return the directory that holds them."""
    seen: set[str] = set()
    tops: set[str] = set()
    total = 0
    try:
        with tarfile.open(archive, mode="r:gz") as tar:
            for member in tar:
                name = member.name.removeprefix("./").rstrip("/")
                if member.isdir() and name in ("", "."):
                    continue
                if not is_safe_path(name) or name in seen:
                    raise BundleError("アーカイブに使えないパスがあります")
                seen.add(name)
                if len(seen) > 2 * MAX_FILES:
                    raise BundleError("ファイルが多すぎます")
                tops.add(name.split("/")[0])
                path = destination.joinpath(*name.split("/"))
                if member.isdir():
                    path.mkdir(parents=True, exist_ok=True)
                    continue
                if not member.isreg():
                    raise BundleError("アーカイブに通常のファイルではないものが含まれています")
                total += member.size
                if total > MAX_TOTAL_BYTES + MAX_MANIFEST_BYTES:
                    raise BundleError("合計の大きさが上限を超えています")
                stream = tar.extractfile(member)
                assert stream is not None
                path.parent.mkdir(parents=True, exist_ok=True)
                with stream, path.open("xb") as out:
                    shutil.copyfileobj(stream, out)
    except (tarfile.TarError, EOFError, OSError):
        raise BundleError("アーカイブを読み取れません") from None
    if MANIFEST_NAME in tops:
        return destination
    if len(tops) != 1:
        raise BundleError("アーカイブの形が違います")
    return destination / tops.pop()


def _install(bundle: Bundle, wrangler_version: str, node_minimum: str) -> None:
    """Swap the new files in; what was there before comes back if that fails.

    Ctrl+C counts as a failure, too. Replacing the record is the last step:
    from then on the import is complete and nothing is undone.
    """
    staging = Path(tempfile.mkdtemp(prefix=".bundle-new-", dir=POCKET_DIR))
    previous = Path(tempfile.mkdtemp(prefix=".bundle-old-", dir=POCKET_DIR)) / "bundle"
    complete = False
    try:
        fresh = staging / "bundle"
        fresh.mkdir()
        copy_files(bundle, fresh)
        (fresh / MANIFEST_NAME).write_bytes(bundle.manifest_bytes)
        verify_bundle(
            fresh, wrangler_version=wrangler_version, node_minimum=node_minimum, manifest_sha256=bundle.manifest_sha256
        )
        record = staging / BUNDLE_SOURCE.name
        record.write_bytes(source_record(bundle))
        first_import = not os.path.lexists(BUNDLE_DIR)
        try:
            if not first_import:
                os.rename(BUNDLE_DIR, previous)
            os.rename(fresh, BUNDLE_DIR)
            os.replace(record, BUNDLE_SOURCE)
        except BaseException:
            # An interruption can land just after a step took effect, so what
            # there is to undo is read from the files.
            complete = not os.path.lexists(record)
            if not complete:
                if first_import or os.path.lexists(previous):
                    shutil.rmtree(BUNDLE_DIR, ignore_errors=True)
                if os.path.lexists(previous):
                    os.rename(previous, BUNDLE_DIR)
            raise
        complete = True
    finally:
        shutil.rmtree(staging, ignore_errors=True)
        # Kept if the previous files could not be put back.
        if complete or not os.path.lexists(previous):
            shutil.rmtree(previous.parent, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Bunri Pocket の設置用の一式を取り込みます。")
    parser.add_argument("source", nargs="?", type=Path, help="一式のディレクトリか .tar.gz")
    parser.add_argument("--manifest-sha256", help="一式とは別の経路で得た manifest.json の SHA-256")
    parser.add_argument("--check", action="store_true", help="書き換えずに、取り込み済みの一式を確かめる")
    args = parser.parse_args()
    if args.check == (args.source is not None) or args.check == (args.manifest_sha256 is not None):
        parser.error("一式と --manifest-sha256 の両方か、--check だけを指定してください")

    try:
        wrangler_version, node_minimum = locked_wrangler_version(), locked_node_minimum()
        if args.check:
            bundle = load_bundled(
                wrangler_version=wrangler_version, node_minimum=node_minimum, bundle_dir=BUNDLE_DIR, source=BUNDLE_SOURCE
            )
            print(f"取り込み済みの一式を確認しました: Bunri Pocket {bundle.app_version}({bundle.commit})")
            return 0
        expected = args.manifest_sha256.lower()
        if re.fullmatch(r"[0-9a-f]{64}", expected) is None:
            parser.error("--manifest-sha256 は 16 進 64 桁で指定してください")
        with tempfile.TemporaryDirectory() as tmp:
            root = args.source if args.source.is_dir() else _extract(args.source, Path(tmp))
            bundle = verify_bundle(
                root, wrangler_version=wrangler_version, node_minimum=node_minimum, manifest_sha256=expected
            )
            _install(bundle, wrangler_version, node_minimum)
    except DeployError as exc:
        print(exc, file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"一式を書き込めませんでした: {type(exc).__name__}", file=sys.stderr)
        return 1
    print(f"Bunri Pocket {bundle.app_version}({bundle.commit})を取り込みました。")
    print(f"manifest.json の SHA-256: {bundle.manifest_sha256}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
