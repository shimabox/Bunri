"""`bunri pocket deploy`, `update` and `deploy-status` through Typer."""

from __future__ import annotations

import os
import shutil
from pathlib import Path

import pytest
from typer.testing import CliRunner

from bunri.pocket import cli
from bunri.pocket.config import PocketConfig, delete_config, save_config
from bunri.pocket.deploy import bundle as bundle_module, flow, messages, setup_client
from bunri.pocket.lock import SyncLock
from pocket_deploy_fakes import ACCOUNT, OTHER_ACCOUNT, PASSWORD, ScriptedUI, running_world
from pocket_fake import OTHER_TOKEN, error_envelope

TYPED = f"y\n{PASSWORD}\n{PASSWORD}\n"
_ENV = {"COLUMNS": "200", "TERM": "dumb", "NO_COLOR": "1"}


@pytest.fixture
def terminal(monkeypatch):
    monkeypatch.setattr(cli, "_stdin_is_tty", lambda: True)


@pytest.fixture
def world(tmp_path, monkeypatch):
    for name in ("STATUS_INTERVAL_SECONDS", "STALE_TOKEN_WAIT_SECONDS", "VERSION_INTERVAL_SECONDS"):
        monkeypatch.setattr(setup_client, name, 0.0)
    monkeypatch.setattr(flow, "CONNECT_INTERVAL_SECONDS", 0.0)
    with running_world(tmp_path, monkeypatch) as value:
        monkeypatch.setenv("PATH", value.cloud.path)
        yield value


def run(world, *arguments, typed="", bundle=None):
    extra = ["--bundle", str(bundle or world.bundle)] if arguments[0] in ("deploy", "update") else []
    return CliRunner().invoke(cli.app, [*arguments, "-o", str(world.out), *extra], input=typed, env=_ENV)


def flat(result):
    return result.output.replace("\n", "")


# -- installing ------------------------------------------------------------------------


def test_deploy_explains_asks_and_installs(world, terminal):
    result = run(world, "deploy", typed=TYPED)
    assert result.exit_code == 0, result.output
    for text in (
        "Bunri Pocket を、あなたの Cloudflare アカウントに設置します。", "上限はありません", "Worker「bunri-pocket」",
        "Node.js 22.0.0 以上", "約 58 MB", "約 240 MB", "npm の registry", "developers.cloudflare.com/r2/pricing",
        "developers.cloudflare.com/workers/platform/pricing", "bunri pocket deploy-status", "設置を始めますか",
        "https://dash.example.invalid/device", "ABCD-EFGH", "制限時間は 5 分", world.pocket.url,
        str(world.pocket_dir / "config.json"), "平文で保存", "ログイン情報を消しました", "bunri pocket sync",
        "更新できなくなります",
    ):
        assert text in flat(result), text
    assert "**" not in result.output
    assert PASSWORD not in result.output and world.deployment.auth["token"] not in result.output
    assert world.state()["stage"] == "connected"


def test_the_next_step_can_be_pasted_as_it_is(world, terminal):
    world.out = world.root / "my out"
    result = run(world, "deploy", typed=TYPED)
    assert result.exit_code == 0, result.output
    assert f"次の操作: `bunri pocket sync --all -o '{world.out}'` で" in flat(result)


KEPT = "作業用のファイルを消せませんでした"


def keep_working_files(world, patch):
    real = shutil.rmtree

    def rmtree(path, *args, **options):
        if Path(path) == world.work_dir:
            raise PermissionError
        real(path, *args, **options)

    patch.setattr(shutil, "rmtree", rmtree)


