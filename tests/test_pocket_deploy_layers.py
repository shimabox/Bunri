"""The parts an installation is made of: tools, wrangler, record, keys, setup."""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import os
import stat
import subprocess
import sys
import threading
from dataclasses import replace

import pytest

from bunri.pocket import cli
from bunri.pocket.config import CONNECTION_SAVED_MARK, PocketConfig, read_config, save_config
from bunri.pocket.deploy import flow, setup_client, tools as tools_module, wrangler as wrangler_module
from bunri.pocket.deploy.keys import generate_setup_keys, setup_token_hash
from bunri.pocket.deploy.messages import DeployError
from bunri.pocket.deploy.setup_client import (
    SetupClient,
    SetupError,
    Waiter,
    classify_exposure,
    classify_status,
    issue_upload_token,
    run_setup,
    settled_exposure,
    settled_status,
)
from bunri.pocket.deploy.state import DeployState, StateError, read_state, write_state
from bunri.pocket.deploy.tools import (
    ensure_wrangler,
    find_node,
    installed_wrangler,
    locked_node_minimum,
    locked_wrangler_version,
    lockfile_digest,
)
from bunri.pocket.deploy.wrangler import Wrangler, WranglerBusy, child_is_running, tidy_output
from pocket_deploy_fakes import (
    ACCOUNT,
    NODE_MINIMUM,
    PARENT_PROXY,
    PASSWORD,
    PROXY_VARIABLES,
    REPLACED,
    WRANGLER_VERSION,
    Clock,
    PocketDeployment,
    ScriptedCredential,
    ScriptedUI,
    replace_with_symlink,
    running_world,
)
from pocket_fake import TOKEN, error_envelope


@pytest.fixture
def world(tmp_path, monkeypatch):
    with running_world(tmp_path, monkeypatch) as value:
        monkeypatch.setenv("PATH", value.cloud.path)
        yield value


def installed(world):
    tools = world.root / "installed"
    tools.mkdir(exist_ok=True)
    return ensure_wrangler(find_node("22.19.0"), tools, WRANGLER_VERSION, lambda _message: None)


def make_wrangler(world, **options):
    base = world.root / "run"
    for name in ("login/home", "login/config", "work"):
        (base / name).mkdir(parents=True, exist_ok=True)
    return Wrangler(
        node=str(world.cloud.bin / "node"), script=installed(world), login_dir=base / "login", work_dir=base / "work",
        cwd=base / "work", lock_path=base / "wrangler.lock", **options,
    )


# -- B-18: Node.js and npm -------------------------------------------------------


def test_the_lockfile_pins_wrangler_with_integrity():
    lock = json.loads((tools_module.NPM_DIR / "package-lock.json").read_text())
    package = json.loads((tools_module.NPM_DIR / "package.json").read_text())
    assert package["dependencies"] == lock["packages"][""]["dependencies"] == {"wrangler": WRANGLER_VERSION}
    assert locked_wrangler_version() == WRANGLER_VERSION
    assert lock["packages"]["node_modules/wrangler"]["engines"] == {"node": ">=" + NODE_MINIMUM}
    assert locked_node_minimum() == NODE_MINIMUM
    for path, entry in lock["packages"].items():
        if path:
            assert entry["integrity"].startswith("sha512-")
            assert entry["resolved"].startswith("https://registry.npmjs.org/")


def test_node_has_to_be_there_and_recent_enough(world, monkeypatch):
    assert find_node("22.19.0").node == str(world.cloud.bin / "node")
    world.cloud.set(node_version="v21.9.9")
    with pytest.raises(DeployError, match="今のバージョンは 21.9.9"):
        find_node("22.19.0")
    world.cloud.set(node_version="nonsense")
    with pytest.raises(DeployError, match="バージョンを確かめられません"):
        find_node("22.19.0")
    (world.cloud.bin / "npm").unlink()
    monkeypatch.setenv("PATH", str(world.cloud.bin))
    with pytest.raises(DeployError, match="見つかりません"):
        find_node("22.19.0")


def test_wrangler_is_installed_once_and_found_again(world):
    script = installed(world)
    assert script.parent.parent.parent.parent.name == f"wrangler-{lockfile_digest()[:12]}"
    assert installed(world) == script and len(world.cloud.npm_calls) == 1
    assert world.cloud.npm_calls[0]["args"][0] == "ci"
    assert [path.name for path in (world.root / "installed").iterdir()] == [f"wrangler-{lockfile_digest()[:12]}"]
    assert installed_wrangler(world.root / "installed", WRANGLER_VERSION) == script


def test_only_the_pinned_wrangler_counts_as_installed(world):
    script, tools = installed(world), world.root / "installed"
    directory = script.parents[3]
    directory.rename(tools / "wrangler-000000000000")
    assert installed_wrangler(tools, WRANGLER_VERSION) is None
    (tools / "wrangler-000000000000").rename(directory)
    assert installed_wrangler(tools, WRANGLER_VERSION) == script
    (script.parents[1] / "package.json").write_text('{"name": "wrangler", "version": "4.0.0"}')
    assert installed_wrangler(tools, WRANGLER_VERSION) is None


@pytest.mark.parametrize("npm", [{"mode": "fail", "version": WRANGLER_VERSION}, {"mode": "ok", "version": "4.0.0"}])
def test_a_failed_install_leaves_nothing_behind(world, npm):
    world.cloud.set(npm=npm)
    with pytest.raises(DeployError, match="もう一度実行してください"):
        installed(world)
    assert list((world.root / "installed").iterdir()) == []


# -- B-5: the environment of a child ------------------------------------------------


