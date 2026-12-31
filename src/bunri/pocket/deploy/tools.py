"""Node.js, and the pinned wrangler that Bunri installs for itself.

wrangler is fetched once per output directory with `npm ci` from the lockfile
shipped with Bunri, so every file is checked against a recorded integrity
hash. It lives below `<output>/.pocket/deploy/tools/` and nowhere else.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterator, Mapping

from bunri.pocket.deploy.bundle import version_key
from bunri.pocket.deploy.messages import TOOLS_DOWNLOAD, DeployError

NPM_DIR = Path(__file__).resolve().parent / "npm"
LOCKFILE = "package-lock.json"
NODE_TIMEOUT_SECONDS = 30.0
INSTALL_TIMEOUT_SECONDS = 900.0
STOP_TIMEOUT_SECONDS = 5.0

_PROXY_VARIABLES = ("https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY")
_STAGING_PREFIX = ".installing-"
_NODE_HINT = "https://nodejs.org/ から LTS 版を入れるか、macOS なら `brew install node` で導入してから、もう一度実行してください。"


@dataclass(frozen=True)
class NodeTools:
    node: str
    npm: str


def base_environment(parent: Mapping[str, str] | None = None) -> dict[str, str]:
    """The part of the parent environment a child process is given.

    Built from nothing rather than by removing names, so a credential in the
    parent (`CLOUDFLARE_API_TOKEN` and the like) can never slip through.
    """
    source = os.environ if parent is None else parent
    environment = {"PATH": source.get("PATH", os.defpath), "NO_COLOR": "1"}
    environment.update({name: source[name] for name in _PROXY_VARIABLES if name in source})
    return environment


def stop_group(process: subprocess.Popen[bytes], grace: float = 0.0) -> bool:
    """Wait `grace` seconds for the child, then stop its whole group.

    Returns whether the child still ended by itself.
    """
    by_itself = False
    for signum, timeout in ((None, grace), (signal.SIGTERM, STOP_TIMEOUT_SECONDS), (signal.SIGKILL, STOP_TIMEOUT_SECONDS)):
        if signum is not None:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(process.pid, signum)
        with contextlib.suppress(subprocess.TimeoutExpired):
            process.wait(timeout=timeout)
            by_itself = signum is None
            break
    # A group member may outlive its leader.
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(process.pid, signal.SIGKILL)
    return by_itself


def _package_lock() -> dict:
    return json.loads((NPM_DIR / LOCKFILE).read_text(encoding="utf-8"))


def locked_wrangler_version() -> str:
    return str(_package_lock()["packages"]["node_modules/wrangler"]["version"])


def locked_node_minimum() -> str:
    """The lowest Node.js the pinned wrangler says it runs on."""
    wanted = str(_package_lock()["packages"]["node_modules/wrangler"]["engines"]["node"])
    match = re.fullmatch(r">=(\d+\.\d+\.\d+)", wanted)
    if match is None:
        raise ValueError("engines.node of the pinned wrangler is not a lower bound")
    return match.group(1)


def lockfile_digest() -> str:
    return hashlib.sha256((NPM_DIR / LOCKFILE).read_bytes()).hexdigest()


def find_node(minimum: str) -> NodeTools:
    """Locate a recent enough Node.js, or explain what is missing."""
    node, npm = shutil.which("node"), shutil.which("npm")
    if node is None or npm is None:
        raise DeployError("node", f"Node.js {minimum} 以上(npm を含む)が必要ですが、見つかりません。{_NODE_HINT}")
    try:
        done = subprocess.run(
            [node, "--version"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            env=base_environment(),
            timeout=NODE_TIMEOUT_SECONDS,
        )
        match = re.fullmatch(rb"v(\d+\.\d+\.\d+)", done.stdout.strip()) if done.returncode == 0 else None
        version = match.group(1).decode() if match else None
        recent = version is not None and version_key(version) >= version_key(minimum)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        version, recent = None, False
    if version is None:
        raise DeployError("node", f"Node.js のバージョンを確かめられません。{minimum} 以上が必要です。{_NODE_HINT}")
    if not recent:
        raise DeployError("node", f"Node.js {minimum} 以上が必要です(今のバージョンは {version})。{_NODE_HINT}")
    return NodeTools(node, npm)


def wrangler_script(installed: Path) -> Path:
    return installed / "node_modules" / "wrangler" / "bin" / "wrangler.js"


def _installed_version(directory: Path) -> str | None:
    """The version installed there; None unless the files are really there.

    A symlink anywhere on the way to the script could lead to a program from
    somewhere else, so such a directory counts as not installed.
    """
    modules = directory / "node_modules"
    package = modules / "wrangler"
    try:
        for path in (directory, modules, package, package / "bin"):
            if not stat.S_ISDIR(path.lstat().st_mode):
                return None
        for path in (package / "package.json", wrangler_script(directory)):
            if not stat.S_ISREG(path.lstat().st_mode):
                return None
        value = json.loads((package / "package.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    version = value.get("version") if isinstance(value, dict) else None
    return version if isinstance(version, str) else None


def installed_directory(tools_dir: Path) -> Path:
    return tools_dir / f"wrangler-{lockfile_digest()[:12]}"


def installed_wrangler(tools_dir: Path, version: str) -> Path | None:
    """The script of the pinned wrangler if it is already here, and no other."""
    directory = installed_directory(tools_dir)
    if tools_dir.is_symlink() or _installed_version(directory) != version:
        return None
    return wrangler_script(directory)


@contextlib.contextmanager
def _no_deferral() -> Iterator[None]:
    yield


def ensure_wrangler(
    tools: NodeTools,
    tools_dir: Path,
    version: str,
    say: Callable[[str], None],
    *,
    starting: Callable[[], contextlib.AbstractContextManager[None]] = _no_deferral,
) -> Path:
    """Return the pinned wrangler's script, installing it on first use.

    `starting` wraps the moment a child is started, so that a signal cannot
    land between starting it and being able to stop it.
    """
    script = installed_wrangler(tools_dir, version)
    if script is not None:
        return script

    final = installed_directory(tools_dir)
    say(TOOLS_DOWNLOAD)
    for stale in tools_dir.glob(_STAGING_PREFIX + "*"):
        shutil.rmtree(stale, ignore_errors=True)
    staging = Path(tempfile.mkdtemp(prefix=_STAGING_PREFIX, dir=tools_dir))
    try:
        project, home = staging / "project", staging / "home"
        project.mkdir()
        home.mkdir()
        for name in ("package.json", LOCKFILE):
            shutil.copyfile(NPM_DIR / name, project / name)
        _npm_ci(tools, project, home, starting)
        if _installed_version(project) != version:
            raise DeployError("tools", "導入された wrangler のバージョンが、想定と違います。もう一度実行してください。")
        if final.is_symlink():
            final.unlink()
        elif final.exists():
            shutil.rmtree(final)
        os.rename(project, final)
    except OSError:
        raise DeployError("tools", "wrangler を導入できませんでした。空き容量と、出力先に書き込めるかを確かめてください。") from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    return wrangler_script(final)


def _npm_ci(
    tools: NodeTools,
    project: Path,
    home: Path,
    starting: Callable[[], contextlib.AbstractContextManager[None]],
) -> None:
    # HOME is a throwaway directory: the user's npm settings and cache are
    # neither used nor filled.
    process: subprocess.Popen[bytes] | None = None
    try:
        with starting():
            process = subprocess.Popen(
                [tools.npm, "ci", "--no-audit", "--no-fund"],
                cwd=project,
                env={**base_environment(), "HOME": str(home)},
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
        returncode = process.wait(timeout=INSTALL_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        returncode = None
    finally:
        if process is not None and process.returncode is None:
            stop_group(process)
    if returncode != 0:
        reason = "時間がかかりすぎたため止めました" if returncode is None else f"npm ci の終了コード {returncode}"
        raise DeployError(
            "tools",
            f"wrangler を取得できませんでした({reason})。registry.npmjs.org に接続できるかを確かめて、もう一度実行してください。",
        )
