"""Installing a Bunri Pocket through the web endpoints.

`Page` stands for the page. Where it matters what the installation really
does, the worker is a real process against the stand-ins for Cloudflare;
elsewhere the test decides what the worker says. The refusals every endpoint
shares are in test_web_api.py.
"""

from __future__ import annotations

import json
import shutil
import threading
import time

import pytest

import bunri.web.jobs as jobs_module
import bunri.web.pocket_deploy as pocket_deploy
from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config
from bunri.pocket.deploy.state import DeployState, write_state
from bunri.pocket.deploy.wrangler import child_is_running
from bunri.pocket.lock import SyncLock, SyncLockBusy
from bunri.pocket.password import b64url, decode_b64url, derive_key
from bunri.web.app import create_app
from pocket_deploy_fakes import ACCOUNT, PASSWORD, running_world, wait_until
from pocket_deploy_worker_launcher import ScriptedLauncher, launcher
from pocket_fake import OTHER_TOKEN, TOKEN
from test_web_api import ApiFakeRunner, _write_cli_package
from web_client import TestClient

BUSY = "別の Pocket 操作が実行中です。完了後に再実行してください。"
KEY = b64url(bytes(range(32)))
CODE = "ABCD-EFGH"


class Page:
    def __init__(self, client: TestClient) -> None:
        self.client = client
        self.texts: list[str] = []
        self.keys: set[str] = set()

    def post(self, name: str, /, **document):
        response = self.client.post(pocket_deploy.ROUTES + name, json=document, headers={"Origin": "http://127.0.0.1"})
        assert response.headers["cache-control"] == "no-store"
        self.texts.append(response.text)
        return response

    def status(self) -> dict:
        response = self.post("status")
        assert response.status_code == 200
        return response.json()

    def wait_for(self, condition, what: str) -> dict:
        found: list[dict] = []

        def look() -> bool:
            found[:] = [self.status()]
            return condition(found[0])

        wait_until(look, what)
        return found[0]

    def start(self, **document) -> dict:
        response = self.post("start", **document)
        assert response.status_code == 200, response.text
        return response.json()

    def hold_password(self) -> None:
        status = self.wait_for(lambda status: status.get("request") is not None, "the request for the password")
        assert status["request"]["type"] == "password"
        assert self.post("password", id=status["request"]["id"]).status_code == 200

    def give_key(self) -> None:
        status = self.wait_for(lambda status: status.get("request") is not None, "the request for a key")
        key = b64url(derive_key(PASSWORD.encode(), decode_b64url(status["request"]["salt"], 16)))
        self.keys.add(key)
        assert self.post("key", id=status["request"]["id"], key=key).status_code == 200

    def ended(self) -> dict:
        return self.wait_for(lambda status: status["state"] != "running", "the installation to end")


# -- a worker that says what the test decides --------------------------------------


@pytest.fixture
def scripted(tmp_path):
    """A page, with the scripted workers in `page.workers`."""
    launch = ScriptedLauncher()
    with TestClient(create_app(tmp_path, runner=ApiFakeRunner(), deploy_launcher=launch)) as client:
        page = Page(client)
        page.launch, page.workers, page.out = launch, launch.started, tmp_path
        yield page
        launch.obedient = True
        for worker in launch.started:
            worker.finish("cancelled")


