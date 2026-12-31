"""Installing, updating and describing a Bunri Pocket.

Running a command again is the only way to continue after a failure: every
step first looks at what is really there, and the record kept in the output
directory (`state.py`) says what Bunri itself made. What a caller has to
supply is small: a `DeployUI` that shows and asks, and a `SetupCredential`
that turns KDF parameters into a key without handing over the password.

A Cloudflare login exists only inside `_with_login`, which removes it however
the work ends. Only a forced kill can leave one behind; the next command
finds it and cleans up before doing anything else.
"""

from __future__ import annotations

import contextlib
import os
import shutil
import signal
import stat
import threading
import time
from dataclasses import dataclass, replace
from pathlib import Path
from types import FrameType
from typing import Callable, Iterable, Iterator, Literal, Protocol, TypeVar

from bunri.pocket.config import PocketConfig, read_config, validate_base_url, validate_capabilities
from bunri.pocket.connect import ConnectError, connect_pocket
from bunri.pocket.deploy import messages
from bunri.pocket.deploy.bundle import (
    Bundle,
    check_parent_configs,
    has_bundled,
    is_version,
    load_bundled,
    make_work_copy,
    verify_bundle,
    version_key,
    write_config,
)
from bunri.pocket.deploy.keys import generate_setup_keys
from bunri.pocket.deploy.messages import RETRY, DeployError, plain
from bunri.pocket.deploy.setup_client import (
    SAME_READINGS,
    KdfParameters,
    SetupClient,
    SetupError,
    Sleep,
    Waiter,
    issue_upload_token,
    read_exposure,
    read_status,
    run_setup,
    settled_exposure,
    settled_status,
)
from bunri.pocket.deploy import setup_client
from bunri.pocket.deploy.state import DeployState, connection_was_saved, read_state, write_state
from bunri.pocket.deploy.tools import (
    NodeTools,
    ensure_wrangler,
    find_node,
    installed_wrangler,
    locked_node_minimum,
    locked_wrangler_version,
)
from bunri.pocket.deploy.wrangler import Deployment, LoginGuidance, Wrangler, WranglerBusy, child_is_running
from bunri.pocket.http import METADATA_TIMEOUT_SECONDS, PocketHTTPClient, PocketHTTPError
from bunri.pocket.lock import SyncLock, SyncLockBusy
from bunri.safepath import verified_mkdir

# Saving the connection is tried a few times: right after a setup the Pocket
# can still answer from an older version. Read at call time.
CONNECT_ATTEMPTS = 4
CONNECT_INTERVAL_SECONDS = 2.0
# The address is read once more right before an update is deployed. While
# that answer is awaited, a change made elsewhere goes unseen, so the wait is
# a short one. Read at call time.
LAST_LOOK_LIMIT_SECONDS = 5.0

T = TypeVar("T")


class DeployUI(Protocol):
    """How progress is shown and questions are asked."""

    @property
    def interactive(self) -> bool:
        """Whether someone is there to answer a question."""

    def say(self, message: str) -> None: ...

    def show_login(self, guidance: LoginGuidance) -> None: ...

    def confirm(self, question: str) -> bool:
        """Ask a yes/no question whose default is no."""


class SetupCredential(Protocol):
    """Holds a viewing password, or anything else a key can be derived with."""

    def prepare(self, purpose: Literal["new", "current"]) -> None:
        """Obtain the password: one being decided, or the existing one."""

    def derive(self, parameters: KdfParameters) -> bytes: ...

    def secrets(self) -> Iterable[str]:
        """Values that must never appear in anything shown."""

    def discard(self) -> None: ...


# -- signals ---------------------------------------------------------------


class Interrupted(BaseException):
    """A signal asked the command to stop; clean up, then exit."""

    def __init__(self, signum: int) -> None:
        super().__init__(signum)
        self.exit_code = 128 + signum


class SignalGuard:
    """Turns SIGINT, SIGTERM and SIGHUP into one `Interrupted`.

    Nothing is raised inside `deferred`, where a child just started or a
    result not yet recorded would be lost, nor once cleaning up has begun.
    """

    SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)

    def __init__(self) -> None:
        self._previous: dict[int, object] = {}
        self._deferred = 0
        self._cleaning = False
        self._raised = False
        self._pending: int | None = None

    def __enter__(self) -> "SignalGuard":
        if threading.current_thread() is threading.main_thread():
            for signum in self.SIGNALS:
                self._previous[signum] = signal.signal(signum, self._handle)
        return self

    def __exit__(self, *_exc: object) -> None:
        for signum, previous in self._previous.items():
            signal.signal(signum, previous)  # type: ignore[arg-type]
        self._previous.clear()

    def _handle(self, signum: int, _frame: FrameType | None) -> None:
        if self._raised:
            return
        if self._cleaning:
            # Ctrl+C is ignored here; the others take effect afterwards.
            if signum != signal.SIGINT and self._pending is None:
                self._pending = signum
        elif self._deferred:
            if self._pending is None:
                self._pending = signum
        else:
            self._raised = True
            raise Interrupted(signum)

    def _raise_pending(self) -> None:
        if self._pending is not None and not self._raised:
            self._raised = True
            raise Interrupted(self._pending)

    @contextlib.contextmanager
    def deferred(self) -> Iterator[None]:
        self._deferred += 1
        try:
            yield
        finally:
            self._deferred -= 1
        if not self._deferred and not self._cleaning:
            self._raise_pending()

    def interrupted(self) -> bool:
        """Whether a signal is waiting for a `deferred` block to end."""
        return self._pending is not None and not self._cleaning

    def begin_cleanup(self) -> None:
        self._cleaning = True

    def end_cleanup(self) -> None:
        self._cleaning = False
        self._raise_pending()


