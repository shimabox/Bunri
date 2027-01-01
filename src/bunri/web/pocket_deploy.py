"""Web endpoints for installing a Bunri Pocket, and the installation they follow.

The work is done by a child process (web/pocket_deploy_worker.py). What it
says is kept here in memory only: never on disk, in a job record or in a log.

The endpoints are guarded like the other settings of the Pocket (see
web/pocket_settings.py). Reading the state is a POST as well, because it can
hold the code of a Cloudflare login and a GET would pass without an Origin.
Responses never contain a password, a key, an upload token or a secret of the
Pocket. Three things are shown while they are needed, and then forgotten: the
login, the salt a key is derived with, and the URL of the finished Pocket.
"""

from __future__ import annotations

import contextlib
import json
import subprocess
import sys
import threading
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from bunri.pocket.config import PocketConfig, read_config
from bunri.pocket.deploy import messages
from bunri.pocket.deploy.bundle import APP_NAME, is_valid_name
from bunri.pocket.deploy.state import StateError, read_state
from bunri.pocket.deploy.tools import locked_node_minimum
from bunri.pocket.lock import SyncLock, SyncLockBusy
from bunri.pocket.password import DK_LEN, PasswordResetError, b64url, decode_b64url
from bunri.web.jobs import JobStore
from bunri.web.pocket_settings import _BUSY, _read_body, _require_browser_origin, _require_json

Launch = Callable[[list[str]], "subprocess.Popen[bytes]"]

ROUTES = "/api/pocket/deploy/"
LINES_LIMIT = 500
# What a killed run left is removed when the server starts. While something
# else is still running, that is tried again. Read at call time.
CLEAN_INTERVAL_SECONDS = 30.0
CLEAN_ATTEMPTS = 20
# How long the server waits for the child when it stops. Removing a login can
# take most of it.
STOP_LIMIT_SECONDS = 75.0

# The reasons for stopping that pass by themselves.
_PASSING = ("child_running", "busy")
_ENDED_EARLY = {"outcome": "stopped", "kind": "ended", "message": "連携の処理が途中で終わりました。" + messages.RETRY}
_NOT_STARTED = {"outcome": "stopped", "kind": "ended", "message": "連携の処理を始められませんでした。" + messages.RETRY}
_LOGIN_LEFT = (
    "前回の連携で使ったログイン情報が、この出力先に残っています。"
    "Bunri のフォルダで次のコマンドを実行すると消せます: "
)


