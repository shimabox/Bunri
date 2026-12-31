"""`bunri pocket …` as a real process on a terminal: signals, locks, leaks."""

from __future__ import annotations

import json
import shutil
import signal

import pytest

from bunri.pocket.deploy.wrangler import child_is_running
from bunri.pocket.lock import SyncLock
from pocket_deploy_fakes import ACCOUNT, PARENT_PROXY, PASSWORD, PROXY_VARIABLES, make_bundle, running_world, wait_until
from pocket_fake import TOKEN, running_fake_pocket

BUSY = "Bunri Pocket への別の操作が実行中です"
CHILD_RUNNING = "前回のログイン処理がまだ動いています"


@pytest.fixture
def world(tmp_path, monkeypatch):
    with running_world(tmp_path, monkeypatch) as value:
        terminals = []
        start = value.start

        def tracked(*arguments, **options):
            terminals.append(start(*arguments, **options))
            return terminals[-1]

        value.start = tracked
        try:
            yield value
        finally:
            for terminal in terminals:
                terminal.close()


def install(world, **options):
    terminal = world.start("deploy", **options)
    terminal.install_dialogue()
    return terminal


def installed(world):
    terminal = install(world)
    assert terminal.wait() == 0, terminal.output
    world.cloud.forget_calls()
    return terminal


def child_ended(world):
    lock = world.pocket_dir / "deploy" / "wrangler.lock"
    wait_until(lambda: not child_is_running(lock), "the child to end")


def leaks(world, output, known=6):
    """Where anything secret can be read, apart from the saved token.

    The one place a secret may be is the `token` entry of the connection
    saved in `.pocket/config.json`. `known` is how many secrets there must be
    at least to look for.
    """
    seen = world.cloud.state["secrets_seen"]
    secrets = {*world.deployment.secrets, PASSWORD, *(value for values in seen for value in values.values())}
    assert len(secrets) >= known
    places = {"terminal": output, "calls": (world.cloud.bin / "calls.jsonl").read_text()}
    if (world.cloud.bin / "npm-calls.jsonl").exists():
        places["npm calls"] = (world.cloud.bin / "npm-calls.jsonl").read_text()
    for path in world.out.rglob("*"):
        if path.is_file():
            text = path.read_bytes().decode("utf-8", errors="replace")
            if path == world.pocket_dir / "config.json":
                text = json.dumps({name: value for name, value in json.loads(text).items() if name != "token"})
            places[str(path.relative_to(world.out))] = text
    return [place for place, text in places.items() if any(secret in text for secret in secrets)]


# -- B-2 and B-6 ----------------------------------------------------------------------


def test_an_installation_on_a_terminal_leaks_nothing(world):
    world.cloud.hold("deploy")
    terminal = install(world)
    world.cloud.wait_started("deploy")
    # In the middle: the password and the three secrets already in the Worker.
    assert leaks(world, terminal.output, known=4) == []
    world.cloud.release("deploy")
    assert terminal.wait() == 0, terminal.output
    assert leaks(world, terminal.output) == []

    assert world.cloud.commands == [
        "login", "whoami", "r2 bucket info", "deployments list", "r2 bucket create", "deployments list", "secret bulk",
        "deploy", "logout",
    ]
    assert world.cloud.calls[0]["modes"] == {"login": 0o700, "pocket": 0o700}
    assert world.state()["stage"] == "connected" and world.config()["token"] == world.deployment.auth["token"]
    world.assert_logged_out()
    assert "cloudflare-credential" not in terminal.output


@pytest.fixture
def proxied_parent(monkeypatch):
    """Whoever runs the tests has proxies set, with a credential in them."""
    for name in PROXY_VARIABLES:
        monkeypatch.setenv(name, PARENT_PROXY)


def test_the_proxies_of_whoever_runs_the_tests_reach_no_child(proxied_parent, world):
    terminal = install(world)
    assert terminal.wait() == 0, terminal.output
    records = [*world.cloud.npm_calls, *world.cloud.calls]
    assert world.cloud.npm_calls and "deploy" in world.cloud.commands
    assert not any(name in record["env"] for record in records for name in PROXY_VARIABLES)
    assert "proxy-user" not in terminal.output
    for path in world.root.rglob("*"):
        if path.is_file():
            assert b"proxy-user" not in path.read_bytes(), path