def test_the_page_follows_an_installation(scripted):
    page = scripted
    assert page.status()["state"] == "choose"
    started = page.start()
    assert (started["state"], started["request"], started["login"]) == ("running", None, None)
    (worker,) = page.workers
    assert worker.arguments == ["install", str(page.out)]

    worker.say("say", text="最初の行\n\n`bunri pocket deploy -o x` を実行してください。")
    worker.say("password", id=1, purpose="new")
    status = page.wait_for(lambda status: status["request"] is not None, "the request")
    assert status["request"] == {"type": "password", "id": 1, "purpose": "new"}
    assert status["lines"] == ["最初の行", "`uv run bunri pocket deploy -o x` を実行してください。"]
    assert status["password_held"] is False

    # Another number, or another kind of answer, is not what is asked for.
    assert page.post("password", id=2).status_code == 409
    assert page.post("key", id=1, key=KEY).status_code == 409
    answered = page.post("password", id=1).json()
    assert answered["request"] is None and answered["password_held"] is True
    assert page.post("password", id=1).status_code == 409

    worker.say("login", url="https://dash.example.invalid/device", code=CODE, lines=["Enter the code: " + CODE])
    status = page.wait_for(lambda status: status["login"] is not None, "the login")
    assert status["login"] == {
        "url": "https://dash.example.invalid/device",
        "code": CODE,
        "lines": ["Enter the code: " + CODE],
    }
    assert not any(CODE in line for line in status["lines"])
    worker.say("say", text="ログインしました。")
    assert CODE not in json.dumps(page.wait_for(lambda status: status["login"] is None, "the login to be over"))

    worker.say("key", id=2, salt="c2FsdA")
    status = page.wait_for(lambda status: status["request"] is not None, "the request for a key")
    assert status["request"] == {"type": "key", "id": 2, "salt": "c2FsdA"}
    answered = page.post("key", id=2, key=KEY)
    assert KEY not in answered.text and "c2FsdA" not in answered.text
    wait_until(lambda: len(worker.told) == 2, "the answers")
    assert worker.told == [{"type": "password", "id": 1}, {"type": "key", "id": 2, "key": KEY}]

    # Once the connection is saved, no further key is needed.
    assert page.status()["password_held"] is True
    save_config(page.out, PocketConfig("https://pocket.example.invalid", TOKEN))
    assert page.status()["password_held"] is False

    worker.finish("done", url="https://pocket.example.invalid")
    status = page.ended()
    assert (status["state"], status["url"]) == ("done", "https://pocket.example.invalid")
    assert page.post("close").json()["state"] == "choose"
    assert "pocket.example.invalid" not in page.texts[-1]


@pytest.mark.parametrize(
    ("name", "document"),
    [
        ("status", {"id": 1}),
        ("start", {"name": "Not A Name"}),
        ("start", {"name": None}),
        ("start", {"name": "a-name", "out": "elsewhere"}),
        ("password", {}),
        ("password", {"id": "1"}),
        ("password", {"id": True}),
        ("key", {"id": 1}),
        ("key", {"id": 1, "key": KEY[:-1]}),
        ("key", {"id": 1, "key": KEY + "="}),
        ("key", {"id": 1, "key": 5}),
        ("cancel", {"id": 1}),
        ("close", {"id": 1}),
    ],
)
def test_a_body_of_another_shape_is_refused(scripted, name, document):
    assert scripted.post(name, **document).status_code == 400
    assert scripted.workers == []


@pytest.mark.parametrize("content", [b"", b"[]", b"null", b"{", b"[" * 4000])
def test_a_body_that_is_no_object_is_refused(scripted, content):
    headers = {"Origin": "http://127.0.0.1", "Content-Type": "application/json"}
    response = scripted.client.post(pocket_deploy.ROUTES + "start", content=content, headers=headers)
    assert response.status_code == 400 and response.headers["cache-control"] == "no-store"
    assert scripted.workers == []


def test_a_name_is_passed_on(scripted):
    scripted.start(name="another-name")
    assert scripted.workers[0].arguments == ["install", str(scripted.out), "another-name"]


def test_cancelling_waits_for_the_worker(scripted):
    page = scripted
    page.launch.obedient = False
    page.start()
    (worker,) = page.workers
    worker.say("password", id=1, purpose="new")
    page.wait_for(lambda status: status["request"] is not None, "the request")
    cancelled = page.post("cancel").json()
    assert cancelled["state"] == "running" and cancelled["cancelling"] is True and cancelled["request"] is None
    page.post("cancel")
    page.post("close")
    assert page.status()["cancelling"] is True
    worker.finish("cancelled")
    status = page.ended()
    assert (status["state"], status["message"]) == ("stopped", "連携を取り消しました。")
    assert worker.told == [{"type": "cancel"}]