@pytest.mark.parametrize("replaced", REPLACED)
def test_a_wrangler_behind_a_symlink_is_installed_again(world, replaced):
    script = installed(world)
    elsewhere = world.root / "elsewhere"
    replace_with_symlink(world.root / "installed", replaced, elsewhere)
    kept = sorted(str(path) for path in elsewhere.rglob("*")) if elsewhere.is_dir() else elsewhere.read_bytes()
    assert installed_wrangler(world.root / "installed", WRANGLER_VERSION) is None

    assert installed(world) == script and len(world.cloud.npm_calls) == 2
    assert installed_wrangler(world.root / "installed", WRANGLER_VERSION) == script
    for path in (script, *script.parents):
        if path == world.root:
            break
        assert not path.is_symlink()
    # What the link led to is not touched.
    assert kept == (sorted(str(path) for path in elsewhere.rglob("*")) if elsewhere.is_dir() else elsewhere.read_bytes())


_watched: list[str] | None = None


def _note_opened_file(event, arguments):
    if _watched is not None and event in ("open", "os.listdir", "os.scandir") and not isinstance(arguments[0], int):
        _watched.append(os.path.abspath(os.fsdecode(arguments[0] or ".")))


@pytest.fixture(scope="module")
def audit_hook():
    # A hook cannot be removed; it does nothing unless a test watches.
    sys.addaudithook(_note_opened_file)


@contextlib.contextmanager
def opened_paths():
    """Every path this process opens or lists inside the block."""
    global _watched
    _watched = paths = []
    try:
        yield paths
    finally:
        _watched = None


def test_the_usual_login_is_never_opened(world, monkeypatch, audit_hook):
    usual = world.root / "usual"
    logins = [base / ".wrangler" / "config" / "default.toml" for base in (usual, usual / "xdg")]
    for path in logins:
        path.parent.mkdir(parents=True)
        path.write_text("oauth_token = 'the usual login'\n")
    monkeypatch.setenv("HOME", str(usual))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(usual / "xdg"))

    with opened_paths() as paths:
        world.install()
        world.update()
        world.login_dir.mkdir()
        flow.show_status(world.out, ScriptedUI())
    assert world.cloud.commands.count("logout") == 3
    assert str(world.pocket_dir / "config.json") in paths  # the watching works
    assert [path for path in paths if path.startswith(str(usual) + os.sep)] == []

    # Both ways of opening a file would have been noticed.
    with opened_paths() as paths:
        logins[0].read_text()
        os.close(os.open(logins[1], os.O_RDONLY))
    assert paths == [str(path) for path in logins]


def test_children_get_an_environment_built_from_nothing(world, monkeypatch):
    usual = world.root / "usual"
    for directory in (usual / ".wrangler" / "config", usual / "xdg" / ".wrangler" / "config"):
        directory.mkdir(parents=True)
        (directory / "default.toml").write_text("oauth_token = 'the usual login'\n")
    before = {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in usual.rglob("*") if path.is_file()}
    for name, value in {
        "HOME": str(usual), "XDG_CONFIG_HOME": str(usual / "xdg"), "CLOUDFLARE_API_TOKEN": "parent-token",
        "CF_API_TOKEN": "parent-token", "CLOUDFLARE_ACCOUNT_ID": "f" * 32, "CLOUDFLARE_API_KEY": "parent-key",
        "WRANGLER_LOG": "debug", "NODE_OPTIONS": "--inspect", "https_proxy": "http://127.0.0.1:9", "NO_PROXY": "localhost",
    }.items():
        monkeypatch.setenv(name, value)

    world.install()
    login = world.login_dir.resolve()
    allowed = {
        "PATH", "HOME", "XDG_CONFIG_HOME", "NO_COLOR", "WRANGLER_SEND_METRICS", "WRANGLER_OUTPUT_FILE_PATH",
        "WRANGLER_WRITE_LOGS", "WRANGLER_HIDE_BANNER", "CLOUDFLARE_ACCOUNT_ID", "https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY",
    }
    # Added by the operating system or the interpreter, not by Bunri.
    system = {"__CF_USER_TEXT_ENCODING", "LC_CTYPE", "PWD", "SHLVL", "_"}
    outputs = set()
    for call in world.cloud.calls:
        env = call["env"]
        assert set(env) - system <= allowed
        assert env["HOME"] == str(login / "home") and env["XDG_CONFIG_HOME"] == str(login / "config")
        assert env["NO_COLOR"] == "1" and env["WRANGLER_SEND_METRICS"] == "false"
        assert env["WRANGLER_WRITE_LOGS"] == "false" and env["WRANGLER_HIDE_BANNER"] == "true"
        assert env["https_proxy"] == "http://127.0.0.1:9" and env["NO_PROXY"] == "localhost"
        assert env.get("CLOUDFLARE_ACCOUNT_ID") in (None, ACCOUNT)
        outputs.add(env["WRANGLER_OUTPUT_FILE_PATH"])
    assert len(outputs) == len(world.cloud.calls)
    npm = world.cloud.npm_calls[0]["env"]
    assert "parent-token" not in json.dumps(npm) and npm["HOME"] != str(usual)
    after = {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in usual.rglob("*") if path.is_file()}
    assert after == before


@pytest.fixture
def proxied_parent(monkeypatch):
    """Whoever runs the tests has proxies set, with a credential in them."""
    for name in PROXY_VARIABLES:
        monkeypatch.setenv(name, PARENT_PROXY)


def test_the_proxies_of_whoever_runs_the_tests_reach_no_file(proxied_parent, world):
    assert not any(name in os.environ for name in PROXY_VARIABLES)
    world.install()
    world.update()
    records = [*world.cloud.npm_calls, *world.cloud.calls]
    assert world.cloud.npm_calls and world.cloud.commands.count("deploy") == 2
    assert not any(name in record["env"] for record in records for name in PROXY_VARIABLES)
    for path in world.root.rglob("*"):
        if path.is_file():
            assert b"proxy-user" not in path.read_bytes(), path


