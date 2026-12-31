"""Installing a Bunri Pocket, calling the flow directly.

The stand-in wrangler runs as a real child process and the stand-in Pocket
answers over loopback; only the waiting is skipped.
"""

from __future__ import annotations

import json
import os
import shutil
import stat

import pytest

from bunri.pocket.config import PocketConfig, delete_config, save_config
from bunri.pocket.connect import connect_pocket
from bunri.pocket.deploy import flow, messages, setup_client, wrangler as wrangler_module
from bunri.pocket.deploy.messages import DeployError
from bunri.pocket.lock import SyncLock
from pocket_deploy_fakes import (
    ACCOUNT,
    OTHER_ACCOUNT,
    PASSWORD,
    REPLACED,
    ScriptedCredential,
    ScriptedUI,
    make_bundle,
    replace_with_symlink,
    running_world,
    while_saving,
)
from pocket_fake import OTHER_TOKEN, error_envelope

CHANGES = ("r2 bucket create", "secret bulk", "deploy", "r2 object delete")


@pytest.fixture
def world(tmp_path, monkeypatch):
    with running_world(tmp_path, monkeypatch) as value:
        monkeypatch.setenv("PATH", value.cloud.path)
        yield value


def changes(world):
    return [command for command in world.cloud.commands if command in CHANGES]


def stop_at(monkeypatch, stage, *, before=False):
    """Make the run die when `stage` is about to be, or was just, recorded."""
    real = flow.write_state

    def write(out, value):
        if value.stage == stage and before:
            raise RuntimeError("stopped")
        saved = real(out, value)
        if value.stage == stage:
            raise RuntimeError("stopped")
        return saved

    monkeypatch.setattr(flow, "write_state", write)
    return lambda: monkeypatch.setattr(flow, "write_state", real)


def die_once(world, monkeypatch, stage, **options):
    restore = stop_at(monkeypatch, stage, **options)
    with pytest.raises(RuntimeError, match="stopped"):
        world.install()
    restore()
    world.assert_logged_out()
    assert world.cloud.commands[-1] == "logout"
    world.cloud.forget_calls()


# -- B-2 ---------------------------------------------------------------------


def test_a_first_installation_runs_to_the_end(world):
    assert not world.out.exists()
    ui, credential = ScriptedUI([True]), ScriptedCredential()
    result = world.install(ui, credential)

    assert result == flow.InstallResult(False, world.pocket.url)
    assert world.cloud.commands == [
        "login", "whoami", "r2 bucket info", "deployments list", "r2 bucket create", "deployments list", "secret bulk",
        "deploy", "logout",
    ]
    login = world.cloud.calls[0]
    assert login["args"] == [
        "login", "--browser=false", "--device", "--scopes",
        "account:read", "user:read", "workers:write", "workers_scripts:write",
    ]
    assert login["modes"] == {"login": 0o700, "pocket": 0o700}
    for call in world.cloud.calls:
        if call["command"] in ("secret bulk", "deploy", "deployments list"):
            assert call["args"][call["args"].index("--name") + 1] == "bunri-pocket"
            config = call["args"][call["args"].index("--config") + 1]
            assert os.path.dirname(config) == call["cwd"] and config.endswith("/work/bundle/wrangler.jsonc")
        if call["command"] == "deploy":
            assert call["args"] == ["deploy", "--config", config, "--name", "bunri-pocket", "--no-experimental-provision"]

    saved = world.state()
    assert saved["stage"] == "connected" and saved["account_id"] == ACCOUNT and saved["origin"] == "installed"
    assert saved["url"] == world.pocket.url and saved["app_version"] == "0.5.1"
    assert saved["last_version_id"] == "version-2" and saved["wrangler_version"] == "4.177.0"
    assert saved["pending_update"] is None and saved["confirmed_url"] is None
    assert world.config() == {"schema_version": 1, "base_url": world.pocket.url, "token": world.deployment.auth["token"]}
    assert (world.pocket_dir / "deploy-connection-saved").read_bytes() == b""
    assert stat.S_IMODE((world.pocket_dir / "deploy-connection-saved").stat().st_mode) == 0o600
    world.assert_logged_out()

    assert ui.logins[0].url == "https://dash.example.invalid/device" and ui.logins[0].code == "ABCD-EFGH"
    assert credential.prepared == ["new"] and credential.discarded
    assert world.cloud.state["deploy_configs"][0]["workers_dev"] is True


def test_another_name_is_used_for_both_resources(world):
    world.deployment.name = "my-pocket-2"
    world.install(name="my-pocket-2")
    assert world.cloud.state["buckets"] == {ACCOUNT: ["my-pocket-2"]}
    config = world.cloud.state["deploy_configs"][0]
    assert config["name"] == config["r2_buckets"][0]["bucket_name"] == "my-pocket-2"
    assert world.state()["worker_name"] == world.state()["bucket_name"] == "my-pocket-2"


def test_the_shipped_bundle_is_never_modified(world):
    before = {path: path.read_bytes() for path in world.bundle.rglob("*") if path.is_file()}
    world.deployment.name = "another-name"
    world.install(name="another-name")
    assert {path: path.read_bytes() for path in world.bundle.rglob("*") if path.is_file()} == before


def test_declining_changes_nothing(world):
    with pytest.raises(DeployError) as stopped:
        world.install(ScriptedUI([False]))
    assert stopped.value.kind == "declined"
    assert world.cloud.commands == [] and world.cloud.npm_calls == []
    assert not (world.pocket_dir / "deploy-state.json").exists()


# -- B-3 ---------------------------------------------------------------------