# -- the directories below <output>/.pocket ---------------------------------


@dataclass(frozen=True)
class _Paths:
    out: Path

    @property
    def deploy(self) -> Path:
        return self.out / ".pocket" / "deploy"

    @property
    def tools(self) -> Path:
        return self.deploy / "tools"

    @property
    def login(self) -> Path:
        return self.deploy / "login"

    @property
    def work(self) -> Path:
        return self.deploy / "work"

    @property
    def wrangler_lock(self) -> Path:
        return self.deploy / "wrangler.lock"


def _private_directory(out: Path, *parts: str) -> Path:
    """Create a directory only its owner can enter, or refuse to go on."""
    try:
        directory = verified_mkdir(out, *parts)
        os.chmod(directory, 0o700)
        if stat.S_IMODE(directory.stat().st_mode) != 0o700:
            raise OSError("mode mismatch")
    except OSError:
        raise DeployError(
            "directory",
            "出力先に、ほかの利用者から読めないディレクトリを用意できませんでした。"
            "出力先に書き込めるか、symlink が置かれていないかを確かめてください。",
        ) from None
    return directory


def _is_plain_tree(path: Path) -> bool:
    """Whether this is a directory without a symlink anywhere in it."""
    try:
        if not stat.S_ISDIR(path.lstat().st_mode):
            return False
        with os.scandir(path) as entries:
            return all(
                not entry.is_symlink() and (not entry.is_dir(follow_symlinks=False) or _is_plain_tree(Path(entry.path)))
                for entry in entries
            )
    except OSError:
        return False


def _remove(path: Path) -> bool:
    for _attempt in range(3):
        with contextlib.suppress(OSError):
            if path.is_symlink() or path.is_file():
                path.unlink()
            elif path.exists():
                shutil.rmtree(path)
        if not os.path.lexists(path):
            return True
    return False


@contextlib.contextmanager
def _exclusive(out: Path) -> Iterator[None]:
    """Hold the lock that sync, delete and connecting use as well."""
    try:
        lock = SyncLock(out).acquire()
    except SyncLockBusy:
        raise DeployError("busy", messages.BUSY) from None
    except OSError:
        raise DeployError("directory", "出力先の lock ファイルを使えません。") from None
    try:
        yield
    finally:
        lock.release()


# -- judging what is there ---------------------------------------------------


def judge_resources(state: DeployState | None, name: str, *, bucket: bool, worker: bool) -> tuple[str, ...]:
    """Decide whether the resources found may be used.

    Returns those whose origin has to be confirmed by the user, and raises
    when going on could touch something Bunri did not make. This is the only
    place that decision is made.
    """
    record = state if state is not None else DeployState(name, name, "")
    found = (
        ("R2 バケット", bucket, record.reached("bucket_created"), record.stage == "bucket_creating"),
        ("Worker", worker, record.reached("worker_created"), record.stage == "worker_creating"),
    )
    for label, exists, made, _maybe in found:
        if exists and not made and not _maybe:
            advice = (
                "`--name` で別の名前を指定してください。"
                if record.stage == "new"
                else "別の出力先(-o)で、`--name` で別の名前を指定してください。"
            )
            raise DeployError(
                "name_taken",
                f"同じ名前の {label}「{name}」がすでにあり、Bunri が作った記録がありません。上書きも流用もせずに止めました。{advice}",
            )
    for label, exists, made, _maybe in found:
        if made and not exists:
            raise DeployError(
                "missing",
                f"Bunri が作った {label}「{name}」が見つかりません。別のアカウントでログインしたか、Cloudflare の画面で削除された可能性があります。"
                "何も作り直さずに止めました。",
            )
    return tuple(label for label, exists, _made, maybe in found if exists and maybe)


def _account_listing(accounts: Iterable[object]) -> str:
    return "\n".join(f"  {account.name}  {account.id}" for account in accounts)  # type: ignore[attr-defined]


# -- shared by installing and updating ----------------------------------------


