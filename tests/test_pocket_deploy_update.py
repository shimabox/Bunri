"""Updating a Bunri Pocket that Bunri installed, calling the flow directly."""

from __future__ import annotations

import json
import shutil

import pytest

from bunri.pocket.config import PocketConfig, delete_config, save_config
from bunri.pocket.deploy import flow, setup_client
from bunri.pocket.deploy.flow import UpdateResult
from bunri.pocket.deploy.messages import DeployError
from bunri.pocket.http import PocketHTTPClient
from pocket_deploy_fakes import ACCOUNT, OTHER_ACCOUNT, Clock, PocketDeployment, ScriptedUI, running_world, while_saving
from pocket_fake import capabilities, error_envelope, running_fake_pocket


@pytest.fixture
def world(tmp_path, monkeypatch):
    with running_world(tmp_path, monkeypatch) as value:
        monkeypatch.setenv("PATH", value.cloud.path)
        value.install()
        value.cloud.forget_calls()
        value.pocket.requests.clear()
        yield value


@pytest.fixture
def custom_domain(world):
    """A second address of the same Pocket, saved as the connection."""
    with running_fake_pocket() as pocket:
        pocket.deployment, pocket.custom_domain = world.deployment, True
        save_config(world.out, PocketConfig(pocket.url, world.config()["token"]))
        yield pocket


def with_version(world, version):
    value = capabilities()
    value["app"] = {"version": version}
    return (200, {}, json.dumps(value).encode())


def script_versions(world, *versions):
    world.deployment.script("GET", "upload/capabilities", *[with_version(world, version) for version in versions])


def deploys(world):
    return world.cloud.commands.count("deploy")


# -- the ordinary case, B-10 and B-13 ------------------------------------------------


def test_an_update_deploys_and_touches_nothing_else(world):
    secrets, config = world.cloud.worker()["secrets"], world.config()
    ui = ScriptedUI([True])
    assert world.update(ui) == UpdateResult(False, "0.6.0")
    assert world.cloud.commands == [
        "login", "whoami", "r2 bucket info", "deployments list", "deployments list", "deploy", "logout",
    ]
    assert "0.5.1 から 0.6.0" in ui.text
    assert world.cloud.calls[-2]["args"][-1] == "--no-experimental-provision"
    assert world.cloud.state["deploy_configs"][-1]["workers_dev"] is True
    assert world.cloud.worker()["secrets"] == secrets and world.config() == config
    state = world.state()
    assert state["app_version"] == "0.6.0" and state["pending_update"] is None and state["url"] == world.pocket.url
    assert state["last_version_id"] == world.cloud.worker()["versions"][-1]["id"]
    assert not any("authorize" in request.path or "complete" in request.path for request in world.pocket.requests)
    world.assert_logged_out()


def test_a_stopped_workers_dev_address_stays_stopped(world, custom_domain):
    with world.cloud.edit() as cloud:
        cloud["workers"][ACCOUNT]["bunri-pocket"]["workers_dev"] = False
    ui = ScriptedUI([True, True])
    world.update(ui)
    assert world.cloud.state["deploy_configs"][-1]["workers_dev"] is False
    assert world.state()["url"] == world.pocket.url and world.state()["app_version"] == "0.6.0"
    assert world.state()["confirmed_url"] == custom_domain.url


@pytest.mark.parametrize(
    "reply",
    [
        (503, {}, error_envelope("SERVICE_UNAVAILABLE")),
        (500, {}, b"error code: 1042"),
        (404, {}, b""),
        (200, {}, b"<html>"),
    ],
    ids=["503 with a code", "500", "bare 404", "another page"],
)
def test_nothing_is_deployed_while_the_exposure_is_unclear(world, reply):
    world.deployment.script("GET", "setup/status", *[reply] * 5)
    with pytest.raises(DeployError) as stopped:
        world.update()
    assert stopped.value.kind == "exposure" and deploys(world) == 0
    assert world.state()["pending_update"] is None
    world.assert_logged_out()


def test_an_exposure_that_never_settles_is_unclear(world):
    stopped_page = (404, {}, b"error code: 1042")
    world.deployment.script("GET", "setup/status", *[None, stopped_page] * 60)
    with pytest.raises(DeployError) as stopped:
        world.update()
    assert stopped.value.kind == "exposure" and deploys(world) == 0


STOPPED_PAGE = (404, {}, b"error code: 1042")