@pytest.mark.parametrize("command", ["r2 bucket info", "deployments list", "r2 bucket create", "secret bulk", "deploy"])
def test_the_login_is_removed_when_a_command_fails(world, command):
    world.cloud.fail_next(command, 9999)
    with pytest.raises(DeployError) as stopped:
        world.install()
    assert command in str(stopped.value) and "something went wrong" in str(stopped.value)
    assert "R2 と workers.dev が有効か確かめてから" in str(stopped.value)
    assert world.cloud.commands[-1] == "logout" and world.cloud.commands.count("logout") == 1
    world.assert_logged_out()


def test_the_login_is_removed_when_it_times_out(world):
    world.cloud.set(login="timeout")
    with pytest.raises(DeployError) as stopped:
        world.install()
    assert stopped.value.kind == "login" and "もう一度実行してください" in str(stopped.value)
    assert "ABCD-EFGH" not in str(stopped.value)
    assert world.cloud.commands == ["login", "logout"]
    world.assert_logged_out()
    assert not (world.pocket_dir / "deploy-state.json").exists()


def test_the_login_is_removed_when_the_pocket_does_not_answer(world, monkeypatch):
    monkeypatch.setattr(setup_client, "STATUS_LIMIT_SECONDS", 6.0)
    world.deployment.script("GET", "setup/status", *[(404, {}, b"")] * 20)
    with pytest.raises(DeployError, match="応答が安定しませんでした"):
        world.install()
    assert world.cloud.commands[-1] == "logout"
    world.assert_logged_out()


@pytest.mark.parametrize("path", ["setup/authorize", "setup/complete"])
def test_a_setup_request_that_never_arrived_does_not_stop_the_installation(world, path):
    world.deployment.script("POST", path, *[(404, {}, b"")] * 3)
    world.install()
    assert world.state()["stage"] == "connected" and world.config()["token"] == world.deployment.auth["token"]
    assert world.cloud.commands.count("secret bulk") == world.cloud.commands.count("deploy") == 1
    assert len(world.pocket.recorded("POST", "/api/v1/" + path)) == 4


@pytest.mark.parametrize("path", ["setup/authorize", "setup/complete"])
def test_the_login_is_removed_when_the_setup_never_arrives(world, path):
    world.deployment.script("POST", path, *[(404, {}, b"")] * 200)
    with pytest.raises(DeployError, match="HTTP 404") as stopped:
        world.install()
    assert stopped.value.kind == "pocket" and "もう一度実行してください" in str(stopped.value)
    assert world.cloud.commands[-1] == "logout" and world.state()["stage"] == "deployed"
    world.assert_logged_out()

    world.deployment.scripted.clear()
    world.install()
    assert world.state()["stage"] == "connected"


ASKED = "Cloudflare に許可の取り消しを依頼し、このパソコンのログイン情報を消しました。"
UNCONFIRMED = "このパソコンからは消しましたが、Cloudflare 側の取り消しは確かめられませんでした"


def test_a_logout_that_fails_still_removes_the_login(world):
    world.cloud.set(logout="fail")
    ui = ScriptedUI([True])
    world.install(ui)
    world.assert_logged_out()
    assert UNCONFIRMED in ui.text and ASKED not in ui.text
    assert world.state()["stage"] == "connected"


def test_a_logout_claims_no_more_than_is_known(world):
    # wrangler exits with 0 whether or not Cloudflare accepted the request.
    ui = ScriptedUI([True])
    world.install(ui)
    assert ui.lines.count(ASKED) == 1 and UNCONFIRMED not in ui.text


def test_nothing_is_said_to_be_revoked_without_a_login(world):
    world.cloud.set(login="timeout")
    ui = ScriptedUI([True])
    with pytest.raises(DeployError):
        world.install(ui)
    assert ASKED not in ui.text and "ログイン情報は残っていません" in ui.text


@pytest.mark.parametrize("kept", [("work",), ("login",), ("login", "work")], ids=" and ".join)
def test_an_installation_that_cannot_clean_up_is_not_a_success(world, monkeypatch, kept):
    real, stay = shutil.rmtree, {str(world.pocket_dir / "deploy" / name) for name in kept}

    def rmtree(path, *args, **options):
        if str(path) in stay:
            raise PermissionError
        real(path, *args, **options)

    monkeypatch.setattr(shutil, "rmtree", rmtree)
    with pytest.raises(DeployError, match="Bunri Pocket と連携できましたが、片付けが終わっていません") as stopped:
        world.install()
    # Everything else is done and recorded.
    assert stopped.value.kind == "cleanup" and world.cloud.commands[-1] == "logout"
    assert world.state()["stage"] == "connected" and world.config()["base_url"] == world.pocket.url
    for name in ("login", "work"):
        path = world.pocket_dir / "deploy" / name
        assert path.is_dir() == (name in kept) and (str(path) in str(stopped.value)) == (name in kept)


def leave_a_login(world):
    """What a killed run leaves behind: a login and a half-saved connection."""
    path = world.login_dir / "config" / ".wrangler" / "config" / "default.toml"
    path.parent.mkdir(parents=True)
    path.write_text("oauth_token = 'left behind'\n")


def clean(world):
    ui = ScriptedUI()
    flow.show_status(world.out, ui)
    return ui


def test_a_leftover_login_is_logged_out_with_the_installed_wrangler(world):
    world.install()
    leave_a_login(world)
    world.cloud.forget_calls()
    assert ASKED in clean(world).lines
    assert world.cloud.commands == ["logout"]
    world.assert_logged_out()


@pytest.mark.parametrize("error", [RuntimeError, OSError, DeployError("wrangler", "anything")])
def test_a_leftover_login_is_removed_whatever_becomes_of_the_logout(world, monkeypatch, error):
    world.install()
    leave_a_login(world)

    def log_out(_wrangler):
        raise error

    monkeypatch.setattr(flow, "_log_out", log_out)
    assert UNCONFIRMED in clean(world).text
    world.assert_logged_out()


