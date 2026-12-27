"""The few wrangler commands Bunri runs, each as one method.

There is deliberately no way to pass arbitrary arguments. Every command runs
with an environment built from nothing, a login kept in a directory of its
own, a new output file, a time limit and no standard input (except the one
that receives secrets there). What wrangler prints is never passed on as it
is; success and the kind of a failure are read from the exit code and the
`code` in the output file, never from wording.
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import re
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import IO, Any, Callable, Iterable, Iterator, Mapping, Sequence

from bunri.pocket.deploy.messages import CHILD_RUNNING, R2_HINT, DeployError, plain
from bunri.pocket.deploy.tools import base_environment, stop_group

LOGIN_SCOPES = ("account:read", "user:read", "workers:write", "workers_scripts:write")
AUTH_OBJECT = "_system/auth.json"

# Cloudflare API error codes that wrangler records with a failed command.
BUCKET_EXISTS = 10004
BUCKET_NOT_FOUND = 10006
WORKER_NOT_FOUND = 10007
_AUTHENTICATION_CODES = (9106, 9109, 10000)

# Time limits, read at call time. wrangler itself gives up on a login after
# five minutes.
LOGIN_TIMEOUT_SECONDS = 330.0
LOGOUT_TIMEOUT_SECONDS = 60.0
QUERY_TIMEOUT_SECONDS = 120.0
CHANGE_TIMEOUT_SECONDS = 180.0
DEPLOY_TIMEOUT_SECONDS = 600.0
# How long an interrupted command may take to finish by itself, so that a
# change already under way is not cut off in the middle.
INTERRUPT_GRACE_SECONDS = 3.0
# Without a recognizable URL and code by then, wrangler's own lines are shown.
GUIDANCE_FALLBACK_SECONDS = 10.0
_POLL_SECONDS = 0.05
_MAX_OUTPUT_BYTES = 4 * 1024 * 1024

ACCOUNT_ID = re.compile(r"[0-9a-f]{32}")
_ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
_HEX_ID = re.compile(r"(?<![0-9A-Fa-f])[0-9A-Fa-f]{32}(?![0-9A-Fa-f])")
# Long unbroken runs look like a token, whoever it belongs to.
_TOKEN_LIKE = re.compile(r"[A-Za-z0-9_-]{40,}")


@dataclass(frozen=True)
class Account:
    id: str
    name: str


@dataclass(frozen=True)
class LoginGuidance:
    """What to show for a login: a URL and a code, or wrangler's own lines."""

    url: str | None
    code: str | None
    lines: tuple[str, ...] = ()


@dataclass(frozen=True)
class Deployment:
    version_ids: tuple[str, ...]
    source: str | None
    triggered_by: str | None


@dataclass(frozen=True)
class DeployRecord:
    version_id: str
    targets: tuple[str, ...]


@dataclass
class _Result:
    returncode: int | None  # None: stopped before it ended
    stdout: str = field(repr=False)
    stderr: str = field(repr=False)
    records: list[dict[str, Any]] = field(repr=False)

    @property
    def ok(self) -> bool:
        return self.returncode == 0

    def last(self, kind: str) -> dict[str, Any]:
        return next((record for record in reversed(self.records) if record.get("type") == kind), {})

    @property
    def code(self) -> int | None:
        code = self.last("command-failed").get("code")
        if isinstance(code, str) and re.fullmatch(r"\d{1,9}", code):
            return int(code)
        return code if isinstance(code, int) and not isinstance(code, bool) else None


class WranglerBusy(DeployError):
    """An earlier wrangler is still alive and may yet write a login."""

    def __init__(self) -> None:
        super().__init__("child_running", CHILD_RUNNING)


class WranglerFailure(DeployError):
    def __init__(self, message: str, code: int | None = None) -> None:
        super().__init__("wrangler", message)
        self.code = code


def tidy_output(text: str, secrets: Iterable[str], hidden_paths: Iterable[str] = ()) -> str:
    """The gist of a failed command's output, without personal details.

    If one of this run's own secrets is in there, nothing is shown at all.
    """
    text = _ANSI.sub("", text)
    if any(secret and secret in text for secret in secrets):
        return "(wrangler の出力に秘密の値が含まれていたため、表示しません)"
    for path in sorted({path for path in hidden_paths if len(path) > 1}, key=len, reverse=True):
        text = text.replace(path, "~")
    text = _EMAIL.sub("<メールアドレス>", text)
    text = _HEX_ID.sub("<ID>", text)
    text = _TOKEN_LIKE.sub("<省略>", text)
    lines = [plain(line.strip(), 300) for line in text.splitlines() if line.strip()]
    return "\n".join(lines[-12:])


