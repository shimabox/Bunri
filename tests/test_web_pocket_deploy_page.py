"""Installing a Bunri Pocket on the page, in a real browser.

The worker is a scripted one: each test makes it say what brings the page to
the state it looks at. No test opens the page of a login.
"""

from __future__ import annotations

import contextlib
import json

import pytest

from bunri.pocket.config import PocketConfig, save_config
from bunri.pocket.deploy.state import DeployState, write_state
from bunri.pocket.password import b64url, derive_key
from bunri.web.app import create_app
from pocket_deploy_fakes import ACCOUNT
from pocket_deploy_worker_launcher import ScriptedLauncher
from pocket_fake import TOKEN, running_fake_pocket
from test_web_page import (
    _PAGE_PASSWORD,
    PageFakeRunner,
    _connected_out_dir_with_one_package,
    _is_open,
    _needs_browser,
    _open_page,
    _running_server,
    _wait_connected_header,
    _wait_disconnected_header,
    _wait_until,
)

pytestmark = _needs_browser

SALT = bytes(range(16))
LOGIN = {"url": "https://dash.cloudflare.com/oauth2/device", "code": "ABCD-EFGH", "lines": ["Enter ABCD-EFGH"]}
HELD = "この画面は閲覧パスワードを持っていません。初回設定の手前で止まります。"
DIALOG = "#sw-deploy-dialog"
FIELDS = ("#sw-deploy-password-input", "#sw-deploy-password-confirm")


@contextlib.contextmanager
def opened(out_dir):
    """The page without a connection; `page.installations` are the installations."""
    out_dir.mkdir(exist_ok=True)
    launch = ScriptedLauncher()
    app = create_app(out_dir, runner=PageFakeRunner(), deploy_launcher=launch)
    try:
        with _running_server(app) as base_url, _open_page(base_url) as page:
            page.launch, page.installations = launch, launch.started
            page.bodies = []
            page.on("request", lambda request: page.bodies.append(request.url + "\n" + (request.post_data or "")))
            yield page
    finally:
        for worker in launch.started:
            worker.finish("cancelled")


def shown(page, view: str) -> None:
    page.wait_for_selector(f"{DIALOG}[open] #sw-deploy-{view}:not([hidden])", state="attached")


def text(page, name: str) -> str:
    return page.locator(f"#sw-deploy-{name}").text_content()


def begin(page):
    """Start an installation and return its worker."""
    page.click("#sw-pocket-connect")
    page.click("text=はじめて使う")
    page.click("text=連携を始める")
    shown(page, "progress")
    return page.installations[-1]


def ask_password(page, worker, purpose: str = "new", number: int = 1) -> None:
    worker.say("password", id=number, purpose=purpose)
    shown(page, "password")


def fill_password(page, password: str, again: str | None = None) -> None:
    page.fill(FIELDS[0], password)
    page.fill(FIELDS[1], password if again is None else again)


def told(page, worker, count: int) -> dict:
    _wait_until(page, lambda: len(worker.told) >= count)
    return worker.told[count - 1]