@pytest.mark.parametrize(
    "reply",
    [STOPPED_PAGE, (404, {}, b""), (503, {}, error_envelope("SERVICE_UNAVAILABLE"))],
    ids=["closed", "bare 404", "503"],
)
def test_an_address_closed_during_the_last_look_is_not_opened_again(world, reply):
    # Three readings settle it; the fourth is the one right before the deploy.
    world.deployment.script("GET", "setup/status", None, None, None, reply)
    world.sleeps.clear()
    with pytest.raises(DeployError, match="もう一度実行すると") as stopped:
        world.update()
    assert stopped.value.kind == "exposure" and deploys(world) == 0
    assert world.state()["pending_update"] is None
    assert len(world.pocket.recorded("GET", "/api/v1/setup/status")) == 4 and world.sleeps == [1.5, 1.5]
    world.assert_logged_out()


@pytest.mark.parametrize("taken", [4.9, 5.0], ids=["in time", "too late"])
def test_the_last_look_waits_five_seconds_at_most(world, monkeypatch, taken):
    clock, timeouts, real = Clock(), [], setup_client.SetupClient.status

    def status(self, timeout):
        timeouts.append(timeout)
        response = real(self, timeout)
        if len(timeouts) == 4:
            clock.now += taken
        return response

    monkeypatch.setattr(setup_client, "_clock", clock)
    monkeypatch.setattr(setup_client.SetupClient, "status", status)
    if taken < 5.0:
        world.update()
        assert world.state()["app_version"] == "0.6.0"
    else:
        with pytest.raises(DeployError, match="もう一度実行すると") as stopped:
            world.update()
        assert stopped.value.kind == "exposure" and deploys(world) == 0
        assert world.state()["pending_update"] is None and world.state()["app_version"] == "0.5.1"
        world.assert_logged_out()
    # Three readings settle it; the fourth is the one right before the deploy.
    assert timeouts == [30, 30, 30, 5.0]


def test_an_address_opened_during_the_last_look_is_not_closed_again(world):
    world.deployment.script("GET", "setup/status", *[STOPPED_PAGE] * 3)
    with pytest.raises(DeployError) as stopped:
        world.update()
    assert stopped.value.kind == "exposure" and deploys(world) == 0


def test_an_update_that_cannot_clean_up_is_not_a_success(world, monkeypatch):
    real = shutil.rmtree

    def rmtree(path, *args, **options):
        if str(path) == str(world.work_dir):
            raise PermissionError
        real(path, *args, **options)

    monkeypatch.setattr(shutil, "rmtree", rmtree)
    with pytest.raises(DeployError, match="更新は終わりましたが、片付けが終わっていません") as stopped:
        world.update()
    assert stopped.value.kind == "cleanup" and str(world.work_dir) in str(stopped.value)
    assert world.state()["app_version"] == "0.6.0" and world.state()["pending_update"] is None
    assert world.cloud.commands[-1] == "logout" and not world.login_dir.exists() and world.work_dir.is_dir()


def test_a_failed_deploy_is_retried_from_the_start(world):
    world.cloud.fail_next("deploy", 9999)
    with pytest.raises(DeployError):
        world.update()
    assert world.state()["pending_update"] == {"app_version": "0.6.0"} and world.state()["app_version"] == "0.5.1"
    world.assert_logged_out()
    assert world.update() == UpdateResult(False, "0.6.0")
    assert world.state()["pending_update"] is None


# -- B-14 ---------------------------------------------------------------------------


def test_older_answers_are_waited_out(world):
    # The first one is read before logging in.
    script_versions(world, "0.5.1", "0.5.1", "0.6.0", "0.5.1", "0.6.0", "0.6.0", "0.5.1")
    world.sleeps.clear()
    world.update()
    assert world.sleeps.count(1.0) == 8 and world.state()["pending_update"] is None


def test_a_switch_that_is_not_seen_is_checked_again(world):
    script_versions(world, *["0.5.1"] * 200)
    with pytest.raises(DeployError, match="切り替わりを確かめられませんでした") as stopped:
        world.update()
    assert stopped.value.kind == "not_switched" and deploys(world) == 1
    assert world.state()["app_version"] == "0.6.0" and world.state()["pending_update"] == {"app_version": "0.6.0"}
    world.deployment.scripted.clear()
    world.cloud.forget_calls()

    ui = ScriptedUI()
    assert world.update(ui) == UpdateResult(False, "0.6.0")
    assert world.cloud.commands == [] and world.state()["pending_update"] is None


