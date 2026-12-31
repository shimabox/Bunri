"""Stand-ins for everything an installation of Bunri Pocket talks to.

`node` and `npm` are small executables put at the front of PATH; the code
under test starts them as real child processes. They act out the allowed
wrangler commands against a JSON file, the "Cloudflare" of a test, and record
the arguments and environment of every call. The Pocket itself is
`pocket_fake.FakePocket`, extended here with the setup routes, answering from
that same JSON file. Nothing reaches Cloudflare or the npm registry.
"""

from __future__ import annotations

import base64
import codecs
import contextlib
import fcntl
import hashlib
import json
import os
import re
import select
import signal
import subprocess
import sys
import termios
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterator

from pocket_fake import FakePocket, Recorded, Reply, capabilities, error_envelope, running_fake_pocket

WRANGLER_VERSION = "4.177.0"
# The lowest Node.js that wrangler runs on.
NODE_MINIMUM = "22.19.0"
ACCOUNT = "0123456789abcdef0123456789abcdef"
OTHER_ACCOUNT = "fedcba9876543210fedcba9876543210"
PASSWORD = "correct horse battery"
ALL_SECRET_NAMES = ("SETUP_TOKEN_HASH", "PASSWORD_PEPPER", "SESSION_HMAC_KEY")
PROXY_VARIABLES = tuple(
    name for upper in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY") for name in (upper, upper.lower())
)
# Made up, to stand for a proxy setting that holds a credential.
PARENT_PROXY = "http://proxy-user:proxy-password@proxy.example.invalid:8080"

# How long to wait for something that is bound to happen. Generous, because a
# busy machine is slow; a wait ends as soon as its condition holds.
WAIT_SECONDS = 120.0

_STUB_COMMON = r'''
import contextlib, fcntl, json, os, sys, time
HERE = os.path.dirname(os.path.realpath(__file__))


@contextlib.contextmanager
def cloud():
    with open(os.path.join(HERE, "cloud.lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = os.path.join(HERE, "cloud.json")
        with open(path) as stream:
            value = json.load(stream)
        before = json.dumps(value)
        try:
            yield value
        finally:
            if json.dumps(value) != before:
                with open(path + ".tmp", "w") as stream:
                    json.dump(value, stream)
                os.replace(path + ".tmp", path)


def record(name, entry):
    with open(os.path.join(HERE, name), "a") as stream:
        stream.write(json.dumps(entry) + "\n")


def say(text, stream=None):
    # The reader may have been killed.
    try:
        print(text, file=stream or sys.stdout, flush=True)
    except OSError:
        pass
'''

_NPM = _STUB_COMMON + r'''
record("npm-calls.jsonl", {"args": sys.argv[1:], "env": dict(os.environ), "cwd": os.getcwd()})
with cloud() as state:
    npm = dict(state["npm"])
if npm["mode"] == "fail":
    say("npm error network", sys.stderr)
    sys.exit(1)
json.load(open("package-lock.json"))
target = os.path.join("node_modules", "wrangler")
os.makedirs(os.path.join(target, "bin"))
with open(os.path.join(target, "package.json"), "w") as stream:
    json.dump({"name": "wrangler", "version": npm["version"]}, stream)
with open(os.path.join(target, "bin", "wrangler.js"), "w") as stream:
    stream.write("// stand-in\n")
'''