class _Operation:
    # Said by `finish` when something could not be removed afterwards.
    done_not_clean: str

    def __init__(
        self,
        out: Path,
        ui: DeployUI,
        guard: SignalGuard,
        *,
        assume_yes: bool,
        bundle_dir: Path | None,
        sleep: Sleep,
    ) -> None:
        self.out, self.ui, self.guard = out, ui, guard
        self.assume_yes, self.bundle_dir, self.sleep = assume_yes, bundle_dir, sleep
        self.paths = _Paths(out)
        self._known_secrets: set[str] = set()
        self._login_left_behind = self._work_left_behind = False
        self.state: DeployState | None = None
        self.bundle: Bundle
        self.node: NodeTools

    def save(self, **changes: object) -> None:
        assert self.state is not None
        self.state = write_state(self.out, replace(self.state, **changes))  # type: ignore[arg-type]

    @contextlib.contextmanager
    def marked(self, **marks: object) -> Iterator[None]:
        """Record what is about to be done, around a last look at things.

        Saving can take a while, so the look (the body of this block) comes
        after it. When it finds a reason to stop, the record goes back to what
        it said before.
        """
        before = {name: getattr(self.state, name) for name in marks}
        try:
            self.save(**marks)
            yield
        except BaseException:
            with self.guard.deferred():
                self.save(**before)
            raise

    def remember_secret(self, value: str) -> None:
        self._known_secrets.add(value)

    def secrets(self) -> Iterable[str]:
        return tuple(self._known_secrets)

    def prepare_directories(self) -> None:
        for parts in ((".pocket",), (".pocket", "deploy"), (".pocket", "deploy", "tools")):
            _private_directory(self.out, *parts)
        check_parent_configs(self.paths.deploy)

    def load_bundle(self) -> None:
        version, node = locked_wrangler_version(), locked_node_minimum()
        if self.bundle_dir is None:
            self.bundle = load_bundled(wrangler_version=version, node_minimum=node)
            return
        self.bundle = verify_bundle(self.bundle_dir, wrangler_version=version, node_minimum=node, manifest_sha256=None)
        self.ui.say(f"指定された一式を使います。manifest.json の SHA-256: {self.bundle.manifest_sha256}")

    def read_connection(self) -> PocketConfig | None:
        try:
            return read_config(self.out)
        except (OSError, ValueError):
            raise DeployError("connection", "接続設定(.pocket/config.json)を読み取れません。何も変えずに止めました。") from None

    def ask(self, question: str) -> bool:
        """A confirmation `--yes` never answers."""
        if not self.ui.interactive:
            raise DeployError("tty", messages.CONFIRM_TTY_REQUIRED)
        return self.ui.confirm(question)

    def finish(self) -> None:
        """Stop when the work is done and recorded, but not all was removed."""
        left = [
            message + str(path)
            for stayed, message, path in (
                (self._login_left_behind, messages.LOGIN_NOT_REMOVED, self.paths.login),
                (self._work_left_behind, messages.WORK_NOT_REMOVED, self.paths.work),
            )
            if stayed
        ]
        if left:
            raise DeployError("cleanup", "\n".join((self.done_not_clean, *left, messages.after_removing(self.out))))

    def with_login(self, name: str, work: Callable[[Wrangler, Path], T]) -> T:
        """Log in, run `work`, and remove the login whatever happens."""
        script = ensure_wrangler(
            self.node, self.paths.tools, self.bundle.wrangler_version, self.ui.say, starting=self.guard.deferred
        )
        wrangler: Wrangler | None = None
        try:
            try:
                for parts in (("login",), ("login", "home"), ("login", "config"), ("work",), ("work", "bundle")):
                    _private_directory(self.out, ".pocket", "deploy", *parts)
                copy = self.paths.work / "bundle"
                config = make_work_copy(self.bundle, copy, name, workers_dev=True).resolve()
                wrangler = Wrangler(
                    node=self.node.node,
                    script=script.resolve(),
                    login_dir=self.paths.login.resolve(),
                    work_dir=self.paths.work.resolve(),
                    cwd=copy.resolve(),
                    lock_path=self.paths.wrangler_lock,
                    secrets=self.secrets,
                    starting=self.guard.deferred,
                    interrupted=self.guard.interrupted,
                )
                self.ui.say("Cloudflare にログインします。")
                wrangler.login(self.ui.show_login)
                self.ui.say("Cloudflare にログインしました。")
                return work(wrangler, config)
            finally:
                # A signal that lands here still reaches the outer `finally`,
                # and no second one is raised after it.
                self.guard.begin_cleanup()
        finally:
            self.guard.begin_cleanup()
            self._clean_up(wrangler)
            self.guard.end_cleanup()

    def _say_safely(self, message: str) -> None:
        # The terminal may be gone already (SIGHUP).
        with contextlib.suppress(Exception):
            self.ui.say(message)

    def _clean_up(self, wrangler: Wrangler | None) -> None:
        outcome = messages.LOGOUT_UNCONFIRMED
        if wrangler is not None:
            try:
                outcome = _log_out(wrangler)
            except WranglerBusy:
                # Something could still write a login: leave the directories
                # for the next run, which waits until that has ended.
                self._login_left_behind = True
                self._say_safely(messages.CHILD_RUNNING)
                return
            except Exception:
                pass
        removed = _remove(self.paths.login)
        if not _remove(self.paths.work):
            # What was installed stays installed, but `finish` does not call
            # it a success, and the next run does not start before this is
            # gone.
            self._work_left_behind = True
            self._say_safely(messages.WORK_NOT_REMOVED + str(self.paths.work))
        if not removed:
            self._login_left_behind = True
            self._say_safely(messages.LOGIN_NOT_REMOVED + str(self.paths.login))
        elif wrangler is not None:
            self._say_safely(outcome)

    def decide_account(self, wrangler: Wrangler, recorded: str | None, requested: str | None = None) -> str:
        """Settle on one account before anything is looked up or made."""
        accounts = wrangler.accounts()
        wanted = requested or recorded
        if accounts is None:
            if wanted is None:
                raise DeployError(
                    "account",
                    "Cloudflare のアカウントを読み取れませんでした。`--account-id` で、使うアカウントの ID を指定してください。",
                )
            return wanted
        if wanted is not None:
            if wanted in (account.id for account in accounts):
                return wanted
            if requested is not None:
                message = "`--account-id` で指定されたアカウントは、ログインした利用者のアカウントにありません。"
            else:
                message = "連携の記録にある Cloudflare のアカウントが、ログインした利用者のアカウントにありません。Cloudflare に Bunri Pocket を設定したときと同じ利用者で許可してください。"
            raise DeployError("account", message + "\n使えるアカウント:\n" + _account_listing(accounts))
        if len(accounts) > 1:
            raise DeployError(
                "account",
                "Cloudflare のアカウントが複数あります。`--account-id` に、使うアカウントの ID を付けて、もう一度実行してください。\n"
                + _account_listing(accounts),
            )
        return accounts[0].id

    def setup_client(self, url: str) -> SetupClient:
        return SetupClient(url, on_secret=self.remember_secret)


def _log_out(wrangler: Wrangler) -> str:
    """Log out and return what can truthfully be said about it."""
    had_login = wrangler.has_credentials()
    if not wrangler.logout():
        return messages.LOGOUT_UNCONFIRMED
    return messages.LOGIN_REMOVED if had_login else messages.NO_LOGIN_LEFT