# -- the wrangler layer -----------------------------------------------------------


def test_failures_are_told_apart_by_code_not_by_wording(world):
    wrangler = make_wrangler(world)
    wrangler.login(lambda _guidance: None)
    wrangler.account_id = ACCOUNT
    assert wrangler.bucket_exists("some-bucket") is False
    for code, message in ((10007, "The specified bucket does not exist."), (None, "10006"), (10000, "bucket not found")):
        world.cloud.fail_next("r2 bucket info", code, message)
        with pytest.raises(DeployError):
            wrangler.bucket_exists("some-bucket")
    world.cloud.fail_next("r2 bucket create", 10004)
    assert wrangler.create_bucket("some-bucket") is False
    assert wrangler.logout() is True


def test_a_failure_is_shown_without_personal_details(world, monkeypatch):
    wrangler = make_wrangler(world)
    monkeypatch.setenv("HOME", "/home/someone")
    text = f"\x1b[31mfailed\x1b[0m for me@example.com in {ACCOUNT} at /home/someone/x with {'t' * 43}"
    world.cloud.fail_next("r2 bucket info", 1, text)
    with pytest.raises(DeployError) as stopped:
        wrangler.bucket_exists("some-bucket")
    shown = str(stopped.value)
    assert "failed for <メールアドレス> in <ID> at ~/x with <省略>" in shown and "\x1b" not in shown


def test_output_holding_a_secret_is_not_shown_at_all(world):
    wrangler = make_wrangler(world, secrets=lambda: ("a secret value",))
    world.cloud.fail_next("r2 bucket info", 1, "it was a secret value indeed")
    with pytest.raises(DeployError) as stopped:
        wrangler.bucket_exists("some-bucket")
    assert "secret" not in str(stopped.value) and "indeed" not in str(stopped.value)
    assert "秘密の値が含まれていたため" in tidy_output("x a secret value", ["a secret value"])


def test_unrecognized_login_instructions_are_passed_on(world):
    world.cloud.set(login="unrecognized")
    shown = []
    make_wrangler(world).login(shown.append)
    assert shown[0].url is None and "WXYZ-0000" in "\n".join(shown[0].lines)


@pytest.mark.parametrize("told", [True, False], ids=["as Bunri runs it", "without the variable"])
def test_wrangler_logs_the_login_code_unless_told_not_to(world, monkeypatch, told):
    """Without the variable, the stand-in logs it where the pinned one does."""
    if not told:
        real = Wrangler._environment

        def environment(self, output, parent=None):
            values = real(self, output, parent)
            del values["WRANGLER_WRITE_LOGS"]
            return values

        monkeypatch.setattr(Wrangler, "_environment", environment)
    shown = []
    make_wrangler(world).login(shown.append)
    assert shown[0].code == "ABCD-EFGH"
    base = world.root / "run"
    logs = [path.relative_to(base) for path in base.rglob("*") if path.is_file() and b"ABCD-EFGH" in path.read_bytes()]
    assert [path.parent.as_posix() for path in logs] == ([] if told else ["login/config/.wrangler/logs"])


def test_a_command_that_takes_too_long_is_stopped(world, monkeypatch):
    monkeypatch.setattr(wrangler_module, "QUERY_TIMEOUT_SECONDS", 0.5)
    monkeypatch.setattr(wrangler_module, "INTERRUPT_GRACE_SECONDS", 0.0)
    world.cloud.hold("r2 bucket info")
    wrangler = make_wrangler(world)
    with pytest.raises(DeployError, match="時間内に終わらなかった"):
        wrangler.bucket_exists("some-bucket")
    assert not child_is_running(world.root / "run" / "wrangler.lock")


def test_a_held_back_signal_stops_the_command_but_keeps_its_result(world, monkeypatch):
    wrangler = make_wrangler(world, interrupted=lambda: True)
    # It still ended by itself in the time it is given: the answer counts.
    monkeypatch.setattr(wrangler_module, "INTERRUPT_GRACE_SECONDS", 20.0)
    world.cloud.fail_next("r2 bucket create", 10004)
    assert wrangler.create_bucket("some-bucket") is False
    # It did not.
    monkeypatch.setattr(wrangler_module, "INTERRUPT_GRACE_SECONDS", 0.0)
    world.cloud.hold("r2 bucket create")
    with pytest.raises(DeployError):
        wrangler.create_bucket("some-bucket")
    assert not child_is_running(world.root / "run" / "wrangler.lock")


def test_a_living_child_keeps_the_lock_until_it_ends(world):
    """The parent closes its side at once; the child's copy holds the lock."""
    lock = world.root / "wrangler.lock"
    fd = wrangler_module._take_lock(lock)
    child = subprocess.Popen(
        [sys.executable, "-c", "import sys; sys.stdin.read()"], stdin=subprocess.PIPE, pass_fds=(fd,)
    )
    os.close(fd)
    try:
        assert child_is_running(lock)
        with pytest.raises(WranglerBusy):
            wrangler_module._take_lock(lock)
    finally:
        child.stdin.close()
        child.wait()
    assert not child_is_running(lock)
    assert stat.S_IMODE(lock.stat().st_mode) == 0o600 and lock.read_bytes() == b""