def _launch(arguments: list[str]) -> "subprocess.Popen[bytes]":
    # A session of its own: Ctrl+C in the terminal of the server must not
    # reach it, or the wrangler it runs, before the server says so.
    return subprocess.Popen(
        [sys.executable, "-P", "-m", "bunri.web.pocket_deploy_worker", *arguments],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


def _shown(text: str) -> str:
    """`text` with its commands written the way they work after `make setup`."""
    return text.replace("`bunri pocket ", "`uv run bunri pocket ")


@dataclass
class _Installation:
    """What the page draws. `result` is there once it ended."""

    lines: deque[str] = field(default_factory=lambda: deque(maxlen=LINES_LIMIT))
    login: dict[str, Any] | None = None
    request: dict[str, Any] | None = None
    # The page said that it holds the password, and what the connection was
    # by then: once that changed, no further key is needed.
    password_held: bool = False
    connection_before: PocketConfig | None = None
    cancelling: bool = False
    result: dict[str, Any] | None = None


class PocketDeploy:
    """The one child process that may work on the Pocket of `out_dir`."""

    def __init__(self, out_dir: Path, store: JobStore, launch: Launch | None = None) -> None:
        self._out, self._store, self._launch = out_dir, store, launch or _launch
        # Guards everything below, and is notified whenever any of it changes.
        self._changed = threading.Condition()
        self._child: subprocess.Popen[bytes] | None = None
        self._installing = False
        self._work: _Installation | None = None
        self._cleaned: dict[str, Any] | None = None
        self._cleaning_over = False
        self._notice: str | None = None
        self._stopping = False

    # -- used by the other routes ------------------------------------------------

    def lock(self) -> SyncLock:
        """The lock for changing the Pocket or the connection to it.

        Refused from the moment an installation was accepted: the child takes
        this lock itself, but only a little later.
        """
        with self._changed:
            if self._installing:
                raise SyncLockBusy
        return SyncLock(self._out).acquire()

    # -- the child -----------------------------------------------------------------

    def _start_child(self, arguments: list[str], ended: Callable[[dict[str, Any]], None]) -> None:
        """Start the child; `ended` gets its result, with the state guarded."""
        self._child = child = self._launch(arguments)
        threading.Thread(target=self._follow, args=(child, ended), daemon=True).start()

    def _follow(self, child: "subprocess.Popen[bytes]", ended: Callable[[dict[str, Any]], None]) -> None:
        result = _ENDED_EARLY
        for line in child.stdout:
            try:
                message = json.loads(line)
            except ValueError:
                continue  # cut short: the child was killed while writing it
            if message["type"] == "result":
                result = message
                continue
            with self._changed:
                # What the cleaning says is not part of any installation.
                if self._installing and self._work is not None:
                    self._take(self._work, message)
        child.wait()
        child.stdout.close()
        with self._changed:
            with contextlib.suppress(OSError):
                child.stdin.close()
            self._child = None
            ended(result)
            self._changed.notify_all()

    def _tell(self, kind: str, **fields: object) -> None:
        # A child that is gone has a result on its way.
        if self._child is not None:
            with contextlib.suppress(OSError, ValueError):
                self._child.stdin.write(json.dumps({"type": kind, **fields}).encode("ascii") + b"\n")
                self._child.stdin.flush()

    def _take(self, work: _Installation, message: dict[str, Any]) -> None:
        kind = message.pop("type")
        # Whatever comes after a login says that it is over.
        work.login = None
        if kind == "say":
            work.lines.extend(line for line in _shown(message["text"]).splitlines() if line.strip())
        elif work.cancelling:
            pass
        elif kind == "login":
            work.login = message
        else:
            work.request = {"type": kind, **message}

    # -- installing ------------------------------------------------------------------

    def start(self, name: str | None) -> None:
        with self._changed:
            if self._stopping or self._child is not None or self._store.active_pocket_job() is not None:
                raise SyncLockBusy
            self._work = _Installation()
            self._installing = True
            try:
                self._start_child(["install", str(self._out), *([name] if name is not None else [])], self._installed)
            except OSError:
                self._installed(_NOT_STARTED)
            self._changed.notify_all()

    def _installed(self, result: dict[str, Any]) -> None:
        work = self._work
        assert work is not None
        work.login = work.request = None
        work.password_held = False
        work.connection_before = None
        work.result = result
        self._installing = False
        # An installation begins with the cleaning, so only one that was
        # stopped by something still running leaves any of it to do.
        self._cleaning_over = result.get("kind") not in _PASSING

    def _connection(self) -> PocketConfig | None:
        with contextlib.suppress(OSError, ValueError):
            return read_config(self._out)
        return None

    def _answer(self, kind: str, number: int, **fields: object) -> bool:
        """Answer the request the child waits with; False if it is another."""
        work = self._work
        if work is None or work.request is None or (work.request["type"], work.request["id"]) != (kind, number):
            return False
        work.request = None
        self._tell(kind, id=number, **fields)
        return True

    def hold_password(self, number: int) -> bool:
        with self._changed:
            if not self._answer("password", number):
                return False
            assert self._work is not None
            self._work.password_held = True
            self._work.connection_before = self._connection()
            return True

    def give_key(self, number: int, key: bytes) -> bool:
        with self._changed:
            return self._answer("key", number, key=b64url(key))

    def cancel(self) -> None:
        with self._changed:
            work = self._work
            if self._installing and work is not None and not work.cancelling:
                work.cancelling = True
                work.login = work.request = None
                self._tell("cancel")

    def close(self) -> None:
        with self._changed:
            if not self._installing:
                self._work = None

    # -- what the page draws -----------------------------------------------------------

    def _choose(self) -> dict[str, Any]:
        try:
            state = read_state(self._out)
        except StateError:
            state = None  # the installation says what is wrong with it
        name = state.worker_name if state is not None and state.reached("bucket_creating") else APP_NAME
        record = None if state is None else "connected" if state.stage == "connected" else "unfinished"
        return {
            "state": "choose",
            "record": record,
            "notice": self._notice if self._left_behind() else None,
            "intro": _shown(messages.install_intro(name, locked_node_minimum(), self._out)),
        }

    def status(self) -> dict[str, Any]:
        with self._changed:
            work = self._work
            if work is None:
                return self._choose()
            answer: dict[str, Any] = {"lines": list(work.lines)}
            result = work.result
            if result is None:
                return {
                    "state": "running",
                    **answer,
                    "login": work.login,
                    "request": work.request,
                    "password_held": work.password_held and self._connection() == work.connection_before,
                    "cancelling": work.cancelling,
                }
            if result["outcome"] == "done":
                return {"state": "done", **answer, "url": result["url"]}
            cancelled = result["outcome"] == "cancelled"
            return {
                "state": "stopped",
                **answer,
                "message": "連携を取り消しました。" if cancelled else _shown(result["message"]),
                "command": "uv run " + messages.command("deploy", self._out),
            }

    # -- what a killed run left ----------------------------------------------------------

    def _left_behind(self) -> bool:
        directory = self._out / ".pocket"
        return any(
            path.is_symlink() or path.exists()
            for path in (directory / "deploy" / "login", directory / "deploy" / "work", *directory.glob(".config.tmp-*.json"))
        )

    def begin_cleaning(self) -> None:
        """Remove it in the background; the server does not wait for that."""
        directory = self._out / ".pocket" / "deploy"
        if directory.is_dir() and not directory.is_symlink():
            threading.Thread(target=self._clean, daemon=True).start()

    def _clean(self) -> None:
        with self._changed:
            for attempt in range(CLEAN_ATTEMPTS):
                if not self._wait_for_turn(CLEAN_INTERVAL_SECONDS if attempt else 0.0):
                    return
                self._cleaned = None
                try:
                    self._start_child(["clean", str(self._out)], self._take_cleaned)
                except OSError:
                    self._cleaned = _NOT_STARTED
                self._changed.wait_for(lambda: self._cleaned is not None)
                result = self._cleaned
                if self._stopping or result["outcome"] == "done":
                    return
                if result.get("kind") not in _PASSING:
                    break
            command = messages.command("deploy-status", self._out)
            self._notice = f"{_LOGIN_LEFT}uv run {command}"
            if result.get("kind") not in (*_PASSING, "ended"):
                self._notice += f"(消せなかった理由: {_shown(' '.join(result['message'].splitlines()))})"
            notice = self._notice
        print(notice, file=sys.stderr, flush=True)

    def _take_cleaned(self, result: dict[str, Any]) -> None:
        self._cleaned = result

    def _wait_for_turn(self, interval: float) -> bool:
        """Wait until `interval` passed without an installation.

        False when the cleaning is not needed any more.
        """
        while self._changed.wait_for(lambda: self._stopping or self._cleaning_over or self._installing, interval):
            self._changed.wait_for(lambda: self._stopping or not self._installing)
            if self._stopping or self._cleaning_over:
                return False
        return True

    # -- the end of the server --------------------------------------------------------------

    def ask_to_stop(self) -> None:
        with self._changed:
            self._stopping = True
            self._tell("cancel")
            self._changed.notify_all()

    def wait_until_stopped(self) -> None:
        """Wait for the login to be removed. The child is never killed; it
        also ends by itself once this process is gone."""
        with self._changed:
            self._changed.wait_for(lambda: self._child is None, STOP_LIMIT_SECONDS)


def register_pocket_deploy_routes(app: FastAPI, deploy: PocketDeploy) -> None:
    invalid = "要求の形式が不正です。"

    def _route(name: str, act: Callable[[dict[str, Any]], bool | None], *allowed: set[str]) -> None:
        """A route that takes a body with one of the sets of keys in `allowed`,
        does `act` and answers with the state. `act` returns False for an
        answer nobody asked for."""

        async def endpoint(request: Request) -> JSONResponse:
            _require_browser_origin(request)
            _require_json(request)
            body = await _read_body(request)
            try:
                value = json.loads(body)
            except (ValueError, RecursionError):
                raise HTTPException(status_code=400, detail=invalid) from None
            if not isinstance(value, dict) or set(value) not in allowed:
                raise HTTPException(status_code=400, detail=invalid)
            if await run_in_threadpool(act, value) is False:
                raise HTTPException(status_code=409, detail="この要求は、もう終わっています。")
            return JSONResponse(await run_in_threadpool(deploy.status))

        app.add_api_route(ROUTES + name, endpoint, methods=["POST"], name=f"pocket_deploy_{name}")

    def _number(value: dict[str, Any]) -> int:
        if type(value["id"]) is not int:
            raise HTTPException(status_code=400, detail=invalid)
        return value["id"]

    def start(value: dict[str, Any]) -> None:
        name = value.get("name")
        if "name" in value and not (isinstance(name, str) and is_valid_name(name)):
            raise HTTPException(status_code=400, detail="名前の形が不正です。")
        try:
            deploy.start(name)
        except SyncLockBusy:
            raise HTTPException(status_code=409, detail=_BUSY) from None

    def key(value: dict[str, Any]) -> bool:
        number = _number(value)
        try:
            # Checked and rebuilt, never forwarded as it came.
            derived = decode_b64url(value["key"], DK_LEN)
        except PasswordResetError:
            raise HTTPException(status_code=400, detail=invalid) from None
        return deploy.give_key(number, derived)

    _route("status", lambda _value: None, set())
    _route("start", start, set(), {"name"})
    _route("password", lambda value: deploy.hold_password(_number(value)), {"id"})
    _route("key", key, {"id", "key"})
    _route("cancel", lambda _value: deploy.cancel(), set())
    _route("close", lambda _value: deploy.close(), set())