def test_a_leftover_login_stays_while_something_could_still_write_it(world, monkeypatch):
    world.install()
    leave_a_login(world)

    def log_out(_wrangler):
        raise wrangler_module.WranglerBusy

    monkeypatch.setattr(flow, "_log_out", log_out)
    with pytest.raises(wrangler_module.WranglerBusy):
        clean(world)
    assert world.login_dir.is_dir()


@pytest.mark.parametrize("replaced", REPLACED)
def test_cleaning_up_never_runs_a_wrangler_behind_a_symlink(world, replaced):
    world.install()
    leave_a_login(world)
    world.cloud.forget_calls()
    replace_with_symlink(world.pocket_dir / "deploy" / "tools", replaced, world.root / "elsewhere")
    ui = clean(world)
    assert world.cloud.commands == [] and UNCONFIRMED in ui.text
    world.assert_logged_out()


@pytest.mark.parametrize("other", ["lockfile", "version"])
def test_cleaning_up_runs_no_wrangler_but_the_pinned_one(world, other):
    world.install()
    leave_a_login(world)
    world.cloud.forget_calls()
    (directory,) = (world.pocket_dir / "deploy" / "tools").glob("wrangler-*")
    if other == "lockfile":
        directory.rename(directory.with_name("wrangler-000000000000"))
    else:
        (directory / "node_modules" / "wrangler" / "package.json").write_text('{"version": "4.0.0"}')
    ui = clean(world)
    assert world.cloud.commands == [] and UNCONFIRMED in ui.text
    world.assert_logged_out()


@pytest.mark.parametrize(
    "place",
    ["home", "home/.wrangler", "home/.wrangler/config", "config/.wrangler", "config/.wrangler/config/default.toml", "home/unrelated"],
)
def test_cleaning_up_never_follows_a_symlink_to_another_login(world, place):
    world.install()
    leave_a_login(world)
    world.cloud.forget_calls()
    usual = world.root / "usual"
    login = usual / ".wrangler" / "config" / "default.toml"
    login.parent.mkdir(parents=True)
    login.write_text("oauth_token = 'the usual login'\n")
    link = world.login_dir / place
    if link.is_dir():
        shutil.rmtree(link)
    link.unlink(missing_ok=True)
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to({
        "home": usual, "home/.wrangler/config": login.parent, "config/.wrangler/config/default.toml": login,
    }.get(place, usual / ".wrangler"))

    ui = clean(world)
    assert world.cloud.commands == [] and UNCONFIRMED in ui.text and ASKED not in ui.text
    assert login.read_text() == "oauth_token = 'the usual login'\n"
    world.assert_logged_out()


def test_cleaning_up_ignores_a_tools_directory_that_is_a_symlink(world):
    world.install()
    leave_a_login(world)
    world.cloud.forget_calls()
    tools = world.pocket_dir / "deploy" / "tools"
    tools.rename(world.root / "elsewhere")
    tools.symlink_to(world.root / "elsewhere")
    clean(world)
    assert world.cloud.commands == []
    world.assert_logged_out()


def test_half_saved_connections_are_removed_and_links_not_followed(world):
    world.install()
    victim = world.root / "victim.json"
    victim.write_text("kept")
    saved = (world.pocket_dir / "config.json").read_bytes()
    (world.pocket_dir / ".config.tmp-abc.json").write_text(OTHER_TOKEN)
    (world.pocket_dir / ".config.tmp-link.json").symlink_to(victim)
    (world.pocket_dir / ".config.tmp-directory.json").mkdir()
    (world.pocket_dir / "config.tmp-other.json").write_text("not ours")
    clean(world)
    left = sorted(path.name for path in world.pocket_dir.iterdir() if "config" in path.name)
    assert left == [".config.tmp-directory.json", "config.json", "config.tmp-other.json"]
    assert victim.read_text() == "kept" and (world.pocket_dir / "config.json").read_bytes() == saved


def test_a_half_saved_connection_is_kept_while_someone_holds_the_lock(world):
    world.install()
    saving = world.pocket_dir / ".config.tmp-abc.json"
    saving.write_text(OTHER_TOKEN)
    with SyncLock(world.out):
        clean(world)
    assert saving.exists()


def leave_everything(world):
    """A login, working files and two half-saved connections of a killed run."""
    leave_a_login(world)
    (world.work_dir / "bundle").mkdir(parents=True)
    half_saved = [world.pocket_dir / f".config.tmp-{name}.json" for name in ("stuck", "other")]
    for path in half_saved:
        path.write_text(OTHER_TOKEN)
    world.cloud.forget_calls()
    return half_saved


def keep(patch, *paths):
    """Make removing any of `paths` fail, as for a file that is locked."""
    stuck = {str(path) for path in paths}

    def refusing(real):
        def remove(path, *args, **options):
            if os.fspath(path) in stuck:
                raise PermissionError
            return real(path, *args, **options)

        return remove

    patch.setattr(os, "unlink", refusing(os.unlink))
    patch.setattr(shutil, "rmtree", refusing(shutil.rmtree))