def _remove_unfinished_connection(out: Path) -> bool:
    """Remove what a run killed while saving the connection left behind.

    That file holds the upload token. Whoever saves a connection holds the
    exclusive lock, as the caller does, so none found here is still in use.
    A symlink of that name is removed itself, not what it points to. Returns
    whether none is left; each one is tried whatever became of the others.
    """
    removed = True
    try:
        with os.scandir(out / ".pocket") as entries:
            for entry in entries:
                if not (entry.name.startswith(".config.tmp-") and entry.name.endswith(".json")):
                    continue
                try:
                    if entry.is_symlink() or entry.is_file(follow_symlinks=False):
                        os.unlink(entry.path)
                except OSError:
                    removed = False
    except OSError:
        return False
    return removed


def clean_leftover(out: Path, ui: DeployUI, guard: SignalGuard) -> None:
    """Remove a login, or a half-saved connection, that a killed run left.

    The caller holds the exclusive lock. Each of them is tried even when
    another could not be removed; those that stayed are named together at
    the end. Raises `WranglerBusy`, leaving the login and the working files
    alone, while a wrangler from that run is still alive.
    """
    paths = _Paths(out)
    left: list[str] = []
    if not _remove_unfinished_connection(out):
        left.append(messages.CONNECTION_NOT_REMOVED + str(out / ".pocket"))
    try:
        if paths.deploy.is_dir():
            _remove_login_and_work(out, paths, ui, guard, left)
    except WranglerBusy:
        # Said now: it is not the reason this run gives for stopping.
        for message in left:
            ui.say(message)
        raise
    if left:
        raise DeployError("cleanup", "\n".join(left))


def _remove_login_and_work(out: Path, paths: _Paths, ui: DeployUI, guard: SignalGuard, left: list[str]) -> None:
    if child_is_running(paths.wrangler_lock):
        raise WranglerBusy
    # As at the end of any run: Ctrl+C is ignored until the login is gone,
    # and the other signals take effect after that.
    guard.begin_cleanup()
    try:
        if os.path.lexists(paths.login) and not _remove_leftover_login(out, paths, ui, guard):
            left.append(messages.LOGIN_NOT_REMOVED + str(paths.login))
        if not _remove(paths.work):
            left.append(messages.WORK_NOT_REMOVED + str(paths.work))
    finally:
        guard.end_cleanup()


def _remove_leftover_login(out: Path, paths: _Paths, ui: DeployUI, guard: SignalGuard) -> bool:
    """Try to have the login revoked, then remove it whatever came of that.

    Returns whether it is gone.
    """
    alive = False
    outcome = messages.LOGOUT_UNCONFIRMED
    try:
        ui.say(messages.LEFTOVER_FOUND)
        script, node = installed_wrangler(paths.tools, locked_wrangler_version()), shutil.which("node")
        # Through a symlink, wrangler would revoke and delete another login.
        if script is not None and node is not None and _is_plain_tree(paths.login):
            work = _private_directory(out, ".pocket", "deploy", "work")
            # `logout` takes no `--config`: below someone else's config it is
            # not started, and the login is only removed from this computer.
            check_parent_configs(work)
            wrangler = Wrangler(
                node=node,
                script=script.resolve(),
                login_dir=paths.login.resolve(),
                work_dir=work,
                cwd=work,
                lock_path=paths.wrangler_lock,
                starting=guard.deferred,
            )
            outcome = _log_out(wrangler)
    except WranglerBusy:
        # Whatever is still alive could write the login again.
        alive = True
        raise
    except Exception:
        pass
    finally:
        removed = alive or _remove(paths.login)
    if removed:
        ui.say(outcome)
    return removed


def clean_up_first(out: Path, ui: DeployUI) -> None:
    """Remove what a killed run left here, before anything can refuse to go on.

    A login must not stay on disk because this Bunri ships no bundle, there is
    no terminal, or some other check stops the command. When nothing was
    left, nothing is locked and nothing is created.
    """
    paths = _Paths(out)
    if paths.deploy.is_symlink() or not paths.deploy.is_dir():
        return
    left = (paths.login, paths.work, *(out / ".pocket").glob(".config.tmp-*.json"))
    if not any(os.path.lexists(path) for path in left):
        return
    with SignalGuard() as guard, _exclusive(out):
        clean_leftover(out, ui, guard)


# -- installing ----------------------------------------------------------------


@dataclass(frozen=True)
class InstallResult:
    already: bool
    url: str


_STUCK = (
    "Bunri Pocket の状態が、連携の記録と合いません。Secret には触れずに止めました。"
    "Cloudflare の画面で、Bunri Pocket の Worker と R2 バケットの状態を確かめてください。"
)
_UNREADABLE = "Bunri Pocket の状態を確かめられませんでした。Secret には触れずに止めました。少し待ってから、もう一度実行してください。"