_NODE = _STUB_COMMON + r'''
import re, stat

if sys.argv[1:] == ["--version"]:
    with cloud() as state:
        say(state["node_version"])
    sys.exit(0)

args = sys.argv[2:]
env = dict(os.environ)
stdin = sys.stdin.read() if args[:2] == ["secret", "bulk"] else None


def option(name):
    return args[args.index(name) + 1] if name in args else None


COMMANDS = (("login",), ("logout",), ("whoami",), ("r2", "bucket", "info"), ("r2", "bucket", "create"),
            ("r2", "object", "delete"), ("deployments", "list"), ("secret", "bulk"), ("deploy",))
command = next((" ".join(parts) for parts in COMMANDS if tuple(args[: len(parts)]) == parts), None)
entry = {"command": command, "args": args, "env": env, "cwd": os.getcwd()}
if command == "login":
    login = os.path.dirname(env["HOME"])
    pocket = os.path.dirname(os.path.dirname(login))
    entry["modes"] = {name: stat.S_IMODE(os.stat(path).st_mode) for name, path in (("login", login), ("pocket", pocket))}
record("calls.jsonl", entry)


def config_home():
    # The pinned wrangler prefers a legacy directory in HOME.
    legacy = os.path.join(env["HOME"], ".wrangler")
    return legacy if os.path.isdir(legacy) else os.path.join(env["XDG_CONFIG_HOME"], ".wrangler")


show = say


def say(text, stream=None):
    """Print, and log to a file as the pinned wrangler does unless told not to."""
    if env.get("WRANGLER_WRITE_LOGS", "").lower() not in ("false", "0"):
        os.makedirs(os.path.join(config_home(), "logs"), exist_ok=True)
        with open(os.path.join(config_home(), "logs", "wrangler-%d.log" % os.getpid()), "a") as log:
            log.write(text + "\n")
    show(text, stream)


def output(kind, **fields):
    with open(env["WRANGLER_OUTPUT_FILE_PATH"], "a") as stream:
        stream.write(json.dumps({"type": kind, "version": 1, **fields}) + "\n")


def fail(code, message):
    output("command-failed", code=code, message=message)
    say("\x1b[31mX \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m " + message, sys.stderr)
    sys.exit(1)


def credentials():
    return os.path.join(config_home(), "config", "default.toml")


def hold(name):
    """Block until the test creates `release-<name>`."""
    open(os.path.join(HERE, "started-" + name), "w").close()
    deadline = time.monotonic() + 300
    while not os.path.exists(os.path.join(HERE, "release-" + name)) and time.monotonic() < deadline:
        time.sleep(0.01)


if command is None:
    fail(None, "unexpected command")
with cloud() as state:
    held = command in state["hold"]
    approval_held = "login approval" in state["hold"]
    # What someone else does in Cloudflare meanwhile: a Worker that appears,
    # or a version that is added, once this command has run that many times.
    for event in list(state["meanwhile"]):
        if event["before"] == command:
            event["skip"] -= 1
            if event["skip"] < 0:
                state["meanwhile"].remove(event)
                worker = state["workers"].setdefault(event["account"], {}).setdefault(
                    event["name"], {"secrets": {}, "versions": [], "app_version": None, "workers_dev": True}
                )
                worker["versions"].append(
                    {"id": "theirs", "source": "dash", "trigger": "upload", "created_on": "2026-02-01T00:00:00Z"}
                )
    failures = state["failures"].get(command, [])
    failure = failures.pop(0) if failures else None
if held:
    hold(command.replace(" ", "-"))
if failure is not None:
    fail(failure.get("code"), failure["message"])

if command == "login":
    with cloud() as state:
        mode = state["login"]
        state["logins"] += 1
        number = state["logins"]
    if mode == "unrecognized":
        say("Go to https://dash.example.invalid/device and type WXYZ-0000.\nYou have 5 minutes.")
    else:
        say("\nTo authorize Wrangler, please visit:\n\n  https://dash.example.invalid/device\n\nand enter the code:\n")
        say("  ABCD-EFGH\n\nYou have 5 minutes to approve this request.")
    if mode == "timeout":
        fail(None, "Device authorization timed out after 5 minutes.")
    if approval_held:
        hold("login-approval")
    time.sleep(0.15)  # someone approving it
    path = credentials()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as stream:
        stream.write("oauth_token = \"cloudflare-credential-%d\"\n" % number)
    say("Successfully logged in.")
    sys.exit(0)
if command == "logout":
    with cloud() as state:
        broken = state["logout"] == "fail"
    if broken:
        fail(None, "fetch failed")
    if os.path.exists(credentials()):
        os.remove(credentials())
    sys.exit(0)

if not os.path.exists(credentials()):
    fail(None, "Not logged in.")
with cloud() as state:
    if command == "whoami":
        if state["whoami"] == "unreadable":
            say("not json")
        else:
            say(json.dumps({"loggedIn": True, "authType": "OAuth Token", "email": "someone@example.invalid",
                            "accounts": state["accounts"], "tokenPermissions": []}))
        sys.exit(0)

    account = env.get("CLOUDFLARE_ACCOUNT_ID")
    if account not in [item["id"] for item in state["accounts"]]:
        fail(10000, "Authentication error for account " + str(account))
    buckets = state["buckets"].setdefault(account, [])
    workers = state["workers"].setdefault(account, {})
    if command == "r2 bucket info":
        if args[3] not in buckets:
            fail(10006, "The specified bucket does not exist.")
        say(json.dumps({"name": args[3]}))
    elif command == "r2 bucket create":
        if args[3] in buckets:
            fail(10004, "The bucket you tried to create already exists, and you own it.")
        buckets.append(args[3])
    elif command == "r2 object delete":
        state["deleted_objects"].append(args[3])
    elif command == "deployments list":
        if option("--name") not in workers:
            fail(10007, "This Worker does not exist on your account.")
        say(json.dumps([
            {"id": "deployment", "source": item["source"], "created_on": item["created_on"],
             "annotations": {"workers/triggered_by": item["trigger"]},
             "versions": [{"version_id": item["id"], "percentage": 100}]}
            for item in workers[option("--name")]["versions"]
        ]))
    else:
        config = json.load(open(option("--config")))
        if config["name"] != option("--name"):
            fail(None, "name mismatch")
        worker = workers.setdefault(config["name"], {"secrets": {}, "versions": [], "app_version": None, "workers_dev": False})
        state["changes"] += 1
        version = {"id": "version-%d" % state["changes"], "source": "wrangler", "trigger": "deployment",
                   "created_on": "2026-01-01T00:00:%02dZ" % state["changes"]}
        if command == "secret bulk":
            worker["secrets"] = json.loads(stdin)
            state["secrets_seen"].append(worker["secrets"])
            worker["versions"].append({**version, "trigger": "secret"})
        else:
            bucket = config["r2_buckets"][0]["bucket_name"]
            if bucket not in buckets:
                # Unless told not to, the pinned wrangler creates the bucket
                # its config names, empty, and goes on.
                if "--no-experimental-provision" in args:
                    fail(10085, "R2 bucket not found.")
                buckets.append(bucket)
            missing = [name for name in config["secrets"]["required"] if name not in worker["secrets"]]
            if missing:
                fail(None, "missing secrets")
            source = open(os.path.join(os.path.dirname(option("--config")), config["main"])).read()
            worker["app_version"] = re.search(r"app-version: (\S+)", source).group(1)
            worker["workers_dev"] = config["workers_dev"]
            worker["versions"].append(version)
            state["deploy_configs"].append(config)
            targets = [state["url"]] if config["workers_dev"] and not state["empty_targets"] else []
            output("deploy", worker_name=state["deploy_worker_name"] or config["name"],
                   version_id=version["id"], targets=targets)
'''