@pytest.mark.parametrize(
    "kept", [("connection",), ("login",), ("work",), ("connection", "login", "work")], ids=" and ".join
)
def test_what_cannot_be_removed_does_not_keep_the_rest_from_being_removed(world, monkeypatch, kept):
    world.install()
    half_saved = leave_everything(world)
    places = {"connection": half_saved[0], "login": world.login_dir, "work": world.work_dir}
    named = {
        "connection": messages.CONNECTION_NOT_REMOVED + str(world.pocket_dir),
        "login": messages.LOGIN_NOT_REMOVED + str(world.login_dir),
        "work": messages.WORK_NOT_REMOVED + str(world.work_dir),
    }
    ui = ScriptedUI()
    with monkeypatch.context() as patch:
        keep(patch, *(places[name] for name in kept))
        with pytest.raises(DeployError) as stopped:
            flow.show_status(world.out, ui)
    # Each one was tried, and what stayed is named, all of it together.
    assert stopped.value.kind == "cleanup" and str(stopped.value).splitlines() == [named[name] for name in kept]
    assert world.cloud.commands == ["logout"] and not half_saved[1].exists()
    assert {name for name, path in places.items() if os.path.lexists(path)} == set(kept)
    assert (ASKED in ui.lines) == ("login" not in kept)

    # Once it can be removed, the next command does that.
    clean(world)
    world.assert_logged_out()
    assert not half_saved[0].exists()


def test_a_half_saved_connection_that_stays_is_named_while_a_wrangler_is_alive(world, monkeypatch):
    world.install()
    half_saved = leave_everything(world)
    keep(monkeypatch, half_saved[0])
    monkeypatch.setattr(flow, "child_is_running", lambda _lock: True)
    ui = ScriptedUI()
    with pytest.raises(wrangler_module.WranglerBusy):
        flow.show_status(world.out, ui)
    # The login and the working files are not touched until it has ended.
    assert world.cloud.commands == [] and world.login_dir.is_dir() and (world.work_dir / "bundle").is_dir()
    assert messages.CONNECTION_NOT_REMOVED + str(world.pocket_dir) in ui.lines
    assert half_saved[0].exists() and not half_saved[1].exists()


@pytest.mark.parametrize(
    ("place", "name"),
    [("..", "wrangler.toml"), (".", "wrangler.json"), (".pocket", "wrangler.jsonc"), (".pocket/deploy/work", "wrangler.toml")],
    ids=["above", "output directory", "settings", "working files"],
)
def test_a_leftover_login_is_not_logged_out_below_another_config(world, place, name):
    world.install()
    leave_a_login(world)
    world.cloud.forget_calls()
    directory = world.out / place
    directory.mkdir(exist_ok=True)
    (directory / name).write_text("")
    # No wrangler is started where it could read that config; the login is
    # removed from this computer all the same.
    ui = clean(world)
    assert world.cloud.commands == [] and UNCONFIRMED in ui.text and ASKED not in ui.text
    world.assert_logged_out()
    assert (directory / name).exists() == (place != ".pocket/deploy/work")


# -- B-7 ---------------------------------------------------------------------


def test_stopping_after_the_bucket_continues_without_creating_it_again(world, monkeypatch):
    die_once(world, monkeypatch, "bucket_created")
    world.install()
    assert changes(world) == ["secret bulk", "deploy"]
    assert world.state()["stage"] == "connected"


def test_stopping_after_the_deploy_puts_new_secrets_in(world, monkeypatch):
    die_once(world, monkeypatch, "deployed")
    first = world.cloud.state["secrets_seen"][0]
    world.install()
    assert changes(world) == ["secret bulk", "deploy"]
    second = world.cloud.state["secrets_seen"][1]
    assert all(first[name] != second[name] for name in first)
    assert world.state()["stage"] == "connected"


def test_stopping_between_authorize_and_complete_puts_new_secrets_in(world, monkeypatch):
    class Stops(ScriptedCredential):
        def derive(self, parameters):
            raise RuntimeError("stopped")

    with pytest.raises(RuntimeError, match="stopped"):
        world.install(credential=Stops())
    world.assert_logged_out()
    assert len(world.pocket.recorded("POST", "/api/v1/setup/authorize")) == 1
    assert world.pocket.recorded("POST", "/api/v1/setup/complete") == []
    assert world.state()["stage"] == "deployed"
    world.cloud.forget_calls()

    world.install()
    assert changes(world) == ["secret bulk", "deploy"]
    assert world.state()["stage"] == "connected" and len(world.cloud.state["secrets_seen"]) == 2


def test_stopping_right_after_saving_the_connection_only_records_it(world, monkeypatch):
    die_once(world, monkeypatch, "connected", before=True)
    assert world.config() is not None and world.state()["stage"] == "setup_complete"
    result = world.install(ScriptedUI())
    assert result.already and world.state()["stage"] == "connected"
    assert world.cloud.commands == []


def test_a_saved_token_that_was_replaced_leads_to_recovery(world, monkeypatch):
    die_once(world, monkeypatch, "connected", before=True)
    world.deployment.auth["token"] = OTHER_TOKEN
    result = world.install(ScriptedUI())
    assert not result.already and world.cloud.commands == []
    assert world.config()["token"] == world.deployment.auth["token"] != OTHER_TOKEN


# -- B-8 ---------------------------------------------------------------------


def test_installing_again_does_nothing(world):
    world.install()
    world.cloud.forget_calls()
    before = (world.pocket_dir / "deploy-state.json").read_bytes()
    credential = ScriptedCredential()
    result = world.install(ScriptedUI(), credential)
    assert result.already and result.url == world.pocket.url
    assert world.cloud.commands == [] and world.cloud.npm_calls == []
    assert credential.prepared == []
    assert (world.pocket_dir / "deploy-state.json").read_bytes() == before


# -- B-9 ---------------------------------------------------------------------


def lose_complete(world):
    """Apply the setup, but answer with an error instead of the token."""

    def after(request, reply):
        applied = request.path.endswith("/setup/complete") and reply[0] == 200
        return (500, {}, b"") if applied else reply

    world.deployment.after = after


