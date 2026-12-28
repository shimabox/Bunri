"""Put the files a Bunri Pocket is deployed from into place.

`npm run bundle:deploy -- --out <directory>` in `pocket/` builds them. This
script checks what was built, by the rules a deploy applies, and replaces
`src/bunri/pocket/bundle/` with it. `make pocket-bundle` does both.

    uv run python scripts/import_pocket_bundle.py <directory>/bunri-pocket-deploy-v0.7.1
    uv run python scripts/import_pocket_bundle.py --check

`--check` applies the same rules to the bundle already in place. Nothing is
changed unless every check passes.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
import tempfile
from pathlib import Path

from bunri.pocket.deploy.bundle import MANIFEST_NAME, Bundle, copy_files, load_bundled, verify_bundle
from bunri.pocket.deploy.messages import DeployError
from bunri.pocket.deploy.tools import locked_node_minimum, locked_wrangler_version

POCKET_DIR = Path(__file__).resolve().parent.parent / "src" / "bunri" / "pocket"
BUNDLE_DIR = POCKET_DIR / "bundle"


def _install(bundle: Bundle, wrangler_version: str, node_minimum: str) -> None:
    """Swap the new files in; what was there before comes back if that fails.

    Ctrl+C counts as a failure, too. Moving the new files in is the last step:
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
        try:
            if os.path.lexists(BUNDLE_DIR):
                os.rename(BUNDLE_DIR, previous)
            os.rename(fresh, BUNDLE_DIR)
        except BaseException:
            # An interruption can land just after a step took effect, so what
            # there is to undo is read from the files.
            complete = not os.path.lexists(fresh)
            if not complete and os.path.lexists(previous):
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
    parser.add_argument("source", nargs="?", type=Path, help="一式のディレクトリ")
    parser.add_argument("--check", action="store_true", help="書き換えずに、取り込み済みの一式を確かめる")
    args = parser.parse_args()
    if args.check == (args.source is not None):
        parser.error("一式のディレクトリか、--check のどちらかを指定してください")

    try:
        wrangler_version, node_minimum = locked_wrangler_version(), locked_node_minimum()
        if args.check:
            bundle = load_bundled(wrangler_version=wrangler_version, node_minimum=node_minimum, bundle_dir=BUNDLE_DIR)
            print(f"取り込み済みの一式を確認しました: Bunri Pocket {bundle.app_version}")
            return 0
        bundle = verify_bundle(
            args.source, wrangler_version=wrangler_version, node_minimum=node_minimum, manifest_sha256=None
        )
        _install(bundle, wrangler_version, node_minimum)
    except DeployError as exc:
        print(exc, file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"一式を書き込めませんでした: {type(exc).__name__}", file=sys.stderr)
        return 1
    print(f"Bunri Pocket {bundle.app_version} の一式を取り込みました。")
    print(f"manifest.json の SHA-256: {bundle.manifest_sha256}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