class FakeCloudflare:
    """The stand-in executables and the JSON file they share."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.bin = directory / "bin"
        self.bin.mkdir(parents=True)
        for name, source in (("node", _NODE), ("npm", _NPM)):
            path = self.bin / name
            path.write_text(f"#!{sys.executable} -IS\n{source}", encoding="utf-8")
            path.chmod(0o755)
        self._write(
            {
                "node_version": "v22.19.0",
                "npm": {"mode": "ok", "version": WRANGLER_VERSION},
                "accounts": [{"id": ACCOUNT, "name": "Example"}],
                "whoami": "ok",
                "login": "ok",
                "logins": 0,
                "logout": "ok",
                "url": "",
                "buckets": {},
                "workers": {},
                "failures": {},
                "hold": [],
                "meanwhile": [],
                "empty_targets": False,
                "deploy_worker_name": None,
                "deploy_configs": [],
                "secrets_seen": [],
                "deleted_objects": [],
                "changes": 0,
            }
        )

    def _write(self, value: dict[str, Any]) -> None:
        temporary = self.bin / "cloud.json.tmp"
        temporary.write_text(json.dumps(value), encoding="utf-8")
        os.replace(temporary, self.bin / "cloud.json")

    @contextlib.contextmanager
    def edit(self) -> Iterator[dict[str, Any]]:
        with (self.bin / "cloud.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            value = json.loads((self.bin / "cloud.json").read_text(encoding="utf-8"))
            yield value
            self._write(value)

    def set(self, **changes: Any) -> None:
        with self.edit() as value:
            value.update(changes)

    def fail_next(self, command: str, code: int | None, message: str = "something went wrong") -> None:
        with self.edit() as value:
            value["failures"].setdefault(command, []).append({"code": code, "message": message})

    def meanwhile(self, before: str, *, skip: int = 0, name: str = "bunri-pocket", account: str = ACCOUNT) -> None:
        """Someone else changes the Worker just before `before` runs.

        `skip` lets the command run that many times first.
        """
        with self.edit() as value:
            value["meanwhile"].append({"before": before, "skip": skip, "name": name, "account": account})

    @property
    def state(self) -> dict[str, Any]:
        return json.loads((self.bin / "cloud.json").read_text(encoding="utf-8"))

    def worker(self, name: str = "bunri-pocket", account: str = ACCOUNT) -> dict[str, Any] | None:
        return self.state["workers"].get(account, {}).get(name)

    def _lines(self, name: str) -> list[dict[str, Any]]:
        path = self.bin / name
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    @property
    def calls(self) -> list[dict[str, Any]]:
        return self._lines("calls.jsonl")

    @property
    def commands(self) -> list[str]:
        return [call["command"] for call in self.calls]

    @property
    def npm_calls(self) -> list[dict[str, Any]]:
        return self._lines("npm-calls.jsonl")

    def forget_calls(self) -> None:
        for name in ("calls.jsonl", "npm-calls.jsonl"):
            (self.bin / name).unlink(missing_ok=True)

    def hold(self, *commands: str) -> None:
        self.set(hold=list(commands))

    def wait_started(self, command: str) -> None:
        marker = self.bin / ("started-" + command.replace(" ", "-"))
        wait_until(marker.exists, f"{command} to start")

    def release(self, command: str) -> None:
        (self.bin / ("release-" + command.replace(" ", "-"))).touch()

    @property
    def path(self) -> str:
        return f"{self.bin}{os.pathsep}{os.environ.get('PATH', os.defpath)}"


def wait_until(condition: Callable[[], Any], what: str, timeout: float = WAIT_SECONDS) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, f"timed out waiting for {what}"
        time.sleep(0.01)


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


class PocketDeployment:
    """The Pocket's own side: what a deployed Worker answers.

    `scripted` maps (method, path) to replies used up first, in order; a
    reply of None lets the real answer through for that request.
    """

    def __init__(self, cloud: FakeCloudflare, name: str = "bunri-pocket") -> None:
        self.cloud, self.name = cloud, name
        self.auth: dict[str, str] | None = None
        self.scripted: dict[tuple[str, str], list[Reply | None]] = {}
        # Called after a request was applied, before its response is sent;
        # returning a reply replaces the real one.
        self.after: Callable[[Recorded, Reply], Reply] | None = None
        # Everything secret this side has seen or handed out.
        self.secrets: set[str] = set()
        self._deleted = 0
        self._counter = 0
        self._setup: dict[str, str] = {}
        self._sessions: set[str] = set()

    def script(self, method: str, path: str, *replies: Reply | None) -> None:
        self.scripted.setdefault((method, "/api/v1/" + path), []).extend(replies)

    def _fresh(self, label: str, size: int) -> str:
        self._counter += 1
        return _b64(hashlib.sha256(f"{label}-{self._counter}-{id(self)}".encode()).digest()[:size])

    def _new_token(self) -> str:
        token = self._fresh("upload", 32)
        self.secrets.add(token)
        return token

    def _worker(self) -> dict[str, Any] | None:
        for workers in self.cloud.state["workers"].values():
            worker = workers.get(self.name)
            if worker is not None and worker["app_version"] is not None:
                return worker
        return None

    def reply(self, request: Recorded, *, custom_domain: bool) -> Reply:
        queue = self.scripted.get((request.method, request.path))
        if queue:
            scripted = queue.pop(0)
            if scripted is not None:
                return scripted
        reply = self._answer(request, custom_domain)
        return self.after(request, reply) if self.after is not None else reply

    def _answer(self, request: Recorded, custom_domain: bool) -> Reply:
        worker = self._worker()
        if worker is None:
            return (404, {}, b"")
        if not worker["workers_dev"] and not custom_domain:
            return (404, {}, b"error code: 1042")
        deleted = len(self.cloud.state["deleted_objects"])
        if deleted > self._deleted:
            self._deleted, self.auth = deleted, None

        route = (request.method, request.path.removeprefix("/api/v1/"))
        if route == ("GET", "setup/status"):
            if self.auth is not None:
                return (404, {}, error_envelope("NOT_FOUND"))
            return (200, {}, b'{"schema_version":1,"state":"required"}')
        if route == ("GET", "auth/params"):
            return (404, {}, error_envelope("NOT_FOUND")) if self.auth is None else self._kdf(self.auth["salt"])
        if route == ("GET", "upload/capabilities"):
            if self.auth is None or request.header("Authorization") != "Bearer " + self.auth["token"]:
                return (401, {}, error_envelope("UNAUTHENTICATED"))
            value = capabilities()
            value["app"] = {"version": worker["app_version"]}
            return (200, {}, json.dumps(value).encode())

        posts = {
            "setup/authorize": ("setup_token", self._authorize),
            "setup/complete": ("derived_key", self._complete),
            "session": ("derived_key", self._session),
            "upload-token/rotate": ("derived_key", self._rotate),
        }
        if request.method != "POST" or route[1] not in posts:
            return (404, {}, error_envelope("NOT_FOUND"))
        key, answer = posts[route[1]]
        if request.header("Origin") != "http://" + str(request.header("Host")):
            return (403, {}, error_envelope("ORIGIN_MISMATCH"))
        document = json.loads(request.body)
        if request.header("Content-Type") != "application/json" or set(document) != {key}:
            return (400, {}, error_envelope("INVALID_REQUEST"))
        self.secrets.add(document[key])
        return answer(document[key], request, worker)

    @staticmethod
    def _kdf(salt: str, headers: dict[str, str] | None = None) -> Reply:
        kdf = {"name": "PBKDF2-HMAC-SHA256", "iterations": 600000, "dk_len": 32, "salt": salt}
        return (200, headers or {}, json.dumps({"schema_version": 1, "kdf": kdf}).encode())

    def _cookie(self, request: Recorded, name: str) -> str | None:
        match = re.fullmatch(name + "=(.+)", request.header("Cookie") or "")
        return match.group(1) if match else None

    def _new_cookie(self, name: str) -> tuple[str, dict[str, str]]:
        value = self._fresh(name, 32)
        self.secrets.add(value)
        return value, {"Set-Cookie": f"{name}={value}; Path=/; HttpOnly; Secure; SameSite=Strict"}

    def _authorize(self, token: str, _request: Recorded, worker: dict[str, Any]) -> Reply:
        if self.auth is not None:
            return (404, {}, error_envelope("NOT_FOUND"))
        expected = _b64(hashlib.sha256(b"bunri-pocket/setup-token/v1\0" + _unb64(token)).digest())
        if worker["secrets"].get("SETUP_TOKEN_HASH") != expected:
            return (401, {}, error_envelope("INVALID_CREDENTIALS"))
        value, headers = self._new_cookie("bp_setup")
        self._setup[value] = self._fresh("salt", 16)
        return self._kdf(self._setup[value], headers)

    def _complete(self, key: str, request: Recorded, _worker: dict[str, Any]) -> Reply:
        if self.auth is not None:
            return (404, {}, error_envelope("NOT_FOUND"))
        salt = self._setup.pop(self._cookie(request, "bp_setup") or "", None)
        if salt is None:
            return (401, {}, error_envelope("UNAUTHENTICATED"))
        self.auth = {"salt": salt, "key": key, "token": self._new_token()}
        return self._token_reply()

    def _token_reply(self) -> Reply:
        assert self.auth is not None
        return (200, {}, json.dumps({"schema_version": 1, "upload_token": self.auth["token"]}).encode())

    def _session(self, key: str, _request: Recorded, _worker: dict[str, Any]) -> Reply:
        if self.auth is None or key != self.auth["key"]:
            return (401, {}, error_envelope("INVALID_CREDENTIALS"))
        value, headers = self._new_cookie("bp_session")
        self._sessions.add(value)
        return (204, headers, b"")

    def _rotate(self, key: str, request: Recorded, _worker: dict[str, Any]) -> Reply:
        if self.auth is None or self._cookie(request, "bp_session") not in self._sessions or key != self.auth["key"]:
            return (401, {}, error_envelope("UNAUTHENTICATED"))
        self.auth["token"] = self._new_token()
        return self._token_reply()


# -- time, and what happens meanwhile --------------------------------------------


class Clock:
    """Stands in for the clock that limits waiting; moves only when told to."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