def test_deploy_tells_wrangler_not_to_make_a_missing_bucket(world):
    wrangler = make_wrangler(world)
    wrangler.login(lambda _guidance: None)
    wrangler.account_id = ACCOUNT
    config = world.bundle / "wrangler.jsonc"
    wrangler.put_secrets(config, "bunri-pocket", generate_setup_keys().worker_secrets)
    with pytest.raises(DeployError, match="deploy"):
        wrangler.deploy(config, "bunri-pocket")
    call = world.cloud.calls[-1]
    assert call["args"] == ["deploy", "--config", str(config), "--name", "bunri-pocket", "--no-experimental-provision"]
    assert world.cloud.state["buckets"] == {ACCOUNT: []} and world.cloud.worker()["app_version"] is None

    # The same call without that argument: the stand-in then does what the
    # pinned wrangler does, and an empty bucket appears.
    done = subprocess.run(
        [str(world.cloud.bin / "node"), "wrangler.js", *call["args"][:-1]],
        env=call["env"], cwd=call["cwd"], stdin=subprocess.DEVNULL, capture_output=True,
    )
    assert done.returncode == 0 and world.cloud.state["buckets"] == {ACCOUNT: ["bunri-pocket"]}
    assert world.cloud.worker()["app_version"] == "0.5.1"


def test_the_newest_deployment_comes_first(world):
    wrangler = make_wrangler(world)
    wrangler.login(lambda _guidance: None)
    wrangler.account_id = ACCOUNT
    versions = [
        {"id": name, "source": "dash", "trigger": "secret", "created_on": f"2026-01-0{day}T00:00:00Z"}
        for name, day in (("middle", 2), ("newest", 3), ("oldest", 1))
    ]
    with world.cloud.edit() as cloud:
        cloud["workers"][ACCOUNT] = {"w": {"versions": versions}}
    found = wrangler.deployments(world.bundle / "wrangler.jsonc", "w")
    assert [item.version_ids for item in found] == [("newest",), ("middle",), ("oldest",)]
    assert (found[0].source, found[0].triggered_by) == ("dash", "secret")
    assert wrangler.deployments(world.bundle / "wrangler.jsonc", "absent") is None


# -- B-22: the record ---------------------------------------------------------------

RECORD = DeployState("bunri-pocket", "bunri-pocket", ACCOUNT)


def test_the_record_is_private_and_holds_no_secret(tmp_path):
    written = write_state(tmp_path, RECORD)
    path = tmp_path / ".pocket" / "deploy-state.json"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert read_state(tmp_path) == written
    assert set(json.loads(path.read_text())) == {
        "schema_version", "origin", "worker_name", "bucket_name", "account_id", "stage", "url", "app_version",
        "manifest_sha256", "confirmed_url", "last_version_id", "wrangler_version", "pending_update", "created_at",
        "updated_at",
    }
    assert [item.name for item in (tmp_path / ".pocket").iterdir()] == ["deploy-state.json"]


@pytest.mark.parametrize(
    "changes",
    [
        {"schema_version": 2}, {"schema_version": True}, {"stage": "done"}, {"origin": "adopted"}, {"account_id": None},
        {"account_id": "x"}, {"worker_name": "../x"}, {"bucket_name": "other"}, {"url": "http://example.invalid"},
        {"url": 1}, {"app_version": "latest"}, {"pending_update": {}}, {"pending_update": {"app_version": 1}},
        {"created_at": "yesterday"},
    ],
)
def test_a_damaged_record_is_refused(tmp_path, changes):
    write_state(tmp_path, RECORD)
    path = tmp_path / ".pocket" / "deploy-state.json"
    path.write_text(json.dumps({**json.loads(path.read_text()), **changes}))
    with pytest.raises(StateError):
        read_state(tmp_path)


DEPLOYED = {
    "url": "https://pocket.example.invalid", "app_version": "0.5.1", "manifest_sha256": "a" * 64,
    "last_version_id": "version-1", "wrangler_version": WRANGLER_VERSION,
}
STAGES_BEFORE = ("new", "bucket_creating", "bucket_created", "worker_creating", "worker_created")
STAGES_AFTER = ("deployed", "setup_complete", "connected")


@pytest.mark.parametrize("stage", [*STAGES_BEFORE, *STAGES_AFTER])
def test_the_stage_says_whether_something_was_deployed(tmp_path, stage):
    after = stage in STAGES_AFTER
    written = write_state(tmp_path, replace(RECORD, stage=stage, **(DEPLOYED if after else {})))
    assert read_state(tmp_path) == written
    for name, value in DEPLOYED.items():
        write_state(tmp_path, replace(written, **{name: None if after else value}))
        with pytest.raises(StateError):
            read_state(tmp_path)


@pytest.mark.parametrize("change", [{"confirmed_url": "https://own.example.invalid"}, {"pending_update": {"app_version": "0.6.0"}}])
def test_only_a_finished_installation_is_updated_or_moved(tmp_path, change):
    written = write_state(tmp_path, replace(RECORD, stage="connected", **DEPLOYED, **change))
    assert read_state(tmp_path) == written
    write_state(tmp_path, replace(written, stage="setup_complete"))
    with pytest.raises(StateError):
        read_state(tmp_path)


def test_a_confirmed_address_does_not_stand_in_for_the_url(world):
    world.install()
    world.edit_state(url=None, confirmed_url=world.pocket.url)
    world.cloud.forget_calls()
    for run in (world.install, world.update):
        with pytest.raises(StateError):
            run(ScriptedUI())
    assert world.cloud.commands == []


def test_a_record_that_is_a_symlink_is_refused(tmp_path):
    real, out = tmp_path / "real", tmp_path / "out"
    real.mkdir()
    out.mkdir()
    write_state(real, RECORD)
    (out / ".pocket").mkdir()
    (out / ".pocket" / "deploy-state.json").symlink_to(real / ".pocket" / "deploy-state.json")
    with pytest.raises(StateError):
        read_state(out)
    (out / ".pocket" / "deploy-state.json").unlink()
    (out / ".pocket").rmdir()
    (out / ".pocket").symlink_to(real / ".pocket")
    with pytest.raises(StateError):
        read_state(out)