def test_the_page_installs_a_pocket_and_sends_no_password(tmp_path):
    out_dir = tmp_path / "out"
    with running_fake_pocket() as pocket, opened(out_dir) as page:
        _wait_disconnected_header(page)
        assert not _is_open(page, DIALOG)
        page.click("#sw-pocket-connect")
        shown(page, "choose")
        assert "あなた専用の場所です。" in text(page, "choose")
        assert page.locator("#sw-deploy-record").is_hidden() and page.locator("#sw-deploy-notice").is_hidden()
        page.click("text=はじめて使う")
        shown(page, "confirm")
        intro = text(page, "intro")
        assert "Node.js 22.19.0 以上が必要です。" in intro and "料金" in intro and "Worker「bunri-pocket」" in intro
        commands = page.locator("#sw-deploy-intro code").all_text_contents()
        assert commands == [f"uv run bunri pocket deploy-status -o {out_dir}"]
        assert page.locator("#sw-deploy-confirm > p a").get_attribute("href") == "https://shimabox.github.io/Bunri/#prepare"
        assert page.installations == []
        page.click("text=連携を始める")
        shown(page, "progress")
        (worker,) = page.installations

        ask_password(page, worker)
        worker.say("say", text="一つ目の行")
        assert "スマホで開くときに使います。忘れないように控えてください。" in text(page, "password-new")
        assert page.locator("#sw-deploy-password-current").is_hidden()
        assert [page.locator(field).get_attribute("type") for field in FIELDS] == ["password", "password"]
        assert not page.is_checked("#sw-deploy-password-show")

        for password, again, message in (
            ("elevenchars", "elevenchars", "閲覧パスワードは 12 文字以上にしてください。"),
            ("twelve chars", "twelve chars ", "2 回の入力が一致しません。"),
        ):
            fill_password(page, password, again)
            page.click("#sw-deploy-next")
            assert text(page, "error") == message
        assert worker.told == []

        # The check mark changes both fields and nothing else.
        fill_password(page, _PAGE_PASSWORD)
        page.check("text=パスワードを表示する")
        assert [page.locator(field).get_attribute("type") for field in FIELDS] == ["text", "text"]
        page.uncheck("text=パスワードを表示する")
        assert [page.locator(field).get_attribute("type") for field in FIELDS] == ["password", "password"]
        page.check("text=パスワードを表示する")
        # What was typed is still there after the state was read again.
        page.wait_for_function("document.getElementById('sw-deploy-log-lines').textContent.includes('一つ目の行')")
        assert page.locator(FIELDS[0]).input_value() == _PAGE_PASSWORD
        page.click("#sw-deploy-next")
        assert told(page, worker, 1) == {"type": "password", "id": 1}
        shown(page, "progress")
        assert [page.locator(field).input_value() for field in FIELDS] == ["", ""]
        assert not page.is_checked("#sw-deploy-password-show")
        assert [page.locator(field).get_attribute("type") for field in FIELDS] == ["password", "password"]
        assert page.locator("#sw-deploy-held").is_hidden()

        worker.say("login", **LOGIN)
        shown(page, "login")
        assert text(page, "login-code") == "ABCD-EFGH" and "5 分" in text(page, "login-read")
        link = page.locator("#sw-deploy-login-link")
        assert link.get_attribute("href") == LOGIN["url"] and link.get_attribute("target") == "_blank"
        assert page.locator("#sw-deploy-login-unread").is_hidden()
        worker.say("say", text="Cloudflare にログインしました。")
        shown(page, "progress")
        assert text(page, "latest") == "Cloudflare にログインしました。"
        assert "ABCD-EFGH" not in page.content()

        # The same password answers more than one request, each with its salt.
        for number, salt in ((2, SALT), (3, SALT[::-1])):
            worker.say("key", id=number, salt=b64url(salt))
            answer = told(page, worker, number)
            assert answer == {"type": "key", "id": number, "key": b64url(derive_key(_PAGE_PASSWORD.encode(), salt))}

        save_config(out_dir, PocketConfig(pocket.url, TOKEN))
        worker.finish("done", url=pocket.url)
        shown(page, "done")
        assert text(page, "url") == pocket.url and ".pocket フォルダを消さないでください" in text(page, "done")
        page.click("#sw-deploy-close")
        _wait_connected_header(page)
        assert not _is_open(page, DIALOG)

        posted = [body for body in page.bodies if "/api/pocket/deploy/" in body]
        assert any('"key"' in body for body in posted)
        assert not any(part in body for body in page.bodies for part in (_PAGE_PASSWORD, "pässwörd", "日本語"))
        assert not any(json.dumps(_PAGE_PASSWORD)[1:-1] in body for body in page.bodies)
        assert page.evaluate("[localStorage.length, sessionStorage.length]") == [0, 0]
        assert _PAGE_PASSWORD not in page.content()