def test_recovery_and_an_update_leak_nothing_either(world):
    def after(request, reply):
        return (500, {}, reply[2]) if request.path.endswith("/setup/complete") and reply[0] == 200 else reply

    world.deployment.after = after
    first = install(world)
    assert first.wait() == 1, first.output
    world.deployment.after = None

    second = world.start("deploy")
    second.answer_hidden("閲覧パスワード:", PASSWORD)
    assert second.wait() == 0, second.output
    third = world.start("update", "--yes", bundle=world.new_bundle("0.6.0"))
    assert third.wait() == 0, third.output
    assert leaks(world, first.output + second.output + third.output) == []


def test_the_saved_token_is_looked_for_everywhere_but_in_its_own_entry(world):
    terminal = install(world)
    assert terminal.wait() == 0, terminal.output
    saved = world.pocket_dir / "config.json"
    connection, original = world.config(), saved.read_bytes()
    assert connection["token"] == world.deployment.auth["token"] and leaks(world, terminal.output) == []

    # A file of the same name somewhere else.
    for place in ("config.json", ".pocket/deploy/config.json", ".pocket/deploy/tools/config.json"):
        other = world.out / place
        other.write_text(json.dumps(connection))
        assert leaks(world, terminal.output) == [place]
        other.unlink()
    # Another entry of the saved connection.
    saved.write_text(json.dumps({**connection, "note": connection["token"]}))
    assert leaks(world, terminal.output) == [".pocket/config.json"]
    saved.write_bytes(original)
    assert leaks(world, terminal.output) == []


def files_with(world, text):
    """Every file of this user that holds `text`."""
    places = (world.out, world.root / "user-home")
    files = [path for place in places for path in place.rglob("*") if path.is_file()]
    assert files
    return [str(path) for path in files if text.encode() in path.read_bytes()]


def test_the_login_code_is_never_written_to_a_file(world):
    world.cloud.hold("login approval", "deploy")
    terminal = install(world)
    terminal.expect("ABCD-EFGH")
    world.cloud.wait_started("login approval")
    assert files_with(world, "ABCD-EFGH") == []  # while it can still be used
    world.cloud.release("login approval")
    world.cloud.wait_started("deploy")
    assert files_with(world, "ABCD-EFGH") == []  # logged in
    world.cloud.release("deploy")
    assert terminal.wait() == 0, terminal.output
    assert files_with(world, "ABCD-EFGH") == []


def test_a_token_left_by_a_kill_while_saving_is_removed(world):
    terminal = install(world, die_while_saving=True)
    assert terminal.wait() == -signal.SIGKILL
    token = world.deployment.auth["token"]
    (left,) = files_with(world, token)
    assert "/.pocket/.config.tmp-" in left and world.config() is None

    status = world.run("deploy-status")
    assert status.process.returncode == 0, status.output
    assert files_with(world, token) == [] and token not in status.output
    assert not list(world.pocket_dir.glob(".config.tmp-*"))
    world.assert_logged_out()

    # The password is enough to continue from there.
    again = world.start("deploy")
    again.answer_hidden("閲覧パスワード:", PASSWORD)
    assert again.wait() == 0, again.output
    assert world.config()["token"] == world.deployment.auth["token"] != token


# -- B-3 ---------------------------------------------------------------------------------


@pytest.mark.parametrize("command", ["login", "secret bulk"])
@pytest.mark.parametrize(
    ("signum", "code"), [(signal.SIGINT, 130), (signal.SIGTERM, 143), (signal.SIGHUP, 129)]
)
def test_a_signal_cleans_up_before_exiting(world, command, signum, code):
    world.cloud.hold(command)
    terminal = install(world)
    world.cloud.wait_started(command)
    if signum == signal.SIGINT:
        terminal.send("\x03")  # Ctrl+C, as the terminal delivers it
    else:
        terminal.signal(signum)
    assert terminal.wait() == code, terminal.output
    assert world.cloud.commands[-1] == "logout"
    world.assert_logged_out()
    child_ended(world)


def test_ctrl_c_still_stops_the_creation_of_the_bucket(world):
    world.cloud.hold("r2 bucket create")
    terminal = install(world)
    world.cloud.wait_started("r2 bucket create")
    terminal.send("\x03")
    assert terminal.wait() == 130, terminal.output
    assert world.state()["stage"] == "bucket_creating"
    world.assert_logged_out()
    child_ended(world)