def test_a_connection_is_not_saved_when_its_mark_cannot_be_made(tmp_path):
    write_state(tmp_path, RECORD)
    victim = tmp_path / "victim"
    (tmp_path / ".pocket" / CONNECTION_SAVED_MARK).symlink_to(victim)
    with pytest.raises(OSError):
        save_config(tmp_path, PocketConfig("https://example.invalid", TOKEN))
    assert read_config(tmp_path) is None and not victim.exists()


@pytest.mark.parametrize("reader", [False, True])
def test_a_mark_that_is_a_fifo_fails_instead_of_waiting(tmp_path, reader):
    write_state(tmp_path, RECORD)
    fifo = tmp_path / ".pocket" / CONNECTION_SAVED_MARK
    os.mkfifo(fifo)
    fd = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK) if reader else None
    raised = []

    def save():
        try:
            save_config(tmp_path, PocketConfig("https://example.invalid", TOKEN))
        except OSError as exc:
            raised.append(exc)

    # In a thread, so that waiting would fail the test and not hang it.
    saving = threading.Thread(target=save, daemon=True)
    saving.start()
    saving.join(10.0)
    if fd is not None:
        os.close(fd)
    assert len(raised) == 1 and read_config(tmp_path) is None


# -- B-21: the secrets ---------------------------------------------------------------


def test_the_three_values_follow_the_written_down_steps():
    fixed = [bytes(range(32)), bytes(range(32, 64)), bytes(range(64, 96))]
    feed = iter(fixed)
    keys = generate_setup_keys(lambda size: next(feed)[:size])

    def encode(data):
        return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")

    prefix = "bunri-pocket/setup-token/v1".encode("utf-8") + bytes([0])
    assert keys.setup_token == encode(fixed[0])
    assert keys.worker_secrets == {
        "SETUP_TOKEN_HASH": encode(hashlib.sha256(prefix + fixed[0]).digest()),
        "PASSWORD_PEPPER": encode(fixed[1]),
        "SESSION_HMAC_KEY": encode(fixed[2]),
    }
    assert {len(value) for value in keys.values()} == {43}
    assert all(value not in repr(keys) for value in keys.values())


def test_generated_values_are_independent_and_paired():
    first, second = generate_setup_keys(), generate_setup_keys()
    assert len({*first.values(), *second.values()}) == 8
    assert first.worker_secrets["SETUP_TOKEN_HASH"] == setup_token_hash(first.setup_token) != setup_token_hash(second.setup_token)


# -- B-12: waiting ----------------------------------------------------------------------

BARE_404 = (404, {}, b"")
CONFIGURED = (404, {}, error_envelope("NOT_FOUND"))
REQUIRED = (200, {}, b'{"schema_version":1,"state":"required"}')


def reply(status, body=b""):
    return setup_client.Response(status, body)


def test_answers_are_told_apart_by_status_and_body():
    assert classify_status(reply(*REQUIRED[::2])) == "required"
    assert classify_status(reply(*CONFIGURED[::2])) == "configured"
    assert classify_status(reply(404)) == "waiting"
    assert classify_status(reply(503, error_envelope("X"))) == "unavailable"
    for body in (b"{}", b'{"schema_version":true,"state":"required"}', b'{"schema_version":1,"state":"required","x":1}', b"required"):
        assert classify_status(reply(200, body)) == "waiting"

    assert classify_exposure(reply(*REQUIRED[::2])) == classify_exposure(reply(*CONFIGURED[::2])) == "open"
    assert classify_exposure(reply(429, error_envelope("RATE_LIMITED"))) == "open"
    assert classify_exposure(reply(404, b"<p>error code: 1042</p>")) == "stopped"
    for response in (reply(404), reply(503, error_envelope("X")), reply(500, b"error code: 1042"), reply(200, b"hi"), reply(403, b"<html>")):
        assert classify_exposure(response) == "unknown"


def test_a_bare_404_is_never_taken_for_a_finished_setup(world):
    install_only(world)
    sleeps = []
    world.deployment.script("GET", "setup/status", BARE_404, BARE_404, BARE_404, BARE_404, REQUIRED, BARE_404)
    client = SetupClient(world.pocket.url)
    assert settled_status(client, accept=("required", "configured"), sleep=sleeps.append) == "required"
    # Four bare ones, one reading that did not last, a bare one, then three.
    assert len(sleeps) == 8 and set(sleeps) == {1.5}


def install_only(world):
    """A Worker with secrets and code, but no setup yet. Returns the keys."""
    keys = generate_setup_keys()
    with world.cloud.edit() as cloud:
        cloud["workers"][ACCOUNT] = {
            "bunri-pocket": {"secrets": keys.worker_secrets, "versions": [], "app_version": "0.5.1", "workers_dev": True}
        }
    return keys


def set_up(world, keys, sleeps, credential=None):
    credential = credential or ScriptedCredential()
    credential.prepare("new")
    return run_setup(SetupClient(world.pocket.url), keys.setup_token, credential.derive, sleep=sleeps.append)


def test_authorize_is_repeated_with_the_same_token(world):
    keys, sleeps = install_only(world), []
    invalid = (401, {}, error_envelope("INVALID_CREDENTIALS"))
    world.deployment.script(
        "POST", "setup/authorize", invalid, invalid, (429, {"Retry-After": "7"}, error_envelope("LOGIN_THROTTLED")),
        (429, {"Retry-After": "1"}, error_envelope("RATE_LIMITED")),
    )
    token = set_up(world, keys, sleeps)
    assert token == world.deployment.auth["token"]
    assert sleeps == [3.0, 3.0, 7.5, 1.5]
    sent = {request.body for request in world.pocket.recorded("POST", "/api/v1/setup/authorize")}
    assert sent == {json.dumps({"setup_token": keys.setup_token}, separators=(",", ":")).encode()}