def test_a_reload_comes_back_to_the_same_place(tmp_path):
    with opened(tmp_path / "out") as page:
        worker = begin(page)
        ask_password(page, worker)
        page.reload()
        shown(page, "password")
        assert page.locator("#sw-deploy-held").is_hidden()
        fill_password(page, _PAGE_PASSWORD)
        page.press(FIELDS[1], "Enter")
        assert told(page, worker, 1) == {"type": "password", "id": 1}

        worker.say("login", **LOGIN)
        shown(page, "login")
        assert page.locator("#sw-deploy-held").is_hidden()
        page.reload()
        shown(page, "login")
        assert text(page, "login-code") == "ABCD-EFGH"
        # The password went away with the page that had it.
        assert page.locator("#sw-deploy-held").is_visible() and text(page, "held") == HELD
        worker.say("key", id=2, salt=b64url(SALT))
        shown(page, "progress")
        page.wait_for_timeout(1200)
        assert len(worker.told) == 1

        worker.finish("stopped", kind="timeout", message="鍵が届かなかったため、止めました。")
        shown(page, "stopped")
        page.reload()
        shown(page, "stopped")
        assert text(page, "reason") == "鍵が届かなかったため、止めました。"
        page.click("text=続きから連携する")
        shown(page, "progress")
        page.installations[1].finish("done", url="https://pocket.example.invalid")
        shown(page, "done")
        page.reload()
        shown(page, "done")
        assert text(page, "url") == "https://pocket.example.invalid"
        page.click("#sw-deploy-close")
        page.reload()
        _wait_disconnected_header(page)
        assert not _is_open(page, DIALOG)


@contextlib.contextmanager
def kept_from_the_state(page):
    """`page` learns nothing new meanwhile, like a page in the background."""
    page.route("**/api/pocket/deploy/status", lambda route: route.abort())
    page.wait_for_function("document.getElementById('sw-deploy-error').textContent !== ''")
    yield
    page.unroute("**/api/pocket/deploy/status")


def second_page(page, view: str):
    other = page.context.browser.new_page()
    other.goto(page.url)
    shown(other, view)
    return other


def assert_answers_no_key(page, worker, number: int) -> None:
    """Have the worker ask for a key while `page` is the only one to see it."""
    before = list(worker.told)
    worker.say("key", id=number, salt=b64url(SALT))
    worker.say("say", text="鍵を待っています。")
    page.wait_for_function("document.getElementById('sw-deploy-latest').textContent === '鍵を待っています。'")
    assert page.locator("#sw-deploy-held").is_visible() and text(page, "held") == HELD
    page.wait_for_timeout(1200)
    assert worker.told == before


def test_only_the_page_whose_password_was_taken_answers_with_a_key(tmp_path):
    with opened(tmp_path / "out") as page:
        worker = begin(page)
        ask_password(page, worker)
        other = second_page(page, "password")
        fill_password(other, "the other password")
        with kept_from_the_state(other):
            fill_password(page, _PAGE_PASSWORD)
            page.click("#sw-deploy-next")
            assert told(page, worker, 1) == {"type": "password", "id": 1}
            shown(page, "progress")
            with other.expect_response("**/api/pocket/deploy/password") as refused:
                other.click("#sw-deploy-next")
            assert refused.value.status == 409
        shown(other, "progress")
        with kept_from_the_state(page):
            assert_answers_no_key(other, worker, 2)
        assert told(page, worker, 2)["key"] == b64url(derive_key(_PAGE_PASSWORD.encode(), SALT))


def test_a_password_is_not_carried_over_to_the_next_installation(tmp_path):
    with opened(tmp_path / "out") as page:
        first = begin(page)
        ask_password(page, first)
        fill_password(page, _PAGE_PASSWORD)
        page.click("#sw-deploy-next")
        told(page, first, 1)
        shown(page, "progress")
        with kept_from_the_state(page):
            # Stopped and started again from elsewhere, unseen by this page.
            first.finish("stopped", kind="timeout", message="止めました。")
            other = second_page(page, "stopped")
            other.click("text=続きから連携する")
            shown(other, "progress")
            second = page.installations[1]
            ask_password(other, second)
        shown(page, "password")
        fill_password(other, "the other password")
        other.click("#sw-deploy-next")
        told(other, second, 1)
        shown(page, "progress")
        with kept_from_the_state(other):
            assert_answers_no_key(page, second, 2)
        assert told(other, second, 2)["key"] == b64url(derive_key(b"the other password", SALT))