@pytest.mark.parametrize(
    ("signum", "code", "taken"),
    [(signal.SIGINT, 130, True), (signal.SIGTERM, 143, True), (signal.SIGHUP, 129, True), (signal.SIGINT, 130, False)],
)
def test_a_signal_waits_until_the_answer_about_the_bucket_is_recorded(world, signum, code, taken):
    if taken:
        world.cloud.fail_next("r2 bucket create", 10004)
    terminal = install(world, signal_after_bucket=int(signum))
    assert terminal.wait() == code, terminal.output
    assert world.state()["stage"] == ("new" if taken else "bucket_created")
    assert world.cloud.commands[-2:] == ["r2 bucket create", "logout"]
    world.assert_logged_out()


def test_a_bucket_found_taken_after_ctrl_c_is_not_used_later(world):
    world.cloud.hold("r2 bucket create")
    world.cloud.fail_next("r2 bucket create", 10004)
    terminal = install(world, grace=20)
    world.cloud.wait_started("r2 bucket create")
    terminal.signal(signal.SIGINT)
    world.cloud.release("r2 bucket create")
    assert terminal.wait() == 130, terminal.output
    assert world.state()["stage"] == "new"

    with world.cloud.edit() as cloud:
        cloud["buckets"][ACCOUNT] = ["bunri-pocket"]
    world.cloud.forget_calls()
    again = install(world)
    assert again.wait() == 1 and "Bunri が作った記録がありません" in again.output
    assert world.cloud.commands == ["login", "whoami", "r2 bucket info", "deployments list", "logout"]


def test_ctrl_c_is_ignored_while_cleaning_up(world):
    world.cloud.hold("login", "logout")
    terminal = install(world)
    world.cloud.wait_started("login")
    terminal.send("\x03")
    world.cloud.wait_started("logout")
    terminal.send("\x03\x03")
    world.cloud.release("logout")
    assert terminal.wait() == 130, terminal.output
    world.assert_logged_out()


def test_ctrl_c_at_the_password_changes_nothing(world):
    terminal = world.start("deploy")
    terminal.answer("連携を始めますか", "y")
    terminal.expect("閲覧パスワード:")
    terminal.send("\x03")
    assert terminal.wait() == 130, terminal.output
    assert world.cloud.commands == [] and not world.login_dir.exists()


# -- B-4 ---------------------------------------------------------------------------------


def test_a_login_left_by_a_kill_is_removed_by_the_next_command(world):
    world.cloud.hold("secret bulk")
    terminal = install(world)
    world.cloud.wait_started("secret bulk")
    terminal.signal(signal.SIGKILL)
    terminal.wait()
    credential = world.login_dir / "config" / ".wrangler" / "config" / "default.toml"
    assert credential.is_file()

    # Its wrangler is still running: nothing is removed and nothing starts.
    world.cloud.forget_calls()
    for command in ("deploy-status", "deploy"):
        blocked = world.run(command)
        assert blocked.process.returncode == 1 and CHILD_RUNNING in blocked.output
    assert world.cloud.commands == [] and credential.is_file()

    world.cloud.release("secret bulk")
    child_ended(world)
    # Another process works on this output directory: still nothing.
    with SyncLock(world.out):
        status = world.run("deploy-status")
        assert status.process.returncode == 0 and BUSY in status.output
        assert credential.is_file() and world.cloud.commands == []

    status = world.run("deploy-status")
    assert status.process.returncode == 0, status.output
    assert "ログイン情報が残っていました" in status.output and "連携の記録: 途中" in status.output
    assert world.cloud.commands == ["logout"]
    world.assert_logged_out()


LEFT = "ログイン情報が残っていました"
REFUSED = {
    ("deploy", "bundle"): "この Bunri には Bunri Pocket の一式が入っていません",
    ("update", "bundle"): "この Bunri には Bunri Pocket の一式が入っていません",
    ("deploy", "keyboard"): "連携には端末が必要です",
    ("update", "keyboard"): "確認入力には端末が必要です",
}