def test_an_installation_that_waits_for_authorize_puts_secrets_in_once(world):
    invalid = (401, {}, error_envelope("INVALID_CREDENTIALS"))
    world.deployment.script("GET", "setup/status", BARE_404, BARE_404)
    world.deployment.script("POST", "setup/authorize", *[invalid] * 3, (429, {"Retry-After": "2"}, error_envelope("LOGIN_THROTTLED")))
    world.install()
    assert world.cloud.commands.count("secret bulk") == 1 and world.state()["stage"] == "connected"


def test_authorize_gives_up_at_its_limit(world):
    keys, sleeps = install_only(world), []
    world.deployment.script("POST", "setup/authorize", *[(401, {}, error_envelope("INVALID_CREDENTIALS"))] * 100)
    with pytest.raises(SetupError, match="時間内に始められませんでした"):
        set_up(world, keys, sleeps)
    assert sum(sleeps) == 120.0 and world.cloud.commands == []


@pytest.mark.parametrize("status", [403, 503, 400])
def test_authorize_stops_at_any_other_answer(world, status):
    keys, sleeps = install_only(world), []
    world.deployment.script("POST", "setup/authorize", (status, {}, error_envelope("SOMETHING")))
    with pytest.raises(SetupError, match=rf"\(HTTP {status}\)"):
        set_up(world, keys, sleeps)
    assert sleeps == [] and len(world.pocket.recorded("POST", "/api/v1/setup/authorize")) == 1


def test_only_known_error_codes_are_shown(world):
    assert reply(403, error_envelope("ORIGIN_MISMATCH")).label() == "HTTP 403 ORIGIN_MISMATCH"
    for body in (error_envelope("SOMETHING"), b'{"error":{"code":["NOT_FOUND"]}}', b""):
        assert reply(403, body).label() == "HTTP 403"

    # An answer that repeats the cookie, which looks just like a code here.
    keys, cookie = install_only(world), "SESSION_COOKIE_0123456789"
    kdf = PocketDeployment._kdf("AAECAwQFBgcICQoLDA0ODw", {"Set-Cookie": f"bp_setup={cookie}; Path=/"})
    world.deployment.script("POST", "setup/authorize", kdf)
    world.deployment.script("POST", "setup/complete", (400, {}, error_envelope(cookie)))
    with pytest.raises(SetupError, match=r"\(HTTP 400\)") as stopped:
        set_up(world, keys, [])
    assert world.pocket.requests[-1].header("Cookie") == f"bp_setup={cookie}"
    assert cookie not in str(stopped.value)


@pytest.fixture
def clock(monkeypatch):
    value = Clock()
    monkeypatch.setattr(setup_client, "_clock", value)
    return value


def late(world, clock, path, number=1):
    """Have the answer to that request arrive only after 121 seconds."""
    seen = []

    def after(request, reply):
        if request.path.endswith(path):
            seen.append(request)
            if len(seen) == number:
                clock.now += 121.0
        return reply

    world.deployment.after = after


def test_requests_and_sleeps_share_one_limit(clock):
    waiter = Waiter(120.0, clock.sleep)
    assert waiter.read(lambda timeout: timeout) == 30.0
    assert waiter.wait(100.0) and waiter.read(lambda timeout: timeout) == 20.0

    def unreachable(_timeout):
        raise OSError

    with pytest.raises(OSError):
        waiter.read(unreachable)

    def slow(timeout, error=None):
        clock.now += timeout
        if error is not None:
            raise error
        return "a good answer"

    assert waiter.read(slow) is None
    assert not waiter.wait(0.1)
    # Nothing is sent any more.
    assert waiter.read(lambda _timeout: pytest.fail("sent")) is None
    assert Waiter(20.0, clock.sleep).read(lambda timeout: slow(timeout, TimeoutError())) is None


def test_a_request_is_given_the_time_that_is_left(world, clock):
    install_only(world)
    client, timeouts = SetupClient(world.pocket.url), []
    send = client._opener.open

    def spy(request, timeout):
        timeouts.append(timeout)
        clock.now += 45.0
        return send(request, timeout=timeout)

    client._opener.open = spy
    assert settled_status(client, accept=("required",), sleep=clock.sleep) is None
    assert timeouts == [30, 30, 120.0 - 2 * (45.0 + 1.5)]


def test_a_reading_that_ends_after_the_limit_does_not_count(world, clock):
    install_only(world)
    client = SetupClient(world.pocket.url)
    late(world, clock, "/setup/status", number=3)
    assert settled_status(client, accept=("required",), sleep=clock.sleep) is None
    late(world, clock, "/setup/status", number=3)
    assert settled_exposure(client, sleep=clock.sleep) == "unknown"
    assert len(world.pocket.requests) == 6


def test_an_authorization_that_arrives_too_late_stops(world, clock):
    keys = install_only(world)
    late(world, clock, "/setup/authorize")
    with pytest.raises(SetupError, match="時間内に始められませんでした") as stopped:
        set_up(world, keys, [])
    assert stopped.value.kind == "pocket"
    assert world.pocket.recorded("POST", "/api/v1/setup/complete") == []


def test_signing_in_again_stops_at_the_limit_too(world, clock):
    set_up(world, install_only(world), [])
    late(world, clock, "/session")
    credential = ScriptedCredential()
    credential.prepare("current")
    with pytest.raises(SetupError, match="時間内に終わりませんでした"):
        issue_upload_token(SetupClient(world.pocket.url), credential.derive, sleep=clock.sleep)
    assert world.pocket.recorded("POST", "/api/v1/upload-token/rotate") == []