def stranded(world):
    lose_complete(world)
    with pytest.raises(DeployError):
        world.install()
    world.deployment.after = None
    world.assert_logged_out()
    assert world.state()["stage"] == "deployed" and world.config() is None
    world.cloud.forget_calls()


def test_a_lost_answer_is_recovered_with_the_password_alone(world):
    stranded(world)
    credential = ScriptedCredential()
    world.install(ScriptedUI(), credential)
    assert credential.prepared == ["current"]
    assert world.cloud.commands == []
    assert world.config()["token"] == world.deployment.auth["token"]
    assert world.state()["stage"] == "connected"


def test_an_unreadable_answer_is_recovered_within_the_same_run(world):
    def after(request, reply):
        return (200, {}, b"{") if request.path.endswith("/setup/complete") else reply

    world.deployment.after = after
    world.install()
    assert world.state()["stage"] == "connected"
    assert len(world.pocket.recorded("POST", "/api/v1/upload-token/rotate")) == 1
    assert world.cloud.commands.count("secret bulk") == 1


def test_a_wrong_password_stops_and_declining_the_reset_changes_nothing(world):
    stranded(world)
    ui = ScriptedUI([False])
    with pytest.raises(DeployError, match="閲覧パスワードが違います"):
        world.install(ui, ScriptedCredential("wrong password 123"))
    assert len(ui.questions) == 1 and "曲のデータは消しません" in ui.questions[0]
    assert world.cloud.commands == [] and world.config() is None


def test_the_reset_needs_a_person_and_is_not_covered_by_yes(world):
    stranded(world)
    with pytest.raises(DeployError, match="閲覧パスワードが違います"):
        world.install(ScriptedUI(interactive=False), ScriptedCredential("wrong password 123"), assume_yes=True)
    ui = ScriptedUI([False])
    with pytest.raises(DeployError):
        world.install(ui, ScriptedCredential("wrong password 123"), assume_yes=True)
    assert len(ui.questions) == 1
    assert world.cloud.commands == []


@pytest.mark.parametrize("body", [b"", b"<html>", error_envelope("UNAUTHENTICATED")], ids=["empty", "a page", "other code"])
def test_no_reset_is_offered_when_the_refusal_is_not_about_the_password(world, body):
    stranded(world)
    world.deployment.script("POST", "session", (401, {}, body))
    ui = ScriptedUI()  # any question fails the test
    with pytest.raises(DeployError, match="HTTP 401") as stopped:
        world.install(ui)
    assert stopped.value.kind == "pocket" and "閲覧パスワードが違います" not in ui.text + str(stopped.value)
    assert ui.questions == [] and world.cloud.commands == []
    # The password was right all along.
    world.install(ScriptedUI())
    assert world.state()["stage"] == "connected"


def test_agreeing_to_the_reset_deletes_only_the_auth_settings(world):
    stranded(world)
    credential = ScriptedCredential("wrong password 123", "a brand new password")
    world.install(ScriptedUI([True]), credential)
    assert credential.prepared == ["current", "new"]
    assert world.cloud.state["deleted_objects"] == ["bunri-pocket/_system/auth.json"]
    call = next(call for call in world.cloud.calls if call["command"] == "r2 object delete")
    assert call["args"] == ["r2", "object", "delete", "bunri-pocket/_system/auth.json", "--remote"]
    assert changes(world) == ["r2 object delete", "secret bulk", "deploy"]
    assert world.state()["stage"] == "connected"


def test_stopping_right_after_the_deletion_converges(world, monkeypatch):
    stranded(world)
    real = wrangler_module.Wrangler.delete_auth_object

    def delete(self, bucket):
        real(self, bucket)
        raise RuntimeError("stopped")

    monkeypatch.setattr(wrangler_module.Wrangler, "delete_auth_object", delete)
    with pytest.raises(RuntimeError, match="stopped"):
        world.install(ScriptedUI([True]), ScriptedCredential("wrong password 123", PASSWORD))
    world.assert_logged_out()
    assert world.state()["stage"] == "deployed"

    world.install()
    assert world.state()["stage"] == "connected"
    assert len(world.cloud.state["deleted_objects"]) == 1


def wrong_password_after_disconnecting(world):
    assert delete_config(world.out)
    world.cloud.forget_calls()
    ui = ScriptedUI()  # any question fails the test
    with pytest.raises(DeployError, match="閲覧パスワードが違います"):
        world.install(ui, ScriptedCredential("wrong password 123"))
    assert ui.questions == [] and world.cloud.commands == []
    assert world.cloud.state["deleted_objects"] == []


def test_no_reset_is_offered_once_a_connection_was_saved(world, monkeypatch):
    die_once(world, monkeypatch, "connected", before=True)
    assert world.state()["stage"] == "setup_complete"
    wrong_password_after_disconnecting(world)


def test_no_reset_is_offered_after_connecting_from_elsewhere(world):
    stranded(world)
    # What both `bunri pocket connect` and the web page call.
    connect_pocket(world.out, world.pocket.url, world.deployment.auth["token"])
    assert world.state()["stage"] == "deployed"
    wrong_password_after_disconnecting(world)


def test_connecting_without_an_installation_leaves_no_mark(tmp_path):
    save_config(tmp_path, PocketConfig("https://example.invalid", OTHER_TOKEN))
    assert [path.name for path in (tmp_path / ".pocket").iterdir()] == ["config.json"]


# -- B-10 --------------------------------------------------------------------