def test_the_dialog_stays_until_the_installation_was_cancelled(tmp_path):
    out_dir = tmp_path / "out"
    with opened(out_dir) as page:
        page.launch.obedient = False
        worker = begin(page)
        ask_password(page, worker)
        for _ in range(3):
            page.keyboard.press("Escape")
        shown(page, "password")
        page.click("text=連携を取り消す")
        assert told(page, worker, 1) == {"type": "cancel"}
        page.wait_for_function("document.getElementById('sw-deploy-latest').textContent.startsWith('連携を取り消しています')")
        assert page.locator("#sw-deploy-cancel").is_disabled()
        worker.finish("cancelled")
        shown(page, "stopped")
        assert text(page, "reason") == "連携を取り消しました。"
        assert text(page, "command") == f"uv run bunri pocket deploy -o {out_dir}"
        assert "Bunri のフォルダで実行してください" in text(page, "stopped")
        page.keyboard.press("Escape")
        page.wait_for_selector(DIALOG, state="hidden")
        page.click("#sw-pocket-connect")
        shown(page, "choose")


def test_a_connection_saved_before_the_cancelling_is_shown(tmp_path):
    out_dir = tmp_path / "out"
    with running_fake_pocket() as pocket, opened(out_dir) as page:
        worker = begin(page)
        save_config(out_dir, PocketConfig(pocket.url, TOKEN))
        page.click("text=連携を取り消す")
        told(page, worker, 1)
        shown(page, "stopped")
        page.click("#sw-deploy-close")
        _wait_connected_header(page)


@pytest.mark.parametrize(
    ("record", "line"),
    [
        ({"stage": "bucket_created"}, "この出力先には、連携の途中の記録があります。押すと続きから進みます。"),
        (
            {
                "stage": "connected",
                "url": "https://pocket.example.invalid",
                "app_version": "0.5.1",
                "manifest_sha256": "0" * 64,
                "last_version_id": "version-1",
                "wrangler_version": "4.177.0",
            },
            "この出力先には、Bunri から設定した Bunri Pocket の記録があります。押すと、その Bunri Pocket に接続し直します。",
        ),
    ],
)
def test_a_record_is_told_before_the_choice(tmp_path, record, line):
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    write_state(out_dir, DeployState("bunri-pocket", "bunri-pocket", ACCOUNT, **record))
    with opened(out_dir) as page:
        page.click("#sw-pocket-connect")
        page.wait_for_selector("#sw-deploy-record", state="visible")
        assert text(page, "record") == line


def test_a_login_that_is_left_is_told_before_the_choice(tmp_path):
    out_dir = tmp_path / "out"
    (out_dir / ".pocket" / "deploy" / "login").mkdir(parents=True)
    with opened(out_dir) as page:
        _wait_until(page, lambda: page.installations)
        page.installations[0].finish("stopped", kind="cleanup", message="ログイン情報を消せませんでした。")
        page.click("#sw-pocket-connect")
        page.wait_for_selector("#sw-deploy-notice", state="visible")
        assert f"uv run bunri pocket deploy-status -o {out_dir}" in text(page, "notice")


def test_an_existing_password_is_asked_for_once_with_a_word_about_the_token(tmp_path):
    with opened(tmp_path / "out") as page:
        worker = begin(page)
        ask_password(page, worker, "current")
        assert text(page, "password-current") == (
            "進むと、新しいアップロードトークンを発行します。前のトークンは使えなくなります。"
            "複数のパソコンから曲を送っている場合は、この方法ではなく、"
            "Bunri Pocket の設定画面で再発行した同じトークンを、"
            "「もう Bunri Pocket がある」から全部のパソコンに入れてください。"
        )
        assert page.locator("#sw-deploy-password-current").is_visible()
        assert page.locator("#sw-deploy-password-new").is_hidden()
        assert page.locator(FIELDS[0]).is_visible() and page.locator(FIELDS[1]).is_hidden()
        assert page.locator(FIELDS[0]).get_attribute("type") == "password"
        page.check("text=パスワードを表示する")
        assert page.locator(FIELDS[0]).get_attribute("type") == "text"
        page.uncheck("text=パスワードを表示する")
        assert page.locator(FIELDS[0]).get_attribute("type") == "password"
        page.click("#sw-deploy-next")
        assert text(page, "error") == "閲覧パスワードを入力してください。"
        page.fill(FIELDS[0], "short")
        page.click("#sw-deploy-next")
        assert told(page, worker, 1) == {"type": "password", "id": 1}