def test_complete_derives_again_when_the_salt_changes(world):
    keys, salts = install_only(world), []

    def after(request, reply):
        if request.path.endswith("/setup/authorize"):
            salts.append(json.loads(reply[2])["kdf"]["salt"])
        return reply

    world.deployment.after = after
    world.deployment.script("POST", "setup/complete", (401, {}, error_envelope("UNAUTHENTICATED")))
    # The credential the command itself uses, not a stand-in.
    credential = cli._PasswordCredential()
    credential._password = PASSWORD
    token = run_setup(SetupClient(world.pocket.url), keys.setup_token, credential.derive, sleep=lambda _seconds: None)
    assert token == world.deployment.auth["token"]

    # What was sent has to match a calculation of the test's own, from the
    # salts the Pocket handed out.
    assert len(salts) == 2 and salts[0] != salts[1]
    expected = [
        base64.urlsafe_b64encode(
            hashlib.pbkdf2_hmac("sha256", PASSWORD.encode("utf-8"), base64.urlsafe_b64decode(salt + "=="), 600_000, 32)
        ).decode("ascii").rstrip("=")
        for salt in salts
    ]
    sent = [json.loads(request.body) for request in world.pocket.recorded("POST", "/api/v1/setup/complete")]
    assert sent == [{"derived_key": key} for key in expected]


def test_complete_is_not_repeated_forever(world):
    keys = install_only(world)
    world.deployment.script("POST", "setup/complete", *[(401, {}, error_envelope("UNAUTHENTICATED"))] * 5)
    with pytest.raises(SetupError, match="HTTP 401"):
        set_up(world, keys, [])
    assert len(world.pocket.recorded("POST", "/api/v1/setup/complete")) == 3


# What Cloudflare answers itself while a new address is not known everywhere.
NEVER_ARRIVED = [
    BARE_404,
    (404, {}, b"<html>Not Found</html>"),
    (404, {}, b"error code: 1042"),
    (404, {}, b'{"error":{"code":404}}'),
]


def posted(world, path):
    return world.pocket.recorded("POST", "/api/v1/" + path)


def assert_no_secret(world, keys, error):
    """Neither what was generated or typed, nor anything a request carried."""
    secrets = {PASSWORD, *keys.values(), *world.deployment.secrets}
    for request in world.pocket.requests:
        secrets.update(json.loads(request.body).values() if request.body else ())
        secrets.add((request.header("Cookie") or "").partition("=")[2])
    secrets.discard("")
    assert not any(value in str(error) for value in secrets)


def local_names(error, function):
    """The variables still alive where `error` passed through `function`."""
    names, step = [], error.__traceback__
    while step is not None:
        if step.tb_frame.f_code.co_name == function:
            names.append(set(step.tb_frame.f_locals))
        step = step.tb_next
    (found,) = names
    return found


def test_authorize_is_repeated_when_it_never_arrived(world):
    keys, sleeps = install_only(world), []
    world.deployment.script("POST", "setup/authorize", *NEVER_ARRIVED)
    assert set_up(world, keys, sleeps) == world.deployment.auth["token"]
    assert sleeps == [1.5] * 4
    bodies = [request.body for request in posted(world, "setup/authorize")]
    assert bodies == [json.dumps({"setup_token": keys.setup_token}, separators=(",", ":")).encode()] * 5


@pytest.mark.parametrize("path", ["setup/authorize", "setup/complete"])
def test_a_setup_that_never_arrives_stops_at_the_limit(world, path):
    keys, sleeps = install_only(world), []
    world.deployment.script("POST", path, *[BARE_404] * 200)
    with pytest.raises(SetupError, match=r"\(HTTP 404\)") as stopped:
        set_up(world, keys, sleeps)
    assert stopped.value.kind == "pocket" and "もう一度実行してください" in str(stopped.value)
    assert sleeps == [1.5] * 80  # 120 seconds
    assert_no_secret(world, keys, stopped.value)
    assert "derived_key" not in local_names(stopped.value, "run_setup")


@pytest.mark.parametrize("path", ["setup/authorize", "setup/complete"])
@pytest.mark.parametrize("code", ["NOT_FOUND", "SOMETHING"])
def test_a_404_of_the_pocket_itself_is_not_repeated(world, path, code):
    keys, sleeps = install_only(world), []
    world.deployment.script("POST", path, (404, {}, error_envelope(code)))
    with pytest.raises(SetupError) as stopped:
        set_up(world, keys, sleeps)
    assert stopped.value.kind == ("configured" if (path, code) == ("setup/complete", "NOT_FOUND") else "pocket")
    assert sleeps == [] and len(posted(world, path)) == 1


def test_complete_is_repeated_unchanged_when_it_never_arrived(world):
    keys, sleeps = install_only(world), []
    world.deployment.script("POST", "setup/complete", *NEVER_ARRIVED)
    assert set_up(world, keys, sleeps) == world.deployment.auth["token"]
    assert sleeps == [1.5] * 4 and len(posted(world, "setup/authorize")) == 1
    requests = posted(world, "setup/complete")
    assert len(requests) == 5 and requests[0].header("Cookie").startswith("bp_setup=")
    assert len({(request.body, request.header("Cookie")) for request in requests}) == 1


def test_a_repeated_complete_that_succeeds_after_the_limit_counts(world, clock):
    keys = install_only(world)
    world.deployment.script("POST", "setup/complete", BARE_404)
    late(world, clock, "/setup/complete")
    assert set_up(world, keys, []) == world.deployment.auth["token"]
    assert clock.now == 121.0 and len(posted(world, "setup/complete")) == 2


@pytest.mark.parametrize("before", [0, 1])
def test_a_complete_without_an_answer_is_not_sent_again(world, monkeypatch, before):
    keys, sleeps, calls = install_only(world), [], []

    def complete(_client, _derived_key):
        calls.append(None)
        if len(calls) <= before:
            return reply(404)
        raise TimeoutError

    monkeypatch.setattr(SetupClient, "complete", complete)
    with pytest.raises(SetupError) as stopped:
        set_up(world, keys, sleeps)
    assert stopped.value.kind == "response_lost"
    assert len(calls) == before + 1 and sleeps == [1.5] * before
    assert "derived_key" not in local_names(stopped.value, "run_setup")