class _Install(_Operation):
    done_not_clean = messages.INSTALLED_NOT_CLEAN

    def __init__(
        self,
        *args: object,
        credential: SetupCredential,
        name: str | None,
        account_id: str | None,
        **kwargs: object,
    ) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.credential = credential
        self.requested_name, self.requested_account = name, account_id

    def secrets(self) -> Iterable[str]:
        return (*super().secrets(), *self.credential.secrets())

    def derive(self, parameters: KdfParameters) -> bytes:
        key = self.credential.derive(parameters)
        self.remember_secret(setup_client.b64url(key))
        return key

    # I0
    def run(self) -> InstallResult:
        clean_leftover(self.out, self.ui, self.guard)
        self.load_bundle()
        self.state = read_state(self.out)
        connection = self.read_connection()
        self._check_arguments()
        self.node = find_node(self.bundle.node_minimum)
        entry = self._entry(connection)
        if entry == "verify":
            assert connection is not None
            entry = self._verify_saved(connection)
        if entry == "recover":
            self._recover(may_reset=connection is None)
        elif entry == "install":
            self._install()
        self.finish()
        assert self.state is not None and self.state.url is not None
        return InstallResult(entry == "done", self.state.url)

    def _recorded(self) -> DeployState | None:
        """The record, once it says that something was or may have been made.

        Until then (`new`) the name and the account in it are not used: both
        are decided again, as for a first installation.
        """
        state = self.state
        return state if state is not None and state.reached("bucket_creating") else None

    def _check_arguments(self) -> None:
        state = self._recorded()
        if state is None:
            return
        for option, requested, recorded in (
            ("--name", self.requested_name, state.worker_name),
            ("--account-id", self.requested_account, state.account_id),
        ):
            if requested is not None and requested != recorded:
                raise DeployError(
                    "arguments",
                    f"`{option}` が、この出力先の連携の記録と違います。続きから進めるには `{option}` を外してください。"
                    "Cloudflare に別の Bunri Pocket を設定するには、別の出力先(-o)を指定してください。",
                )

    def _entry(self, connection: PocketConfig | None) -> str:
        state = self.state
        if connection is not None:
            if state is None or not state.owns_url(connection.base_url):
                raise DeployError(
                    "other_connection",
                    "この出力先は、すでに別の Bunri Pocket に接続しています。別の出力先(-o)を指定するか、接続を解除してください。",
                )
            return "done" if state.stage == "connected" else "verify"
        if state is None or not state.reached("worker_creating"):
            return "install"
        if state.url is None:
            if state.reached("setup_complete"):
                raise DeployError("stuck", _STUCK)
            return "install"
        self.ui.say("Cloudflare に設定した Bunri Pocket の状態を確かめています。")
        status = settled_status(
            self.setup_client(state.url), accept=("required", "configured", "unavailable"), sleep=self.sleep
        )
        if status == "configured":
            return "recover"
        if status != "required":
            raise DeployError("unreadable", _UNREADABLE)
        if state.reached("setup_complete"):
            raise DeployError("stuck", _STUCK)
        return "install"

    def _verify_saved(self, connection: PocketConfig) -> str:
        """The connection was saved, but the record never got that far."""
        try:
            validate_capabilities(PocketHTTPClient(connection.base_url, connection.token).capabilities())
        except PocketHTTPError as exc:
            if exc.status == 401:
                return "recover"
            raise DeployError("unreadable", _UNREADABLE) from None
        except (OSError, ValueError):
            raise DeployError("unreadable", _UNREADABLE) from None
        self.save(stage="connected")
        return "done"

    # Recovery A: only a new upload token is needed.
    def _recover(self, *, may_reset: bool) -> None:
        state = self.state
        assert state is not None and state.url is not None
        self.ui.say(
            "Cloudflare への Bunri Pocket の設定と、初回設定は済んでいます。閲覧パスワードで入り直して、接続設定を作ります"
            "(Cloudflare へのログインは要りません)。"
        )
        self.credential.prepare("current")
        try:
            token = issue_upload_token(self.setup_client(state.url), self.derive, sleep=self.sleep)
        except SetupError as exc:
            resettable = (
                exc.kind == "wrong_password"
                and may_reset
                and state.reached("bucket_created")
                and not state.reached("connected")
                and not connection_was_saved(self.out)
                and self.ui.interactive
            )
            if not resettable:
                raise
            self.ui.say("閲覧パスワードが違います。")
            if not self.ui.confirm(messages.RECOVERY_B_QUESTION):
                raise
            self._install(after_reset=True)
            return
        self._connect(token)

    def _connect(self, token: str) -> None:
        state = self.state
        assert state is not None and state.url is not None
        self.remember_secret(token)
        if not state.reached("setup_complete"):
            self.save(stage="setup_complete")
        for attempt in range(CONNECT_ATTEMPTS):
            if attempt:
                self.sleep(CONNECT_INTERVAL_SECONDS)
            try:
                result = connect_pocket(self.out, state.url, token)
                break
            except ConnectError as exc:
                if exc.kind != "pocket" or attempt == CONNECT_ATTEMPTS - 1:
                    raise DeployError(
                        "connect",
                        "Bunri Pocket の初回設定は済みましたが、接続設定を保存できませんでした。"
                        "もう一度実行すると、閲覧パスワードを使って接続をやり直せます。",
                    ) from None
        for warning in result.warnings:
            self.ui.say(warning)
        self.save(stage="connected")

    # I1 to I3, then the rest while logged in
    def _install(self, *, after_reset: bool = False) -> None:
        recorded = self._recorded()
        name = self.requested_name or (recorded.worker_name if recorded is not None else self.bundle.worker_name)
        if not after_reset:
            self.ui.say(messages.install_intro(name, self.bundle.node_minimum, self.out))
            if not self.assume_yes and not self.ask(messages.INSTALL_QUESTION):
                raise DeployError("declined", messages.INSTALL_DECLINED)
        self.credential.prepare("new")
        self.with_login(name, lambda wrangler, config: self._build(wrangler, config, name, after_reset))

    def _build(self, wrangler: Wrangler, config: Path, name: str, after_reset: bool) -> None:
        recorded = self._recorded()
        wrangler.account_id = self.decide_account(
            wrangler, recorded.account_id if recorded is not None else None, self.requested_account
        )
        worker_exists = self._claim(wrangler, config, name)
        if after_reset:
            # Recorded first, so that stopping right after the deletion still
            # leads back to putting new secrets in.
            self.save(stage="deployed")
            wrangler.delete_auth_object(name)
        self._put_secrets(wrangler, config, name, worker_exists, after_reset)

    # I4 and I5
    def _claim(self, wrangler: Wrangler, config: Path, name: str) -> bool:
        assert wrangler.account_id is not None
        self.ui.say("Cloudflare にある Worker と R2 バケットを確かめています。")
        bucket = wrangler.bucket_exists(name)
        worker = wrangler.deployments(config, name) is not None
        for label in judge_resources(self.state, name, bucket=bucket, worker=worker):
            if not self.ask(messages.CREATED_ELSEWHERE_QUESTION.format(resource=label, name=name)):
                raise DeployError("declined", "何も変えずに止めました。")
        if self.state is None or self.state.stage == "new":
            created_at = self.state.created_at if self.state is not None else ""
            self.state = write_state(
                self.out, DeployState(name, name, wrangler.account_id, created_at=created_at)
            )
        if not bucket:
            self.ui.say(f"R2 バケット「{name}」を作ります。")
            self.save(stage="bucket_creating")
            # A signal stops the command as usual, but is raised only after
            # its result is recorded. If the bucket is someone else's, the
            # mark has to go, or the next run could take it for Bunri's own.
            with self.guard.deferred():
                created = wrangler.create_bucket(name)
                self.save(stage="bucket_created" if created else "new")
            if not created:
                raise DeployError(
                    "name_taken",
                    f"R2 バケット「{name}」は、すでに別に作られていました。使わずに止めました。`--name` で別の名前を指定してください。",
                )
        if self.state.stage == "bucket_creating":
            self.save(stage="bucket_created")
        return worker

    # I6 to I10
    def _put_secrets(
        self, wrangler: Wrangler, config: Path, name: str, worker_exists: bool, after_reset: bool
    ) -> None:
        state = self.state
        assert state is not None
        # The worker is absent, recorded as made here, or was confirmed in
        # `_claim`; what is left to rule out is a setup already finished.
        if state.reached("setup_complete"):
            raise DeployError("stuck", _STUCK)
        if state.url is not None:
            accept = ("required",) if after_reset else ("required", "configured", "unavailable")
            if settled_status(self.setup_client(state.url), accept=accept, sleep=self.sleep) != "required":
                raise DeployError("unreadable", _UNREADABLE)

        keys = generate_setup_keys()
        for value in keys.values():
            self.remember_secret(value)
        self.ui.say("Worker に、初回設定に使う Secret を入れます。")
        if not worker_exists:
            # Time has passed since `_claim`, and wrangler would put secrets
            # into whatever Worker has that name by now.
            with self.marked(stage="worker_creating"):
                if wrangler.deployments(config, name) is not None:
                    raise DeployError(
                        "name_taken",
                        f"連携の途中で、同じ名前の Worker「{name}」がほかで作られました。Secret を入れずに止めました。"
                        "別の出力先(-o)で、`--name` で別の名前を指定してください。",
                    )
        wrangler.put_secrets(config, name, keys.worker_secrets)
        if not state.reached("worker_created"):
            self.save(stage="worker_created")

        self.ui.say(f"Bunri Pocket {self.bundle.app_version} を deploy します。")
        record = wrangler.deploy(config, name)
        try:
            url = validate_base_url(record.targets[0])
        except (IndexError, ValueError):
            raise DeployError(
                "deploy", "deploy は終わりましたが、Bunri Pocket の URL を確かめられませんでした。" + messages.R2_HINT
            ) from None
        self.save(
            stage="deployed",
            url=url,
            last_version_id=record.version_id,
            app_version=self.bundle.app_version,
            manifest_sha256=self.bundle.manifest_sha256,
            wrangler_version=self.bundle.wrangler_version,
        )

        self.ui.say("Bunri Pocket が応答するのを待っています(最長 2 分)。")
        client = self.setup_client(url)
        status = settled_status(client, accept=("required", "configured"), sleep=self.sleep)
        if status is None:
            raise DeployError("unreadable", "deploy は終わりましたが、Bunri Pocket の応答が安定しませんでした。少し待ってから、もう一度実行してください。")
        self._connect(self._first_setup(client, keys.setup_token, already=status == "configured"))

    def _first_setup(self, client: SetupClient, setup_token: str, *, already: bool) -> str:
        if not already:
            self.ui.say("初回設定をしています。")
            try:
                return run_setup(client, setup_token, self.derive, sleep=self.sleep)
            except SetupError as exc:
                if exc.kind not in ("configured", "response_lost"):
                    raise
            # The setup may or may not have been applied: ask the Pocket.
            self.ui.say("初回設定の結果を確かめています。")
            if settled_status(client, accept=("required", "configured"), sleep=self.sleep) != "configured":
                raise DeployError("setup", "初回設定が終わったかを確かめられませんでした。" + RETRY)
        return issue_upload_token(client, self.derive, sleep=self.sleep)


