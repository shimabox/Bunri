"""A file name is data: no documented command lets `make` interpret one.

`make` treats the value of a variable given on its command line as its own
syntax, and a recipe hands the result to a shell. File names therefore go
straight to `bunri`, and the Makefile has no target that takes one.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

from checkout_only import skip_module_without

_REPO_ROOT = Path(__file__).resolve().parents[1]
_MAKEFILE = _REPO_ROOT / "Makefile"
_SETUP_SCRIPT = _REPO_ROOT / "setup.sh"
_README = _REPO_ROOT / "README.md"
_DOCS = _REPO_ROOT / "docs"
skip_module_without(_MAKEFILE)
skip_module_without(_SETUP_SCRIPT)


@pytest.fixture
def make() -> str:
    path = shutil.which("make")
    if path is None:
        # In CI a skip would hide that nothing was checked.
        if "CI" in os.environ:
            pytest.fail("make is required in CI")
        pytest.skip("make is not available")
    return path


@pytest.mark.parametrize(
    "name",
    [
        "song.mp3",
        "song$(shell touch '{marker}').mp3",
        "song`touch '{marker}'`.mp3",
        "song\"; touch '{marker}'; \".mp3",
    ],
    ids=["plain", "make-function", "command-substitution", "closing-quote"],
)
def test_a_file_name_given_to_make_is_never_run(make: str, tmp_path: Path, name: str) -> None:
    marker = tmp_path / "marker"
    log = tmp_path / "uv.log"
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    touch = shutil.which("touch")
    assert touch is not None
    (bin_dir / "touch").symlink_to(touch)
    uv = bin_dir / "uv"
    uv.write_text('#!/bin/sh\necho called >> "$BUNRI_TEST_LOG"\n', encoding="utf-8")
    uv.chmod(0o755)
    # The settings of a `make` that runs these tests are not for this one.
    env = {key: value for key, value in os.environ.items() if key not in ("MAKEFLAGS", "MFLAGS", "MAKELEVEL", "FILE")}
    env.update(PATH=str(bin_dir), BUNRI_TEST_LOG=str(log), LC_ALL="C")

    result = subprocess.run(
        [make, "separate", "FILE=" + name.format(marker=marker)],
        cwd=_REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )

    assert not marker.exists(), "part of the file name was run as a command"
    assert not log.exists(), "uv was called"
    assert result.returncode != 0
    assert "No rule to make target" in result.stderr


def test_no_document_passes_a_file_name_to_make() -> None:
    assert "FILE" not in _MAKEFILE.read_text(encoding="utf-8")
    documents = sorted(_DOCS.glob("*.md"))
    assert documents
    for path in (_README, _SETUP_SCRIPT, *documents):
        assert "make separate" not in path.read_text(encoding="utf-8"), path.name
