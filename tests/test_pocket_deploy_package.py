"""What an installation needs is part of the built package."""

from __future__ import annotations

import shutil
import subprocess
import zipfile
from pathlib import Path

import pytest

from bunri.pocket.deploy.bundle import BUNDLE_DIR
from bunri.pocket.deploy.tools import NPM_DIR

ROOT = Path(__file__).resolve().parent.parent


def test_the_wheel_holds_the_lockfile_and_any_bundle_but_nothing_from_outside_the_package(tmp_path):
    uv = shutil.which("uv")
    if uv is None:
        pytest.skip("uv is not available")
    done = subprocess.run(
        [uv, "build", "--wheel", "--out-dir", str(tmp_path), str(ROOT)],
        capture_output=True, text=True, stdin=subprocess.DEVNULL,
    )
    assert done.returncode == 0, done.stderr
    (wheel,) = tmp_path.glob("*.whl")
    expected = [NPM_DIR / "package.json", NPM_DIR / "package-lock.json"]
    if BUNDLE_DIR.is_dir():
        expected += [path for path in BUNDLE_DIR.rglob("*") if path.is_file()]
    with zipfile.ZipFile(wheel) as archive:
        for path in expected:
            assert archive.read(path.relative_to(ROOT / "src").as_posix()) == path.read_bytes()
        # Neither the source of the Pocket (pocket/) nor anything else of the repository.
        tops = {name.split("/")[0] for name in archive.namelist()}
    (metadata,) = tops - {"bunri"}
    assert metadata.startswith("bunri-") and metadata.endswith(".dist-info")