def require_bundle(bundle_dir: Path | None) -> None:
    """Stop when this Bunri ships nothing to install."""
    if bundle_dir is None and not has_bundled():
        raise DeployError("no_bundle", messages.NO_BUNDLE)


def install(
    out: Path,
    ui: DeployUI,
    credential: SetupCredential,
    *,
    name: str | None = None,
    account_id: str | None = None,
    assume_yes: bool = False,
    bundle_dir: Path | None = None,
    sleep: Sleep = time.sleep,
) -> InstallResult:
    """Install a Bunri Pocket, or continue an installation that stopped."""
    clean_up_first(out, ui)
    require_bundle(bundle_dir)
    with SignalGuard() as guard:
        try:
            out.mkdir(parents=True, exist_ok=True)
        except OSError:
            raise DeployError("directory", "出力先を作れませんでした。") from None
        _private_directory(out, ".pocket")
        with _exclusive(out):
            operation = _Install(
                out,
                ui,
                guard,
                assume_yes=assume_yes,
                bundle_dir=bundle_dir,
                sleep=sleep,
                credential=credential,
                name=name,
                account_id=account_id,
            )
            try:
                operation.prepare_directories()
                return operation.run()
            finally:
                credential.discard()


# -- updating ------------------------------------------------------------------


@dataclass(frozen=True)
class UpdateResult:
    already: bool
    version: str


