"""What Bunri remembers about the Pocket it installed for an output directory.

The file says which resources are Bunri's own and how far an installation
got, so that running the command again continues instead of starting over. It
never holds a secret. Each `..._creating` stage is written before the command
that creates the resource: finding one later means "may or may not exist".
"""

from __future__ import annotations

import contextlib
import json
import os
import tempfile
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from bunri.pocket.config import CONNECTION_SAVED_MARK, DEPLOY_STATE_FILE, validate_base_url
from bunri.pocket.deploy.bundle import is_valid_name, is_version
from bunri.pocket.deploy.messages import DeployError
from bunri.pocket.deploy.wrangler import ACCOUNT_ID
from bunri.safepath import is_real_file_in, verified_mkdir

SCHEMA_VERSION = 1
STAGES = (
    "new",
    "bucket_creating",
    "bucket_created",
    "worker_creating",
    "worker_created",
    "deployed",
    "setup_complete",
    "connected",
)


class StateError(DeployError):
    def __init__(self) -> None:
        super().__init__(
            "state",
            "連携の記録(.pocket/deploy-state.json)を読み取れません。壊れているか、通常のファイルではありません。何も変えずに止めました。",
        )


@dataclass(frozen=True)
class DeployState:
    worker_name: str
    bucket_name: str
    account_id: str
    stage: str = "new"
    url: str | None = None
    app_version: str | None = None
    manifest_sha256: str | None = None
    confirmed_url: str | None = None
    last_version_id: str | None = None
    wrangler_version: str | None = None
    pending_update: dict[str, str] | None = None
    origin: str = "installed"
    created_at: str = ""
    updated_at: str = ""

    def reached(self, stage: str) -> bool:
        return STAGES.index(self.stage) >= STAGES.index(stage)

    def owns_url(self, url: str) -> bool:
        """Whether `url` leads to the Worker this record is about."""
        return url in (self.url, self.confirmed_url)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _optional(value: object, valid: Any) -> bool:
    return value is None or (isinstance(value, str) and valid(value))


def _is_url(value: str) -> bool:
    try:
        return validate_base_url(value) == value
    except ValueError:
        return False


def _is_timestamp(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return False
    return True


def _is_consistent(state: DeployState) -> bool:
    """Whether the stage and the other fields can belong together.

    The first deploy records what it deployed together with its stage, so
    those fields are all there from then on and never before. Only a finished
    installation is updated or gets another address confirmed.
    """
    deployed = (state.url, state.app_version, state.manifest_sha256, state.last_version_id, state.wrangler_version)
    if any((value is not None) != state.reached("deployed") for value in deployed):
        return False
    return state.stage == "connected" or (state.confirmed_url is None and state.pending_update is None)


def _parse(value: object) -> DeployState:
    if not isinstance(value, dict) or type(value.get("schema_version")) is not int:
        raise StateError
    fields = {name: value.get(name) for name in DeployState.__dataclass_fields__}
    pending = fields["pending_update"]
    short = lambda text: 0 < len(text) <= 200  # noqa: E731
    valid = (
        value["schema_version"] == SCHEMA_VERSION
        and fields["origin"] == "installed"
        and isinstance(fields["worker_name"], str)
        and is_valid_name(fields["worker_name"])
        and fields["bucket_name"] == fields["worker_name"]
        and isinstance(fields["account_id"], str)
        and ACCOUNT_ID.fullmatch(fields["account_id"]) is not None
        and fields["stage"] in STAGES
        and _optional(fields["url"], _is_url)
        and _optional(fields["confirmed_url"], _is_url)
        and _optional(fields["app_version"], is_version)
        and _optional(fields["wrangler_version"], is_version)
        and _optional(fields["manifest_sha256"], short)
        and _optional(fields["last_version_id"], short)
        and (
            pending is None
            or (isinstance(pending, dict) and set(pending) == {"app_version"} and is_version(pending["app_version"]))
        )
        and _is_timestamp(fields["created_at"])
        and _is_timestamp(fields["updated_at"])
    )
    if not valid:
        raise StateError
    state = DeployState(**fields)
    if not _is_consistent(state):
        raise StateError
    return state


def read_state(out_dir: Path) -> DeployState | None:
    """The record for `out_dir`; None when nothing was installed from it."""
    directory = out_dir / ".pocket"
    path = directory / DEPLOY_STATE_FILE
    if not os.path.lexists(directory):
        return None
    if directory.is_symlink() or not directory.is_dir():
        raise StateError
    if not os.path.lexists(path):
        return None
    if not is_real_file_in(path, directory.resolve()):
        raise StateError
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError):
        raise StateError from None
    return _parse(value)


def write_state(out_dir: Path, state: DeployState) -> DeployState:
    """Store the record atomically, readable by its owner only."""
    now = _now()
    state = replace(state, created_at=state.created_at or now, updated_at=now)
    document = {"schema_version": SCHEMA_VERSION, **asdict(state)}
    payload = json.dumps(document, ensure_ascii=False, indent=2) + "\n"
    try:
        directory = verified_mkdir(out_dir, ".pocket")
        # mkstemp creates the file with mode 0600.
        fd, temp_name = tempfile.mkstemp(prefix=".deploy-state.tmp-", suffix=".json", dir=directory)
        temp = Path(temp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                os.fchmod(stream.fileno(), 0o600)
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temp, directory / DEPLOY_STATE_FILE)
        finally:
            temp.unlink(missing_ok=True)
        with contextlib.suppress(OSError):
            directory_fd = os.open(directory, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
    except OSError:
        raise DeployError("state", "連携の記録を保存できませんでした。空き容量と、出力先に書き込めるかを確かめて、もう一度実行してください。") from None
    return state


def connection_was_saved(out_dir: Path) -> bool:
    """Whether a connection was ever saved since the installation began."""
    return os.path.lexists(out_dir / ".pocket" / CONNECTION_SAVED_MARK)