def test_a_switch_seen_only_after_the_limit_does_not_count(world, monkeypatch):
    clock, seen, timeouts = Clock(), [], []

    def after(request, reply):
        if request.path.endswith("/upload/capabilities") and b'"0.6.0"' in reply[2]:
            seen.append(request)
            clock.now += {1: 110.0, 3: 11.0}.get(len(seen), 0.0)
        return reply

    class Client(PocketHTTPClient):
        def __init__(self, *args, **options):
            timeouts.append(options.get("metadata_timeout"))
            super().__init__(*args, **options)

    monkeypatch.setattr(setup_client, "_clock", clock)
    monkeypatch.setattr(flow, "PocketHTTPClient", Client)
    world.deployment.after = after
    with pytest.raises(DeployError) as stopped:
        world.update()
    assert stopped.value.kind == "not_switched" and len(seen) == 3
    # The first is for the version before the update.
    assert timeouts == [30, 30, 10.0, 10.0]
    assert world.state()["pending_update"] == {"app_version": "0.6.0"}

    world.cloud.forget_calls()
    assert world.update(ScriptedUI()) == UpdateResult(False, "0.6.0")
    assert world.cloud.commands == [] and world.state()["pending_update"] is None


def test_a_pocket_that_lost_its_setup_is_reported(world):
    real_answer = world.deployment._answer

    def answer(request, custom_domain):
        if world.cloud.worker()["app_version"] == "0.6.0":
            world.deployment.auth = None
        return real_answer(request, custom_domain)

    world.deployment._answer = answer
    with pytest.raises(DeployError) as stopped:
        world.update()
    assert stopped.value.kind == "unconfigured" and "secret bulk" not in world.cloud.commands


# -- B-15 ---------------------------------------------------------------------------


def test_the_same_version_needs_no_login(world):
    assert world.update(ScriptedUI(), version="0.5.1", bundle_dir=world.bundle) == UpdateResult(True, "0.5.1")
    assert world.cloud.commands == []


def test_a_newer_pocket_is_not_replaced(world):
    script_versions(world, "0.10.0")
    with pytest.raises(DeployError, match="Bunri を更新してください"):
        world.update(ScriptedUI())
    assert world.cloud.commands == []


def changed_outside(world):
    with world.cloud.edit() as cloud:
        cloud["workers"][ACCOUNT]["bunri-pocket"]["versions"].append(
            {"id": "theirs", "source": "dash", "trigger": "secret", "created_on": "2026-02-01T00:00:00Z"}
        )


def test_a_change_made_elsewhere_needs_consent(world):
    changed_outside(world)
    ui = ScriptedUI([False])
    with pytest.raises(DeployError):
        world.update(ui, assume_yes=True)
    assert "Bunri の外で変更されています。更新すると上書きされます" in ui.text
    assert "dash" in ui.text and "secret" in ui.text
    assert deploys(world) == 0 and len(ui.questions) == 1
    world.assert_logged_out()

    world.update(ScriptedUI([True]), assume_yes=True)
    assert world.state()["app_version"] == "0.6.0"


def test_a_change_made_while_checking_stops_and_is_asked_about_next_time(world):
    world.cloud.meanwhile("deployments list", skip=1)
    with pytest.raises(DeployError, match="もう一度実行すると") as stopped:
        world.update(assume_yes=True)
    assert stopped.value.kind == "changed_meanwhile" and deploys(world) == 0
    assert world.state()["pending_update"] is None and world.state()["app_version"] == "0.5.1"
    world.assert_logged_out()

    ui = ScriptedUI([True])
    world.update(ui, assume_yes=True)
    assert "上書きして更新しますか" in ui.questions[0] and world.state()["app_version"] == "0.6.0"


@pytest.mark.parametrize("before", [None, {"app_version": "0.5.9"}], ids=["no mark", "an earlier mark"])
def test_a_change_made_while_the_mark_is_saved_stops(world, monkeypatch, before):
    world.edit_state(pending_update=before)
    while_saving(
        monkeypatch, lambda state: state.pending_update == {"app_version": "0.6.0"}, lambda: changed_outside(world)
    )
    with pytest.raises(DeployError) as stopped:
        world.update()
    assert stopped.value.kind == "changed_meanwhile" and deploys(world) == 0
    assert world.state()["pending_update"] == before


def test_a_worker_removed_while_checking_is_not_made_again(world, monkeypatch):
    real = flow.settled_exposure

    def removed(client, *, sleep):
        exposure = real(client, sleep=sleep)
        world.cloud.set(workers={})
        return exposure

    monkeypatch.setattr(flow, "settled_exposure", removed)
    with pytest.raises(DeployError) as stopped:
        world.update()
    assert stopped.value.kind == "changed_meanwhile" and deploys(world) == 0


def test_a_bucket_removed_while_checking_is_not_made_again(world, monkeypatch):
    real = flow.settled_exposure

    def removed(client, *, sleep):
        exposure = real(client, sleep=sleep)
        world.cloud.set(buckets={})
        return exposure

    monkeypatch.setattr(flow, "settled_exposure", removed)
    with pytest.raises(DeployError, match="deploy") as stopped:
        world.update()
    # wrangler is asked to deploy, and fails instead of making a new bucket.
    assert stopped.value.kind == "wrangler" and deploys(world) == 1
    assert world.cloud.state["buckets"] == {ACCOUNT: []} and "r2 bucket create" not in world.cloud.commands
    assert world.cloud.worker()["app_version"] == "0.5.1" and world.state()["app_version"] == "0.5.1"
    world.assert_logged_out()