def test_a_stopped_installation_says_why_and_how_to_go_on(scripted):
    page = scripted
    page.start()
    page.workers[0].finish("stopped", kind="node", message="Node.js が見つかりません。")
    status = page.ended()
    assert (status["state"], status["message"]) == ("stopped", "Node.js が見つかりません。")
    assert status["command"] == f"uv run bunri pocket deploy -o {page.out}"
    assert page.start()["state"] == "running" and len(page.workers) == 2


def test_a_worker_that_was_killed_does_not_leave_the_page_waiting(scripted):
    scripted.start()
    scripted.workers[0].die()
    status = scripted.ended()
    assert status["state"] == "stopped" and "途中で終わりました" in status["message"]


def test_a_worker_that_cannot_be_started_is_said(tmp_path):
    def launch(_arguments):
        raise OSError

    with TestClient(create_app(tmp_path, runner=ApiFakeRunner(), deploy_launcher=launch)) as client:
        page = Page(client)
        assert page.start()["state"] == "stopped"
        assert page.post("close").json()["state"] == "choose"


def test_the_record_decides_what_is_said_before_the_start(scripted):
    page = scripted
    first = page.status()
    assert first["record"] is None and first["notice"] is None
    assert "Worker「bunri-pocket」" in first["intro"] and "`uv run bunri pocket deploy-status -o" in first["intro"]
    assert "`bunri pocket" not in first["intro"]

    state = DeployState("my-pocket", "my-pocket", ACCOUNT, stage="bucket_created")
    write_state(page.out, state)
    unfinished = page.status()
    assert unfinished["record"] == "unfinished" and "Worker「my-pocket」" in unfinished["intro"]

    write_state(
        page.out,
        DeployState(
            "my-pocket",
            "my-pocket",
            ACCOUNT,
            stage="connected",
            url="https://pocket.example.invalid",
            app_version="0.5.1",
            manifest_sha256="0" * 64,
            last_version_id="version-1",
            wrangler_version="4.177.0",
        ),
    )
    assert page.status()["record"] == "connected"
    (page.out / ".pocket" / "deploy-state.json").write_text("{ not json")
    assert page.status()["record"] is None


# -- one thing at a time ------------------------------------------------------------


def test_a_second_start_is_refused(scripted):
    scripted.start()
    response = scripted.post("start")
    assert response.status_code == 409 and response.json() == {"detail": BUSY}
    assert len(scripted.workers) == 1


@pytest.mark.parametrize("kind", ["sync", "delete"])
def test_no_installation_starts_while_a_pocket_job_is_there(scripted, monkeypatch, kind):
    begun, release = threading.Event(), threading.Event()

    def blocking(*_args, **_kwargs):
        begun.set()
        release.wait(30)
        raise RuntimeError

    monkeypatch.setattr(jobs_module, "sync_one", blocking)
    monkeypatch.setattr(jobs_module, "delete_track", blocking)
    store = scripted.client.app.state.job_store
    create = store.create_pocket_job if kind == "sync" else store.create_pocket_delete_job
    create(
        song_id="a" * 12,
        digest="a" * 40,
        safe_name="Song",
        connection_fingerprint="f" * 64,
        sync_lock=SyncLock(scripted.out).acquire(),
    )
    try:
        assert begun.wait(30)
        response = scripted.post("start")
        assert response.status_code == 409 and response.json() == {"detail": BUSY}
        assert scripted.workers == []
    finally:
        release.set()


