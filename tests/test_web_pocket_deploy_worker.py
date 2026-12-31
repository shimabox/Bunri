"""The process the web server installs a Bunri Pocket with, as a real process.

The test plays the server and the page: it reads the lines of JSON and answers
them. Cloudflare and the Pocket are the stand-ins of pocket_deploy_fakes.py.
"""

from __future__ import annotations

import json
import queue
import threading

import pytest

from bunri.pocket.deploy.wrangler import child_is_running
from bunri.pocket.lock import SyncLock
from bunri.pocket.password import b64url, decode_b64url, derive_key
from pocket_deploy_fakes import ACCOUNT, PASSWORD, WAIT_SECONDS, running_world, wait_until
from pocket_deploy_worker_launcher import launcher


class Worker:
    """The worker, and what it said so far."""

    def __init__(self, process) -> None:
        self.process = process
        self.messages: list[dict] = []
        self._arrived: queue.Queue[dict | None] = queue.Queue()
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()

    def _read(self) -> None:
        for line in self.process.stdout:
            self._arrived.put(json.loads(line))
        self._arrived.put(None)

    def expect(self, kind: str) -> dict:
        while True:
            message = self._arrived.get(timeout=WAIT_SECONDS)
            assert message is not None, f"ended without {kind}: {self.messages}"
            self.messages.append(message)
            if message["type"] == kind:
                return message

    def send(self, kind: str, **fields) -> None:
        self.process.stdin.write(json.dumps({"type": kind, **fields}).encode() + b"\n")
        self.process.stdin.flush()

    def hold_password(self, purpose: str = "new") -> None:
        request = self.expect("password")
        assert request["purpose"] == purpose
        self.send("password", id=request["id"])

    def give_key(self, password: str = PASSWORD) -> str:
        request = self.expect("key")
        key = b64url(derive_key(password.encode(), decode_b64url(request["salt"], 16)))
        self.send("key", id=request["id"], key=key)
        return key

    def result(self) -> dict:
        message = self.expect("result")
        assert self.process.wait(WAIT_SECONDS) == 0
        return message

    @property
    def said(self) -> str:
        return "\n".join(message["text"] for message in self.messages if message["type"] == "say")


@pytest.fixture
def world(tmp_path, monkeypatch):
    with running_world(tmp_path, monkeypatch) as value:
        workers = []

        def run(*arguments, **options):
            workers.append(Worker(launcher(value, **options)([arguments[0], str(value.out), *arguments[1:]])))
            return workers[-1]

        value.worker = run
        try:
            yield value
        finally:
            for worker in workers:
                if worker.process.poll() is None:
                    worker.process.kill()
                worker.process.wait(10)
                worker._reader.join(10)
                worker.process.stdin.close()
                worker.process.stdout.close()


def assert_nothing_left(world) -> None:
    world.assert_logged_out()
    assert not child_is_running(world.pocket_dir / "deploy" / "wrangler.lock")


def test_an_installation_ends_connected_without_the_password_or_a_login(world):
    worker = world.worker("install")
    worker.hold_password()
    login = worker.expect("login")
    assert (login["url"], login["code"]) == ("https://dash.example.invalid/device", "ABCD-EFGH")
    key = worker.give_key()
    assert worker.result() == {"type": "result", "outcome": "done", "url": world.pocket.url}
    assert world.state()["stage"] == "connected" and world.config()["token"] == world.deployment.auth["token"]
    assert world.cloud.commands[0] == "login" and world.cloud.commands[-1] == "logout"
    assert_nothing_left(world)
    # The login stays out of the lines, and nothing secret is in any message.
    assert "ABCD-EFGH" not in worker.said
    seen = world.cloud.state["secrets_seen"]
    secrets = {key, PASSWORD, *world.deployment.secrets, *(value for values in seen for value in values.values())}
    assert not any(secret in json.dumps(worker.messages) for secret in secrets)

    # Once more: there is nothing left to do, and nothing is asked.
    again = world.worker("install")
    assert again.result()["outcome"] == "done"
    assert {message["type"] for message in again.messages} == {"say", "result"}


def test_a_name_is_passed_on(world):
    world.deployment.name = "another-name"
    worker = world.worker("install", "another-name")
    worker.hold_password()
    worker.give_key()
    assert worker.result()["outcome"] == "done"
    assert world.state()["worker_name"] == "another-name"


def test_a_login_that_cannot_be_read_is_shown_as_it_is(world):
    world.cloud.set(login="unrecognized")
    worker = world.worker("install")
    worker.hold_password()
    login = worker.expect("login")
    assert login["url"] is None and login["code"] is None
    assert login["lines"] == ["Go to https://dash.example.invalid/device and type WXYZ-0000.", "You have 5 minutes."]
    worker.give_key()
    assert worker.result()["outcome"] == "done"
    assert "WXYZ-0000" not in worker.said


