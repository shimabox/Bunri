"""For test modules about files that only a checkout of the repository has."""

from __future__ import annotations

from pathlib import Path

import pytest


def skip_module_without(path: Path) -> None:
    """Skip the calling test module where `path`, a file at the root of the
    repository, was left out on purpose: the `dev` Docker image.

    A checkout is told apart by its `.git` (a file, not a directory, in a
    linked worktree). There the module always runs, so that a file that went
    missing fails its tests instead of silencing them.
    """
    if not path.exists() and not (path.parent / ".git").exists():
        pytest.skip(f"{path.name} is not part of the dev image; this module needs a checkout", allow_module_level=True)