@pytest.mark.parametrize(
    "replies",
    [
        [(503, {}, error_envelope("SERVICE_UNAVAILABLE"))] * 100,
        [(503, {}, error_envelope("SERVICE_UNAVAILABLE")), (404, {}, b"")] * 100,
        [(200, {}, b'{"schema_version":1,"state":"other"}')] * 100,
        [(200, {}, b'{"schema_version":1,"state":"required"}'), (404, {}, error_envelope("NOT_FOUND"))] * 100,
    ],
    ids=["503", "never settles", "other body", "alternates"],
)
def test_secrets_stay_untouched_while_the_state_is_unclear(world, monkeypatch, replies):
    die_once(world, monkeypatch, "deployed")
    world.deployment.script("GET", "setup/status", *replies)
    with pytest.raises(DeployError) as stopped:
        world.install(ScriptedUI())
    assert stopped.value.kind == "unreadable"
    assert world.cloud.commands == [] and len(world.cloud.state["secrets_seen"]) == 1


def test_secrets_stay_untouched_when_the_setup_finishes_meanwhile(world, monkeypatch):
    die_once(world, monkeypatch, "deployed")
    required = (200, {}, b'{"schema_version":1,"state":"required"}')
    world.deployment.script("GET", "setup/status", *[required] * 3, *[(404, {}, error_envelope("NOT_FOUND"))] * 3)
    with pytest.raises(DeployError):
        world.install()
    assert changes(world) == [] and world.cloud.commands[-1] == "logout"


def test_a_finished_setup_that_asks_for_setup_again_is_left_alone(world):
    world.install()
    delete_config(world.out)
    world.deployment.auth = None
    world.cloud.forget_calls()
    with pytest.raises(DeployError) as stopped:
        world.install(ScriptedUI())
    assert stopped.value.kind == "stuck" and world.cloud.commands == []


# -- B-11 --------------------------------------------------------------------


@pytest.mark.parametrize("kind", ["bucket", "worker"])
def test_an_unrecorded_resource_of_that_name_is_never_used(world, kind):
    with world.cloud.edit() as cloud:
        if kind == "bucket":
            cloud["buckets"][ACCOUNT] = ["bunri-pocket"]
        else:
            cloud["workers"][ACCOUNT] = {"bunri-pocket": {"secrets": {}, "versions": [], "app_version": None, "workers_dev": True}}
    with pytest.raises(DeployError, match="--name") as stopped:
        world.install()
    assert stopped.value.kind == "name_taken" and changes(world) == []
    assert not (world.pocket_dir / "deploy-state.json").exists()


def test_a_worker_made_by_someone_else_meanwhile_gets_no_secrets(world):
    world.cloud.meanwhile("deployments list", skip=1)
    with pytest.raises(DeployError, match="--name") as stopped:
        world.install()
    assert stopped.value.kind == "name_taken" and changes(world) == ["r2 bucket create"]
    assert world.cloud.worker()["secrets"] == {}
    # Not marked as being made here, so the next run does not take it either.
    assert world.state()["stage"] == "bucket_created"
    world.assert_logged_out()

    world.cloud.forget_calls()
    ui = ScriptedUI([True])
    with pytest.raises(DeployError) as stopped:
        world.install(ui)
    assert stopped.value.kind == "name_taken" and len(ui.questions) == 1 and changes(world) == []


def test_a_worker_that_appears_while_the_mark_is_saved_gets_no_secrets(world, monkeypatch):
    def appears():
        with world.cloud.edit() as cloud:
            cloud["workers"][ACCOUNT] = {"bunri-pocket": {"secrets": {}, "versions": [], "app_version": None, "workers_dev": True}}

    while_saving(monkeypatch, lambda state: state.stage == "worker_creating", appears)
    with pytest.raises(DeployError) as stopped:
        world.install()
    assert stopped.value.kind == "name_taken" and changes(world) == ["r2 bucket create"]
    assert world.cloud.worker()["secrets"] == {} and world.state()["stage"] == "bucket_created"


def test_a_mark_from_an_earlier_run_is_kept(world):
    world.cloud.fail_next("secret bulk", 9999)
    with pytest.raises(DeployError):
        world.install()
    assert world.state()["stage"] == "worker_creating" and world.cloud.worker() is None
    world.cloud.forget_calls()
    world.cloud.meanwhile("deployments list", skip=1)
    with pytest.raises(DeployError) as stopped:
        world.install()
    assert stopped.value.kind == "name_taken" and changes(world) == []
    assert world.state()["stage"] == "worker_creating"


def test_the_mark_goes_when_the_last_look_fails(world):
    with world.cloud.edit() as cloud:
        cloud["failures"]["deployments list"] = [None, {"code": 9999, "message": "something went wrong"}]
    with pytest.raises(DeployError, match="deployments list"):
        world.install()
    assert changes(world) == ["r2 bucket create"] and world.state()["stage"] == "bucket_created"


@pytest.mark.parametrize("missing", ["buckets", "workers"])
def test_a_recorded_resource_that_is_gone_is_not_made_again(world, monkeypatch, missing):
    die_once(world, monkeypatch, "worker_created")
    with world.cloud.edit() as cloud:
        cloud[missing] = {}
    with pytest.raises(DeployError) as stopped:
        world.install()
    assert stopped.value.kind == "missing" and changes(world) == []


@pytest.mark.parametrize("command", ["r2 bucket info", "deployments list"])
def test_an_unknown_answer_is_not_taken_as_absent(world, command):
    world.cloud.fail_next(command, None)
    with pytest.raises(DeployError):
        world.install()
    assert changes(world) == []


def test_another_connection_is_not_overwritten(world):
    save_config(world.out, PocketConfig("https://other.example.invalid", OTHER_TOKEN))
    with pytest.raises(DeployError) as stopped:
        world.install(ScriptedUI())
    assert stopped.value.kind == "other_connection" and world.cloud.commands == []
    assert world.config()["token"] == OTHER_TOKEN