def test_a_change_made_elsewhere_stops_without_a_terminal(world):
    changed_outside(world)
    with pytest.raises(DeployError) as stopped:
        world.update(ScriptedUI(interactive=False), assume_yes=True)
    assert stopped.value.kind == "tty" and deploys(world) == 0


def test_an_interrupted_update_is_mentioned_as_a_possible_reason(world):
    changed_outside(world)
    world.edit_state(pending_update={"app_version": "0.6.0"})
    ui = ScriptedUI([True])
    world.update(ui, assume_yes=True)
    assert "前回の更新が途中で終わったための違いかもしれません" in ui.text


def test_without_a_terminal_yes_is_enough_when_nothing_changed(world):
    with pytest.raises(DeployError, match="--yes"):
        world.update(ScriptedUI(interactive=False))
    assert world.cloud.commands == []
    ui = ScriptedUI(interactive=False)
    world.update(ui, assume_yes=True)
    assert ui.logins and world.state()["app_version"] == "0.6.0"


@pytest.mark.parametrize("version", ["0.5.1", "0.6.0"])
@pytest.mark.parametrize("interactive", [True, False])
def test_a_connection_to_another_pocket_is_never_updated(world, version, interactive):
    with running_fake_pocket() as other:
        other.deployment = PocketDeployment(world.cloud)
        save_config(world.out, PocketConfig(other.url, world.config()["token"]))
        ui = ScriptedUI([False], interactive=interactive)
        with pytest.raises(DeployError) as stopped:
            world.update(ui, version=version, bundle_dir=world.bundle if version == "0.5.1" else world.new_bundle(version), assume_yes=True)
        assert stopped.value.kind == ("other_connection" if interactive else "tty")
        assert other.requests == []
    assert world.cloud.commands == [] and world.state()["confirmed_url"] is None


def test_a_custom_domain_is_confirmed_once(world, custom_domain):
    ui = ScriptedUI([True, True])
    world.update(ui)
    assert custom_domain.url in ui.questions[0] and "独自ドメインですか" in ui.questions[0]
    assert world.state()["confirmed_url"] == custom_domain.url
    ui = ScriptedUI([True])
    world.update(ui, version="0.7.0")
    assert len(ui.questions) == 1 and world.state()["app_version"] == "0.7.0"
    # Installing again accepts it, too.
    assert world.install(ScriptedUI()).already


# -- B-17 and what has to be there first ----------------------------------------------


def test_the_recorded_account_is_used(world):
    world.cloud.set(accounts=[{"id": OTHER_ACCOUNT, "name": "Second"}, {"id": ACCOUNT, "name": "First"}])
    world.update()
    used = {call["env"].get("CLOUDFLARE_ACCOUNT_ID") for call in world.cloud.calls if call["command"] not in ("login", "whoami")}
    assert used == {ACCOUNT}


def test_another_account_stops_the_update(world):
    world.cloud.set(accounts=[{"id": OTHER_ACCOUNT, "name": "Second"}])
    with pytest.raises(DeployError) as stopped:
        world.update()
    assert stopped.value.kind == "account" and world.cloud.commands == ["login", "whoami", "logout"]


@pytest.mark.parametrize("missing", ["buckets", "workers"])
def test_a_missing_resource_stops_the_update(world, missing):
    script_versions(world, "0.5.1")
    with world.cloud.edit() as cloud:
        cloud[missing] = {}
    with pytest.raises(DeployError) as stopped:
        world.update()
    assert stopped.value.kind == "missing" and deploys(world) == 0


def test_an_update_needs_a_finished_installation(world, tmp_path):
    delete_config(world.out)
    with pytest.raises(DeployError, match="bunri pocket deploy"):
        world.update(ScriptedUI())
    (world.pocket_dir / "deploy-state.json").unlink()
    with pytest.raises(DeployError, match="記録がありません"):
        world.update(ScriptedUI())
    world.out = tmp_path / "nothing-here"
    with pytest.raises(DeployError, match="記録がありません"):
        world.update(ScriptedUI())
    assert not world.out.exists() and world.cloud.commands == []


def test_an_unreadable_version_stops_the_update(world):
    world.deployment.script("GET", "upload/capabilities", (401, {}, error_envelope("UNAUTHENTICATED")))
    with pytest.raises(DeployError, match="バージョンを読み取れませんでした"):
        world.update(ScriptedUI())
    assert world.cloud.commands == []