def while_saving(monkeypatch: Any, matches: Callable[[Any], bool], change: Callable[[], None]) -> None:
    """Have `change` happen while the first record that `matches` is saved."""
    from bunri.pocket.deploy import flow

    real, done = flow.write_state, []

    def write(out: Path, state: Any) -> Any:
        if matches(state) and not done:
            done.append(True)
            change()
        return real(out, state)

    monkeypatch.setattr(flow, "write_state", write)


# -- a tampered wrangler -------------------------------------------------------

# Below `tools/wrangler-<hash>/`: everything between it and the files used.
REPLACED = (
    ".", "node_modules", "node_modules/wrangler", "node_modules/wrangler/bin", "node_modules/wrangler/bin/wrangler.js",
    "node_modules/wrangler/package.json",
)


def replace_with_symlink(tools: Path, relative: str, elsewhere: Path) -> None:
    """Move that part of the installed wrangler away and link to it."""
    (installed,) = tools.glob("wrangler-*")
    path = installed if relative == "." else installed / relative
    path.rename(elsewhere)
    path.symlink_to(elsewhere)


# -- bundles -----------------------------------------------------------------


def config_document(name: str = "bunri-pocket") -> dict[str, Any]:
    return {
        "name": name,
        "main": "index.js",
        "compatibility_date": "2026-01-01",
        "no_bundle": True,
        "find_additional_modules": False,
        "workers_dev": True,
        "preview_urls": False,
        "secrets": {"required": list(ALL_SECRET_NAMES)},
        "r2_buckets": [{"binding": "POCKET_BUCKET", "bucket_name": name}],
        "assets": {"directory": "./public", "binding": "ASSETS", "run_worker_first": ["/api/*"]},
        "ratelimits": [{"name": "LOGIN_RATE_LIMITER","namespace_id": "1001", "simple": {"limit": 5, "period": 60}}],
    }