def _running_version(connection: PocketConfig, timeout: float = METADATA_TIMEOUT_SECONDS) -> str | None:
    """The version the connected Pocket reports; None when it cannot be read."""
    try:
        value = PocketHTTPClient(connection.base_url, connection.token, metadata_timeout=timeout).capabilities()
    except (PocketHTTPError, OSError, ValueError):
        return None
    app = value.get("app") if isinstance(value, dict) else None
    version = app.get("version") if isinstance(app, dict) else None
    return version if is_version(version) else None


def _latest_versions(deployments: list[Deployment] | None) -> tuple[str, ...] | None:
    """The version IDs now serving; None when there is no such Worker."""
    if deployments is None:
        return None
    return deployments[0].version_ids if deployments else ()


class _Update(_Operation):
    done_not_clean = messages.UPDATED_NOT_CLEAN
    state: DeployState
    connection: PocketConfig

    # U0
    def run(self) -> UpdateResult:
        clean_leftover(self.out, self.ui, self.guard)
        self.load_bundle()
        state, connection = read_state(self.out), self.read_connection()
        if state is None:
            raise DeployError("not_installed", messages.no_record(self.out))
        if state.stage != "connected" or connection is None:
            raise DeployError(
                "not_installed",
                "Bunri Pocket との連携が途中か、接続設定がありません。"
                f"先に `{messages.command('deploy', self.out)}` を実行してください。",
            )
        self.state, self.connection = state, connection
        self.node = find_node(self.bundle.node_minimum)
        self._check_connection()

        target = self.bundle.app_version
        running = _running_version(connection)
        if running is None:
            raise DeployError(
                "unreadable",
                "稼働中の Bunri Pocket のバージョンを読み取れませんでした。接続できるか、upload token が有効かを確かめてから、もう一度実行してください。",
            )
        if version_key(running) > version_key(target):
            raise DeployError(
                "newer",
                f"稼働中の Bunri Pocket({running})のほうが、この Bunri が持つバージョン({target})より新しいため、止めました。Bunri を更新してください。",
            )
        pending = self.state.pending_update is not None
        if running == target and not pending:
            return UpdateResult(True, target)
        if pending and self.state.app_version == target:
            self.ui.say("前回の deploy は済んでいます。切り替わりを確かめます。")
            self._confirm_switch()
            return UpdateResult(False, target)

        # U1
        self.ui.say(messages.update_intro(self.state.worker_name, running, target, self.out))
        if not self.assume_yes:
            if not self.ui.interactive:
                raise DeployError("tty", messages.UPDATE_TTY_REQUIRED)
            if not self.ui.confirm(messages.UPDATE_QUESTION):
                raise DeployError("declined", messages.UPDATE_DECLINED)
        self.with_login(self.state.worker_name, self._replace)
        self.finish()
        return UpdateResult(False, target)

    def _check_connection(self) -> None:
        url = self.connection.base_url
        if self.state.owns_url(url):
            return
        if not self.ask(messages.connection_question(url, self.state.worker_name)):
            raise DeployError("other_connection", "この出力先の接続先は、Bunri から設定した Bunri Pocket ではありません。deploy せずに止めました。")
        self.save(confirmed_url=url)

    # U2 to U5
    def _replace(self, wrangler: Wrangler, config: Path) -> None:
        name = self.state.worker_name
        wrangler.account_id = self.decide_account(wrangler, self.state.account_id)
        self.ui.say("Cloudflare にある Worker と R2 バケットを確かめています。")
        bucket = wrangler.bucket_exists(name)
        deployments = wrangler.deployments(config, name)
        judge_resources(self.state, name, bucket=bucket, worker=deployments is not None)
        assert deployments is not None
        self._check_outside_change(deployments)

        assert self.state.url is not None
        client = self.setup_client(self.state.url)
        exposure = settled_exposure(client, sleep=self.sleep)
        if exposure == "unknown":
            raise DeployError(
                "exposure",
                "workers.dev で公開しているかを確かめられなかったため、deploy せずに止めました。少し待ってから、もう一度実行してください。",
            )
        write_config(config.parent, name, workers_dev=exposure == "open")
        self.ui.say(f"Bunri Pocket {self.bundle.app_version} を deploy します。")
        # All of that may have taken a while: what is replaced has to be what
        # was looked at, and an address closed meanwhile has to stay closed.
        with self.marked(pending_update={"app_version": self.bundle.app_version}):
            if _latest_versions(wrangler.deployments(config, name)) != _latest_versions(deployments):
                raise DeployError(
                    "changed_meanwhile",
                    "確認している間に、Worker が Bunri の外で変更されました。deploy せずに止めました。"
                    "もう一度実行すると、今の状態から確かめ直します。",
                )
            if read_exposure(client, Waiter(LAST_LOOK_LIMIT_SECONDS, self.sleep)) != exposure:
                raise DeployError(
                    "exposure",
                    "確認している間に、workers.dev での公開の状態が変わったか、確かめられなくなりました。deploy せずに止めました。"
                    "もう一度実行すると、今の状態から確かめ直します。",
                )
        record = wrangler.deploy(config, name)
        self.save(
            last_version_id=record.version_id,
            app_version=self.bundle.app_version,
            manifest_sha256=self.bundle.manifest_sha256,
            wrangler_version=self.bundle.wrangler_version,
        )
        self._confirm_switch()

    def _check_outside_change(self, deployments: list[Deployment]) -> None:
        latest = deployments[0] if deployments else None
        if latest is not None and latest.version_ids == (self.state.last_version_id,):
            return
        self.ui.say(
            messages.external_change(
                latest.source if latest is not None else None,
                latest.triggered_by if latest is not None else None,
                self.state.pending_update is not None,
            )
        )
        if not self.ask(messages.EXTERNAL_CHANGE_QUESTION):
            raise DeployError("declined", messages.UPDATE_DECLINED)

    def _confirm_switch(self) -> None:
        """Wait until the new version, and only that one, keeps answering."""
        self.ui.say("新しいバージョンに切り替わるのを待っています(最長 2 分)。")
        client = self.setup_client(self.connection.base_url)
        waiter = Waiter(setup_client.VERSION_LIMIT_SECONDS, self.sleep)
        matched = unconfigured = 0
        while True:
            if waiter.read(lambda timeout: _running_version(self.connection, timeout)) == self.bundle.app_version:
                matched, unconfigured = matched + 1, 0
            else:
                matched = 0
                unconfigured = unconfigured + 1 if read_status(client, waiter) == "required" else 0
            if matched >= SAME_READINGS:
                self.save(pending_update=None)
                return
            if unconfigured >= SAME_READINGS:
                raise DeployError(
                    "unconfigured",
                    "deploy の後、Bunri Pocket が初回設定の前の状態になっています。何も入れ直さずに止めました。"
                    "Cloudflare の画面で、Secret と R2 バケットの状態を確かめてください。",
                )
            if not waiter.wait(setup_client.VERSION_INTERVAL_SECONDS):
                raise DeployError(
                    "not_switched",
                    "deploy は終わりましたが、新しいバージョンへの切り替わりを確かめられませんでした。もう一度実行すると、確かめ直します。"
                    f"独自ドメインだけで公開している場合は、`{messages.command('connect <Pocket URL>', self.out)}` で"
                    "接続先をその URL に変えてから実行してください。",
                )