def test_working_files_that_stay_are_reported_and_stop_the_next_run(world, terminal, monkeypatch):
    newer = world.new_bundle("0.6.0")
    with monkeypatch.context() as patch:
        keep_working_files(world, patch)
        result = run(world, "deploy", typed=TYPED)
        # Installed and recorded, but not reported as a success.
        assert result.exit_code == 1 and "Bunri Pocket を設置しました" not in result.output
        error = flat(result).split("error: ")[1]
        assert error.startswith("Bunri Pocket の設置は終わりましたが、片付けが終わっていません。")
        assert KEPT in error and str(world.work_dir) in error and "bunri pocket deploy-status" in error
        assert world.state()["stage"] == "connected" and world.config() is not None and not world.login_dir.exists()

        world.cloud.forget_calls()
        for arguments in (("update", "--yes"), ("deploy",), ("deploy-status",)):
            result = run(world, *arguments, bundle=newer)
            assert result.exit_code == 1 and KEPT in result.output and str(world.work_dir) in flat(result)
        assert world.cloud.commands == [] and world.work_dir.is_dir()
    result = run(world, "deploy-status")
    assert result.exit_code == 0 and "設置: 済み" in result.output and world.pocket.url in flat(result)
    world.assert_logged_out()


def test_working_files_that_stay_after_an_update_are_reported_too(world, terminal, monkeypatch):
    assert run(world, "deploy", typed=TYPED).exit_code == 0
    with monkeypatch.context() as patch:
        keep_working_files(world, patch)
        result = run(world, "update", "--yes", bundle=world.new_bundle("0.6.0"))
        assert result.exit_code == 1 and "に更新しました" not in result.output
        error = flat(result).split("error: ")[1]
        assert error.startswith("Bunri Pocket の更新は終わりましたが、片付けが終わっていません。")
        assert KEPT in error and str(world.work_dir) in error
        assert world.state()["app_version"] == "0.6.0" and world.state()["pending_update"] is None
        assert world.cloud.commands[-1] == "logout" and not world.login_dir.exists()
    result = run(world, "deploy-status")
    assert result.exit_code == 0 and "稼働中の版: 0.6.0" in result.output
    world.assert_logged_out()


def test_deploy_again_says_so_and_does_nothing(world, terminal):
    run(world, "deploy", typed=TYPED)
    world.cloud.forget_calls()
    result = run(world, "deploy")
    assert result.exit_code == 0 and "設置済みです" in result.output
    assert world.cloud.commands == [] and world.cloud.npm_calls == []


def test_yes_skips_only_the_first_question(world, terminal):
    result = run(world, "deploy", "--yes", typed=f"{PASSWORD}\n{PASSWORD}\n")
    assert result.exit_code == 0 and "設置を始めますか" not in result.output
    assert "上限はありません" in result.output


@pytest.mark.parametrize(
    ("typed", "text"),
    [
        ("\n", "設置を取り消しました"),
        ("y\nshort\nshort\n", "12 文字"),
        (f"y\n{PASSWORD}\n{PASSWORD}!\n", "一致しません"),
    ],
)
def test_nothing_is_fetched_before_consent_and_a_usable_password(world, terminal, typed, text):
    result = run(world, "deploy", typed=typed)
    assert result.exit_code == 1 and text in result.output
    assert world.cloud.npm_calls == [] and world.cloud.commands == []


def test_deploy_needs_a_terminal(world):
    result = run(world, "deploy", "--yes", typed=TYPED)
    assert result.exit_code == 1 and messages.TTY_REQUIRED in result.output
    assert not world.out.exists()


@pytest.mark.parametrize(
    "arguments",
    [
        ("deploy", "--name", "Upper"), ("deploy", "--name", "ab"), ("deploy", "--name", "-abc"), ("deploy", "--name", "a" * 64),
        ("deploy", "--account-id", "short"), ("deploy", "--unknown"), ("update", "--name", "abc"), ("deploy-status", "--yes"),
    ],
)
def test_wrong_arguments_exit_with_2(world, terminal, arguments):
    assert run(world, *arguments).exit_code == 2
    assert not world.out.exists()