def make_bundle(
    root: Path,
    version: str = "0.5.1",
    *,
    config: dict[str, Any] | None = None,
    change: Callable[[dict[str, Any]], None] | None = None,
) -> str:
    """Write a small bundle and return its manifest's SHA-256.

    `change` edits the manifest document before it is written.
    """
    contents = {
        "LICENSE": b"MIT License (test)\n",
        "index.js": f"// app-version: {version}\nexport default {{ fetch() {{}} }};\n".encode(),
        "public/app.js": b"console.log('pocket');\n",
        "public/icons/icon.svg": b"<svg/>\n",
        "wrangler.jsonc": (json.dumps(config or config_document(), indent=2) + "\n").encode(),
    }
    for path, data in contents.items():
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    manifest = {
        "schema_version": 1,
        "app": {"name": "bunri-pocket", "version": version},
        "wrangler": {"version": WRANGLER_VERSION},
        "node": {"minimum": NODE_MINIMUM},
        "entry": "index.js",
        "config": "wrangler.jsonc",
        "assets_dir": "public",
        "resources": {"worker_name": "bunri-pocket", "bucket_name": "bunri-pocket", "bucket_binding": "POCKET_BUCKET"},
        "secrets": list(ALL_SECRET_NAMES),
        "bundled_packages": [],
        "files": [
            {"path": path, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}
            for path, data in sorted(contents.items())
        ],
    }
    if change is not None:
        change(manifest)
    raw = (json.dumps(manifest, indent=2) + "\n").encode()
    (root / "manifest.json").write_bytes(raw)
    return hashlib.sha256(raw).hexdigest()


