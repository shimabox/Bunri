"""A changed Bunri Pocket bundle must come with a higher version."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "check_pocket_bundle_version.py"
BUNDLE = Path("src/bunri/pocket/bundle")
# Whatever git settings and hooks the person running the tests has.
GIT_ENVIRONMENT = {
    **{name: value for name, value in os.environ.items() if not name.startswith("GIT_")},
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_SYSTEM": os.devnull,
}


def git(root, *arguments):
    identity = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"]
    done = subprocess.run(
        ["git", *identity, *arguments], cwd=root, env=GIT_ENVIRONMENT, capture_output=True, text=True, check=True
    )
    return done.stdout.strip()


def manifest(version, content="a", wrangler="4.177.0"):
    return json.dumps(
        {
            "app": {"name": "bunri-pocket", "version": version},
            "wrangler": {"version": wrangler},
            "files": [{"path": "index.js", "sha256": content * 64, "size": 1}],
        }
    )


def put(root, text):
    shutil.rmtree(root / BUNDLE, ignore_errors=True)
    if text is not None:
        (root / BUNDLE).mkdir(parents=True)
        (root / BUNDLE / "manifest.json").write_text(text)


def commit(root):
    git(root, "add", ".")
    git(root, "commit", "--quiet", "--allow-empty", "--message", "state")
    return git(root, "rev-parse", "HEAD")


def check(root, base):
    # -S leaves out installed packages: the script needs none of them.
    return subprocess.run(
        [sys.executable, "-S", str(root / "scripts" / SCRIPT.name), "--base", base],
        cwd=root / "scripts", env=GIT_ENVIRONMENT, capture_output=True, text=True, stdin=subprocess.DEVNULL,
    )


@pytest.fixture
def repository(tmp_path):
    root = tmp_path / "repository"
    (root / "scripts").mkdir(parents=True)
    shutil.copyfile(SCRIPT, root / "scripts" / SCRIPT.name)
    git(root, "init", "--quiet")
    return root


CASES = {
    "the first bundle": (None, manifest("0.7.1"), 0),
    "no bundle yet": (None, None, 0),
    "the same files": (manifest("0.7.1"), manifest("0.7.1"), 0),
    "the same files for another wrangler": (manifest("0.7.1"), manifest("0.7.1", wrangler="4.128.0"), 0),
    "other files, the same version": (manifest("0.7.1"), manifest("0.7.1", "b"), 1),
    "other files, a higher version": (manifest("0.7.1"), manifest("0.7.2", "b"), 0),
    "other files, a version higher as a number": (manifest("0.9.0"), manifest("0.10.0", "b"), 0),
    "other files, a lower version": (manifest("0.7.1"), manifest("0.7.0", "b"), 1),
    "other files, a version lower as a number": (manifest("0.10.0"), manifest("0.9.0", "b"), 1),
    "the bundle is gone": (manifest("0.7.1"), None, 1),
    "the bundle cannot be read": (manifest("0.7.1"), "{", 1),
    "the earlier bundle cannot be read": ("{}", manifest("0.7.1"), 1),
    "a version of another form": (manifest("0.7.1"), manifest("0.8", "b"), 1),
}


@pytest.mark.parametrize("name", CASES)
def test_the_version_is_compared_with_an_earlier_commit(repository, name):
    before, now, code = CASES[name]
    put(repository, before)
    base = commit(repository)
    put(repository, now)
    commit(repository)
    done = check(repository, base)
    assert done.returncode == code, done.stdout + done.stderr
    # One line that says why, without a traceback.
    assert len((done.stderr if code else done.stdout).splitlines()) == 1


def test_an_empty_base_passes_with_a_note(repository):
    put(repository, manifest("0.7.1"))
    commit(repository)
    done = check(repository, "")
    assert done.returncode == 0 and "注記" in done.stdout


@pytest.mark.parametrize("base", ["0" * 40, "no-such-branch", "--help"])
def test_a_base_that_cannot_be_read_fails(repository, base):
    put(repository, manifest("0.7.1"))
    commit(repository)
    if base == "--help":
        done = subprocess.run(
            [sys.executable, str(repository / "scripts" / SCRIPT.name), f"--base={base}"],
            env=GIT_ENVIRONMENT, capture_output=True, text=True,
        )
    else:
        done = check(repository, base)
    assert done.returncode == 1 and "読み取れません" in done.stderr