@pytest.mark.parametrize("command", ["deploy", "update"])
@pytest.mark.parametrize("kind", ["missing", "a file"])
def test_a_bundle_that_is_not_a_directory_is_a_wrong_argument(world, terminal, command, kind):
    named = world.root / "named"
    if kind == "a file":
        named.write_text("")
    result = run(world, command, bundle=named)
    assert result.exit_code == 2 and "Invalid value for '--bundle'" in result.output
    reason = "指定されたディレクトリがありません" if kind == "missing" else "指定されたものは、ディレクトリではありません"
    assert reason in flat(result)
    assert not world.out.exists()


def test_the_help_marks_the_commands_as_experimental_and_hides_bundle():
    listing = CliRunner().invoke(cli.app, ["--help"], env=_ENV).output
    assert listing.count("(試験的)") == 3
    for command in ("deploy", "update"):
        output = CliRunner().invoke(cli.app, [command, "--help"], env=_ENV).output
        assert "--bundle" not in output and "--yes" in output


@pytest.mark.parametrize("on_a_terminal", [True, False])
@pytest.mark.parametrize("command", ["deploy", "update"])
def test_without_a_bundle_the_commands_say_so(world, monkeypatch, command, on_a_terminal):
    monkeypatch.setattr(cli, "_stdin_is_tty", lambda: on_a_terminal)
    monkeypatch.setattr(bundle_module, "BUNDLE_DIR", world.root / "no-bundle")
    result = CliRunner().invoke(cli.app, [command, "-o", str(world.out)], env=_ENV)
    assert result.exit_code == 1 and "この Bunri には Bunri Pocket の一式が入っていません" in result.output
    assert "端末" not in result.output
    assert not world.out.exists()


NO_BUNDLE = "この Bunri には Bunri Pocket の一式が入っていません"
LEFT = "ログイン情報が残っていました"


@pytest.mark.parametrize("on_a_terminal", [True, False])
@pytest.mark.parametrize("command", ["deploy", "update"])
def test_without_a_bundle_a_leftover_login_is_removed_first(world, monkeypatch, command, on_a_terminal):
    monkeypatch.setattr(cli, "_stdin_is_tty", lambda: True)
    assert run(world, "deploy", typed=TYPED).exit_code == 0
    world.cloud.forget_calls()
    credential = world.login_dir / "config" / ".wrangler" / "config" / "default.toml"
    credential.parent.mkdir(parents=True)
    credential.write_text("oauth_token = 'left behind'\n")
    monkeypatch.setattr(cli, "_stdin_is_tty", lambda: on_a_terminal)
    monkeypatch.setattr(bundle_module, "BUNDLE_DIR", world.root / "no-bundle")

    def invoke():
        return CliRunner().invoke(cli.app, [command, "-o", str(world.out)], env=_ENV)

    # Only under the lock that other work on this output directory holds.
    with SyncLock(world.out):
        result = invoke()
    assert result.exit_code == 1 and messages.BUSY in result.output and NO_BUNDLE not in result.output
    assert credential.is_file() and world.cloud.commands == []

    result = invoke()
    assert result.exit_code == 1 and result.output.index(LEFT) < result.output.index(NO_BUNDLE)
    assert world.cloud.commands == ["logout"]
    world.assert_logged_out()

    # With nothing left, no lock is taken and the answer is the same as ever.
    with SyncLock(world.out):
        result = invoke()
    assert result.exit_code == 1 and NO_BUNDLE in result.output and messages.BUSY not in result.output
    assert LEFT not in result.output and world.cloud.commands == ["logout"]


@pytest.mark.parametrize("command", ["deploy", "update"])
def test_without_a_bundle_a_half_saved_connection_is_removed_first(installed, monkeypatch, command):
    half_saved = installed.pocket_dir / ".config.tmp-killed.json"
    half_saved.write_text('{"token": "left behind"}')
    monkeypatch.setattr(bundle_module, "BUNDLE_DIR", installed.root / "no-bundle")
    result = CliRunner().invoke(cli.app, [command, "-o", str(installed.out)], env=_ENV)
    assert result.exit_code == 1 and NO_BUNDLE in result.output
    assert not half_saved.exists() and installed.cloud.commands == []