def update(
    out: Path,
    ui: DeployUI,
    *,
    assume_yes: bool = False,
    bundle_dir: Path | None = None,
    sleep: Sleep = time.sleep,
) -> UpdateResult:
    """Replace an installed Bunri Pocket with the version Bunri ships."""
    clean_up_first(out, ui)
    require_bundle(bundle_dir)
    if not (out / ".pocket").is_dir():
        raise DeployError("not_installed", messages.no_record(out))
    with SignalGuard() as guard, _exclusive(out):
        operation = _Update(
            out, ui, guard, assume_yes=assume_yes, bundle_dir=bundle_dir, sleep=sleep
        )
        operation.prepare_directories()
        return operation.run()


# -- describing ------------------------------------------------------------------


def _describe(out: Path, say: Callable[[str], None]) -> None:
    bundled: str | None = None
    if has_bundled():
        bundled = load_bundled(wrangler_version=locked_wrangler_version(), node_minimum=locked_node_minimum()).app_version
    shipped = bundled or "なし(この Bunri には一式が入っていません)"
    state = read_state(out)
    if state is None:
        say("連携の記録: なし(この出力先に、Bunri から Bunri Pocket を設定した記録はありません)")
        say(f"この Bunri が持つバージョン: {shipped}")
        return
    unfinished = f"連携の記録: 途中(`{messages.command('deploy', out)}` で続きから進みます)"
    say("連携の記録: 完了" if state.stage == "connected" else unfinished)
    # A record that says nothing was made yet does not decide the name.
    say(f"名前: {state.worker_name if state.reached('bucket_creating') else '未定'}")
    say(f"URL: {plain(state.url) if state.url is not None else '未定'}")
    say(f"この Bunri が持つバージョン: {shipped}")
    try:
        connection = read_config(out)
    except (OSError, ValueError):
        say("接続設定: 読み取れません")
        return
    if connection is None:
        say("接続設定: なし")
        return
    if not state.owns_url(connection.base_url):
        say(f"接続先が、Bunri から設定した Bunri Pocket の URL と違います: {plain(connection.base_url)}")
        return
    running = _running_version(connection)
    say(f"稼働中のバージョン: {running or '読み取れません'}")
    update_command = messages.command("update", out)
    if state.pending_update is not None:
        say(f"更新: 途中(`{update_command}` で確かめ直せます)")
    elif running is not None and bundled is not None:
        newer = version_key(bundled) > version_key(running)
        say(f"更新: あります(`{update_command}` で更新できます)" if newer else "更新: ありません")


def show_status(out: Path, ui: DeployUI) -> None:
    """Describe the installation without logging in, after cleaning up."""
    busy: WranglerBusy | None = None
    paths = _Paths(out)
    with SignalGuard() as guard:
        if not paths.deploy.is_symlink() and paths.deploy.is_dir():
            try:
                with _exclusive(out):
                    clean_leftover(out, ui, guard)
            except WranglerBusy as exc:
                busy = exc
            except DeployError as exc:
                if exc.kind != "busy":
                    raise
                # The login found there belongs to the work in progress.
                ui.say(messages.BUSY)
        _describe(out, ui.say)
    if busy is not None:
        raise busy