@pytest.mark.parametrize(
    "url",
    [
        "http://dash.cloudflare.com/device",
        "https://dash.cloudflare.com.example.invalid/device",
        "https://dash.cloudflare.com@example.invalid/device",
        "javascript:alert(1)//dash.cloudflare.com",
    ],
)
def test_only_a_page_of_cloudflare_becomes_a_link(tmp_path, url):
    with opened(tmp_path / "out") as page:
        begin(page).say("login", url=url, code="ABCD-EFGH", lines=[])
        shown(page, "login")
        assert text(page, "login-url") == url and page.locator("#sw-deploy-login-url").is_visible()
        link = page.locator("#sw-deploy-login-link")
        assert link.is_hidden() and link.get_attribute("href") is None


def test_a_login_that_could_not_be_read_is_shown_as_text(tmp_path):
    lines = ["Go to https://dash.cloudflare.com/device and type <b>WXYZ-0000</b>.", "You have 5 minutes."]
    with opened(tmp_path / "out") as page:
        begin(page).say("login", url=None, code=None, lines=lines)
        shown(page, "login")
        assert text(page, "login-lines") == "\n".join(lines)
        assert page.locator("#sw-deploy-login-read").is_hidden()
        assert page.locator("#sw-deploy-login-lines *").count() == 0


def plain_intro(intro: str) -> str:
    """The text of an introduction without the marks that the page draws."""
    lines = []
    for line in intro.split("\n"):
        if line.startswith("- "):
            heading, colon, rest = line[2:].partition(": ")
            line = heading + rest if colon and "。" not in heading and "`" not in heading else line[2:]
        lines.append(line.replace("`", ""))
    return "".join(lines)


def test_the_introduction_is_drawn_in_parts_without_losing_a_character(tmp_path):
    odd = [
        "- 見出し <b>x</b>: 本文 <img src=x onerror=alert(1)> と: 続き",
        "- 見出しは無い。比は 1: 2 です。",
        "- `a <i>b</i>: c` を見る",
        "- http://developers.cloudflare.com/ https://developers.cloudflare.com.example.invalid/"
        " https://example.invalid/?https://developers.cloudflare.com/ javascript:alert(1)",
        "箇条書きではない行",
    ]
    with opened(tmp_path / "out") as page:
        served = []

        def with_odd_lines(route):
            answer = route.fetch()
            status = answer.json()
            status["intro"] = "\n".join([status["intro"], *odd])
            served.append(status["intro"])
            route.fulfill(response=answer, json=status)

        page.route("**/api/pocket/deploy/status", with_odd_lines)
        page.click("#sw-pocket-connect")
        _wait_until(page, lambda: served)
        page.wait_for_function("document.getElementById('sw-deploy-new').disabled === false")
        # Pressed at the mark on its right: the whole frame is the button.
        frame = page.locator("#sw-deploy-choose li").first.bounding_box()
        page.mouse.click(frame["x"] + frame["width"] - 24, frame["y"] + frame["height"] / 2)
        shown(page, "confirm")
        page.wait_for_function("document.getElementById('sw-deploy-intro').textContent.includes('箇条書きではない行')")

        assert text(page, "intro") == plain_intro(served[-1])
        headings = page.locator("#sw-deploy-intro dt").all_text_contents()
        assert headings[:3] == ["必要なもの", "料金", "上限はありません"]
        assert headings[-2:] == ["強制終了した後", "見出し <b>x</b>"]
        assert "Node.js 22.19.0 以上が必要です。" in page.locator("#sw-deploy-intro dd").all_text_contents()
        assert page.locator("#sw-deploy-intro :is(b, i, img)").count() == 0
        assert page.locator("#sw-deploy-intro code").last.text_content() == "a <i>b</i>: c"
        links = page.locator("#sw-deploy-intro a").evaluate_all("links => links.map(a => [a.href, a.textContent, a.target, a.rel])")
        assert links == [
            [url, url, "_blank", "noopener noreferrer"]
            for url in (
                "https://developers.cloudflare.com/r2/pricing/",
                "https://developers.cloudflare.com/workers/platform/pricing/",
            )
        ]