def leave_a_login(world):
    credential = world.login_dir / "config" / ".wrangler" / "config" / "default.toml"
    credential.parent.mkdir(parents=True)
    credential.write_text("oauth_token = 'left behind'\n")


# A value that is refused as a wrong argument, and what is said about it.
WRONG_VALUES = {
    "name": (("deploy", "--name", "Upper"), "Invalid value for '--name'"),
    "account": (("deploy", "--account-id", "short"), "Invalid value for '--account-id'"),
    "bundle that is gone, deploy": (("deploy",), "指定されたディレクトリがありません"),
    "bundle that is gone, update": (("update", "--yes"), "指定されたディレクトリがありません"),
}


@pytest.mark.parametrize("case", WRONG_VALUES)
def test_a_leftover_login_is_removed_before_a_wrong_value_is_refused(installed, case):
    arguments, said = WRONG_VALUES[case]
    leave_a_login(installed)
    before = installed.state()
    result = run(installed, *arguments, bundle=installed.root / "gone" if "bundle" in case else None)
    assert result.exit_code == 2, result.output
    assert flat(result).index(LEFT) < flat(result).index(said)
    assert installed.cloud.commands == ["logout"]
    installed.assert_logged_out()
    # Nothing but the login is gone.
    assert installed.state() == before and installed.config() is not None


@pytest.mark.parametrize("command", ["deploy", "update", "deploy-status"])
def test_a_half_saved_connection_that_stays_exits_with_1_once_the_login_is_gone(installed, monkeypatch, command):
    leave_a_login(installed)
    half_saved = installed.pocket_dir / ".config.tmp-killed.json"
    half_saved.write_text('{"token": "left behind"}')
    unlink = os.unlink

    def locked(path, *args, **options):
        if os.fspath(path) == str(half_saved):
            raise PermissionError
        return unlink(path, *args, **options)

    monkeypatch.setattr(os, "unlink", locked)
    for expected in (["logout"], []):
        installed.cloud.forget_calls()
        result = run(installed, command, "--yes") if command == "update" else run(installed, command)
        assert result.exit_code == 1, result.output
        error = flat(result).split("error: ")[1]
        assert error.startswith("接続設定の書きかけのファイル(upload token を含みます)を消せませんでした。")
        assert str(installed.pocket_dir) in error and "left behind" not in result.output
        # The login went the first time, although that file stays.
        assert installed.cloud.commands == expected and (LEFT in result.output) == bool(expected)
        installed.assert_logged_out()
    assert half_saved.exists()


# -- B-9, B-17 and B-18 as a user sees them ------------------------------------------------


def stranded(world):
    def after(request, reply):
        return (500, {}, b"") if request.path.endswith("/setup/complete") and reply[0] == 200 else reply

    world.deployment.after = after
    assert run(world, "deploy", typed=TYPED).exit_code == 1
    world.deployment.after = None
    world.cloud.forget_calls()


def test_recovery_asks_for_the_password_only(world, terminal):
    stranded(world)
    result = run(world, "deploy", typed=f"{PASSWORD}\n")
    assert result.exit_code == 0, result.output
    assert world.cloud.commands == [] and world.config()["token"] == world.deployment.auth["token"]


def test_a_wrong_password_offers_the_reset_and_no_is_the_default(world, terminal):
    stranded(world)
    result = run(world, "deploy", "--yes", typed="wrong password 123\n\n")
    assert result.exit_code == 1 and "認証設定だけを消して" in result.output and "閲覧パスワードが違います" in result.output
    assert world.cloud.commands == []

    result = run(world, "deploy", typed=f"wrong password 123\ny\n{PASSWORD}\n{PASSWORD}\n")
    assert result.exit_code == 0, result.output
    assert world.cloud.state["deleted_objects"] == ["bunri-pocket/_system/auth.json"]