@pytest.mark.parametrize("how", ["cancel", "closed"])
@pytest.mark.parametrize("moment", ["password", "login", "key"])
def test_it_stops_and_logs_out(world, how, moment):
    world.cloud.hold("login approval" if moment == "login" else "")
    worker = world.worker("install")
    if moment != "password":
        worker.hold_password()
        worker.expect("login")
    if moment != "login":
        worker.expect(moment)
    if how == "cancel":
        worker.send("cancel")
    else:
        worker.process.stdin.close()
    assert worker.result()["outcome"] == "cancelled"
    assert world.cloud.commands[-1:] == ([] if moment == "password" else ["logout"])
    assert_nothing_left(world)


@pytest.mark.parametrize("how", ["cancel", "closed"])
def test_a_stop_before_the_installation_began_does_not_wait_for_its_first_step(world, how):
    worker = world.worker("install", slow_start=10 * WAIT_SECONDS)
    if how == "cancel":
        worker.send("cancel")
    else:
        worker.process.stdin.close()
    assert worker.result()["outcome"] == "cancelled"
    assert world.cloud.commands == []
    assert_nothing_left(world)


@pytest.mark.parametrize(("option", "moment"), [("password_wait", "password"), ("key_wait", "key")])
def test_a_page_that_never_answers_ends_it(world, option, moment):
    worker = world.worker("install", **{option: 0.2})
    if moment == "key":
        worker.hold_password()
    worker.expect(moment)
    result = worker.result()
    assert (result["outcome"], result["kind"]) == ("stopped", "timeout")
    assert "もう一度実行してください" in result["message"]
    assert_nothing_left(world)


def test_an_answer_to_an_earlier_request_does_not_count(world):
    worker = world.worker("install", password_wait=0.5)
    request = worker.expect("password")
    worker.send("password", id=request["id"] - 1)
    assert worker.result()["kind"] == "timeout"


def test_no_question_is_answered_for_the_user(world):
    # Stopped while the bucket was being made: whose it is has to be confirmed.
    world.cloud.hold("r2 bucket create")
    first = world.worker("install")
    first.hold_password()
    world.cloud.wait_started("r2 bucket create")
    first.send("cancel")
    assert first.result()["outcome"] == "cancelled"
    assert world.state()["stage"] == "bucket_creating"
    with world.cloud.edit() as cloud:
        cloud["buckets"][ACCOUNT] = ["bunri-pocket"]
        cloud["hold"] = []

    second = world.worker("install")
    second.hold_password()
    result = second.result()
    assert (result["outcome"], result["kind"]) == ("stopped", "tty")
    assert "r2 bucket create" not in world.cloud.commands[world.cloud.commands.index("logout") :]
    assert_nothing_left(world)


def test_a_wrong_password_for_an_existing_pocket_stops_it(world):
    first = world.worker("install")
    first.hold_password()
    first.give_key()
    first.result()
    (world.pocket_dir / "config.json").unlink()

    wrong = world.worker("install")
    wrong.hold_password("current")
    wrong.give_key("not the right password")
    assert wrong.result()["kind"] == "wrong_password"
    right = world.worker("install")
    right.hold_password("current")
    right.give_key()
    assert right.result()["outcome"] == "done"
    assert world.config()["token"] == world.deployment.auth["token"]


def test_nothing_starts_while_the_lock_is_held(world):
    world.out.mkdir()
    with SyncLock(world.out):
        result = world.worker("install").result()
    assert (result["outcome"], result["kind"]) == ("stopped", "busy")
    assert world.cloud.commands == []


def test_cleaning_says_what_became_of_it(world):
    def leave_login():
        credential = world.login_dir / "config" / ".wrangler" / "config" / "default.toml"
        credential.parent.mkdir(parents=True)
        credential.write_text("oauth_token = 'left behind'\n")

    world.out.mkdir()
    assert world.worker("clean").result() == {"type": "result", "outcome": "done"}
    assert list(world.out.iterdir()) == []

    leave_login()
    with SyncLock(world.out):
        result = world.worker("clean").result()
    assert (result["outcome"], result["kind"]) == ("stopped", "busy") and world.login_dir.is_dir()

    assert world.worker("clean").result()["outcome"] == "done"
    assert_nothing_left(world)


def test_the_process_ends_though_nobody_reads_or_answers(world):
    """What is left of the server after it was killed: two closed pipes."""
    world.cloud.hold("login approval")
    process = launcher(world)(["install", str(world.out)])
    try:
        request = json.loads(next(line for line in process.stdout if b'"password"' in line))
        process.stdin.write(json.dumps({"type": "password", "id": request["id"]}).encode() + b"\n")
        process.stdin.flush()
        world.cloud.wait_started("login approval")
        process.stdout.close()
        process.stdin.close()
        wait_until(lambda: process.poll() is not None, "the worker to end")
    finally:
        if process.poll() is None:
            process.kill()
        process.wait(10)
    assert world.cloud.commands == ["login", "logout"]
    assert_nothing_left(world)