@pytest.mark.parametrize("option", [{"name": "different-name"}, {"account_id": OTHER_ACCOUNT}])
def test_arguments_that_contradict_the_record_stop_before_logging_in(world, monkeypatch, option):
    die_once(world, monkeypatch, "bucket_created")
    with pytest.raises(DeployError) as stopped:
        world.install(ScriptedUI(), **option)
    assert stopped.value.kind == "arguments" and world.cloud.commands == []


def test_a_bucket_made_by_someone_else_meanwhile_is_never_used(world):
    world.cloud.fail_next("r2 bucket create", 10004)
    with pytest.raises(DeployError) as stopped:
        world.install()
    assert stopped.value.kind == "name_taken" and world.state()["stage"] == "new"
    with world.cloud.edit() as cloud:
        cloud["buckets"][ACCOUNT] = ["bunri-pocket"]
    world.cloud.forget_calls()
    with pytest.raises(DeployError) as stopped:
        world.install()
    assert stopped.value.kind == "name_taken" and changes(world) == []
    # A name that is free can be chosen now; the record is rewritten.
    world.deployment.name = "a-free-name"
    world.install(name="a-free-name")
    assert world.state()["worker_name"] == "a-free-name" and world.state()["stage"] == "connected"


@pytest.mark.parametrize(
    ("stage", "label"), [("bucket_created", "R2 バケット"), ("worker_created", "Worker")]
)
def test_a_resource_of_unknown_origin_needs_consent(world, monkeypatch, stage, label):
    # Created, but the run died before that could be recorded.
    die_once(world, monkeypatch, stage, before=True)

    ui = ScriptedUI([False])
    with pytest.raises(DeployError) as stopped:
        world.install(ui, assume_yes=True)
    assert stopped.value.kind == "declined" and changes(world) == []
    assert len(ui.questions) == 1 and f"この名前の{label}「bunri-pocket」" in ui.questions[0]

    ui = ScriptedUI([True, True])
    world.install(ui)
    assert len(ui.questions) == 2
    assert changes(world) == ["secret bulk", "deploy"]
    assert world.state()["stage"] == "connected"


def test_a_mark_without_a_resource_continues_by_creating_it(world):
    world.cloud.fail_next("r2 bucket create", 9999)
    with pytest.raises(DeployError):
        world.install()
    assert world.state()["stage"] == "bucket_creating"
    ui = ScriptedUI([True])
    world.install(ui)
    assert len(ui.questions) == 1 and world.state()["stage"] == "connected"


@pytest.mark.parametrize("whoami", ["ok", "unreadable"])
def test_another_account_with_the_same_names_is_not_touched(world, monkeypatch, whoami):
    die_once(world, monkeypatch, "worker_created")
    with world.cloud.edit() as cloud:
        cloud["accounts"] = [{"id": OTHER_ACCOUNT, "name": "Someone else"}]
        cloud["whoami"] = whoami
        cloud["buckets"][OTHER_ACCOUNT] = list(cloud["buckets"][ACCOUNT])
        cloud["workers"][OTHER_ACCOUNT] = dict(cloud["workers"][ACCOUNT])
    with pytest.raises(DeployError) as stopped:
        world.install()
    assert stopped.value.kind == ("account" if whoami == "ok" else "wrangler")
    assert changes(world) == []
    for call in world.cloud.calls:
        assert call["env"].get("CLOUDFLARE_ACCOUNT_ID") != OTHER_ACCOUNT
    if whoami == "unreadable":
        # Nothing to compare the record with: the resources are looked for,
        # and only in the account that was recorded.
        checks = [call for call in world.cloud.calls if call["command"] in ("r2 bucket info", "deployments list")]
        assert checks and {call["env"].get("CLOUDFLARE_ACCOUNT_ID") for call in checks} == {ACCOUNT}


def test_a_deploy_reported_for_another_worker_is_a_failure(world):
    world.cloud.set(deploy_worker_name="something-else")
    with pytest.raises(DeployError, match="deploy の結果を確かめられませんでした"):
        world.install()
    assert world.state()["stage"] == "worker_created"


def test_a_first_deploy_without_a_url_is_a_failure(world):
    world.cloud.set(empty_targets=True)
    with pytest.raises(DeployError, match="URL を確かめられませんでした"):
        world.install()
    assert world.state()["url"] is None


# -- B-17 --------------------------------------------------------------------

TWO = [{"id": ACCOUNT, "name": "First"}, {"id": OTHER_ACCOUNT, "name": "Second"}]


def test_several_accounts_are_listed_and_nothing_is_made(world):
    world.cloud.set(accounts=TWO)
    with pytest.raises(DeployError, match="--account-id") as stopped:
        world.install()
    assert all(text in str(stopped.value) for text in ("First", ACCOUNT, "Second", OTHER_ACCOUNT))
    assert world.cloud.commands == ["login", "whoami", "logout"]


def test_a_chosen_account_is_passed_on_only_after_it_is_settled(world):
    world.cloud.set(accounts=TWO)
    world.install(account_id=OTHER_ACCOUNT)
    seen = {call["command"]: call["env"].get("CLOUDFLARE_ACCOUNT_ID") for call in world.cloud.calls}
    assert seen["login"] is None and seen["whoami"] is None
    assert {seen[name] for name in ("r2 bucket info", "deployments list", "r2 bucket create", "secret bulk", "deploy")} == {OTHER_ACCOUNT}
    assert world.state()["account_id"] == OTHER_ACCOUNT
    assert list(world.cloud.state["buckets"]) == [OTHER_ACCOUNT]