def test_no_reset_after_connecting_and_disconnecting(world, terminal):
    stranded(world)
    connected = CliRunner().invoke(
        cli.app, ["connect", world.pocket.url, "-o", str(world.out)], input=world.deployment.auth["token"] + "\n", env=_ENV
    )
    assert connected.exit_code == 0, connected.output
    assert delete_config(world.out)
    result = run(world, "deploy", typed="wrong password 123\ny\n")
    assert result.exit_code == 1 and "認証設定だけを消して" not in result.output
    assert world.cloud.commands == [] and world.cloud.state["deleted_objects"] == []


def test_accounts_are_listed_and_one_can_be_chosen(world, terminal):
    world.cloud.set(accounts=[{"id": ACCOUNT, "name": "First"}, {"id": OTHER_ACCOUNT, "name": "Second"}])
    result = run(world, "deploy", typed=TYPED)
    assert result.exit_code == 1
    assert all(text in result.output for text in ("--account-id", "First", ACCOUNT, "Second", OTHER_ACCOUNT))
    assert world.cloud.commands == ["login", "whoami", "logout"]
    assert run(world, "deploy", "--account-id", "0" * 32, typed=TYPED).exit_code == 1
    assert run(world, "deploy", "--account-id", OTHER_ACCOUNT, typed=TYPED).exit_code == 0
    assert list(world.cloud.state["buckets"]) == [OTHER_ACCOUNT]


@pytest.mark.parametrize(
    ("change", "text"),
    [
        ({"node_version": "v18.0.0"}, "Node.js 22.0.0 以上が必要です"),
        ({"npm": {"mode": "fail", "version": "4.127.1"}}, "wrangler を取得できませんでした"),
        ({"npm": {"mode": "ok", "version": "4.127.0"}}, "wrangler の版が、想定と違います"),
    ],
)
def test_tool_problems_are_explained_before_logging_in(world, terminal, change, text):
    world.cloud.set(**change)
    result = run(world, "deploy", typed=TYPED)
    assert result.exit_code == 1 and text in result.output
    assert world.cloud.commands == []


def test_a_missing_node_is_explained(world, terminal, monkeypatch):
    monkeypatch.setenv("PATH", str(world.root / "empty"))
    result = run(world, "deploy", typed=TYPED)
    assert result.exit_code == 1 and "見つかりません" in result.output and "nodejs.org" in result.output


def test_an_unforeseen_error_does_not_show_its_text(world, terminal, monkeypatch):
    def install(*_args, **_options):
        raise OSError("a host name")

    monkeypatch.setattr(flow, "install", install)
    result = run(world, "deploy")
    assert result.exit_code == 1 and "OSError" in result.output and "a host name" not in result.output


# -- updating, B-14 and B-15 ------------------------------------------------------------------


@pytest.fixture
def installed(world, terminal):
    assert run(world, "deploy", typed=TYPED).exit_code == 0
    world.cloud.forget_calls()
    return world


def test_update_reports_what_happened(installed):
    newer = installed.new_bundle("0.6.0")
    result = run(installed, "update", typed="y\n", bundle=newer)
    assert result.exit_code == 0 and "0.6.0 に更新しました" in result.output
    installed.cloud.forget_calls()
    result = run(installed, "update", bundle=newer)
    assert result.exit_code == 0 and "最新です" in result.output and installed.cloud.commands == []


def test_a_switch_that_is_not_seen_exits_with_1_and_is_checked_again(installed, monkeypatch):
    newer = installed.new_bundle("0.6.0")
    monkeypatch.setattr(setup_client, "VERSION_LIMIT_SECONDS", 0.2)
    real = installed.deployment._answer

    def stale(request, custom_domain):
        status, headers, body = real(request, custom_domain)
        return status, headers, body.replace(b'"0.6.0"', b'"0.5.1"')

    installed.deployment._answer = stale
    result = run(installed, "update", "--yes", bundle=newer)
    assert result.exit_code == 1 and "切り替わりを確かめられませんでした" in result.output
    installed.deployment._answer = real
    installed.cloud.forget_calls()
    result = run(installed, "update", "--yes", bundle=newer)
    assert result.exit_code == 0 and installed.cloud.commands == []