@pytest.mark.parametrize("operation", ["connect", "disconnect", "sync one", "sync all", "delete"])
def test_an_accepted_installation_refuses_everything_else_like_the_lock(scripted, operation):
    """The scripted worker takes no lock, as a real one does at first."""
    page = scripted
    digest = "a" * 40
    package = _write_cli_package(page.out, "Song", digest)
    for suffix in ("original.mp3", "guitar.wav", "guitar.backing.wav", "guitar.player.html"):
        (package / f"Song.{suffix}").write_bytes(b"artifact")
    config = PocketConfig("https://pocket.example.invalid", TOKEN)
    save_config(page.out, config)
    song_id = page.client.get("/api/songs").json()[0]["id"]
    query = "pocket_fingerprint=" + connection_fingerprint(config)
    method, path, body = {
        "connect": ("POST", "/api/pocket/connect", {"url": "https://other.example.invalid", "token": OTHER_TOKEN}),
        "disconnect": ("DELETE", f"/api/pocket/connection?{query}", None),
        "sync one": ("POST", f"/api/pocket/sync/{digest[:12]}?{query}", None),
        "sync all": ("POST", f"/api/pocket/sync?{query}", None),
        "delete": ("DELETE", f"/api/songs/{song_id}?pocket=true&{query}", None),
    }[operation]

    def request():
        return page.client.request(method, path, json=body, headers={"Origin": "http://127.0.0.1"})

    with SyncLock(page.out):
        locked = request()
    saved = (page.out / ".pocket" / "config.json").read_bytes()
    page.start()
    refused = request()
    assert refused.status_code == locked.status_code == 409
    assert refused.json() == locked.json()
    assert (page.out / ".pocket" / "config.json").read_bytes() == saved
    assert page.client.app.state.job_store.list_jobs() == []

    # Refused for the installation's sake only: the lock itself was free.
    page.workers[0].finish("cancelled")
    page.ended()
    page.client.app.state.pocket_deploy.lock().release()


# -- a real worker --------------------------------------------------------------------


@pytest.fixture
def world(tmp_path, monkeypatch):
    with running_world(tmp_path, monkeypatch) as value:
        value.launch = launcher(value)
        try:
            yield value
        finally:
            for process in value.launch.started:
                if process.poll() is None:
                    process.kill()
                process.wait(10)


def serve(world) -> TestClient:
    return TestClient(create_app(world.out, runner=ApiFakeRunner(), deploy_launcher=world.launch))


def assert_nothing_left(world) -> None:
    world.assert_logged_out()
    assert not child_is_running(world.pocket_dir / "deploy" / "wrangler.lock")
    assert all(process.poll() is not None for process in world.launch.started)


def test_an_installation_from_the_page_ends_connected_and_shows_nothing_secret(world):
    world.cloud.hold("login approval", "logout")
    with serve(world) as client:
        page = Page(client)
        page.start()
        page.hold_password()
        status = page.wait_for(lambda status: status["login"] is not None, "the login")
        assert (status["login"]["url"], status["login"]["code"]) == ("https://dash.example.invalid/device", CODE)
        world.cloud.release("login approval")
        page.give_key()

        # The connection is saved, and the login is just being removed.
        world.cloud.wait_started("logout")
        assert world.config()["token"] == world.deployment.auth["token"]
        status = page.status()
        assert status["state"] == "running" and status["password_held"] is False
        with pytest.raises(SyncLockBusy):
            SyncLock(world.out).acquire()
        fingerprint = client.get("/api/pocket/job").json()["connection_fingerprint"]
        assert client.post(f"/api/pocket/sync?pocket_fingerprint={fingerprint}").status_code == 409
        assert client.get("/api/jobs").json() == []

        world.cloud.release("logout")
        done = page.ended()
        assert (done["state"], done["url"]) == ("done", world.pocket.url)
        assert world.state()["stage"] == "connected"
        assert world.cloud.commands[-1] == "logout"
        assert_nothing_left(world)
        assert page.post("close").json()["record"] == "connected"

    seen = world.cloud.state["secrets_seen"]
    secrets = {*page.keys, PASSWORD, *world.deployment.secrets, *(value for values in seen for value in values.values())}
    assert len(secrets) >= 7
    for text in page.texts:
        assert not any(secret in text for secret in secrets)
        value = json.loads(text)
        if CODE in text or "dash.example.invalid" in text:
            assert value["login"] is not None
            assert CODE not in json.dumps({**value, "login": None})
        if "salt" in text:
            assert value["request"]["type"] == "key"
        if world.pocket.url in text:
            assert value["state"] == "done"


def test_cancelling_at_the_login_removes_it(world):
    world.cloud.hold("login approval")
    with serve(world) as client:
        page = Page(client)
        page.start()
        page.hold_password()
        page.wait_for(lambda status: status["login"] is not None, "the login")
        page.post("cancel")
        status = page.ended()
        assert (status["state"], status["message"]) == ("stopped", "連携を取り消しました。")
        assert status["command"].startswith("uv run bunri pocket deploy -o ")
        assert world.cloud.commands == ["login", "logout"]
        assert_nothing_left(world)