# -- the user --------------------------------------------------------------------


class ScriptedUI:
    """Answers questions from a list; an unexpected question fails the test."""

    def __init__(self, answers: Iterator[bool] | list[bool] = (), *, interactive: bool = True) -> None:  # type: ignore[assignment]
        self.answers = list(answers)
        self.interactive = interactive
        self.lines: list[str] = []
        self.questions: list[str] = []
        self.logins: list[Any] = []

    def say(self, message: str) -> None:
        self.lines.append(message)

    def show_login(self, guidance: Any) -> None:
        self.logins.append(guidance)

    def confirm(self, question: str) -> bool:
        self.questions.append(question)
        assert self.answers, f"unexpected question: {question}"
        return self.answers.pop(0)

    @property
    def text(self) -> str:
        return "\n".join(self.lines)


class ScriptedCredential:
    """A password supplied by the test instead of being typed."""

    def __init__(self, *passwords: str) -> None:
        self.passwords = list(passwords or (PASSWORD,))
        self.prepared: list[str] = []
        self.salts: list[bytes] = []
        self.discarded = False
        self._current: str | None = None

    def prepare(self, purpose: str) -> None:
        self.prepared.append(purpose)
        self._current = self.passwords.pop(0) if len(self.passwords) > 1 else self.passwords[0]

    def derive(self, parameters: Any) -> bytes:
        assert self._current is not None
        self.salts.append(parameters.salt)
        return hashlib.pbkdf2_hmac("sha256", self._current.encode(), parameters.salt, 600_000, dklen=32)

    def secrets(self) -> tuple[str, ...]:
        return () if self._current is None else (self._current,)

    def discard(self) -> None:
        self.discarded = True
        self._current = None