def test_update_without_a_terminal(installed, monkeypatch):
    monkeypatch.setattr(cli, "_stdin_is_tty", lambda: False)
    newer = installed.new_bundle("0.6.0")
    result = run(installed, "update", bundle=newer)
    assert result.exit_code == 1 and "--yes" in result.output
    result = run(installed, "update", "--yes", bundle=newer)
    assert result.exit_code == 0 and "ABCD-EFGH" in result.output

    with installed.cloud.edit() as cloud:
        cloud["workers"][ACCOUNT]["bunri-pocket"]["versions"].append(
            {"id": "theirs", "source": "dash", "trigger": "upload", "created_on": "2026-02-01T00:00:00Z"}
        )
    result = run(installed, "update", "--yes", bundle=installed.new_bundle("0.7.0"))
    assert result.exit_code == 1 and "Bunri の外で変更されています" in result.output
    assert installed.cloud.worker()["app_version"] == "0.6.0"


def test_update_of_a_foreign_connection_is_refused(installed):
    save_config(installed.out, PocketConfig("https://other.example.invalid", OTHER_TOKEN))
    result = run(installed, "update", typed="\n")
    assert result.exit_code == 1 and "独自ドメインですか" in result.output
    assert "Bunri が設置した Bunri Pocket ではありません" in result.output and "最新です" not in result.output


# -- deploy-status ---------------------------------------------------------------------------------


def test_status_before_an_installation_creates_nothing(world):
    result = run(world, "deploy-status")
    assert result.exit_code == 0 and "設置: なし" in result.output
    assert not world.out.exists()


def ship(world, monkeypatch, version):
    """Make that version the one this Bunri ships."""
    directory = world.new_bundle(version)
    record = world.root / "bundle-source.json"
    bundle = bundle_module.verify_bundle(
        directory, wrangler_version="4.127.1", node_minimum="22.0.0", manifest_sha256=None
    )
    record.write_bytes(bundle_module.source_record(bundle))
    monkeypatch.setattr(bundle_module, "BUNDLE_DIR", directory)
    monkeypatch.setattr(bundle_module, "BUNDLE_SOURCE", record)


def test_status_of_a_finished_installation(installed, monkeypatch):
    ship(installed, monkeypatch, "0.6.0")
    result = run(installed, "deploy-status")
    assert result.exit_code == 0, result.output
    for text in ("設置: 済み", "名前: bunri-pocket", f"URL: {installed.pocket.url}", "この Bunri が持つ版: 0.6.0", "稼働中の版: 0.5.1", "更新: あります"):
        assert text in result.output
    assert installed.cloud.commands == []
    # With a bundle shipped, the commands need no option.
    updated = CliRunner().invoke(cli.app, ["update", "--yes", "-o", str(installed.out)], env=_ENV)
    assert updated.exit_code == 0, updated.output
    assert "更新: ありません" in run(installed, "deploy-status").output


def test_status_of_an_unfinished_installation_and_a_foreign_connection(world, terminal):
    world.cloud.fail_next("deploy", 1)
    assert run(world, "deploy", typed=TYPED).exit_code == 1
    result = run(world, "deploy-status")
    assert result.exit_code == 0 and "設置: 途中" in result.output and "URL: 未定" in result.output

    save_config(world.out, PocketConfig("https://other.example.invalid", OTHER_TOKEN))
    result = run(world, "deploy-status")
    assert "接続先が、設置したときの URL と違います" in result.output and "稼働中の版" not in result.output


# -- advice that can be followed as it is ----------------------------------------------------------------


@pytest.fixture
def elsewhere(world, terminal):
    """An output directory that is not the default and has to be quoted."""
    world.out = world.root / "my out"
    return world