@pytest.mark.parametrize("moment", ["password", "login"])
def test_stopping_the_server_stops_the_installation_and_removes_the_login(world, moment):
    world.cloud.hold("login approval")
    with serve(world) as client:
        page = Page(client)
        page.start()
        if moment == "login":
            page.hold_password()
            world.cloud.wait_started("login approval")
        else:
            page.wait_for(lambda status: status["request"] is not None, "the request for the password")
    assert world.cloud.commands == ([] if moment == "password" else ["login", "logout"])
    assert_nothing_left(world)


def test_an_installation_stops_before_wrangler_while_the_lock_is_held(world):
    with serve(world) as client, SyncLock(world.out):
        page = Page(client)
        page.start()
        status = page.ended()
        assert status["state"] == "stopped" and "別の操作が実行中です" in status["message"]
    assert world.cloud.commands == [] and world.cloud.npm_calls == []


# -- what a killed run left -------------------------------------------------------------


def credential(world):
    return world.login_dir / "config" / ".wrangler" / "config" / "default.toml"


def killed_installation(world, held: str) -> None:
    """Kill an installation while its wrangler runs `held`, which goes on."""
    world.cloud.hold(held)
    process = launcher(world)(["install", str(world.out)])
    for line in process.stdout:
        message = json.loads(line)
        if message["type"] == "password":
            process.stdin.write(json.dumps({"type": "password", "id": message["id"]}).encode() + b"\n")
            process.stdin.flush()
            break
    world.cloud.wait_started(held)
    process.kill()
    process.wait(10)
    process.stdin.close()
    process.stdout.close()
    assert world.login_dir.is_dir()


def end_wrangler(world, held: str) -> None:
    world.cloud.release(held)
    wait_until(lambda: not child_is_running(world.pocket_dir / "deploy" / "wrangler.lock"), "wrangler to end")
    assert credential(world).is_file()


def cleanings(world) -> int:
    """How many cleanings have ended."""
    return sum(process.poll() is not None for process in world.launch.started if process.args[2] == "clean")


@pytest.fixture
def often(monkeypatch):
    monkeypatch.setattr(pocket_deploy, "CLEAN_INTERVAL_SECONDS", 0.05)
    monkeypatch.setattr(pocket_deploy, "CLEAN_ATTEMPTS", 10_000)


def cleaned(world) -> None:
    wait_until(lambda: not world.login_dir.exists() and not world.work_dir.exists(), "the login to be removed")


def test_a_login_left_behind_is_removed_when_the_server_starts(world):
    killed_installation(world, "whoami")
    end_wrangler(world, "whoami")
    with serve(world) as client:
        cleaned(world)
        wait_until(lambda: cleanings(world) == 1, "the cleaning to end")
        assert Page(client).status()["notice"] is None
    assert len(world.launch.started) == 1
    assert world.cloud.commands[-1] == "logout"
    assert_nothing_left(world)


def test_a_login_is_left_alone_while_its_wrangler_runs(world, often):
    killed_installation(world, "login")
    with serve(world):
        wait_until(lambda: cleanings(world) >= 2, "two cleanings")
        assert world.login_dir.is_dir() and world.work_dir.is_dir()
        assert world.cloud.commands == ["login"]
        # The login is written only now, when nobody waits for it any more.
        world.cloud.release("login")
        cleaned(world)
    assert world.cloud.commands == ["login", "logout"]
    assert_nothing_left(world)


def test_a_login_is_left_alone_while_something_else_holds_the_lock(world, often):
    killed_installation(world, "whoami")
    end_wrangler(world, "whoami")
    held = SyncLock(world.out).acquire()
    try:
        with serve(world):
            wait_until(lambda: cleanings(world) >= 2, "two cleanings")
            assert credential(world).is_file() and world.work_dir.is_dir()
            held.release()
            cleaned(world)
    finally:
        held.release()
    assert_nothing_left(world)