@pytest.mark.parametrize(("command", "missing"), REFUSED)
def test_a_login_left_by_a_kill_is_removed_before_the_next_command_refuses(world, command, missing):
    installed(world)
    newer = world.new_bundle("0.6.0")
    world.cloud.hold("whoami")
    killed = world.start("update", "--yes", bundle=newer)
    world.cloud.wait_started("whoami")
    killed.signal(signal.SIGKILL)
    killed.wait()
    credential = world.login_dir / "config" / ".wrangler" / "config" / "default.toml"
    assert credential.is_file()
    world.cloud.forget_calls()
    options = {"bundle": False} if missing == "bundle" else {"bundle": newer, "keyboard": False}

    # Its wrangler is still running: that is said first, and nothing is removed.
    blocked = world.run(command, **options)
    assert blocked.process.returncode == 1 and CHILD_RUNNING in blocked.output
    assert REFUSED[command, missing] not in blocked.output
    assert world.cloud.commands == [] and credential.is_file()

    world.cloud.release("whoami")
    child_ended(world)
    refused = world.run(command, **options)
    assert refused.process.returncode == 1, refused.output
    assert refused.output.index(LEFT) < refused.output.index(REFUSED[command, missing])
    assert world.cloud.commands == ["logout"]
    world.assert_logged_out()
    # Nothing but the login is gone.
    assert world.state()["stage"] == "connected" and world.state()["app_version"] == "0.5.1"


@pytest.mark.parametrize("command", ["deploy", "update"])
def test_a_login_left_by_a_kill_is_removed_though_the_named_bundle_is_gone(world, command):
    # A bundle unpacked somewhere that does not last, as into a temporary directory.
    unpacked = world.root / "unpacked"
    if command == "update":
        installed(world)
        make_bundle(unpacked, "0.6.0")
        arguments, held = ("update", "--yes"), "whoami"
        world.cloud.hold(held)
        killed = world.start(*arguments, bundle=unpacked)
    else:
        make_bundle(unpacked)
        arguments, held = ("deploy",), "secret bulk"
        world.cloud.hold(held)
        killed = install(world, bundle=unpacked)
    world.cloud.wait_started(held)
    killed.signal(signal.SIGKILL)
    killed.wait()
    world.cloud.release(held)
    child_ended(world)
    credential = world.login_dir / "config" / ".wrangler" / "config" / "default.toml"
    assert credential.is_file()
    before = world.state()
    world.cloud.forget_calls()
    shutil.rmtree(unpacked)

    # The same command again: still a wrong argument, but the login is gone.
    again = world.run(*arguments, bundle=unpacked)
    assert again.process.returncode == 2, again.output
    output = again.output.replace("\r\n", "")
    assert output.index(LEFT) < output.index("Invalid value for '--bundle'")
    assert "指定されたディレクトリがありません" in output
    assert world.cloud.commands == ["logout"] and not credential.exists()
    world.assert_logged_out()
    assert world.state() == before


def killed_while_logged_in(world):
    """An installation killed after it logged in, once its wrangler has ended."""
    world.cloud.hold("secret bulk")
    terminal = install(world)
    world.cloud.wait_started("secret bulk")
    terminal.signal(signal.SIGKILL)
    terminal.wait()
    world.cloud.release("secret bulk")
    child_ended(world)
    assert (world.login_dir / "config" / ".wrangler" / "config" / "default.toml").is_file()
    world.cloud.forget_calls()


@pytest.mark.parametrize(("signum", "code"), [(signal.SIGINT, 0), (signal.SIGTERM, 143), (signal.SIGHUP, 129)])
def test_a_signal_does_not_keep_a_leftover_login_from_being_removed(world, signum, code):
    killed_while_logged_in(world)
    world.cloud.hold("logout")
    status = world.start("deploy-status")
    world.cloud.wait_started("logout")
    if signum == signal.SIGINT:
        status.send("\x03\x03")  # ignored, as while cleaning up at the end of a run
    else:
        status.signal(signum)  # takes effect once the login is gone
    assert world.login_dir.is_dir() and status.process.poll() is None
    world.cloud.release("logout")
    assert status.wait() == code, status.output
    assert world.cloud.commands == ["logout"] and LEFT in status.output
    assert ("連携の記録: 途中" in status.output) == (code == 0)
    world.assert_logged_out()


def test_ctrl_c_stops_the_work_that_follows_the_removal_of_a_leftover_login(world):
    killed_while_logged_in(world)
    world.cloud.hold("logout", "login")
    terminal = world.start("deploy")
    world.cloud.wait_started("logout")
    terminal.send("\x03")
    world.cloud.release("logout")
    terminal.install_dialogue()
    world.cloud.wait_started("login")
    terminal.send("\x03")
    assert terminal.wait() == 130, terminal.output
    assert world.cloud.commands == ["logout", "login", "logout"]
    world.assert_logged_out()
    child_ended(world)