def advised(world, command):
    return f"`bunri pocket {command} -o '{world.out}'`"


def test_the_advice_while_installing_names_the_output_directory(elsewhere):
    result = run(elsewhere, "update")
    assert result.exit_code == 1 and f"設置するには {advised(elsewhere, 'deploy')} を実行してください" in flat(result)
    assert not elsewhere.out.exists()
    elsewhere.pocket_dir.mkdir(parents=True)
    assert f"設置するには {advised(elsewhere, 'deploy')} を実行してください" in flat(run(elsewhere, "update"))

    elsewhere.cloud.fail_next("deploy", 1)
    result = run(elsewhere, "deploy", typed=TYPED)
    assert result.exit_code == 1
    assert f"強制終了した後: {advised(elsewhere, 'deploy-status')} を実行すると" in flat(result)
    assert f"設置: 途中({advised(elsewhere, 'deploy')} で続きから進みます)" in flat(run(elsewhere, "deploy-status"))
    assert f"先に {advised(elsewhere, 'deploy')} を実行してください" in flat(run(elsewhere, "update"))


def test_the_advice_about_updates_names_the_output_directory(elsewhere, monkeypatch):
    assert run(elsewhere, "deploy", typed=TYPED).exit_code == 0
    ship(elsewhere, monkeypatch, "0.6.0")
    available = f"更新: あります({advised(elsewhere, 'update')} で更新できます)"
    assert available in flat(run(elsewhere, "deploy-status"))

    # Deployed, but the new version is never seen answering.
    monkeypatch.setattr(setup_client, "VERSION_LIMIT_SECONDS", 0.2)
    real = elsewhere.deployment._answer

    def stale(request, custom_domain):
        status, headers, body = real(request, custom_domain)
        return status, headers, body.replace(b'"0.6.0"', b'"0.5.1"')

    elsewhere.deployment._answer = stale
    result = run(elsewhere, "update", "--yes", bundle=elsewhere.new_bundle("0.6.0"))
    assert result.exit_code == 1
    assert f"強制終了した後: {advised(elsewhere, 'deploy-status')} を実行すると" in flat(result)
    assert f"{advised(elsewhere, 'connect <Pocket URL>')} で接続先をその URL に変えてから" in flat(result)
    unfinished = f"更新: 途中({advised(elsewhere, 'update')} で確かめ直せます)"
    assert unfinished in flat(run(elsewhere, "deploy-status"))


def test_the_advice_after_an_unfinished_clean_up_names_the_output_directory(elsewhere, monkeypatch):
    keep_working_files(elsewhere, monkeypatch)
    result = run(elsewhere, "deploy", typed=TYPED)
    assert result.exit_code == 1
    assert f"削除した後に {advised(elsewhere, 'deploy-status')} を実行すると" in flat(result)


# -- connecting ---------------------------------------------------------------------------------------


def test_connect_creates_the_output_directory_as_before(world, terminal):
    world.install(ScriptedUI([True]))
    other = world.root / "new" / "out"
    result = CliRunner().invoke(
        cli.app, ["connect", world.pocket.url, "-o", str(other)], input=world.deployment.auth["token"] + "\n", env=_ENV
    )
    assert result.exit_code == 0, result.output
    assert f"接続情報を削除するには {other / '.pocket' / 'config.json'} を削除してください。" in flat(result)
    assert sorted(path.name for path in (other / ".pocket").iterdir()) == ["config.json", "sync.lock"]


def test_connect_with_a_wrong_token_saves_nothing(world, terminal):
    world.install(ScriptedUI([True]))
    before = world.config()
    world.deployment.script("GET", "upload/capabilities", (401, {}, error_envelope("UNAUTHENTICATED")))
    result = CliRunner().invoke(cli.app, ["connect", world.pocket.url, "-o", str(world.out)], input=OTHER_TOKEN + "\n", env=_ENV)
    assert result.exit_code == 1 and world.config() == before