def _parse_json(text: str) -> Any:
    """JSON from standard output, tolerating notices printed before it."""
    starts = [0, *(match.start() for match in re.finditer(r"^[\[{]", text, re.MULTILINE))]
    for start in starts[:20]:
        with contextlib.suppress(ValueError, RecursionError):
            return json.loads(text[start:])
    return None


def _label(value: object) -> str | None:
    """A short word from Cloudflare (a source, a trigger), if it is one."""
    return value if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_ .-]{1,64}", value) else None


def child_is_running(lock_path: Path) -> bool:
    """Whether a wrangler started from this output directory is still alive."""
    try:
        os.close(_take_lock(lock_path))
    except WranglerBusy:
        return True
    except OSError:
        raise DeployError("directory", "出力先の lock ファイルを使えません。") from None
    return False


def _take_lock(path: Path) -> int:
    fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        raise WranglerBusy from None
    except BaseException:
        os.close(fd)
        raise
    return fd


@contextlib.contextmanager
def _no_deferral() -> Iterator[None]:
    yield


class Wrangler:
    """`login_dir` holds the isolated login, `work_dir` the output files."""

    def __init__(
        self,
        *,
        node: str,
        script: Path,
        login_dir: Path,
        work_dir: Path,
        cwd: Path,
        lock_path: Path,
        secrets: Callable[[], Iterable[str]] = tuple,
        starting: Callable[[], contextlib.AbstractContextManager[None]] = _no_deferral,
        interrupted: Callable[[], bool] = lambda: False,
    ) -> None:
        self._command = (node, str(script))
        self._home = login_dir / "home"
        self._config_home = login_dir / "config"
        self._work_dir = work_dir
        self._cwd = cwd
        self._lock_path = lock_path
        self._secrets = secrets
        self._starting = starting
        # True while a signal is held back. The command under way is stopped
        # as it would be otherwise, but what came of it is still returned.
        self._interrupted = interrupted
        self._calls = 0
        # Handed to wrangler only once the account has been decided.
        self.account_id: str | None = None

    # -- running -----------------------------------------------------------

    def _environment(self, output: Path, parent: Mapping[str, str] | None = None) -> dict[str, str]:
        # wrangler prefers `~/.wrangler` over XDG_CONFIG_HOME when that
        # directory exists, so HOME has to point away from the user's as well.
        environment = {
            **base_environment(parent),
            "HOME": str(self._home),
            "XDG_CONFIG_HOME": str(self._config_home),
            "WRANGLER_SEND_METRICS": "false",
            # Otherwise everything it prints, the login code included, also
            # goes to a log file.
            "WRANGLER_WRITE_LOGS": "false",
            # The banner asks the npm registry for the latest version.
            "WRANGLER_HIDE_BANNER": "true",
            "WRANGLER_OUTPUT_FILE_PATH": str(output),
        }
        if self.account_id is not None:
            environment["CLOUDFLARE_ACCOUNT_ID"] = self.account_id
        return environment

    def _run(
        self,
        arguments: Sequence[str],
        *,
        timeout: float,
        stdin: bytes | None = None,
        grace: float | None = None,
        on_output: Callable[[str], None] | None = None,
    ) -> _Result:
        grace = INTERRUPT_GRACE_SECONDS if grace is None else grace
        self._calls += 1
        output = self._work_dir / f"output-{self._calls}.ndjson"
        sinks = (bytearray(), bytearray())
        process: subprocess.Popen[bytes] | None = None
        readers: list[threading.Thread] = []
        finished = False
        try:
            with self._starting():
                fd = _take_lock(self._lock_path)
                try:
                    process = subprocess.Popen(
                        [*self._command, *arguments],
                        cwd=self._cwd,
                        env=self._environment(output),
                        stdin=subprocess.DEVNULL if stdin is None else subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        pass_fds=(fd,),
                        start_new_session=True,
                    )
                finally:
                    # Only closed, never unlocked: unlocking would release
                    # the lock for the child, too.
                    os.close(fd)
            for stream, sink in zip((process.stdout, process.stderr), sinks):
                reader = threading.Thread(target=_drain, args=(stream, sink), daemon=True)
                reader.start()
                readers.append(reader)
            if stdin is not None:
                assert process.stdin is not None
                with contextlib.suppress(BrokenPipeError):
                    process.stdin.write(stdin)
                with contextlib.suppress(BrokenPipeError):
                    process.stdin.close()
            returncode = self._wait(process, timeout, sinks[0], on_output)
            if returncode is None and stop_group(process, grace):
                returncode = process.returncode
            finished = True
        except OSError:
            raise WranglerFailure("wrangler を起動できませんでした。もう一度実行してください。") from None
        finally:
            if process is not None:
                if not finished:
                    stop_group(process, grace)
                for reader in readers:
                    reader.join(timeout=5.0)
        return _Result(
            returncode,
            bytes(sinks[0]).decode("utf-8", errors="replace"),
            bytes(sinks[1]).decode("utf-8", errors="replace"),
            _read_records(output),
        )

    def _wait(
        self,
        process: subprocess.Popen[bytes],
        timeout: float,
        stdout: bytearray,
        on_output: Callable[[str], None] | None,
    ) -> int | None:
        """The exit code, or None when the command has to be stopped."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not self._interrupted():
            with contextlib.suppress(subprocess.TimeoutExpired):
                return process.wait(timeout=_POLL_SECONDS)
            if on_output is not None:
                on_output(bytes(stdout).decode("utf-8", errors="replace"))
        return None

    def _gist(self, result: _Result, *, raw: bool = True) -> str:
        message = result.last("command-failed").get("message")
        text = message if isinstance(message, str) and message.strip() else ""
        if not text and raw:
            text = result.stderr if result.stderr.strip() else result.stdout
        everything = "\n".join((text, result.stdout, result.stderr))
        hidden = (str(Path.home()), os.environ.get("HOME", ""), str(self._home), str(self._config_home))
        secrets = list(self._secrets())
        if any(secret and secret in everything for secret in secrets):
            return tidy_output(everything, secrets)
        return tidy_output(text, secrets, hidden)

    def _failure(self, command: str, result: _Result) -> WranglerFailure:
        if result.returncode is None:
            headline = f"wrangler の命令({command})が時間内に終わらなかったため、止めました。"
        else:
            headline = f"wrangler の命令({command})が失敗しました。"
        code = result.code
        if code in _AUTHENTICATION_CODES:
            hint = "Cloudflare のログインが切れたか、許可が足りません。もう一度実行してください。"
        else:
            hint = R2_HINT
        gist = self._gist(result)
        return WranglerFailure("\n".join(part for part in (headline, gist, hint) if part), code)

    # -- login -------------------------------------------------------------

    def login(self, show: Callable[[LoginGuidance], None]) -> None:
        """Log in with the device flow; `show` is called once."""
        started = time.monotonic()
        shown = False

        def look(text: str) -> None:
            nonlocal shown
            if shown:
                return
            text = _ANSI.sub("", text)
            url = re.search(r"visit:\s+(https://\S+)\s", text)
            code = re.search(r"enter the code:\s+(\S+)\s", text)
            if url and code:
                shown = True
                show(LoginGuidance(plain(url.group(1), 2000), plain(code.group(1))))
            elif text.strip() and ("You have " in text or time.monotonic() - started >= GUIDANCE_FALLBACK_SECONDS):
                shown = True
                lines = _EMAIL.sub("<メールアドレス>", text).replace(str(Path.home()), "~").splitlines()
                show(LoginGuidance(None, None, tuple(plain(line.strip(), 2000) for line in lines if line.strip())))

        result = self._run(
            ["login", "--browser=false", "--device", "--scopes", *LOGIN_SCOPES],
            timeout=LOGIN_TIMEOUT_SECONDS,
            grace=0.0,
            on_output=look,
        )
        if not result.ok:
            # The rest of the output holds the login code, so only the
            # recorded reason is repeated.
            gist = self._gist(result, raw=False)
            lines = (
                "Cloudflare にログインできませんでした(5 分以内に許可されなかったか、許可が断られました)。",
                gist,
                "もう一度実行してください。",
            )
            raise DeployError("login", "\n".join(line for line in lines if line))
        if not self.has_credentials():
            raise DeployError("login", "ログイン情報が想定した場所に作られなかったため、止めました。もう一度実行してください。")

    def has_credentials(self) -> bool:
        """Whether a login was stored in isolation. The file is never read."""
        return (self._config_home / ".wrangler" / "config" / "default.toml").is_file()

    def logout(self) -> bool:
        """Ask Cloudflare to revoke the login and forget it here.

        True says only that wrangler sent the request and removed its own
        copy: it exits with 0 even when Cloudflare answers with an error, and
        without sending anything when there is no login.
        """
        return self._run(["logout"], timeout=LOGOUT_TIMEOUT_SECONDS).ok

    def accounts(self) -> list[Account] | None:
        """The accounts this login can use, or None when unreadable."""
        result = self._run(["whoami", "--json"], timeout=QUERY_TIMEOUT_SECONDS)
        value = _parse_json(result.stdout) if result.ok else None
        if not isinstance(value, dict) or value.get("loggedIn") is not True:
            return None
        items = value.get("accounts")
        if not isinstance(items, list) or not items:
            return None
        accounts = []
        for item in items:
            identifier = item.get("id") if isinstance(item, dict) else None
            if not isinstance(identifier, str) or ACCOUNT_ID.fullmatch(identifier) is None:
                return None
            name = item.get("name")
            accounts.append(Account(identifier, plain(name) if isinstance(name, str) else ""))
        return accounts

    # -- looking -----------------------------------------------------------

    def bucket_exists(self, bucket: str) -> bool:
        result = self._run(["r2", "bucket", "info", bucket, "--json"], timeout=QUERY_TIMEOUT_SECONDS)
        if result.ok:
            return True
        if result.returncode is not None and result.code == BUCKET_NOT_FOUND:
            return False
        raise self._failure("r2 bucket info", result)

    def deployments(self, config: Path, worker: str) -> list[Deployment] | None:
        """Newest first; None when there is no such Worker."""
        result = self._run(
            ["deployments", "list", "--config", str(config), "--name", worker, "--json"],
            timeout=QUERY_TIMEOUT_SECONDS,
        )
        if not result.ok:
            if result.returncode is not None and result.code == WORKER_NOT_FOUND:
                return None
            raise self._failure("deployments list", result)
        value = _parse_json(result.stdout)
        items = [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []
        items.sort(key=lambda item: str(item.get("created_on", "")), reverse=True)
        found = []
        for item in items:
            versions = item.get("versions")
            ids = tuple(
                str(version.get("version_id")) if isinstance(version, dict) else ""
                for version in (versions if isinstance(versions, list) else [])
            )
            annotations = item.get("annotations")
            trigger = annotations.get("workers/triggered_by") if isinstance(annotations, dict) else None
            found.append(Deployment(ids, _label(item.get("source")), _label(trigger)))
        return found

    # -- changing ----------------------------------------------------------

    def create_bucket(self, bucket: str) -> bool:
        """Create the bucket; False when one of that name already exists."""
        result = self._run(["r2", "bucket", "create", bucket], timeout=CHANGE_TIMEOUT_SECONDS)
        if result.ok:
            return True
        if result.returncode is not None and result.code == BUCKET_EXISTS:
            return False
        raise self._failure("r2 bucket create", result)

    def put_secrets(self, config: Path, worker: str, values: Mapping[str, str]) -> None:
        """Send the secrets through standard input, the only way they travel."""
        result = self._run(
            ["secret", "bulk", "--config", str(config), "--name", worker],
            timeout=CHANGE_TIMEOUT_SECONDS,
            stdin=json.dumps(dict(values)).encode("ascii"),
        )
        if not result.ok:
            raise self._failure("secret bulk", result)

    def deploy(self, config: Path, worker: str) -> DeployRecord:
        # Left to its default, wrangler creates an R2 bucket that the config
        # names but that is not there. A bucket is made only by
        # `create_bucket`; without one, the deploy has to fail.
        result = self._run(
            ["deploy", "--config", str(config), "--name", worker, "--no-experimental-provision"],
            timeout=DEPLOY_TIMEOUT_SECONDS,
        )
        if not result.ok:
            raise self._failure("deploy", result)
        record = result.last("deploy")
        version, targets = record.get("version_id"), record.get("targets")
        if record.get("worker_name") != worker or not isinstance(version, str) or not version:
            raise WranglerFailure("deploy の結果を確かめられませんでした。もう一度実行してください。")
        usable = [target for target in targets if isinstance(target, str)] if isinstance(targets, list) else []
        return DeployRecord(version, tuple(usable))

    def delete_auth_object(self, bucket: str) -> None:
        """Delete the Pocket's authentication settings, and nothing else."""
        result = self._run(
            ["r2", "object", "delete", f"{bucket}/{AUTH_OBJECT}", "--remote"], timeout=CHANGE_TIMEOUT_SECONDS
        )
        if not result.ok:
            raise self._failure("r2 object delete", result)


def _drain(stream: IO[bytes], sink: bytearray) -> None:
    with contextlib.suppress(OSError, ValueError), stream:
        while chunk := stream.read1(65536):  # type: ignore[attr-defined]
            if len(sink) < _MAX_OUTPUT_BYTES:
                sink.extend(chunk)


def _read_records(path: Path) -> list[dict[str, Any]]:
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    records = []
    for line in lines:
        with contextlib.suppress(ValueError, RecursionError):
            value = json.loads(line)
            if isinstance(value, dict):
                records.append(value)
    return records