def test_a_complete_that_never_arrived_does_not_use_up_an_authorization(world):
    keys, sleeps = install_only(world), []
    unauthenticated = (401, {}, error_envelope("UNAUTHENTICATED"))
    world.deployment.script("POST", "setup/complete", *[BARE_404, unauthenticated] * 5)
    with pytest.raises(SetupError, match="HTTP 401"):
        set_up(world, keys, sleeps)
    assert len(posted(world, "setup/authorize")) == 3 and len(posted(world, "setup/complete")) == 6
    assert sleeps == [1.5] * 3


@pytest.mark.parametrize("restarts", [1, 2])
def test_completes_that_never_arrive_share_one_limit_across_authorizations(world, restarts):
    keys, sleeps = install_only(world), []
    unauthenticated = (401, {}, error_envelope("UNAUTHENTICATED"))
    world.deployment.script("POST", "setup/complete", *[*[BARE_404] * 30, unauthenticated] * restarts, *[BARE_404] * 200)
    with pytest.raises(SetupError, match=r"\(HTTP 404\)") as stopped:
        set_up(world, keys, sleeps)
    assert stopped.value.kind == "pocket" and "もう一度実行してください" in str(stopped.value)
    assert sleeps == [1.5] * 80  # 120 seconds
    assert len(posted(world, "setup/authorize")) == 1 + restarts


def test_what_comes_before_the_first_complete_is_not_taken_from_its_limit(world, clock):
    keys, sleeps, credential = install_only(world), [], ScriptedCredential()
    credential.prepare("new")
    world.deployment.script("POST", "setup/authorize", *[BARE_404] * 79)
    world.deployment.script("POST", "setup/complete", *[BARE_404] * 80)

    def derive(parameters):
        clock.now += 60.0
        return credential.derive(parameters)

    def sleep(seconds):
        sleeps.append(seconds)
        clock.sleep(seconds)

    token = run_setup(SetupClient(world.pocket.url), keys.setup_token, derive, sleep=sleep)
    assert token == world.deployment.auth["token"]
    assert sleeps == [1.5] * (79 + 80)


SIGNING_IN = [("GET", "auth/params"), ("POST", "session"), ("POST", "upload-token/rotate")]


def sign_in(world, sleeps):
    credential = ScriptedCredential()
    credential.prepare("current")
    return issue_upload_token(SetupClient(world.pocket.url), credential.derive, sleep=sleeps.append)


@pytest.mark.parametrize(("method", "path"), SIGNING_IN)
def test_signing_in_again_is_repeated_when_it_never_arrived(world, method, path):
    before, sleeps = set_up(world, install_only(world), []), []
    throttled = (429, {"Retry-After": "7"}, error_envelope("RATE_LIMITED"))
    world.deployment.script(method, path, *NEVER_ARRIVED, throttled)
    assert sign_in(world, sleeps) == world.deployment.auth["token"] != before
    assert sleeps == [1.5] * 4 + [7.5]
    counts = [len(world.pocket.recorded(verb, "/api/v1/" + name)) for verb, name in SIGNING_IN]
    assert counts == [6 if name == path else 1 for _verb, name in SIGNING_IN]


@pytest.mark.parametrize(("method", "path"), SIGNING_IN)
@pytest.mark.parametrize(
    ("used", "repeated"), [([], 80), (["29"], 60)], ids=["the whole limit", "what another request left"]
)
def test_signing_in_again_that_never_arrives_stops_at_the_limit(world, method, path, used, repeated):
    keys, sleeps = install_only(world), []
    set_up(world, keys, [])
    # The three requests share one limit: this wait comes out of it, too.
    for seconds in used:
        world.deployment.script("GET", "auth/params", (429, {"Retry-After": seconds}, error_envelope("RATE_LIMITED")))
    world.deployment.script(method, path, *[BARE_404] * 200)
    with pytest.raises(SetupError, match=r"\(HTTP 404\)") as stopped:
        sign_in(world, sleeps)
    assert stopped.value.kind == "pocket" and "もう一度実行してください" in str(stopped.value)
    assert sleeps == [29.5] * len(used) + [1.5] * repeated and sum(sleeps) <= 120.0
    assert_no_secret(world, keys, stopped.value)
    assert "derived_key" not in local_names(stopped.value, "issue_upload_token")


@pytest.mark.parametrize(("method", "path"), SIGNING_IN)
def test_signing_in_again_stops_at_a_404_of_the_pocket_itself(world, method, path):
    set_up(world, install_only(world), [])
    sleeps = []
    world.deployment.script(method, path, (404, {}, error_envelope("NOT_FOUND")))
    with pytest.raises(SetupError, match="HTTP 404 NOT_FOUND"):
        sign_in(world, sleeps)
    assert sleeps == []


def test_setup_requests_look_as_the_contract_says(world):
    keys = install_only(world)
    set_up(world, keys, [])
    for path in ("setup/authorize", "setup/complete"):
        (request,) = world.pocket.recorded("POST", "/api/v1/" + path)
        assert request.header("Content-Type") == "application/json"
        assert request.header("Content-Length") == str(len(request.body))
        assert request.header("Origin") == world.pocket.url
        assert request.header("User-Agent").startswith("bunri/")
        assert request.header("Authorization") is None
    assert request.header("Cookie").startswith("bp_setup=")


def test_a_redirect_is_not_followed(world):
    install_only(world)
    world.deployment.script("GET", "setup/status", (302, {"Location": world.pocket.url + "/elsewhere"}, b""))
    assert SetupClient(world.pocket.url).status(30.0).status == 302
    assert len(world.pocket.requests) == 1