def test_an_account_that_is_not_listed_stops(world):
    with pytest.raises(DeployError) as stopped:
        world.install(account_id=OTHER_ACCOUNT)
    assert stopped.value.kind == "account"
    assert world.cloud.commands == ["login", "whoami", "logout"]


def test_unreadable_accounts_stop_unless_one_is_named(world):
    world.cloud.set(whoami="unreadable")
    with pytest.raises(DeployError, match="アカウントを読み取れませんでした"):
        world.install()
    assert world.cloud.commands == ["login", "whoami", "logout"]
    world.install(account_id=ACCOUNT)
    assert world.state()["stage"] == "connected"


def stopped_at_a_taken_bucket(world):
    """An installation into a named account, under a name, that made nothing."""
    world.cloud.set(accounts=TWO)
    world.cloud.fail_next("r2 bucket create", 10004)
    with pytest.raises(DeployError) as stopped:
        world.install(name="first-name", account_id=OTHER_ACCOUNT)
    assert stopped.value.kind == "name_taken"
    record = world.state()
    assert (record["stage"], record["worker_name"], record["account_id"]) == ("new", "first-name", OTHER_ACCOUNT)
    world.cloud.forget_calls()
    return record


def test_after_a_taken_bucket_the_account_is_decided_as_for_a_first_installation(world):
    record = stopped_at_a_taken_bucket(world)
    cloud = world.cloud.state
    made = cloud["buckets"], cloud["workers"]

    def nothing_was_made():
        assert world.cloud.commands == ["login", "whoami", "logout"]
        assert (world.cloud.state["buckets"], world.cloud.state["workers"]) == made and world.state() == record
        world.cloud.forget_calls()

    # Without `--account-id`, the one used before is not taken: with several
    # accounts they are listed, and nothing is looked up or made.
    for options in ({}, {"name": "second-name"}):
        with pytest.raises(DeployError, match="--account-id") as stopped:
            world.install(**options)
        assert stopped.value.kind == "account"
        assert all(text in str(stopped.value) for text in ("First", ACCOUNT, "Second", OTHER_ACCOUNT))
        nothing_was_made()
    # Nor is it taken when the accounts cannot be read.
    world.cloud.set(whoami="unreadable")
    with pytest.raises(DeployError, match="アカウントを読み取れませんでした"):
        world.install()
    nothing_was_made()

    # With only one account, that one is used.
    world.cloud.set(whoami="ok", accounts=TWO[:1])
    world.install()
    saved = world.state()
    assert (saved["stage"], saved["worker_name"], saved["account_id"]) == ("connected", "bunri-pocket", ACCOUNT)
    assert {call["env"].get("CLOUDFLARE_ACCOUNT_ID") for call in world.cloud.calls} == {None, ACCOUNT}
    assert world.cloud.state["buckets"] == {OTHER_ACCOUNT: [], ACCOUNT: ["bunri-pocket"]}


def test_after_a_taken_bucket_the_name_is_the_default_one_again(world):
    stopped_at_a_taken_bucket(world)
    # Nothing was made under the name tried before, so it decides nothing.
    status = clean(world)
    assert "名前: 未定" in status.lines and "first-name" not in status.text

    ui = ScriptedUI([True])
    world.install(ui, account_id=ACCOUNT)
    assert "Worker「bunri-pocket」と、R2 バケット「bunri-pocket」" in ui.text and "first-name" not in ui.text
    saved = world.state()
    assert (saved["stage"], saved["worker_name"], saved["bucket_name"]) == ("connected", "bunri-pocket", "bunri-pocket")
    assert saved["account_id"] == ACCOUNT
    assert world.cloud.state["buckets"] == {OTHER_ACCOUNT: [], ACCOUNT: ["bunri-pocket"]}
    assert all("first-name" not in argument for call in world.cloud.calls for argument in call["args"])
    assert "名前: bunri-pocket" in clean(world).lines


# -- the rest of what has to stop ----------------------------------------------


def test_a_config_above_the_output_directory_stops_everything(world):
    (world.root / "wrangler.toml").write_text("name = 'theirs'\n")
    with pytest.raises(DeployError) as stopped:
        world.install(ScriptedUI())
    assert stopped.value.kind == "parent_config" and world.cloud.commands == []


def test_a_broken_record_stops_and_is_kept(world):
    world.pocket_dir.mkdir(parents=True)
    (world.pocket_dir / "deploy-state.json").write_text("{")
    with pytest.raises(DeployError) as stopped:
        world.install(ScriptedUI())
    assert stopped.value.kind == "state"
    assert (world.pocket_dir / "deploy-state.json").read_text() == "{"


def test_a_symlinked_settings_directory_is_refused(world):
    world.out.mkdir()
    elsewhere = world.root / "elsewhere"
    elsewhere.mkdir()
    world.pocket_dir.symlink_to(elsewhere)
    with pytest.raises(DeployError):
        world.install(ScriptedUI())
    assert list(elsewhere.iterdir()) == []


def test_other_kdf_parameters_are_refused_before_deriving(world):
    kdf = {"name": "PBKDF2-HMAC-SHA256", "iterations": 1000, "dk_len": 32, "salt": "AAECAwQFBgcICQoLDA0ODw"}
    world.deployment.script("POST", "setup/authorize", (200, {}, json.dumps({"schema_version": 1, "kdf": kdf}).encode()))
    credential = ScriptedCredential()
    with pytest.raises(DeployError, match="鍵の導出条件"):
        world.install(credential=credential)
    assert credential.salts == []


def test_a_bundle_named_by_hand_shows_its_hash(world):
    ui = ScriptedUI([True])
    world.install(ui)
    assert make_bundle(world.root / "again") in ui.text