def test_the_cleaning_goes_on_after_an_installation_that_had_to_stop(world, monkeypatch):
    # Long enough to start an installation in between.
    monkeypatch.setattr(pocket_deploy, "CLEAN_INTERVAL_SECONDS", 1.0)
    killed_installation(world, "whoami")
    with serve(world) as client:
        page = Page(client)
        wait_until(lambda: page.post("start").status_code == 200, "an installation to be accepted")
        status = page.ended()
        assert "前回のログイン処理がまだ動いています" in status["message"]
        page.post("close")
        assert credential(world).is_file()
        end_wrangler(world, "whoami")
        cleaned(world)
        wait_until(lambda: world.launch.started[-1].poll() is not None, "the cleaning to end")
        assert page.status()["notice"] is None
    actions = [process.args[2] for process in world.launch.started]
    assert actions[0] == "clean" and actions.count("install") == 1 and actions[-1] == "clean"
    assert_nothing_left(world)


def test_the_cleaning_gives_up_and_says_so(world, monkeypatch, capfd):
    monkeypatch.setattr(pocket_deploy, "CLEAN_INTERVAL_SECONDS", 0.05)
    monkeypatch.setattr(pocket_deploy, "CLEAN_ATTEMPTS", 2)
    killed_installation(world, "whoami")
    with serve(world) as client:
        page = Page(client)
        notice = page.wait_for(lambda status: status["notice"] is not None, "the notice")["notice"]
        assert notice == (
            "前回の連携で使ったログイン情報が、この出力先に残っています。"
            "Bunri のフォルダで次のコマンドを実行すると消せます: "
            f"uv run bunri pocket deploy-status -o {world.out}"
        )
        time.sleep(0.3)
        assert cleanings(world) == len(world.launch.started) == 2
        assert credential(world).is_file()
        assert notice in capfd.readouterr().err.splitlines()
        # Once someone removed it, there is nothing to say any more.
        end_wrangler(world, "whoami")
        shutil.rmtree(world.login_dir)
        shutil.rmtree(world.work_dir)
        assert page.status()["notice"] is None


def test_a_login_that_cannot_be_removed_is_not_tried_again(tmp_path, monkeypatch):
    monkeypatch.setattr(pocket_deploy, "CLEAN_INTERVAL_SECONDS", 0.05)
    (tmp_path / ".pocket" / "deploy" / "login").mkdir(parents=True)
    launch = ScriptedLauncher()
    with TestClient(create_app(tmp_path, runner=ApiFakeRunner(), deploy_launcher=launch)) as client:
        page = Page(client)
        wait_until(lambda: launch.started, "the cleaning")
        assert launch.started[0].arguments == ["clean", str(tmp_path)]
        # One child at a time: an installation has to wait for this one.
        assert page.post("start").status_code == 409
        launch.started[0].finish("stopped", kind="cleanup", message="ログイン情報を消せませんでした。\n削除してください。")
        notice = page.wait_for(lambda status: status["notice"] is not None, "the notice")["notice"]
        assert notice.endswith("(消せなかった理由: ログイン情報を消せませんでした。 削除してください。)")
        time.sleep(0.3)
        assert len(launch.started) == 1


@pytest.mark.parametrize("left", ["nothing", "other files", "a symlink"])
def test_no_cleaning_starts_without_the_directory_of_an_installation(tmp_path, left):
    if left != "nothing":
        (tmp_path / ".pocket").mkdir()
    if left == "a symlink":
        (tmp_path / "elsewhere").mkdir()
        (tmp_path / ".pocket" / "deploy").symlink_to(tmp_path / "elsewhere")
    launch = ScriptedLauncher()
    with TestClient(create_app(tmp_path, runner=ApiFakeRunner(), deploy_launcher=launch)) as client:
        assert Page(client).status()["state"] == "choose"
        time.sleep(0.2)
    assert launch.started == []


def test_stopping_the_server_ends_the_wait_for_the_next_cleaning(world):
    killed_installation(world, "whoami")
    begun = time.monotonic()
    with serve(world):
        wait_until(lambda: cleanings(world) == 1, "the first cleaning")
    assert time.monotonic() - begun < pocket_deploy.CLEAN_INTERVAL_SECONDS
    assert len(world.launch.started) == 1 and credential(world).is_file()