def test_the_reason_it_stopped_shows_a_command_as_code(tmp_path):
    with opened(tmp_path / "out") as page:
        begin(page).finish("stopped", kind="x", message="`--account-id` に、<b>ID</b> を付けてください。")
        shown(page, "stopped")
        assert text(page, "reason") == "--account-id に、<b>ID</b> を付けてください。"
        assert page.locator("#sw-deploy-reason *").all_text_contents() == ["--account-id"]


def test_the_buttons_of_a_long_dialog_stay_in_a_low_window(tmp_path):
    with opened(tmp_path / "out") as page:
        page.set_viewport_size({"width": 390, "height": 330})
        page.click("#sw-pocket-connect")
        page.wait_for_function("document.activeElement.id === 'sw-deploy-new'")
        page.click("text=はじめて使う")
        shown(page, "confirm")
        body = page.locator(f"{DIALOG} .sw-dialog-body")
        for end in (0, 1e6):
            body.evaluate("(body, end) => { body.scrollTop = end; }", end)
            assert (body.evaluate("body => body.scrollTop") > 0) == (end > 0)
            for name in ("title", "back", "start"):
                box = page.locator(f"#sw-deploy-{name}").bounding_box()
                assert box["y"] >= 0 and box["y"] + box["height"] <= 330, name
        link = page.locator("#sw-deploy-confirm > p a").bounding_box()
        assert link["y"] + link["height"] <= page.locator("#sw-deploy-start").bounding_box()["y"]


def assert_the_focus_is_in_sight(page, control: str) -> None:
    """`control` has the focus, and the body of its dialog shows all of it."""
    seen = page.evaluate("""() => {
        const box = document.activeElement.getBoundingClientRect();
        const body = document.activeElement.closest(".sw-dialog-body").getBoundingClientRect();
        return [document.activeElement.id, box.top >= body.top && box.bottom <= body.bottom];
    }""")
    assert seen == [control, True]


def test_what_has_the_focus_is_in_sight_in_a_low_window(tmp_path):
    low = {"width": 390, "height": 330}
    with opened(tmp_path / "new") as page:
        page.set_viewport_size(low)
        ask_password(page, begin(page), "current")
        assert_the_focus_is_in_sight(page, "sw-deploy-password-input")

    out_dir, _digest, _fingerprint = _connected_out_dir_with_one_package(tmp_path)
    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        # The Pocket never answers: deleting there is offered all the same.
        base_url, before_goto=lambda page: page.route("**/api/pocket/status", lambda _route: None)
    ) as page:
        page.set_viewport_size(low)
        page.wait_for_function("document.querySelector('.sw-pocket-row button')?.disabled === false")
        page.click("button.sw-job-toggle")
        page.locator("button.sw-delete-song-btn").scroll_into_view_if_needed()
        behind = page.evaluate("window.scrollY")
        page.click("button.sw-delete-song-btn")
        assert_the_focus_is_in_sight(page, "sw-delete-pocket")
        assert page.evaluate("window.scrollY") == behind > 0


def test_a_refused_start_says_why(tmp_path):
    with opened(tmp_path / "out") as page:
        page.click("#sw-pocket-connect")
        page.click("text=はじめて使う")
        page.route("**/api/pocket/deploy/start", lambda route: route.fulfill(
            status=409, content_type="application/json", body=json.dumps({"detail": "別の Pocket 操作が実行中です。"})
        ))
        page.click("text=連携を始める")
        page.wait_for_function("document.getElementById('sw-deploy-error').textContent !== ''")
        assert text(page, "error") == "別の Pocket 操作が実行中です。"
        shown(page, "confirm")
        assert page.locator("#sw-deploy-start").is_enabled()
        page.click("text=戻る")
        shown(page, "choose")