class World:
    """One user's computer, their Cloudflare account and their Pocket."""

    def __init__(self, root: Path, pocket: FakePocket) -> None:
        self.root = root
        self.out = root / "out"
        self.cloud = FakeCloudflare(root / "tools")
        self.pocket = pocket
        self.deployment = PocketDeployment(self.cloud)
        pocket.deployment = self.deployment
        self.cloud.set(url=pocket.url)
        self.bundle = root / "bundle-0.5.1"
        make_bundle(self.bundle)
        self.sleeps: list[float] = []

    def new_bundle(self, version: str) -> Path:
        path = self.root / f"bundle-{version}"
        if not path.exists():
            make_bundle(path, version)
        return path

    @property
    def pocket_dir(self) -> Path:
        return self.out / ".pocket"

    @property
    def login_dir(self) -> Path:
        return self.pocket_dir / "deploy" / "login"

    @property
    def work_dir(self) -> Path:
        return self.pocket_dir / "deploy" / "work"

    def state(self) -> dict[str, Any]:
        return json.loads((self.pocket_dir / "deploy-state.json").read_text(encoding="utf-8"))

    def edit_state(self, **changes: Any) -> None:
        path = self.pocket_dir / "deploy-state.json"
        path.write_text(json.dumps({**self.state(), **changes}), encoding="utf-8")

    def config(self) -> dict[str, Any] | None:
        path = self.pocket_dir / "config.json"
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None

    def install(self, ui: ScriptedUI | None = None, credential: ScriptedCredential | None = None, **options: Any) -> Any:
        from bunri.pocket.deploy import flow

        options.setdefault("bundle_dir", self.bundle)
        return flow.install(
            self.out, ui or ScriptedUI([True]), credential or ScriptedCredential(), sleep=self.sleeps.append, **options
        )

    def update(self, ui: ScriptedUI | None = None, version: str = "0.6.0", **options: Any) -> Any:
        from bunri.pocket.deploy import flow

        options.setdefault("bundle_dir", self.new_bundle(version))
        return flow.update(self.out, ui or ScriptedUI([True]), sleep=self.sleeps.append, **options)

    def assert_logged_out(self) -> None:
        assert not self.login_dir.exists() and not self.work_dir.exists()

    # -- as a real process ---------------------------------------------------

    def environment(self) -> dict[str, str]:
        home = self.root / "user-home"
        home.mkdir(exist_ok=True)
        return {"PATH": self.cloud.path, "HOME": str(home), "TERM": "dumb", "COLUMNS": "200", "LC_ALL": "en_US.UTF-8", "PYTHONUTF8": "1"}

    def start(
        self, *arguments: str, bundle: Path | bool | None = None, keyboard: bool = True, **launcher: Any
    ) -> "Terminal":
        """`launcher` holds options of pocket_deploy_launcher.py.

        `bundle=False` names no bundle, as a user would run the command;
        `keyboard=False` runs it with nothing to type on.
        """
        command = [sys.executable, str(Path(__file__).with_name("pocket_deploy_launcher.py")), "pocket", *arguments, "-o", str(self.out)]
        if arguments[0] in ("deploy", "update") and bundle is not False:
            command += ["--bundle", str(bundle or self.bundle)]
        if bundle is False:
            launcher["shipped_bundle"] = self.root / "no-bundle"
        environment = {**self.environment(), **{name.upper(): str(value) for name, value in launcher.items()}}
        return Terminal(command, environment, keyboard=keyboard)

    def run(self, *arguments: str, **options: Any) -> "Terminal":
        terminal = self.start(*arguments, **options)
        terminal.wait()
        return terminal