def test_cleaning_up_leaves_the_usual_login_behind_a_symlink_alone(world):
    installed(world)
    usual = world.root / "user-home" / ".wrangler"
    login = usual / "config" / "default.toml"
    login.parent.mkdir(parents=True)
    login.write_text("oauth_token = 'the usual login'\n")
    (world.login_dir / "home").mkdir(parents=True)
    (world.login_dir / "home" / ".wrangler").symlink_to(usual)

    status = world.run("deploy-status")
    assert status.process.returncode == 0 and "取り消しは確かめられませんでした" in status.output
    assert world.cloud.commands == [] and login.read_text() == "oauth_token = 'the usual login'\n"
    world.assert_logged_out()


def test_a_login_written_late_by_an_orphan_does_not_survive(world):
    world.cloud.hold("login")
    terminal = install(world)
    world.cloud.wait_started("login")
    terminal.signal(signal.SIGKILL)
    terminal.wait()
    credential = world.login_dir / "config" / ".wrangler" / "config" / "default.toml"
    assert not credential.exists()
    status = world.run("deploy-status")
    assert status.process.returncode == 1 and CHILD_RUNNING in status.output
    assert world.login_dir.is_dir() and world.cloud.commands == ["login"]

    world.cloud.release("login")
    child_ended(world)
    assert credential.is_file()  # written after Bunri was gone
    world.cloud.hold()
    world.cloud.forget_calls()
    again = install(world)
    assert again.wait() == 0, again.output
    assert world.cloud.commands[:2] == ["logout", "login"] and world.cloud.commands.count("login") == 1
    world.assert_logged_out()


# -- B-16 --------------------------------------------------------------------------------


SYNCING = "別の Pocket 同期が実行中です"


def test_nothing_else_runs_during_an_installation(world):
    world.cloud.hold("login", "logout")
    terminal = install(world)
    world.cloud.wait_started("login")
    for command in (("deploy",), ("update",)):
        other = world.run(*command)
        assert other.process.returncode == 1 and BUSY in other.output
    # Without a connection, a sync stops before the lock matters.
    assert world.run("sync", "--all").process.returncode == 1
    with running_fake_pocket() as elsewhere:
        connecting = world.start("connect", elsewhere.url)
        connecting.answer_hidden("Pocket upload token:", TOKEN)
        assert connecting.wait() == 1 and BUSY in connecting.output
    assert world.config() is None
    world.cloud.release("login")

    # Connected, but not finished: now it is the lock that stops a sync.
    world.cloud.wait_started("logout")
    assert world.config()["token"] == world.deployment.auth["token"] and world.state()["stage"] == "connected"
    syncing = world.run("sync", "--all")
    assert syncing.process.returncode == 1 and SYNCING in syncing.output
    world.cloud.release("logout")
    assert terminal.wait() == 0, terminal.output


def test_nothing_else_runs_during_an_update(world):
    installed(world)
    before = (world.pocket_dir / "config.json").read_bytes()
    world.cloud.hold("login")
    updating = world.start("update", "--yes", bundle=world.new_bundle("0.6.0"))
    world.cloud.wait_started("login")
    second = world.run("update", "--yes", bundle=world.new_bundle("0.6.0"))
    assert second.process.returncode == 1 and BUSY in second.output
    syncing = world.run("sync", "--all")
    assert syncing.process.returncode == 1 and SYNCING in syncing.output
    with running_fake_pocket() as elsewhere:
        connecting = world.start("connect", elsewhere.url)
        connecting.answer_hidden("Pocket upload token:", TOKEN)
        assert connecting.wait() == 1 and BUSY in connecting.output
    assert (world.pocket_dir / "config.json").read_bytes() == before
    world.cloud.release("login")
    assert updating.wait() == 0, updating.output


def test_no_installation_starts_during_a_sync(world):
    world.out.mkdir()
    with SyncLock(world.out):
        terminal = world.run("deploy")
    assert terminal.process.returncode == 1 and BUSY in terminal.output
    assert world.cloud.commands == []


def test_following_the_advice_of_connect_keeps_updates_working(world):
    installed(world)
    token = world.config()["token"]

    def connect():
        terminal = world.start("connect", world.pocket.url)
        terminal.answer_hidden("Pocket upload token:", token)
        assert terminal.wait() == 0, terminal.output
        return terminal

    path = world.pocket_dir / "config.json"
    assert f"接続情報を削除するには {path} を削除してください。" in connect().output.replace("\r\n", "")
    path.unlink()
    connect()
    updating = world.run("update", "--yes", bundle=world.new_bundle("0.6.0"))
    assert updating.process.returncode == 0, updating.output
    assert world.state()["app_version"] == "0.6.0"