class Terminal:
    """`bunri` running on a pseudo-terminal.

    A thread reads the screen all the time, as a real terminal does: a process
    waits for its output to be taken when it changes the echo, and on macOS
    also when it ends. Without `keyboard`, only the screen is a terminal.
    """

    def __init__(self, command: list[str], environment: dict[str, str], *, keyboard: bool = True) -> None:
        self.master, slave = os.openpty()
        try:
            stdin = slave if keyboard else subprocess.DEVNULL
            self.process = subprocess.Popen(command, stdin=stdin, stdout=slave, stderr=slave, env=environment)
        finally:
            os.close(slave)
        self.output = ""
        self._seen = 0
        self._closing = False
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()

    def _read(self) -> None:
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        while not self._closing:
            if not select.select([self.master], [], [], 0.05)[0]:
                continue
            try:
                data = os.read(self.master, 65536)
            except OSError:  # Linux: the other end is closed
                return
            if not data:
                return
            self.output += decoder.decode(data)

    def expect(self, text: str, timeout: float = WAIT_SECONDS) -> None:
        deadline = time.monotonic() + timeout
        while text not in self.output[self._seen :]:
            if not self._reader.is_alive() and text not in self.output[self._seen :]:
                raise AssertionError(f"ended without {text!r}:\n{self.output}")
            assert time.monotonic() < deadline, f"no {text!r} in:\n{self.output}"
            time.sleep(0.005)
        self._seen = self.output.index(text, self._seen) + len(text)

    def send(self, text: str) -> None:
        os.write(self.master, text.encode())

    def answer(self, question: str, reply: str) -> None:
        self.expect(question)
        self.send(reply + "\n")

    def answer_hidden(self, question: str, reply: str) -> None:
        """Answer a hidden question once the terminal has stopped echoing.

        The question appears just before echo is turned off, and turning it
        off drops whatever was typed until then.
        """
        self.expect(question)
        wait_until(lambda: not termios.tcgetattr(self.master)[3] & termios.ECHO, "the echo to be turned off")
        self.send(reply + "\n")

    def install_dialogue(self, password: str = PASSWORD) -> None:
        self.answer("連携を始めますか", "y")
        self.answer_hidden("閲覧パスワード:", password)
        self.answer_hidden("閲覧パスワード(確認):", password)

    def signal(self, signum: int) -> None:
        os.kill(self.process.pid, signum)

    def wait(self, timeout: float = WAIT_SECONDS) -> int:
        try:
            self.process.wait(timeout)
        except subprocess.TimeoutExpired:
            raise AssertionError(f"still running:\n{self.output}") from None
        self._reader.join(2.0)
        return self.process.returncode

    def close(self) -> None:
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=10)
        self._closing = True
        self._reader.join()
        os.close(self.master)


@contextlib.contextmanager
def running_world(root: Path, monkeypatch: Any) -> Iterator[World]:
    """A world for one test, without the proxies of whoever runs the tests.

    Bunri hands proxy settings on to its children, and the stand-ins write
    down the environment they are started with. A test of that sets values
    of its own afterwards.
    """
    for name in PROXY_VARIABLES:
        monkeypatch.delenv(name, raising=False)
    with running_fake_pocket() as pocket:
        world = World(root, pocket)
        try:
            yield world
        finally:
            # Lets any stand-in that is still being held end by itself.
            for command in (
                "whoami", "login", "login-approval", "r2-bucket-info", "r2-bucket-create", "deploy", "secret-bulk", "logout",
            ):
                (world.cloud.bin / f"release-{command}").touch()


__all__ = [
    "ACCOUNT", "OTHER_ACCOUNT", "PASSWORD", "REPLACED", "Clock", "FakeCloudflare", "PocketDeployment", "ScriptedCredential",
    "ScriptedUI", "Terminal", "World", "config_document", "make_bundle", "replace_with_symlink", "running_world", "signal",
    "wait_until", "while_saving",
]
