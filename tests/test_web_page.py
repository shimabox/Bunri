"""Real-browser test for the index page: dropzone wiring (via the file input,
per the plan -- true OS drag-and-drop isn't simulated), the title-confirm
step, job-list polling, and the "open player" link appearing once a job
completes.

Runs a real uvicorn server (in a background thread, ephemeral 127.0.0.1
port) with a fake job runner injected -- never the real `bunri` CLI/
separation stack -- and drives it over http with Playwright, the same
_chromium_available skip pattern tests/test_player_html.py uses.
"""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import json
import re
import socket
import threading
import time
from pathlib import Path
from typing import Any, Callable

import pytest

from bunri.web.app import create_app
from bunri.web.jobs import safe_filename
from pocket_fake import OTHER_TOKEN as _OTHER_FAKE_TOKEN
from pocket_fake import TOKEN as _FAKE_TOKEN
from pocket_fake import VECTORS, capabilities, running_fake_pocket


def test_pocket_sync_template_binds_requests_and_refreshes_changed_connection():
    template = Path("src/bunri/web/templates/index.html.j2").read_text(encoding="utf-8")

    assert re.search(
        r'function postPocket\(url\).*?pocket_fingerprint="\s*'
        r'\+ encodeURIComponent\(pocketConnectionFingerprint\).*?fetch\(requestUrl',
        template,
        re.DOTALL,
    )
    assert re.search(
        r'pocketConnectionFingerprint !== null\s*'
        r'&& body\.connection_fingerprint !== pocketConnectionFingerprint.*?'
        r'if \(connectionChanged\) \{\s*'
        r'pocketStatuses = Object\.create\(null\);\s*refreshPocketStatus\(\);',
        template,
        re.DOTALL,
    )
    assert "Pocket の接続先を確認できません。状態を再読込してください。" in template


class PageFakeRunner:
    def __init__(self, *, write_player: bool = True, returncode: int = 0, delay: float = 0.1) -> None:
        self.write_player = write_player
        self.returncode = returncode
        self.delay = delay
        self.calls: list[dict[str, Any]] = []

    def __call__(self, upload_path: Path, out_dir: Path, title: str, target: str, log_path: Path) -> int:
        self.calls.append({"title": title, "target": target})
        time.sleep(self.delay)  # keep the job visibly "running" for a moment
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text("fake run\n", encoding="utf-8")
        if self.write_player:
            safe = safe_filename(title)
            pkg_dir = out_dir / safe
            pkg_dir.mkdir(parents=True, exist_ok=True)
            (pkg_dir / f"{safe}.{target}.player.html").write_text(
                "<html><body>player ok</body></html>", encoding="utf-8"
            )
            for suffix in ("", ".backing"):
                for audio_format in ("mp3", "wav"):
                    (pkg_dir / f"{safe}.{target}{suffix}.{audio_format}").write_bytes(
                        b"fake-audio"
                    )
        return self.returncode


def _bound_socket() -> socket.socket:
    """Bind an ephemeral loopback port and hand the socket to uvicorn.

    Picking a free port number and letting uvicorn bind it later leaves a
    window where another test worker (pytest-xdist) can grab the same port.
    Binding here and passing the socket in closes that window entirely.
    """
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    return sock


@contextlib.contextmanager
def _running_server(app):
    import uvicorn

    sock = _bound_socket()
    port = sock.getsockname()[1]
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()

    deadline = time.time() + 30
    while not server.started and thread.is_alive() and time.time() < deadline:
        time.sleep(0.02)
    assert server.started, "uvicorn server failed to start in time"

    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=10)


def test_no_raw_request_path_reaches_a_private_file(tmp_path):
    """A browser and most HTTP clients tidy a path up before sending it, so
    these are written to the connection as they are."""
    content = b"do not leak"
    app = create_app(tmp_path, runner=PageFakeRunner())
    private = [".pocket/config.json", "web/uploads/x.mp3", "web/jobs/j-x.json", "web/logs/j-x.log", ".cache/stem.wav"]
    for name in private:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    public = tmp_path / "Song"
    public.mkdir()
    (public / "Song.guitar.mp3").write_bytes(b"fake-audio")
    # Each leads back to the output directory, or never leaves it.
    ways = [
        "", "/", "./", "%2e/", "%2F", "x/../", "x/%2e%2e/", "Song/../", "Song/%2e%2e/",
        *(
            f"{name}{mark}{way}"
            for name in ("", "x", "Song")
            for mark in ("%23", "%3F", "%3f", "%23%3F", "%3F%23")
            for way in ("/../", "/%2e%2e/", "/%2E%2E/", "/.%2e/", "%2F..%2F", "%2f%2e%2e%2f", "/x/../../", "//../", "/./../")
        ),
    ]
    # Spelled out, so that they are sent whatever becomes of the table above.
    fixed = [
        "/packages/%3F%2F..%2F.pocket%2Fconfig.json",
        "/packages/%3F/../.pocket/config.json",
        "/packages/%23%2F..%2F.pocket%2Fconfig.json",
        "/packages/%3F%2F..%2Fweb%2Fuploads%2Fx.mp3",
    ]
    # The separators inside the file's own name are sent both ways as well.
    names = [spelling for name in private for spelling in (name, name.replace("/", "%2F"))]
    paths = list(dict.fromkeys([*fixed, *(f"/packages/{way}{name}" for way in ways for name in names)]))
    received: list[str] = []

    async def recording_app(scope, receive, send):
        if scope["type"] == "http":
            received.append(scope["raw_path"].decode("ascii"))
        await app(scope, receive, send)

    with _running_server(recording_app) as base_url:
        # One connection for all of them: there are more than a thousand.
        connection = http.client.HTTPConnection(base_url.removeprefix("http://"), timeout=30)

        def get(path: str) -> tuple[int, bytes]:
            connection.request("GET", path)
            response = connection.getresponse()
            return response.status, response.read()

        with contextlib.closing(connection):
            # Package files are served.
            assert get("/packages/Song/Song.guitar.mp3") == (200, b"fake-audio")
            received.clear()
            answers = {path: get(path) for path in paths}
    # The requests do arrive, as they were written.
    assert received == paths
    assert set(fixed) <= set(received)
    assert [path for path, (_, body) in answers.items() if content in body] == []
    assert {status for status, _ in answers.values()} == {404}


def _chromium_available() -> bool:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        return False
    try:
        with sync_playwright() as p:
            p.chromium.launch().close()
        return True
    except Exception:
        return False


_HAVE_BROWSER = _chromium_available()
_needs_browser = pytest.mark.skipif(not _HAVE_BROWSER, reason="playwright chromium not available")

# How long to wait for something that is bound to happen. Generous, because a
# busy machine is slow; a wait ends as soon as its condition holds.
_WAIT_MS = 30_000
# How long a stand-in holds back unless released: longer than all the waits of
# one test together, so that it never lets go first.
_HOLD_SECONDS = 300


@contextlib.contextmanager
def _open_page(base_url: str, *, before_goto: Callable[[Any], None] | None = None):
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            page = browser.new_page()
            if before_goto is not None:
                before_goto(page)
            page.goto(base_url + "/")
            page.wait_for_function(
                "window.__bunriWeb && typeof window.__bunriWeb.getJobs === 'function'",
                timeout=_WAIT_MS,
            )
            yield page
        finally:
            browser.close()


def _wait_until(page, condition: Callable[[], Any]) -> None:
    """Wait for something a route handler records, which happens after the
    request has been seen. The page must keep running for that."""
    deadline = time.monotonic() + _WAIT_MS / 1000
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        page.wait_for_timeout(10)


def _upload_from_page(page, audio_path: Path, *, targets: tuple[str, ...] = ("guitar",)) -> None:
    audio_path.write_bytes(b"fake-audio-bytes")
    page.set_input_files("#sw-file-input", str(audio_path))
    page.wait_for_selector("#sw-confirm:not([hidden])")
    for value in ("guitar", "bass", "drums", "vocals", "piano"):
        checkbox = page.locator(f'input[name="targets"][value="{value}"]')
        if value in targets:
            checkbox.check()
        else:
            checkbox.uncheck()
    page.click("#sw-upload-btn")


def _write_pocket_all_record(
    out_dir: Path,
    *,
    job_id: str,
    status: str,
    error: str | None,
    progress: dict[str, Any],
) -> None:
    from bunri.pocket.config import connection_fingerprint, read_config

    config = read_config(out_dir)
    assert config is not None
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True, exist_ok=True)
    finished_at = None if status in ("queued", "running") else "2026-09-05T00:00:02+00:00"
    (jobs_dir / f"{job_id}.json").write_text(json.dumps({
        "id": job_id,
        "kind": "pocket_all",
        "status": status,
        "created_at": "2026-09-05T00:00:00+00:00",
        "started_at": "2026-09-05T00:00:01+00:00" if status != "queued" else None,
        "finished_at": finished_at,
        "error": error,
        "pocket_connection_fingerprint": connection_fingerprint(config),
        "progress": progress,
        "result": None,
    }), encoding="utf-8")


@_needs_browser
def test_remote_only_tracks_render_as_read_only_text(tmp_path):
    app = create_app(tmp_path, runner=PageFakeRunner())
    with _running_server(app) as base_url:
        def mock_status(page):
            page.route("**/api/pocket/status", lambda route: route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "package_count": 0,
                    "target_count": 0,
                    "songs": [],
                    "remote_only": [{"song_id": "abcdef123456", "title": "<b>Remote</b>"}],
                }),
            ))

        with _open_page(base_url, before_goto=mock_status) as page:
            page.wait_for_selector("#sw-remote-only:not([hidden])")
            item = page.locator(".sw-remote-only-item")
            assert item.locator("span").first.text_content() == "<b>Remote</b>"
            assert item.locator(".sw-badge").text_content() == "Pocket のみ"
            assert item.locator("button").count() == 0
            assert item.locator("b").count() == 0


@_needs_browser
def test_cli_package_and_regeneration_guidance_render_without_job_ids(tmp_path):
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    out_dir = tmp_path / "out"
    package = out_dir / "CLI Song"
    package.mkdir(parents=True)
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            "CLI Song",
            "CLI Song",
            SourceIdentity("sha1", "a" * 40, "a" * 12),
            (TargetMetadata("guitar", ("wav",)),),
        ),
    )
    for suffix in ("guitar.wav", "guitar.backing.wav", "guitar.player.html"):
        (package / f"CLI Song.{suffix}").write_bytes(b"artifact")
    (out_dir / "Legacy Song").mkdir()
    invalid = out_dir / "Invalid Song"
    invalid.mkdir()
    (invalid / ".bunri-package.json").write_text("not json")

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        page.wait_for_function("window.__bunriWeb.getSongs().length === 1")
        assert page.evaluate("window.__bunriWeb.getJobs()[0].id") is None
        page.locator("button.sw-job-toggle").click()
        target = page.locator('.sw-target-block[data-target="guitar"]')
        assert target.locator(".sw-badge").text_content() == "完了"
        assert target.locator("a.sw-open-link").count() == 1
        toggle = target.locator("button.sw-download-toggle")
        toggle.click()
        assert target.locator("a.sw-download-link").all_text_contents() == ["wav", "wav"]
        page.evaluate("window.__bunriWeb.refresh()")
        page.wait_for_function(
            "document.querySelector('button.sw-download-toggle').getAttribute('aria-expanded') === 'true'"
        )
        page.wait_for_selector("#sw-legacy-packages:not([hidden])")
        assert page.locator("#sw-legacy-package-list li").all_text_contents() == [
            "Invalid Song",
            "Legacy Song",
        ]


@_needs_browser
def test_remote_only_tracks_survive_unknown_shelf_status(tmp_path):
    responses = [
        {
            "connected": True,
            "package_count": 0,
            "target_count": 0,
            "songs": [],
            "remote_only": [{"song_id": "abcdef123456", "title": "Shelf Song"}],
        },
        {
            "connected": True,
            "state": "unknown",
            "message": "Bunri Pocket の状態を確認できません。",
            "package_count": 0,
            "target_count": 0,
            "songs": [],
            "remote_only": [],
        },
    ]

    def mock_status(page):
        page.route("**/api/pocket/job", lambda route: route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({"connected": True, "job": None}),
        ))

        def handler(route):
            body = responses.pop(0) if len(responses) > 1 else responses[0]
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps(body),
            )

        page.route("**/api/pocket/status", handler)

    app = create_app(tmp_path, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_status
    ) as page:
        page.wait_for_selector("#sw-remote-only:not([hidden])")
        assert page.locator(".sw-remote-only-item").count() == 1

        page.click("#sw-pocket-refresh")
        page.wait_for_selector("#sw-remote-only-error:not([hidden])")

        assert page.locator("#sw-remote-only-error").text_content() == (
            "Bunri Pocket の状態を確認できません。"
        )
        count = page.locator("#sw-pocket-count")
        assert re.fullmatch(
            r"Bunri Pocket の状態を確認できません。 · \d{2}:\d{2}",
            count.text_content(),
        )
        assert "is-error" in count.get_attribute("class").split()
        assert page.locator(".sw-remote-only-item").count() == 1
        assert page.locator(".sw-remote-only-item span").first.text_content() == "Shelf Song"


@_needs_browser
def test_disconnected_unknown_status_clears_pocket_ui(tmp_path):
    out_dir = tmp_path / "out"
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True)
    digest = "a" * 40
    web_song_id = hashlib.sha256(digest.encode()).hexdigest()
    (jobs_dir / "j-separate.json").write_text(json.dumps({
        "id": "j-separate",
        "digest": digest,
        "title": "Local Song",
        "target": "guitar",
        "status": "done",
        "created_at": "2026-09-05T00:00:00+00:00",
        "started_at": "2026-09-05T00:00:01+00:00",
        "finished_at": "2026-09-05T00:00:02+00:00",
        "error": None,
        "package": None,
        "log": None,
        "upload": None,
    }), encoding="utf-8")
    connected_status = {
        "connected": True,
        "package_count": 1,
        "target_count": 1,
        "songs": [{
            "web_song_id": web_song_id,
            "song_id": digest[:12],
            "title": "Local Song",
            "state": "synced",
            "can_sync": False,
        }],
        "remote_only": [{"song_id": "abcdef123456", "title": "Shelf Song"}],
    }
    disconnected_status = {
        "connected": False,
        "state": "unknown",
        "message": "Pocket の接続設定を読み込めません。",
        "package_count": 0,
        "target_count": 0,
        "songs": connected_status["songs"],
        "remote_only": connected_status["remote_only"],
    }
    responses = [connected_status, disconnected_status]

    def mock_pocket(page):
        page.route("**/api/pocket/job", lambda route: route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({"connected": True, "job": None}),
        ))

        def status_handler(route):
            body = responses.pop(0) if len(responses) > 1 else responses[0]
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps(body),
            )

        page.route("**/api/pocket/status", status_handler)

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_pocket
    ) as page:
        page.wait_for_selector("#sw-pocket-banner:not([hidden])")
        page.wait_for_selector("#sw-pocket-controls:not([hidden])")
        page.wait_for_selector(".sw-pocket-row", state="attached")
        page.wait_for_selector("#sw-remote-only:not([hidden])")

        page.click("#sw-pocket-refresh")
        page.wait_for_function(
            "document.getElementById('sw-pocket-banner').hidden && "
            "document.getElementById('sw-pocket-controls').hidden && "
            "document.querySelector('.sw-pocket-row') === null"
        )

        assert page.locator("#sw-remote-only").is_hidden()
        assert page.locator(".sw-remote-only-item").count() == 0


@_needs_browser
def test_separation_upload_stays_enabled_during_an_unrelated_pocket_job(tmp_path):
    active_digest = "a" * 40

    def mock_active_pocket_job(page):
        page.route("**/api/pocket/job", lambda route: route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({
                "connected": True,
                "job": {
                    "id": "j-pocket-delete",
                    "kind": "pocket_delete",
                    "status": "running",
                    "pocket_digest": active_digest,
                    "elapsed_seconds": 1,
                },
            }),
        ))

    app = create_app(tmp_path / "out", runner=PageFakeRunner(delay=1.0))
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_active_pocket_job
    ) as page:
        audio_path = tmp_path / "unrelated.mp3"
        audio_path.write_bytes(b"different-audio")
        assert hashlib.sha1(audio_path.read_bytes()).hexdigest() != active_digest
        page.set_input_files("#sw-file-input", str(audio_path))
        page.wait_for_selector("#sw-confirm:not([hidden])")

        assert page.locator("#sw-upload-btn").is_enabled()
        page.click("#sw-upload-btn")
        page.wait_for_function("window.__bunriWeb.getJobs().length === 1")


@_needs_browser
def test_separation_upload_shows_safe_message_for_pending_delete_409(tmp_path):
    def reject_upload(page):
        def handler(route):
            if route.request.method == "POST":
                route.fulfill(
                    status=409,
                    content_type="application/json",
                    body=json.dumps({"detail": "internal conflict detail"}),
                )
            else:
                route.continue_()

        page.route("**/api/jobs", handler)

    app = create_app(tmp_path / "out", runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=reject_upload
    ) as page:
        audio_path = tmp_path / "deleting.mp3"
        audio_path.write_bytes(b"same-audio")
        page.set_input_files("#sw-file-input", str(audio_path))
        page.wait_for_selector("#sw-confirm:not([hidden])")
        page.click("#sw-upload-btn")
        page.wait_for_function(
            "document.getElementById('sw-upload-error').textContent.length > 0"
        )

        assert page.locator("#sw-upload-error").text_content() == (
            "この曲は Bunri Pocket から削除中です。完了後に再度お試しください。"
        )


@_needs_browser
def test_done_job_with_empty_downloads_does_not_render_download_controls(tmp_path):
    out_dir = tmp_path / "out"
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True)
    job_id = "j-done-without-package"
    record = {
        "id": job_id,
        "digest": "done-without-package",
        "title": "No Package",
        "target": "guitar",
        "status": "done",
        "created_at": "2026-08-24T00:00:00+00:00",
        "started_at": "2026-08-24T00:00:01+00:00",
        "finished_at": "2026-08-24T00:00:02+00:00",
        "error": None,
        "package": None,
        "log": None,
        "upload": None,
    }
    (jobs_dir / f"{job_id}.json").write_text(json.dumps(record), encoding="utf-8")

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        page.wait_for_function(
            "window.__bunriWeb.getJobs().length === 1 && "
            "window.__bunriWeb.getJobs()[0].status === 'done'"
        )
        job = page.evaluate("window.__bunriWeb.getJobs()[0]")
        assert job["downloads"] == []
        target = page.locator('.sw-target-block[data-target="guitar"]')
        assert target.count() == 1
        assert target.locator("button.sw-download-toggle").count() == 0
        assert target.locator(".sw-downloads").count() == 0
        assert target.locator(".sw-download-group").count() == 0
        assert target.locator("a.sw-download-link").count() == 0


@_needs_browser
def test_pocket_error_job_renders_failure_badge_and_safe_message(tmp_path, monkeypatch):
    import base64

    import bunri.web.app as app_module
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )
    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config

    out_dir = tmp_path / "out"
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True)
    digest = "a" * 40
    package = out_dir / "Song"
    package.mkdir()
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            "Song",
            "Song",
            SourceIdentity("sha1", digest, digest[:12]),
            (TargetMetadata("guitar", ("mp3",)),),
        ),
    )
    for suffix in ("original.mp3", "guitar.mp3", "guitar.backing.mp3"):
        (package / f"Song.{suffix}").write_bytes(b"audio")
    (jobs_dir / "j-separate.json").write_text(json.dumps({
        "id": "j-separate",
        "digest": digest,
        "title": "Song",
        "target": "guitar",
        "status": "done",
        "created_at": "2026-09-05T00:00:00+00:00",
        "started_at": "2026-09-05T00:00:01+00:00",
        "finished_at": "2026-09-05T00:00:02+00:00",
        "error": None,
        "package": "Song/Song.guitar.player.html",
        "log": "web/logs/j-separate.log",
        "upload": "web/uploads/song.mp3",
    }), encoding="utf-8")
    safe_message = "Pocket の同期に失敗しました。後で再実行してください。"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://example.invalid", token)
    (jobs_dir / "j-pocket.json").write_text(json.dumps({
        "id": "j-pocket",
        "kind": "pocket_single",
        "status": "error",
        "created_at": "2026-09-05T00:00:03+00:00",
        "started_at": "2026-09-05T00:00:04+00:00",
        "finished_at": "2026-09-05T00:00:05+00:00",
        "error": safe_message,
        "pocket_song_id": digest[:12],
        "pocket_digest": digest,
        "pocket_safe_name": "Song",
        "pocket_connection_fingerprint": connection_fingerprint(config),
        "progress": None,
        "result": None,
    }), encoding="utf-8")
    save_config(out_dir, config)

    class OfflineShelf:
        def __init__(self, *_args, **_kwargs):
            pass

        def get_json(self, _path):
            return None

    monkeypatch.setattr(app_module, "PocketHTTPClient", OfflineShelf)
    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        page.wait_for_selector(".sw-pocket-row", state="attached")
        page.locator("button.sw-job-toggle").click()
        badge = page.locator(".sw-pocket-row .sw-badge")
        page.wait_for_function(
            "document.querySelector('.sw-pocket-row .sw-badge').textContent === '失敗'"
        )
        assert badge.get_attribute("class").endswith("sw-badge-error")
        assert page.locator(".sw-pocket-message").text_content() == safe_message


@_needs_browser
def test_pocket_connection_and_checking_render_before_status_responds(tmp_path):
    import base64

    from bunri.pocket.config import PocketConfig, save_config

    out_dir = tmp_path / "out"
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True)
    (jobs_dir / "j-separate.json").write_text(json.dumps({
        "id": "j-separate",
        "digest": "a" * 40,
        "title": "Song",
        "target": "guitar",
        "status": "done",
        "created_at": "2026-09-05T00:00:00+00:00",
        "started_at": "2026-09-05T00:00:01+00:00",
        "finished_at": "2026-09-05T00:00:02+00:00",
        "error": None,
        "package": "Song/Song.guitar.player.html",
        "log": "web/logs/j-separate.log",
        "upload": "web/uploads/song.mp3",
    }), encoding="utf-8")
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))

    def hold_status(page):
        page.route("**/api/pocket/status", lambda _route: None)

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=hold_status
    ) as page:
        page.wait_for_selector("#sw-pocket-banner:not([hidden])")
        page.wait_for_selector(".sw-pocket-row", state="attached")
        page.locator("button.sw-job-toggle").click()
        badge = page.locator(".sw-pocket-row .sw-badge")
        assert badge.is_visible()
        assert badge.text_content() == "確認中"
        refresh = page.locator("#sw-pocket-refresh")
        assert refresh.is_disabled()
        assert refresh.get_attribute("aria-busy") == "true"
        assert "再読込中…" in refresh.text_content()
        assert refresh.locator(".sw-refresh-spinner").count() == 1
        count = page.locator("#sw-pocket-count")
        first_count = count.text_content()
        assert re.fullmatch(r"Bunri Pocket の状態を確認しています… \(\d+:\d{2}\)", first_count)
        page.wait_for_function(
            "previous => document.getElementById('sw-pocket-count').textContent !== previous",
            arg=first_count,
            timeout=5_000,  # it changes every second
        )


def _connected_out_dir_with_one_package(tmp_path):
    """An output directory with one sendable package and a saved connection."""
    import base64

    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )
    from bunri.pocket.config import (
        PocketConfig,
        connection_fingerprint,
        read_config,
        save_config,
    )

    out_dir = tmp_path / "out"
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True)
    digest = "c" * 40
    (jobs_dir / "j-separate.json").write_text(json.dumps({
        "id": "j-separate",
        "digest": digest,
        "title": "Waiting Song",
        "target": "guitar",
        "status": "done",
        "created_at": "2026-09-05T00:00:00+00:00",
        "started_at": "2026-09-05T00:00:01+00:00",
        "finished_at": "2026-09-05T00:00:02+00:00",
        "error": None,
        "package": "Waiting Song/Waiting Song.guitar.player.html",
        "log": "web/logs/j-separate.log",
        "upload": "web/uploads/waiting.mp3",
    }), encoding="utf-8")
    package = out_dir / "Waiting Song"
    package.mkdir()
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            "Waiting Song",
            "Waiting Song",
            SourceIdentity("sha1", digest, digest[:12]),
            (TargetMetadata("guitar", ("mp3",)),),
        ),
    )
    for suffix in ("original.mp3", "guitar.mp3", "guitar.backing.mp3"):
        (package / f"Waiting Song.{suffix}").write_bytes(b"audio")
    (package / "Waiting Song.guitar.player.html").write_text(
        "<html><body>player ok</body></html>", encoding="utf-8"
    )
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))
    return out_dir, digest, connection_fingerprint(read_config(out_dir))


@_needs_browser
def test_pocket_upload_and_delete_stay_usable_while_status_is_being_checked(tmp_path):
    out_dir, digest, fingerprint = _connected_out_dir_with_one_package(tmp_path)
    posts = []

    def hold_status_and_reject_sync(page):
        # The remote check never answers; /api/pocket/local is served for real.
        page.route("**/api/pocket/status", lambda _route: None)

        def reject_sync(route):
            posts.append(route.request.url)
            route.fulfill(
                status=409,
                content_type="application/json",
                body=json.dumps({"detail": "別の Pocket 同期が実行中です。"}),
            )

        page.route("**/api/pocket/sync/*", reject_sync)
        page.on("dialog", lambda dialog: dialog.dismiss())

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=hold_status_and_reject_sync
    ) as page:
        page.wait_for_function(
            "document.querySelector('.sw-pocket-row button') && "
            "!document.querySelector('.sw-pocket-row button').disabled"
        )
        assert page.locator("#sw-pocket-refresh").get_attribute("aria-busy") == "true"
        assert page.locator("#sw-pocket-all").is_enabled()
        page.locator("button.sw-job-toggle").click()
        assert page.locator(".sw-pocket-row .sw-badge").text_content() == "確認中"

        with page.expect_response("**/api/pocket/sync/*"):
            page.locator(".sw-pocket-row button").click()
        assert posts == [
            f"{base_url}/api/pocket/sync/{digest[:12]}?pocket_fingerprint={fingerprint}"
        ]
        assert page.locator("#sw-pocket-refresh").get_attribute("aria-busy") == "true"

        page.click("button.sw-delete-song-btn")
        assert page.locator("#sw-delete-pocket-option").is_visible()


@_needs_browser
def test_pocket_recheck_drops_what_the_failed_check_said(tmp_path):
    out_dir, _digest, _fingerprint = _connected_out_dir_with_one_package(tmp_path)
    unknown = "Bunri Pocket の状態を確認できません。"
    calls = []

    def fail_first_status_then_hold(page):
        def answer(route):
            calls.append(route)
            if len(calls) > 1:
                return
            local = route.request.frame.page.request.get(
                route.request.url.replace("/api/pocket/status", "/api/pocket/local")
            ).json()
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    **local,
                    "songs": [
                        {**song, "state": "unknown", "can_sync": False, "message": unknown}
                        for song in local["songs"]
                    ],
                    "remote_only": [],
                    "state": "unknown",
                    "message": unknown,
                }),
            )

        page.route("**/api/pocket/status", answer)

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=fail_first_status_then_hold
    ) as page:
        page.wait_for_selector("#sw-pocket-refresh:not([aria-busy])")
        page.locator("button.sw-job-toggle").click()
        upload = page.locator(".sw-pocket-row button")
        assert upload.is_disabled()
        assert page.locator(".sw-pocket-row .sw-badge").text_content() == "確認できません"
        assert page.locator(".sw-pocket-message").text_content() == unknown

        page.locator("#sw-pocket-refresh").click()
        page.wait_for_function(
            "!document.querySelector('.sw-pocket-row button').disabled"
        )
        _wait_until(page, lambda: len(calls) >= 2)
        assert len(calls) == 2
        assert page.locator("#sw-pocket-refresh").get_attribute("aria-busy") == "true"
        assert page.locator(".sw-pocket-row .sw-badge").text_content() == "確認中"
        assert page.locator(".sw-pocket-message").count() == 0


@_needs_browser
@pytest.mark.parametrize("package_count", [3, 123456789012345678901234567890])
def test_pocket_header_buttons_keep_their_place_when_the_note_changes(
    tmp_path, package_count
):
    import base64

    from bunri.pocket.config import PocketConfig, save_config

    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(tmp_path, PocketConfig("https://example.invalid", token))
    held = []

    def hold_status(page):
        page.route("**/api/pocket/status", lambda route: held.append(route))

    def boxes(page):
        return {
            selector: page.locator(selector).bounding_box()
            for selector in ("#sw-songs-heading", "#sw-pocket-all", "#sw-pocket-refresh")
        }

    app = create_app(tmp_path, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=hold_status
    ) as page:
        page.wait_for_function(
            "document.getElementById('sw-pocket-count').textContent.startsWith("
            "'Bunri Pocket の状態を確認しています')"
        )
        while_checking = boxes(page)

        _wait_until(page, lambda: held)
        held[0].fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({
                "connected": True,
                "package_count": package_count,
                "target_count": 2,
                "songs": [],
                "remote_only": [],
            }),
        )
        page.wait_for_function(
            "document.getElementById('sw-pocket-count').textContent.endsWith('に更新')"
        )
        assert page.locator("#sw-pocket-refresh").text_content() == "状態を再読込"
        assert boxes(page) == while_checking

        # The note stays on the buttons' row, to their right, however long it is.
        refresh = while_checking["#sw-pocket-refresh"]
        note = page.locator("#sw-pocket-count").bounding_box()
        assert note["x"] >= refresh["x"] + refresh["width"]
        assert note["y"] < refresh["y"] + refresh["height"]
        assert note["y"] + note["height"] > refresh["y"]


@_needs_browser
def test_pocket_status_success_restores_refresh_button_and_shows_update_time(tmp_path):
    def mock_status(page):
        page.route("**/api/pocket/status", lambda route: route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({
                "connected": True,
                "package_count": 3,
                "target_count": 2,
                "songs": [],
                "remote_only": [],
            }),
        ))

    app = create_app(tmp_path, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_status
    ) as page:
        page.wait_for_function(
            "document.getElementById('sw-pocket-count').textContent.startsWith("
            "'出力先の全パッケージ 3件中、同期対象 2件 · ')"
        )
        refresh = page.locator("#sw-pocket-refresh")
        assert refresh.get_attribute("aria-busy") is None
        assert refresh.text_content() == "状態を再読込"
        assert re.fullmatch(
            r"出力先の全パッケージ 3件中、同期対象 2件 · \d{2}:\d{2} に更新",
            page.locator("#sw-pocket-count").text_content(),
        )


@pytest.mark.parametrize("failure_kind", ["abort", "http_500"])
@_needs_browser
def test_pocket_status_failure_shows_error_and_restores_button(tmp_path, failure_kind):
    def mock_status(page):
        def handler(route):
            if failure_kind == "abort":
                route.abort()
            else:
                route.fulfill(
                    status=500,
                    content_type="application/json",
                    body=json.dumps({"detail": "内部エラー"}),
                )

        page.route("**/api/pocket/status", handler)

    app = create_app(tmp_path, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_status
    ) as page:
        page.wait_for_selector("#sw-remote-only-error:not([hidden])")
        count = page.locator("#sw-pocket-count")
        page.wait_for_function(
            "document.getElementById('sw-pocket-count').classList.contains('is-error')"
        )
        assert re.fullmatch(
            r"Bunri Pocket の状態を確認できません。 · \d{2}:\d{2}",
            count.text_content(),
        )
        assert "is-error" in count.get_attribute("class").split()
        assert page.locator("#sw-remote-only-error").is_visible()
        refresh = page.locator("#sw-pocket-refresh")
        assert refresh.is_enabled()
        assert refresh.get_attribute("aria-busy") is None
        assert refresh.text_content() == "状態を再読込"


@_needs_browser
def test_visibility_refreshes_songs_and_job_without_refreshing_pocket_status(tmp_path):
    calls = {"songs": 0, "job": 0, "status": 0}

    def mock_requests(page):
        def count_and_continue(kind):
            def handler(route):
                calls[kind] += 1
                route.continue_()

            return handler

        page.route("**/api/songs", count_and_continue("songs"))
        page.route("**/api/pocket/job", count_and_continue("job"))

        def status_handler(route):
            calls["status"] += 1
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": False,
                    "package_count": 0,
                    "target_count": 0,
                    "songs": [],
                    "remote_only": [],
                }),
            )

        page.route("**/api/pocket/status", status_handler)

    app = create_app(tmp_path, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_requests
    ) as page:
        page.wait_for_function("() => document.getElementById('sw-pocket-refresh').disabled === false")
        assert calls == {"songs": 1, "job": 1, "status": 1}

        with page.expect_response("**/api/songs"), page.expect_response("**/api/pocket/job"):
            page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")

        assert calls == {"songs": 2, "job": 2, "status": 1}


@_needs_browser
def test_pocket_status_requests_during_a_check_are_coalesced(tmp_path):
    state = {"calls": 0, "first_route": None, "second_route": None}

    def mock_status(page):
        def handler(route):
            state["calls"] += 1
            if state["calls"] == 1:
                state["first_route"] = route
                return
            if state["calls"] == 2:
                state["second_route"] = route
                return
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "package_count": 3,
                    "target_count": 2,
                    "songs": [],
                    "remote_only": [],
                }),
            )

        page.route("**/api/pocket/status", handler)

    app = create_app(tmp_path, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_status
    ) as page:
        page.wait_for_function("() => document.getElementById('sw-pocket-refresh').disabled")
        _wait_until(page, lambda: state["first_route"] is not None)
        page.evaluate("window.__bunriWeb.refresh(); window.__bunriWeb.refresh()")
        assert state["calls"] == 1

        with page.expect_request("**/api/pocket/status"):
            state["first_route"].fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "package_count": 99,
                    "target_count": 99,
                    "songs": [],
                    "remote_only": [],
                }),
            )

        _wait_until(page, lambda: state["second_route"] is not None)
        page.evaluate("window.__bunriWeb.refresh(); window.__bunriWeb.refresh()")
        assert state["calls"] == 2

        with page.expect_request("**/api/pocket/status"):
            state["second_route"].fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "package_count": 98,
                    "target_count": 98,
                    "songs": [],
                    "remote_only": [],
                }),
            )

        page.wait_for_function(
            "document.getElementById('sw-pocket-count').textContent.startsWith("
            "'出力先の全パッケージ 3件中、同期対象 2件 · ')"
        )
        assert state["calls"] == 3


@_needs_browser
def test_failed_pocket_status_check_still_runs_reserved_refresh(tmp_path):
    state = {"calls": 0, "first_route": None}

    def mock_status(page):
        def handler(route):
            state["calls"] += 1
            if state["calls"] == 1:
                state["first_route"] = route
                return
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "package_count": 1,
                    "target_count": 1,
                    "songs": [],
                    "remote_only": [],
                }),
            )

        page.route("**/api/pocket/status", handler)

    app = create_app(tmp_path, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_status
    ) as page:
        page.wait_for_function("() => document.getElementById('sw-pocket-refresh').disabled")
        page.evaluate("window.__bunriWeb.refresh()")
        _wait_until(page, lambda: state["first_route"] is not None)

        with page.expect_request("**/api/pocket/status"):
            state["first_route"].fulfill(
                status=500,
                content_type="application/json",
                body=json.dumps({"detail": "temporary failure"}),
            )

        page.wait_for_function(
            "document.getElementById('sw-pocket-count').textContent.startsWith("
            "'出力先の全パッケージ 1件中、同期対象 1件 · ')"
        )
        refresh = page.locator("#sw-pocket-refresh")
        assert state["calls"] == 2
        assert refresh.is_enabled()
        assert refresh.get_attribute("aria-busy") is None
        assert refresh.text_content() == "状態を再読込"


@pytest.mark.parametrize("initial_job_status, expected_status_calls", [
    ("running", 2),
    ("done", 1),
])
@_needs_browser
def test_visibility_refreshes_status_only_when_a_tracked_pocket_job_finishes(
    tmp_path, initial_job_status, expected_status_calls
):
    state = {"job_calls": 0, "status_calls": 0, "songs_calls": 0, "held_songs": None}

    def mock_requests(page):
        def job_handler(route):
            state["job_calls"] += 1
            status = initial_job_status if state["job_calls"] == 1 else "done"
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "connection_fingerprint": "a" * 64,
                    "job": {
                        "id": "j-pocket-all",
                        "kind": "pocket_all",
                        "status": status,
                        "error": None,
                        "progress": {
                            "completed": state["job_calls"],
                            "total": 2,
                            "current": None,
                        },
                    },
                }),
            )

        def songs_handler(route):
            state["songs_calls"] += 1
            if state["songs_calls"] == 2:
                state["held_songs"] = route
                return
            route.continue_()

        def status_handler(route):
            state["status_calls"] += 1
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "connection_fingerprint": "a" * 64,
                    "package_count": 0,
                    "target_count": 0,
                    "songs": [],
                    "remote_only": [],
                }),
            )

        page.route("**/api/pocket/job", job_handler)
        page.route("**/api/songs", songs_handler)
        page.route("**/api/pocket/status", status_handler)

    app = create_app(tmp_path, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_requests
    ) as page:
        page.wait_for_function("() => document.getElementById('sw-pocket-refresh').disabled === false")
        assert state["job_calls"] == 1
        assert state["status_calls"] == 1

        if initial_job_status == "running":
            with page.expect_response("**/api/pocket/job"), page.expect_response(
                "**/api/pocket/status"
            ):
                page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        else:
            with page.expect_response("**/api/pocket/job"):
                page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")

        _wait_until(page, lambda: state["held_songs"] is not None)
        summary = page.locator("#sw-pocket-summary")
        if initial_job_status == "running":
            page.wait_for_function(
                "document.getElementById('sw-pocket-summary').textContent === "
                "'全曲アップロード完了: 2件'"
            )
        else:
            # A batch that had already ended when the page opened is not
            # announced, however often the page asks about it.
            assert state["job_calls"] == 2
            assert summary.is_hidden()
            assert summary.text_content() == ""
        assert state["held_songs"] is not None
        assert state["status_calls"] == expected_status_calls
        state["held_songs"].continue_()


@_needs_browser
def test_separation_completion_refreshes_pocket_status_for_new_song(tmp_path):
    import base64

    from bunri.pocket.config import PocketConfig, save_config

    out_dir = tmp_path / "out"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))
    status_state = {"calls": 0, "web_song_id": None}

    def serve_pocket_status(page):
        def handler(route):
            status_state["calls"] += 1
            web_song_id = status_state["web_song_id"]
            songs = [] if web_song_id is None else [{
                "web_song_id": web_song_id,
                "song_id": "a" * 12,
                "title": "New Song",
                "safe_name": "New Song",
                "state": "not_synced",
                "can_sync": True,
                "message": None,
                "conflict": False,
            }]
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "target_count": len(songs),
                    "package_count": len(songs),
                    "songs": songs,
                }),
            )

        page.route("**/api/pocket/status", handler)

    app = create_app(out_dir, runner=PageFakeRunner(delay=1.0))
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=serve_pocket_status
    ) as page:
        page.wait_for_function("document.getElementById('sw-pocket-controls').hidden === false")
        _wait_until(page, lambda: status_state["calls"] >= 1)
        assert status_state["calls"] == 1

        _upload_from_page(page, tmp_path / "new-song.mp3")
        page.wait_for_function(
            "window.__bunriWeb.getJobs()[0] && "
            "['queued', 'running'].includes(window.__bunriWeb.getJobs()[0].status)",
            timeout=_WAIT_MS,
        )
        status_state["web_song_id"] = page.evaluate("window.__bunriWeb.getSongs()[0].id")

        page.wait_for_function(
            "window.__bunriWeb.getJobs()[0].status === 'done' && "
            "document.querySelector('.sw-pocket-row .sw-badge').textContent === '未同期'",
            timeout=_WAIT_MS,
        )
        assert status_state["calls"] == 2
        assert page.locator(".sw-pocket-row button").is_enabled()
        page.wait_for_function("window.__bunriWeb.isPolling() === false", timeout=_WAIT_MS)


@_needs_browser
def test_single_pocket_upload_button_recovers_after_409(tmp_path):
    import base64

    from bunri.pocket.config import (
        PocketConfig,
        connection_fingerprint,
        read_config,
        save_config,
    )
    from bunri.web.jobs import song_id

    out_dir = tmp_path / "out"
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True)
    digest = "b" * 40
    (jobs_dir / "j-separate.json").write_text(json.dumps({
        "id": "j-separate",
        "digest": digest,
        "title": "Retry Song",
        "target": "guitar",
        "status": "done",
        "created_at": "2026-09-05T00:00:00+00:00",
        "started_at": "2026-09-05T00:00:01+00:00",
        "finished_at": "2026-09-05T00:00:02+00:00",
        "error": None,
        "package": "Retry Song/Retry Song.guitar.player.html",
        "log": "web/logs/j-separate.log",
        "upload": "web/uploads/retry.mp3",
    }), encoding="utf-8")
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))
    request_state = {"posts": 0}

    def mock_pocket(page):
        page.route("**/api/pocket/status", lambda route: route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({
                "connected": True,
                "connection_fingerprint": connection_fingerprint(read_config(out_dir)),
                "target_count": 1,
                "package_count": 1,
                "songs": [{
                    "web_song_id": song_id(digest),
                    "song_id": digest[:12],
                    "title": "Retry Song",
                    "safe_name": "Retry Song",
                    "state": "not_synced",
                    "can_sync": True,
                    "message": None,
                    "conflict": False,
                }],
            }),
        ))

        def reject_sync(route):
            request_state["posts"] += 1
            route.fulfill(
                status=409,
                content_type="application/json",
                body=json.dumps({"detail": "別の Pocket 同期が実行中です。"}),
            )

        page.route("**/api/pocket/sync/*", reject_sync)
        page.on("dialog", lambda dialog: dialog.dismiss())

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_pocket
    ) as page:
        page.wait_for_function(
            "document.querySelector('.sw-pocket-row button') && "
            "!document.querySelector('.sw-pocket-row button').disabled"
        )
        page.locator("button.sw-job-toggle").click()
        button = page.locator(".sw-pocket-row button")

        with page.expect_response("**/api/pocket/sync/*"):
            button.click()
        page.wait_for_function(
            "document.querySelector('.sw-pocket-row button') && "
            "!document.querySelector('.sw-pocket-row button').disabled"
        )
        assert request_state["posts"] == 1

        with page.expect_response("**/api/pocket/sync/*"):
            button.click()
        assert request_state["posts"] == 2


PAN_SPLIT_UNSUPPORTED_NOTICE = (
    "この Bunri Pocket は L のみ / R のみに未対応です。Bunri Pocket を更新して再同期すると送られます"
)


@_needs_browser
@pytest.mark.parametrize("outcome", ["done", "error"])
def test_pocket_all_completion_is_reported_only_to_the_page_that_watched_it(
    tmp_path, monkeypatch, outcome
):
    import base64

    import bunri.web.jobs as jobs_module
    from bunri.pocket.config import PocketConfig, save_config
    from bunri.pocket.service import BatchItem, BatchResult

    out_dir = tmp_path / "out"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))
    failure = "Pocket の同期に失敗しました。後で再実行してください。"

    def finish_sync_all(*_args, progress=None, **_kwargs):
        item = BatchItem("Song", "done") if outcome == "done" else BatchItem("Song", "error", error=failure)
        batch = BatchResult(total=1, items=[item])
        if progress is not None:
            progress(batch, None)
        return batch

    monkeypatch.setattr(jobs_module, "sync_all", finish_sync_all)
    shown = (
        "全曲アップロード完了: 1件"
        if outcome == "done"
        else f"全曲アップロード失敗: {failure}（完了 0件 / 失敗 1件 / 未実行 0件）"
    )
    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        summary = page.locator("#sw-pocket-summary")
        page.wait_for_selector("#sw-pocket-controls:not([hidden])")
        page.locator("#sw-pocket-all").click()
        page.wait_for_function(
            "text => document.getElementById('sw-pocket-summary').textContent === text",
            arg=shown,
            timeout=_WAIT_MS,
        )
        # Still there on this page after it has asked about the job again.
        with page.expect_response("**/api/pocket/job"):
            page.evaluate("void window.__bunriWeb.refresh()")
        assert summary.text_content() == shown

        with page.expect_response("**/api/pocket/job") as first_answer:
            page.reload()
        assert first_answer.value.json()["job"]["status"] == outcome
        page.wait_for_selector("#sw-pocket-controls:not([hidden])")
        with page.expect_response("**/api/pocket/job"):
            page.evaluate("void window.__bunriWeb.refresh()")
        if outcome == "done":
            assert summary.is_hidden()
            assert summary.text_content() == ""
        else:
            assert summary.is_visible()
            assert summary.text_content() == shown


@_needs_browser
@pytest.mark.parametrize("supported", [False, True])
def test_pocket_all_result_mentions_an_unsupported_pocket(tmp_path, monkeypatch, supported):
    import base64

    import bunri.web.jobs as jobs_module
    from bunri.pocket.config import PocketConfig, save_config
    from bunri.pocket.service import BatchItem, BatchResult

    out_dir = tmp_path / "out"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))

    def finish_sync_all(*_args, progress=None, **_kwargs):
        batch = BatchResult(
            total=1, items=[BatchItem("Song", "done")], pan_split_supported=supported
        )
        if progress is not None:
            progress(batch, None)
        return batch

    monkeypatch.setattr(jobs_module, "sync_all", finish_sync_all)
    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        page.wait_for_selector("#sw-pocket-controls:not([hidden])")
        page.locator("#sw-pocket-all").click()
        page.wait_for_function(
            "document.getElementById('sw-pocket-summary').textContent === "
            "'全曲アップロード完了: 1件'",
            timeout=_WAIT_MS,
        )
        notice = page.locator("#sw-pocket-notice")
        if supported:
            assert notice.is_hidden()
            assert notice.text_content() == ""
        else:
            assert notice.is_visible()
            assert notice.text_content() == PAN_SPLIT_UNSUPPORTED_NOTICE
        assert page.locator("#sw-pocket-summary").text_content() == "全曲アップロード完了: 1件"


@_needs_browser
def test_single_pocket_result_mentions_an_unsupported_pocket(tmp_path):
    import base64

    from bunri.pocket.config import (
        PocketConfig,
        connection_fingerprint,
        read_config,
        save_config,
    )
    from bunri.web.jobs import song_id

    out_dir = tmp_path / "out"
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True)
    digest = "b" * 40
    (jobs_dir / "j-separate.json").write_text(json.dumps({
        "id": "j-separate",
        "digest": digest,
        "title": "Split Song",
        "target": "guitar",
        "status": "done",
        "created_at": "2026-09-05T00:00:00+00:00",
        "started_at": "2026-09-05T00:00:01+00:00",
        "finished_at": "2026-09-05T00:00:02+00:00",
        "error": None,
        "package": "Split Song/Split Song.guitar.player.html",
        "log": "web/logs/j-separate.log",
        "upload": "web/uploads/split.mp3",
    }), encoding="utf-8")
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))
    finished_job = {
        "id": "j-pocket-single",
        "kind": "pocket_single",
        "song_id": digest[:12],
        "status": "done",
        "created_at": "2026-09-05T00:00:03+00:00",
        "started_at": "2026-09-05T00:00:03+00:00",
        "finished_at": "2026-09-05T00:00:04+00:00",
        "elapsed_seconds": 1,
        "progress": None,
        "result": {
            "media_uploaded": 3, "media_skipped": 0,
            "manifest_updated": 1, "manifest_skipped": 0,
            "library_updated": 1, "library_skipped": 0,
            "pan_split_supported": False,
        },
        "error": None,
    }

    def mock_pocket(page):
        page.route("**/api/pocket/status", lambda route: route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({
                "connected": True,
                "connection_fingerprint": connection_fingerprint(read_config(out_dir)),
                "target_count": 1,
                "package_count": 1,
                "songs": [{
                    "web_song_id": song_id(digest),
                    "song_id": digest[:12],
                    "title": "Split Song",
                    "safe_name": "Split Song",
                    "state": "not_synced",
                    "can_sync": True,
                    "message": None,
                    "conflict": False,
                }],
            }),
        ))
        page.route("**/api/pocket/sync/*", lambda route: route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({"job_id": "j-pocket-single"}),
        ))
        page.route("**/api/jobs/j-pocket-single", lambda route: route.fulfill(
            status=200, content_type="application/json", body=json.dumps(finished_job),
        ))

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_pocket
    ) as page:
        page.wait_for_function(
            "document.querySelector('.sw-pocket-row button') && "
            "!document.querySelector('.sw-pocket-row button').disabled"
        )
        page.locator("button.sw-job-toggle").click()
        page.locator(".sw-pocket-row button").click()
        page.wait_for_function(
            "document.getElementById('sw-pocket-notice').hidden === false",
            timeout=_WAIT_MS,
        )
        assert page.locator("#sw-pocket-notice").text_content() == PAN_SPLIT_UNSUPPORTED_NOTICE
        assert page.locator("#sw-pocket-summary").is_hidden()


@_needs_browser
def test_pocket_all_failure_summary_renders_without_song_cards(tmp_path, monkeypatch):
    import base64

    import bunri.web.jobs as jobs_module
    from bunri.pocket.config import PocketConfig, save_config
    from bunri.pocket.service import BatchItem, BatchResult

    out_dir = tmp_path / "out"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))
    safe_message = "Pocket の同期に失敗しました。後で再実行してください。"

    def fail_sync_all(*_args, progress=None, **_kwargs):
        batch = BatchResult(
            total=3,
            legacy=[f"Legacy Song {index}" for index in range(101)],
            items=[
                BatchItem("Done Song", "done"),
                BatchItem("Failed Song", "error", error=safe_message),
                BatchItem("Pending Song", "pending"),
            ],
        )
        if progress is not None:
            progress(batch, None)
        return batch

    monkeypatch.setattr(jobs_module, "sync_all", fail_sync_all)
    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        page.wait_for_selector("#sw-pocket-controls:not([hidden])")
        assert page.locator("li.sw-job").count() == 0
        page.locator("#sw-pocket-all").click()
        page.wait_for_function(
            "document.getElementById('sw-pocket-summary').textContent.startsWith("
            "'全曲アップロード失敗:')",
            timeout=_WAIT_MS,
        )

        summary = page.locator("#sw-pocket-summary")
        assert summary.is_visible()
        assert summary.text_content() == (
            "全曲アップロード失敗: "
            f"{safe_message}（完了 1件 / 失敗 1件 / 未実行 1件）（再生成が必要 101件）"
        )
        assert summary.get_attribute("class").endswith("is-error")


@_needs_browser
def test_reloaded_page_resumes_running_batch_and_renders_its_result(tmp_path, monkeypatch):
    import base64

    import bunri.web.jobs as jobs_module
    from bunri.pocket.config import PocketConfig, save_config
    from bunri.pocket.service import BatchItem, BatchResult

    out_dir = tmp_path / "out"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))
    job_id = "j-pocket-reload"
    _write_pocket_all_record(
        out_dir,
        job_id=job_id,
        status="running",
        error=None,
        progress={
            "total": 2,
            "completed": 0,
            "current": "First Song",
            "legacy": [],
            "done": [],
            "failed": [],
            "pending": ["First Song", "Second Song"],
        },
    )
    started = threading.Event()
    release = threading.Event()

    def finish_sync_all(*_args, progress=None, **_kwargs):
        started.set()
        release.wait(timeout=_HOLD_SECONDS)
        batch = BatchResult(
            total=2,
            items=[BatchItem("First Song", "done"), BatchItem("Second Song", "done")],
        )
        if progress is not None:
            progress(batch, None)
        return batch

    monkeypatch.setattr(jobs_module, "sync_all", finish_sync_all)
    app = create_app(out_dir, runner=PageFakeRunner())
    assert started.wait(timeout=30)
    try:
        with _running_server(app) as base_url, _open_page(base_url) as page:
            page.reload()
            page.wait_for_function(
                "window.__bunriWeb && window.__bunriWeb.isPolling() === true",
                timeout=_WAIT_MS,
            )
            release.set()
            page.wait_for_function(
                "document.getElementById('sw-pocket-summary').textContent === "
                "'全曲アップロード完了: 2件'",
                timeout=_WAIT_MS,
            )
            assert page.locator("#sw-pocket-summary").is_visible()
            page.wait_for_function("window.__bunriWeb.isPolling() === false", timeout=_WAIT_MS)
    finally:
        release.set()


@_needs_browser
def test_reloaded_page_resumes_polling_before_the_remote_check_answers(tmp_path, monkeypatch):
    """An unreachable shelf costs one timeout per song. The reloaded page must
    pick a running batch back up without waiting for that."""
    import base64

    import bunri.web.app as app_module
    import bunri.web.jobs as jobs_module
    from bunri.pocket.config import PocketConfig, save_config
    from bunri.pocket.service import BatchItem, BatchResult

    out_dir = tmp_path / "out"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))
    _write_pocket_all_record(
        out_dir,
        job_id="j-pocket-slow-remote",
        status="running",
        error=None,
        progress={
            "total": 2,
            "completed": 0,
            "current": "First Song",
            "legacy": [],
            "done": [],
            "failed": [],
            "pending": ["First Song", "Second Song"],
        },
    )
    started = threading.Event()
    release = threading.Event()

    def blocking_sync_all(*_args, progress=None, **_kwargs):
        started.set()
        release.wait(timeout=_HOLD_SECONDS)
        batch = BatchResult(
            total=2,
            items=[BatchItem("First Song", "done"), BatchItem("Second Song", "done")],
        )
        if progress is not None:
            progress(batch, None)
        return batch

    def unreachable_inspect(*_args, **_kwargs):
        release.wait(timeout=_HOLD_SECONDS)
        return ()

    monkeypatch.setattr(jobs_module, "sync_all", blocking_sync_all)
    monkeypatch.setattr(app_module, "inspect_packages", unreachable_inspect)
    app = create_app(out_dir, runner=PageFakeRunner())
    assert started.wait(timeout=30)
    try:
        with _running_server(app) as base_url, _open_page(base_url) as page:
            page.wait_for_function(
                "window.__bunriWeb.isPolling() === true", timeout=_WAIT_MS
            )
            assert page.evaluate(
                "document.getElementById('sw-pocket-count').textContent"
            ) == "全曲アップロード: 0/2（First Song）"
    finally:
        release.set()


@_needs_browser
def test_reloaded_preflight_failure_summary_omits_empty_counts(tmp_path):
    import base64

    from bunri.pocket.config import PocketConfig, save_config

    out_dir = tmp_path / "out"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))
    safe_message = "ローカルパッケージを安全に同期できません。"
    _write_pocket_all_record(
        out_dir,
        job_id="j-pocket-preflight",
        status="error",
        error=safe_message,
        progress={
            "total": 0,
            "completed": 0,
            "current": None,
            "legacy": [],
            "done": [],
            "failed": [],
            "pending": [],
        },
    )

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        page.wait_for_function(
            "document.getElementById('sw-pocket-summary').textContent === "
            "'全曲アップロード失敗: ローカルパッケージを安全に同期できません。'",
            timeout=_WAIT_MS,
        )
        summary = page.locator("#sw-pocket-summary")
        assert summary.is_visible()
        assert "0件" not in summary.text_content()


@_needs_browser
def test_a_page_on_another_port_cannot_start_an_api_read(tmp_path, monkeypatch):
    """Also shows that the browser says where a request comes from over plain
    http to a loopback address, which the refusal relies on."""
    from fastapi import FastAPI
    from fastapi.responses import HTMLResponse
    from playwright.sync_api import sync_playwright

    import bunri.web.app as app_module
    from bunri.pocket.config import PocketConfig, save_config

    out_dir = tmp_path / "out"
    save_config(out_dir, PocketConfig("https://example.invalid", _FAKE_TOKEN))
    calls: list[Any] = []
    monkeypatch.setattr(app_module, "inspect_packages", lambda *args: calls.append(args) or ())
    app = create_app(out_dir, runner=PageFakeRunner())
    other = FastAPI()
    with _running_server(app) as base_url, _running_server(other) as other_url, sync_playwright() as pw:
        target = f"{base_url}/api/pocket/local"

        @other.get("/")
        def page_with_an_image() -> HTMLResponse:
            return HTMLResponse(f'<img src="{target}">')

        browser = pw.chromium.launch()
        try:
            page = browser.new_page()
            with page.expect_response(target, timeout=_WAIT_MS) as answer:
                page.goto(other_url + "/")
            assert answer.value.status == 403
            assert calls == []
            # The address itself works: opened by the user, it is answered.
            assert page.goto(target).status == 200
            assert len(calls) == 1
        finally:
            browser.close()


@_needs_browser
def test_upload_via_input_flows_through_to_a_player_link(tmp_path):
    runner = PageFakeRunner(delay=1.0)
    app = create_app(tmp_path / "out", runner=runner)
    with _running_server(app) as base_url, _open_page(base_url) as page:
        # No jobs yet -> polling is idle.
        assert page.evaluate("window.__bunriWeb.getJobs().length") == 0
        assert page.evaluate("window.__bunriWeb.isPolling()") is False

        audio_dir = tmp_path / "src"
        audio_dir.mkdir()
        audio_path = audio_dir / "テスト曲.mp3"
        audio_path.write_bytes(b"fake-audio-bytes")

        # Drag-and-drop is wired to the same file, but Playwright drives the
        # hidden <input type=file> directly -- the plan explicitly allows
        # this ("D&D 配線(input 経由で可)").
        page.set_input_files("#sw-file-input", str(audio_path))

        # The confirm panel appears with the filename stem as the default title.
        page.wait_for_selector("#sw-confirm:not([hidden])")
        assert page.input_value("#sw-title-input") == "テスト曲"
        assert page.locator('input[name="targets"]:checked').count() == 1
        assert page.locator('input[name="targets"]:checked').get_attribute("value") == "guitar"

        page.click("#sw-upload-btn")

        # Confirm panel closes; the job shows up in the list and polling
        # kicks in while it's queued/running.
        page.wait_for_function("document.getElementById('sw-confirm').hidden === true")
        page.wait_for_function("window.__bunriWeb.getJobs().length === 1")
        page.wait_for_function("window.__bunriWeb.isPolling() === true", timeout=_WAIT_MS)

        # Active songs start expanded.
        toggle = page.locator("button.sw-job-toggle")
        assert toggle.get_attribute("aria-expanded") == "true"
        assert page.locator(".sw-job-content").is_visible()

        badge = page.locator(".sw-target-row .sw-badge").first
        assert badge.text_content() in ("待機中", ) or "処理中" in badge.text_content()
        assert page.locator("a.sw-download-link").count() == 0

        # Once the fake runner finishes, a "プレイヤーを開く" link appears
        # and polling stops (no more active jobs).
        page.wait_for_selector("a.sw-open-link", timeout=_WAIT_MS)
        link = page.get_attribute("a.sw-open-link", "href")
        # package_url is percent-encoded (see web/app.py's _serialize_job).
        assert link == (
            "/packages/%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2/"
            "%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2.guitar.player.html"
        )
        assert page.get_attribute("a.sw-open-link", "target") == "_blank"
        assert page.get_attribute("a.sw-open-link", "rel") == "noopener"
        assert page.locator("a.sw-open-link").inner_text() == "プレイヤーを開く"

        download_toggle = page.locator("button.sw-download-toggle")
        assert download_toggle.count() == 1
        assert download_toggle.get_attribute("aria-expanded") == "false"
        assert download_toggle.text_content() == "ダウンロード▼"
        assert download_toggle.locator("svg.sw-download-icon use").get_attribute("href") == (
            "#sw-download-icon"
        )
        downloads = page.locator(".sw-downloads")
        assert download_toggle.get_attribute("aria-controls") == downloads.get_attribute("id")
        assert downloads.get_attribute("hidden") == ""
        assert downloads.is_hidden()
        download_links = page.locator("a.sw-download-link")
        assert download_links.count() == 4
        assert download_links.evaluate_all("links => links.every(link => !link.checkVisibility())")

        download_toggle.click()
        assert download_toggle.get_attribute("aria-expanded") == "true"
        assert downloads.get_attribute("hidden") is None
        assert downloads.is_visible()
        assert download_links.all_text_contents() == ["mp3", "wav", "mp3", "wav"]
        download_groups = page.locator(".sw-download-group")
        assert download_groups.count() == 2
        assert download_groups.locator(".sw-download-label").all_text_contents() == [
            "ギターのみ", "ギターなし",
        ]
        assert download_groups.locator("svg.sw-download-icon").count() == 0
        assert download_links.evaluate_all(
            "links => links.map(link => link.getAttribute('href'))"
        ) == [
            (
                "/packages/%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2/"
                "%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2.guitar.mp3"
            ),
            (
                "/packages/%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2/"
                "%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2.guitar.wav"
            ),
            (
                "/packages/%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2/"
                "%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2.guitar.backing.mp3"
            ),
            (
                "/packages/%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2/"
                "%E3%83%86%E3%82%B9%E3%83%88%E6%9B%B2.guitar.backing.wav"
            ),
        ]
        assert download_links.evaluate_all(
            "links => links.map(link => link.getAttribute('download'))"
        ) == [
            "テスト曲_ギターのみ.mp3",
            "テスト曲_ギターのみ.wav",
            "テスト曲_ギターなし.mp3",
            "テスト曲_ギターなし.wav",
        ]
        assert download_links.evaluate_all(
            "links => links.map(link => link.getAttribute('aria-label'))"
        ) == [
            "ギターのみをmp3でダウンロード",
            "ギターのみをwavでダウンロード",
            "ギターなしをmp3でダウンロード",
            "ギターなしをwavでダウンロード",
        ]
        assert "original.mp3" not in page.locator("li.sw-job").inner_html()

        page.evaluate(
            "window.__downloadToggleBeforeRefresh = "
            "document.querySelector('button.sw-download-toggle')"
        )
        page.evaluate("window.__bunriWeb.refresh()")
        page.wait_for_function(
            "window.__downloadToggleBeforeRefresh && "
            "!window.__downloadToggleBeforeRefresh.isConnected"
        )
        download_toggle = page.locator("button.sw-download-toggle")
        downloads = page.locator(".sw-downloads")
        assert download_toggle.get_attribute("aria-expanded") == "true"
        assert downloads.is_visible()

        page.wait_for_function("window.__bunriWeb.isPolling() === false", timeout=_WAIT_MS)

        final_badge = page.locator(".sw-target-row .sw-badge").first
        assert final_badge.text_content() == "完了"

        # Finishing does not collapse a song that was already open. A page
        # reload forgets in-memory state and applies the initial-state rule,
        # so this completed-only song then starts collapsed.
        assert toggle.get_attribute("aria-expanded") == "true"
        page.reload()
        page.wait_for_function("window.__bunriWeb.getJobs().length === 1")
        toggle = page.locator("button.sw-job-toggle")
        assert toggle.get_attribute("aria-expanded") == "false"
        assert page.locator(".sw-job-content").is_hidden()
        summary_badge = page.locator(".sw-job-summary .sw-summary-badge")
        assert summary_badge.is_visible()
        assert summary_badge.text_content() == "ギター"
        assert summary_badge.get_attribute("aria-label") == "ギター 完了"


@_needs_browser
def test_song_toggle_survives_polling_redraw(tmp_path):
    runner = PageFakeRunner(delay=4.0)
    app = create_app(tmp_path / "out", runner=runner)
    with _running_server(app) as base_url, _open_page(base_url) as page:
        audio_path = tmp_path / "long-song.mp3"
        audio_path.write_bytes(b"fake-audio-bytes")
        page.set_input_files("#sw-file-input", str(audio_path))
        page.wait_for_selector("#sw-confirm:not([hidden])")
        page.click("#sw-upload-btn")
        page.wait_for_function("window.__bunriWeb.getJobs().length === 1")
        page.wait_for_function(
            "window.__bunriWeb.getJobs()[0].status === 'running'",
            timeout=_WAIT_MS,
        )

        toggle = page.locator("button.sw-job-toggle")
        assert toggle.get_attribute("aria-expanded") == "true"
        toggle.click()
        assert toggle.get_attribute("aria-expanded") == "false"
        assert page.locator(".sw-job-content").is_hidden()
        summary_badge = page.locator(".sw-job-summary .sw-summary-badge")
        assert summary_badge.text_content().startswith("ギター 処理中 (")
        assert summary_badge.text_content().endswith(")")

        page.evaluate(
            "window.__toggleBeforePoll = document.querySelector('button.sw-job-toggle')"
        )
        page.wait_for_function(
            "window.__toggleBeforePoll && !window.__toggleBeforePoll.isConnected",
            timeout=_WAIT_MS,
        )
        assert toggle.get_attribute("aria-expanded") == "false"

        # Clicking the rebuilt heading opens and closes it in both directions.
        toggle.click()
        assert toggle.get_attribute("aria-expanded") == "true"
        toggle.click()
        assert toggle.get_attribute("aria-expanded") == "false"

        # A native button is keyboard-operable; Enter opens it again.
        toggle.press("Enter")
        assert toggle.get_attribute("aria-expanded") == "true"


@_needs_browser
def test_song_toggle_focus_survives_polling_redraw(tmp_path):
    runner = PageFakeRunner(delay=4.0)
    app = create_app(tmp_path / "out", runner=runner)
    with _running_server(app) as base_url, _open_page(base_url) as page:
        audio_path = tmp_path / "focus-song.mp3"
        audio_path.write_bytes(b"fake-audio-bytes")
        page.set_input_files("#sw-file-input", str(audio_path))
        page.wait_for_selector("#sw-confirm:not([hidden])")
        page.click("#sw-upload-btn")
        page.wait_for_function("window.__bunriWeb.getJobs().length === 1")
        page.wait_for_function(
            "window.__bunriWeb.getJobs()[0].status === 'running'",
            timeout=_WAIT_MS,
        )

        toggle = page.locator("button.sw-job-toggle")
        song_id = page.locator("li.sw-job").get_attribute("data-song-id")
        toggle.focus()
        assert toggle.evaluate("button => document.activeElement === button")

        page.evaluate(
            "window.__focusedToggleBeforePoll = "
            "document.querySelector('button.sw-job-toggle')"
        )
        page.wait_for_function(
            "window.__focusedToggleBeforePoll && "
            "!window.__focusedToggleBeforePoll.isConnected",
            timeout=_WAIT_MS,
        )
        assert page.evaluate(
            "songId => {"
            "  const active = document.activeElement;"
            "  const card = active && active.closest('li.sw-job');"
            "  return active && active.matches('button.sw-job-toggle') && "
            "    card && card.dataset.songId === songId;"
            "}",
            song_id,
        )

        before = toggle.get_attribute("aria-expanded")
        page.keyboard.press("Enter")
        assert toggle.get_attribute("aria-expanded") != before


@_needs_browser
def test_download_toggle_focus_survives_partial_completion_polling_redraw(tmp_path):
    class TargetDelayRunner(PageFakeRunner):
        def __call__(
            self,
            upload_path: Path,
            out_dir: Path,
            title: str,
            target: str,
            log_path: Path,
        ) -> int:
            self.delay = 0.1 if target == "guitar" else 5.0
            return super().__call__(upload_path, out_dir, title, target, log_path)

    app = create_app(tmp_path / "out", runner=TargetDelayRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        _upload_from_page(
            page,
            tmp_path / "partial-focus-song.mp3",
            targets=("guitar", "vocals"),
        )
        page.wait_for_function(
            "window.__bunriWeb.getJobs().some(function (j) { "
            "  return j.target === 'guitar' && j.status === 'done'; "
            "}) && window.__bunriWeb.getJobs().some(function (j) { "
            "  return j.target === 'vocals' && j.status === 'running'; "
            "})",
            timeout=_WAIT_MS,
        )

        download_toggle = page.locator(
            '.sw-target-block[data-target="guitar"] button.sw-download-toggle'
        )
        download_toggle.click()
        download_toggle.focus()
        job_id = download_toggle.get_attribute("data-job-id")
        assert job_id
        assert download_toggle.get_attribute("aria-expanded") == "true"
        assert download_toggle.evaluate("button => document.activeElement === button")

        page.evaluate(
            "window.__focusedDownloadToggleBeforePoll = "
            "document.querySelector("
            "  '.sw-target-block[data-target=\"guitar\"] button.sw-download-toggle'"
            ")"
        )
        page.wait_for_function(
            "window.__focusedDownloadToggleBeforePoll && "
            "!window.__focusedDownloadToggleBeforePoll.isConnected",
            timeout=_WAIT_MS,
        )
        assert page.evaluate(
            "jobId => {"
            "  const active = document.activeElement;"
            "  return active && active.matches('button.sw-download-toggle') && "
            "    active.dataset.jobId === jobId && "
            "    active.getAttribute('aria-expanded') === 'true';"
            "}",
            job_id,
        )


def _show_left_right_download_groups(page, tmp_path):
    _upload_from_page(page, tmp_path / "lr-song.mp3")
    page.wait_for_selector("a.sw-open-link", timeout=_WAIT_MS)

    def with_left_right_tracks(route):
        response = route.fetch()
        songs = response.json()
        for song in songs:
            for target in song["targets"]:
                if not target["downloads"]:
                    continue
                for track, label in (("left", "L のみ"), ("right", "R のみ")):
                    target["downloads"].append({
                        "track": track,
                        "label": label,
                        "files": [
                            {
                                "format": audio_format,
                                "url": f"/packages/lr/lr.guitar.{track}.{audio_format}",
                                "filename": f"lr_{label}.{audio_format}",
                            }
                            for audio_format in ("mp3", "wav")
                        ],
                    })
        route.fulfill(response=response, json=songs)

    page.route("**/api/songs", with_left_right_tracks)
    page.evaluate("window.__bunriWeb.refresh()")
    page.wait_for_function(
        "document.querySelectorAll('.sw-download-group').length === 4",
        timeout=_WAIT_MS,
    )
    return page.locator(".sw-download-group")


@_needs_browser
def test_download_groups_form_two_aligned_columns_and_stay_inside_the_card(tmp_path):
    app = create_app(tmp_path / "out", runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        groups = _show_left_right_download_groups(page, tmp_path)
        assert groups.locator(".sw-download-label").all_text_contents() == [
            "ギターのみ", "ギターなし", "L のみ", "R のみ",
        ]

        page.locator("button.sw-download-toggle").click()
        assert page.locator(".sw-downloads").is_visible()

        def boxes():
            return groups.evaluate_all(
                "groups => groups.map(group => {"
                "  const box = group.getBoundingClientRect();"
                "  return { x: box.x, y: box.y, width: box.width };"
                "})"
            )

        wide = boxes()
        assert wide[0]["x"] == wide[2]["x"]
        assert wide[1]["x"] == wide[3]["x"]
        assert wide[0]["x"] < wide[1]["x"]
        assert wide[0]["width"] == wide[2]["width"]
        assert wide[1]["width"] == wide[3]["width"]
        assert wide[0]["y"] == wide[1]["y"]
        assert wide[2]["y"] == wide[3]["y"]
        assert wide[0]["y"] < wide[2]["y"]

        page.set_viewport_size({"width": 400, "height": 800})
        narrow = boxes()
        assert len({box["x"] for box in narrow}) == 1
        assert [box["y"] for box in narrow] == sorted(box["y"] for box in narrow)
        assert len({box["y"] for box in narrow}) == 4
        assert page.evaluate(
            "document.documentElement.scrollWidth <= document.documentElement.clientWidth"
        )

        overflows = []
        for width in range(320, 901, 8):
            page.set_viewport_size({"width": width, "height": 800})
            overflow = page.evaluate(
                "() => {"
                "  const card = document.querySelector('.sw-download-group').closest('li');"
                "  const cardRight = card.getBoundingClientRect().right;"
                "  const groupsRight = Math.max(..."
                "    [...document.querySelectorAll('.sw-download-group')]"
                "      .map(group => group.getBoundingClientRect().right));"
                "  const root = document.documentElement;"
                "  return {"
                "    groupsOverCard: groupsRight - cardRight,"
                "    pageOverflow: root.scrollWidth - root.clientWidth,"
                "  };"
                "}"
            )
            if overflow["groupsOverCard"] > 0 or overflow["pageOverflow"] > 0:
                overflows.append((width, overflow))
        assert overflows == []


@_needs_browser
def test_download_groups_stay_inside_the_card_when_only_the_text_size_grows(tmp_path):
    app = create_app(tmp_path / "out", runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        groups = _show_left_right_download_groups(page, tmp_path)
        page.locator("button.sw-download-toggle").click()
        assert page.locator(".sw-downloads").is_visible()

        def column_xs():
            return groups.evaluate_all(
                "groups => groups.map(group => group.getBoundingClientRect().x)"
            )

        def clipped():
            return page.evaluate(
                "() => {"
                "  const card = document.querySelector('.sw-download-group').closest('li');"
                "  const cardRight = card.getBoundingClientRect().right;"
                "  const clipped = [];"
                "  for (const group of document.querySelectorAll('.sw-download-group')) {"
                "    const groupRight = group.getBoundingClientRect().right;"
                "    const links = group.querySelectorAll('a.sw-download-link');"
                "    const lastLinkRight = links[links.length - 1].getBoundingClientRect().right;"
                "    if (groupRight > cardRight || lastLinkRight > groupRight) {"
                "      clipped.push({"
                "        track: group.dataset.track,"
                "        groupOverCard: groupRight - cardRight,"
                "        linkOverGroup: lastLinkRight - groupRight,"
                "      });"
                "    }"
                "  }"
                "  return clipped;"
                "}"
            )

        page.set_viewport_size({"width": 900, "height": 800})
        xs = column_xs()
        assert xs[0] == xs[2] and xs[1] == xs[3] and xs[0] < xs[1]

        failures = []
        for width in (900, 1200):
            page.set_viewport_size({"width": width, "height": 800})
            for font_size in (20, 24, 32):
                page.evaluate(f"document.documentElement.style.fontSize = '{font_size}px'")
                found = clipped()
                if found:
                    failures.append((width, font_size, found))
        assert failures == []

        page.set_viewport_size({"width": 900, "height": 800})
        page.evaluate("document.documentElement.style.fontSize = '32px'")
        assert len(set(column_xs())) == 1


@_needs_browser
def test_dragover_highlights_dropzone(tmp_path):
    app = create_app(tmp_path / "out", runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        page.evaluate(
            "document.getElementById('sw-dropzone')"
            ".dispatchEvent(new Event('dragover', {bubbles: true, cancelable: true}))"
        )
        assert "is-dragover" in page.get_attribute("#sw-dropzone", "class")

        page.evaluate(
            "document.getElementById('sw-dropzone')"
            ".dispatchEvent(new Event('dragleave', {bubbles: true, cancelable: true}))"
        )
        assert "is-dragover" not in page.get_attribute("#sw-dropzone", "class")


@_needs_browser
def test_conflicting_package_target_uses_a_neutral_conflict_badge(tmp_path):
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    digest = "a" * 40
    for name in ("First", "Second"):
        package = out_dir / name
        package.mkdir()
        write_package_metadata(
            package / ".bunri-package.json",
            PackageMetadata(
                name,
                name,
                SourceIdentity("sha1", digest, digest[:12]),
                (TargetMetadata("guitar", ("mp3",)),),
            ),
        )

    app = create_app(out_dir, runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        page.wait_for_selector("button.sw-job-toggle")
        page.click("button.sw-job-toggle")
        page.wait_for_selector(".sw-target-row .sw-badge")
        badge = page.locator(".sw-target-row .sw-badge")
        assert badge.text_content() == "競合中"
        assert badge.get_attribute("class").endswith("sw-badge-queued")
        assert page.locator("a.sw-open-link, a.sw-download-link").count() == 0


@_needs_browser
def test_failed_job_shows_collapsible_log_tail(tmp_path):
    runner = PageFakeRunner(write_player=False, returncode=1)
    app = create_app(tmp_path / "out", runner=runner)
    with _running_server(app) as base_url, _open_page(base_url) as page:
        audio_dir = tmp_path / "src"
        audio_dir.mkdir()
        audio_path = audio_dir / "fail.mp3"
        audio_path.write_bytes(b"whatever")

        page.set_input_files("#sw-file-input", str(audio_path))
        page.wait_for_selector("#sw-confirm:not([hidden])")
        page.click("#sw-upload-btn")

        page.wait_for_selector(".sw-target-row .sw-badge-error", timeout=_WAIT_MS)
        assert "失敗" in page.locator(".sw-target-row .sw-badge-error").text_content()

        details = page.locator("details.sw-error-details")
        assert details.count() == 1
        assert details.get_attribute("open") is None  # collapsed by default
        details.locator("summary").click()
        assert "fake run" in details.locator("pre").text_content()


@_needs_browser
def test_target_selection_is_required_and_multiple_targets_render_in_one_song(tmp_path):
    runner = PageFakeRunner()
    app = create_app(tmp_path / "out", runner=runner)
    with _running_server(app) as base_url, _open_page(base_url) as page:
        audio_path = tmp_path / "band.mp3"
        audio_path.write_bytes(b"band-audio")
        page.set_input_files("#sw-file-input", str(audio_path))
        page.wait_for_selector("#sw-confirm:not([hidden])")
        assert page.locator('input[name="targets"]').evaluate_all(
            "inputs => inputs.map(input => input.value)"
        ) == ["guitar", "bass", "drums", "vocals", "piano"]

        page.uncheck('input[name="targets"][value="guitar"]')
        assert page.locator("#sw-upload-btn").is_disabled()
        page.check('input[name="targets"][value="vocals"]')
        page.check('input[name="targets"][value="drums"]')
        assert page.locator("#sw-upload-btn").is_enabled()
        page.click("#sw-upload-btn")

        page.wait_for_function("window.__bunriWeb.getSongs().length === 1")
        page.wait_for_selector('.sw-target-row[data-target="vocals"] a.sw-open-link', timeout=_WAIT_MS)
        page.wait_for_selector('.sw-target-row[data-target="drums"] a.sw-open-link', timeout=_WAIT_MS)
        assert page.locator("li.sw-job").count() == 1
        assert page.locator(".sw-target-row").count() == 2
        assert page.locator('.sw-target-row[data-target="vocals"] .sw-target-label').text_content() == "ボーカル"
        vocals = page.locator('.sw-target-block[data-target="vocals"]')
        drums = page.locator('.sw-target-block[data-target="drums"]')
        vocals_toggle = vocals.locator("button.sw-download-toggle")
        drums_toggle = drums.locator("button.sw-download-toggle")
        assert vocals_toggle.get_attribute("aria-expanded") == "false"
        assert drums_toggle.get_attribute("aria-expanded") == "false"
        assert vocals.locator("a.sw-download-link").count() == 4
        assert drums.locator("a.sw-download-link").count() == 4
        assert vocals.locator(".sw-download-group").count() == 2
        assert drums.locator(".sw-download-group").count() == 2
        assert vocals.locator(".sw-downloads").is_hidden()
        assert drums.locator(".sw-downloads").is_hidden()
        vocals_toggle.click()
        assert vocals_toggle.get_attribute("aria-expanded") == "true"
        assert drums_toggle.get_attribute("aria-expanded") == "false"
        assert vocals.locator(".sw-downloads").is_visible()
        assert drums.locator(".sw-downloads").is_hidden()
        assert vocals.locator(".sw-download-label").all_text_contents() == [
            "ボーカルのみ", "ボーカルなし",
        ]
        assert drums.locator(".sw-download-label").all_text_contents() == [
            "ドラムのみ", "ドラムなし",
        ]
        assert vocals.locator("a.sw-download-link").evaluate_all(
            "links => links.map(link => link.getAttribute('href'))"
        ) == [
            "/packages/band/band.vocals.mp3",
            "/packages/band/band.vocals.wav",
            "/packages/band/band.vocals.backing.mp3",
            "/packages/band/band.vocals.backing.wav",
        ]
        assert drums.locator("a.sw-download-link").evaluate_all(
            "links => links.map(link => link.getAttribute('href'))"
        ) == [
            "/packages/band/band.drums.mp3",
            "/packages/band/band.drums.wav",
            "/packages/band/band.drums.backing.mp3",
            "/packages/band/band.drums.backing.wav",
        ]
        assert [call["target"] for call in runner.calls] == ["drums", "vocals"]


@_needs_browser
def test_polling_recovers_after_a_failed_fetch(tmp_path):
    """One failed /api/songs poll (e.g. the server restarting mid-job -- the
    exact recovery scenario the job store is built for) must not kill the
    poll chain: the page has to keep retrying and eventually show the done
    state."""
    runner = PageFakeRunner(delay=1.5)
    app = create_app(tmp_path / "out", runner=runner)
    with _running_server(app) as base_url, _open_page(base_url) as page:
        audio_path = tmp_path / "song.mp3"
        audio_path.write_bytes(b"fake-audio-bytes")
        page.set_input_files("#sw-file-input", str(audio_path))
        page.wait_for_selector("#sw-confirm:not([hidden])")
        page.click("#sw-upload-btn")
        page.wait_for_function("window.__bunriWeb.getJobs().length === 1")

        # Fail exactly one poll while the job is still running, then let the
        # rest through.
        state = {"failed": False}

        def route_handler(route):
            if not state["failed"]:
                state["failed"] = True
                route.abort()
            else:
                route.continue_()

        page.route("**/api/songs", route_handler)
        page.wait_for_function(
            "window.__bunriWeb.getJobs().some(function (j) { return j.status === 'done'; })",
            timeout=_WAIT_MS,
        )
        assert state["failed"], "the test never actually exercised a failed fetch"


@_needs_browser
def test_active_song_delete_button_is_disabled(tmp_path):
    runner = PageFakeRunner(delay=4.0)
    app = create_app(tmp_path / "out", runner=runner)
    with _running_server(app) as base_url, _open_page(base_url) as page:
        _upload_from_page(page, tmp_path / "active.mp3")
        page.wait_for_function(
            "window.__bunriWeb.getJobs().some(function (j) { return j.status === 'running'; })",
            timeout=_WAIT_MS,
        )
        button = page.locator("button.sw-delete-song-btn")
        assert button.is_visible()
        assert button.is_disabled()


@_needs_browser
def test_delete_dialog_content_and_cancel_restore_focus_after_redraw(tmp_path):
    app = create_app(tmp_path / "out", runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        _upload_from_page(page, tmp_path / "Band Practice.mp3", targets=("guitar", "vocals"))
        page.wait_for_function(
            "window.__bunriWeb.getJobs().length === 2 && "
            "window.__bunriWeb.getJobs().every(function (j) { return j.status === 'done'; })",
            timeout=_WAIT_MS,
        )
        delete_button = page.locator("button.sw-delete-song-btn")
        assert delete_button.evaluate(
            "button => button.closest('.sw-job-content').lastElementChild.contains(button)"
        )
        delete_button.click()
        dialog = page.locator("#sw-delete-dialog")
        assert dialog.evaluate("dialog => dialog.open")
        assert page.locator("#sw-delete-song-name").text_content() == "Band Practice"
        assert page.locator("#sw-delete-targets").text_content() == "2楽器: ギター、ボーカル"
        summary = page.locator(".sw-delete-summary").text_content()
        assert "練習パッケージ" in summary
        assert "全ジョブ履歴とログ" in summary
        assert "共有していないアップロード元とキャッシュ" in summary
        assert "web/uploads" not in dialog.text_content()

        # Rebuild the card while the modal is open; cancel must find the new
        # button for the same song instead of retaining a stale DOM node.
        page.evaluate("window.__bunriWeb.refresh()")
        page.wait_for_timeout(100)
        page.click("#sw-delete-cancel")
        assert not dialog.evaluate("dialog => dialog.open")
        assert page.locator("li.sw-job").count() == 1
        assert page.locator("button.sw-delete-song-btn").evaluate(
            "button => document.activeElement === button"
        )


@_needs_browser
def test_delete_dialog_prevents_duplicate_submit_and_recovers_from_api_error(tmp_path):
    app = create_app(tmp_path / "out", runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        _upload_from_page(page, tmp_path / "retry.mp3")
        page.wait_for_function(
            "window.__bunriWeb.getJobs()[0] && window.__bunriWeb.getJobs()[0].status === 'done'",
            timeout=_WAIT_MS,
        )
        page.click("button.sw-delete-song-btn")
        page.evaluate(
            "window.__realFetch = window.fetch; window.__deleteFetchCount = 0; "
            "window.fetch = function (url, options) { "
            "  if (options && options.method === 'DELETE') { "
            "    window.__deleteFetchCount += 1; "
            "    return new Promise(function (resolve) { window.__resolveDelete = resolve; }); "
            "  } "
            "  return window.__realFetch(url, options); "
            "};"
        )
        page.evaluate(
            "document.getElementById('sw-delete-confirm').click(); "
            "document.getElementById('sw-delete-confirm').click();"
        )
        assert page.evaluate("window.__deleteFetchCount") == 1
        assert page.locator("#sw-delete-confirm").text_content() == "削除中…"
        assert page.locator("#sw-delete-confirm").is_disabled()
        assert page.locator("#sw-delete-cancel").is_disabled()
        page.keyboard.press("Escape")
        assert page.locator("#sw-delete-dialog").evaluate("dialog => dialog.open")

        page.evaluate(
            "window.__resolveDelete({ok: false, status: 500, "
            "json: function () { return Promise.resolve({detail: '削除できませんでした'}); }});"
        )
        page.wait_for_function(
            "document.getElementById('sw-delete-error').textContent === '削除できませんでした'"
        )
        assert page.locator("#sw-delete-confirm").is_enabled()
        assert page.locator("#sw-delete-cancel").is_enabled()
        assert page.locator("#sw-delete-confirm").text_content() == "削除する"
        assert page.locator("li.sw-job").count() == 1


@_needs_browser
def test_successful_delete_closes_dialog_updates_empty_state_and_focus(tmp_path):
    app = create_app(tmp_path / "out", runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        _upload_from_page(page, tmp_path / "gone.mp3")
        page.wait_for_function(
            "window.__bunriWeb.getJobs()[0] && window.__bunriWeb.getJobs()[0].status === 'done'",
            timeout=_WAIT_MS,
        )
        page.click("button.sw-delete-song-btn")
        page.click("#sw-delete-confirm")
        page.wait_for_function("window.__bunriWeb.getSongs().length === 0", timeout=_WAIT_MS)
        assert not page.locator("#sw-delete-dialog").evaluate("dialog => dialog.open")
        assert page.locator("li.sw-job").count() == 0
        assert page.locator("#sw-empty").is_visible()
        assert page.locator("#sw-songs-heading").evaluate(
            "heading => document.activeElement === heading"
        )


@_needs_browser
def test_local_only_delete_refreshes_remote_only_tracks(tmp_path):
    import base64

    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config

    out_dir = tmp_path / "out"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://example.invalid", token)
    save_config(out_dir, config)
    status_state = {"calls": 0, "web_song_id": None}
    pocket_song_id = "a" * 12

    def serve_pocket_status(page):
        def handler(route):
            status_state["calls"] += 1
            web_song_id = status_state["web_song_id"]
            deleted = status_state["calls"] >= 3
            songs = [] if web_song_id is None or deleted else [{
                "web_song_id": web_song_id,
                "song_id": pocket_song_id,
                "title": "Shelf Song",
                "safe_name": "Shelf Song",
                "state": "synced",
                "can_sync": False,
                "message": None,
                "conflict": False,
                "can_delete": True,
            }]
            remote_only = (
                [{"song_id": pocket_song_id, "title": "Shelf Song"}]
                if deleted else []
            )
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "connection_fingerprint": connection_fingerprint(config),
                    "target_count": len(songs),
                    "package_count": len(songs),
                    "songs": songs,
                    "remote_only": remote_only,
                }),
            )

        page.route("**/api/pocket/status", handler)

    app = create_app(out_dir, runner=PageFakeRunner(delay=1.0))
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=serve_pocket_status
    ) as page:
        page.wait_for_function("document.getElementById('sw-pocket-controls').hidden === false")
        _wait_until(page, lambda: status_state["calls"] >= 1)
        assert status_state["calls"] == 1

        _upload_from_page(page, tmp_path / "Shelf Song.mp3")
        page.wait_for_function(
            "window.__bunriWeb.getJobs()[0] && "
            "['queued', 'running'].includes(window.__bunriWeb.getJobs()[0].status)",
            timeout=_WAIT_MS,
        )
        status_state["web_song_id"] = page.evaluate("window.__bunriWeb.getSongs()[0].id")
        page.wait_for_function(
            "window.__bunriWeb.getJobs()[0].status === 'done' && "
            "document.querySelector('.sw-pocket-row .sw-badge').textContent === 'Pocket にある'",
            timeout=_WAIT_MS,
        )
        assert status_state["calls"] == 2

        page.click("button.sw-delete-song-btn")
        assert page.locator("#sw-delete-pocket-option").is_visible()
        assert not page.locator("#sw-delete-pocket").is_checked()
        page.click("#sw-delete-confirm")

        page.wait_for_selector("#sw-remote-only:not([hidden])", timeout=_WAIT_MS)
        assert page.locator(".sw-remote-only-item").count() == 1
        assert page.locator(".sw-remote-only-item span").first.text_content() == "Shelf Song"
        assert page.locator(".sw-remote-only-id").text_content() == pocket_song_id
        assert status_state["calls"] == 3


@_needs_browser
def test_pocket_delete_uses_connection_fingerprint_captured_by_dialog(tmp_path):
    import base64

    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config

    out_dir = tmp_path / "out"
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://shelf-a.invalid", token)
    save_config(out_dir, config)
    displayed_fingerprint = connection_fingerprint(config)
    status_state = {
        "calls": 0,
        "web_song_id": None,
        "fingerprint": displayed_fingerprint,
    }

    def mock_requests(page):
        def status_handler(route):
            status_state["calls"] += 1
            web_song_id = status_state["web_song_id"]
            songs = [] if web_song_id is None else [{
                "web_song_id": web_song_id,
                "song_id": "a" * 12,
                "title": "Bound Shelf Song",
                "safe_name": "Bound Shelf Song",
                "state": "synced",
                "can_sync": False,
                "message": None,
                "conflict": False,
                "can_delete": True,
            }]
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({
                    "connected": True,
                    "connection_fingerprint": status_state["fingerprint"],
                    "target_count": len(songs),
                    "package_count": len(songs),
                    "songs": songs,
                    "remote_only": [],
                }),
            )

        page.route("**/api/pocket/status", status_handler)
        page.route(
            "**/api/songs/*",
            lambda route: route.fulfill(
                status=409,
                content_type="application/json",
                body=json.dumps({"detail": "test rejection"}),
            ) if route.request.method == "DELETE" else route.continue_(),
        )

    app = create_app(out_dir, runner=PageFakeRunner(delay=1.0))
    with _running_server(app) as base_url, _open_page(
        base_url, before_goto=mock_requests
    ) as page:
        _upload_from_page(page, tmp_path / "Bound Shelf Song.mp3")
        page.wait_for_function(
            "window.__bunriWeb.getSongs()[0] && "
            "['queued', 'running'].includes(window.__bunriWeb.getJobs()[0].status)",
            timeout=_WAIT_MS,
        )
        status_state["web_song_id"] = page.evaluate("window.__bunriWeb.getSongs()[0].id")
        page.wait_for_function(
            "window.__bunriWeb.getJobs()[0].status === 'done' && "
            "document.querySelector('.sw-pocket-row .sw-badge').textContent === 'Pocket にある'",
            timeout=_WAIT_MS,
        )

        page.click("button.sw-delete-song-btn")
        page.check("#sw-delete-pocket")
        status_state["fingerprint"] = "b" * 64
        with page.expect_response("**/api/pocket/status"):
            page.evaluate("document.getElementById('sw-pocket-refresh').click()")

        with page.expect_request(
            lambda request: request.method == "DELETE" and "/api/songs/" in request.url
        ) as request_info:
            page.click("#sw-delete-confirm")

        request_url = request_info.value.url
        assert "pocket=true" in request_url
        assert f"pocket_fingerprint={displayed_fingerprint}" in request_url


@_needs_browser
def test_local_delete_ignores_older_pocket_status_response(tmp_path, monkeypatch):
    import base64

    import bunri.web.app as app_module
    from bunri.pocket.config import PocketConfig, save_config
    from bunri.pocket.service import LibraryTrack, PackageStatus, RemoteStatus

    out_dir = tmp_path / "out"
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True)
    digest = "a" * 40
    pocket_song_id = digest[:12]
    package = out_dir / "Shelf Song"
    package.mkdir()
    (package / "Shelf Song.guitar.player.html").write_text(
        "<html><body>player ok</body></html>", encoding="utf-8"
    )
    (jobs_dir / "j-separate.json").write_text(json.dumps({
        "id": "j-separate",
        "digest": digest,
        "title": "Shelf Song",
        "target": "guitar",
        "status": "done",
        "created_at": "2026-09-08T00:00:00+00:00",
        "started_at": "2026-09-08T00:00:01+00:00",
        "finished_at": "2026-09-08T00:00:02+00:00",
        "error": None,
        "package": "Shelf Song/Shelf Song.guitar.player.html",
        "log": None,
        "upload": None,
    }), encoding="utf-8")
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(out_dir, PocketConfig("https://example.invalid", token))

    first_started = threading.Event()
    release_first = threading.Event()
    status_calls = 0

    def inspect_with_delayed_first_response(_out_dir, client):
        nonlocal status_calls
        if client is None:
            # /api/pocket/local: the page's network-free lookup, not a check.
            return ()
        status_calls += 1
        if status_calls == 1:
            first_started.set()
            release_first.wait(timeout=_HOLD_SECONDS)
            return (PackageStatus(
                "Shelf Song",
                "Shelf Song",
                pocket_song_id,
                digest,
                RemoteStatus("synced", False),
            ),)
        return ()

    monkeypatch.setattr(app_module, "inspect_packages", inspect_with_delayed_first_response)
    monkeypatch.setattr(
        app_module,
        "list_library_tracks",
        lambda *_args, **_kwargs: (LibraryTrack(pocket_song_id, "Shelf Song"),),
    )

    app = create_app(out_dir, runner=PageFakeRunner())
    try:
        with _running_server(app) as base_url, _open_page(base_url) as page:
            assert first_started.wait(timeout=30)
            page.wait_for_selector("#sw-pocket-controls:not([hidden])")

            fresh_status_calls = 0

            def serve_fresh_status(route):
                nonlocal fresh_status_calls
                fresh_status_calls += 1
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({
                        "connected": True,
                        "target_count": 0,
                        "package_count": 0,
                        "songs": [],
                        "remote_only": [{
                            "song_id": pocket_song_id,
                            "title": "Shelf Song",
                        }],
                    }),
                )

            page.route("**/api/pocket/status", serve_fresh_status)
            page.click("button.sw-job-toggle")
            page.click("button.sw-delete-song-btn")
            page.click("#sw-delete-confirm")

            page.wait_for_function("window.__bunriWeb.getSongs().length === 0", timeout=_WAIT_MS)
            assert fresh_status_calls == 0

            with page.expect_response("**/api/pocket/status") as old_response:
                release_first.set()
            old_response.value.finished()

            page.wait_for_selector("#sw-remote-only:not([hidden])", timeout=_WAIT_MS)
            assert fresh_status_calls == 1
            assert page.locator("#sw-remote-only").is_visible()
            assert page.locator(".sw-remote-only-item").count() == 1
            assert page.locator(".sw-remote-only-id").text_content() == pocket_song_id
            assert re.fullmatch(
                r"出力先の全パッケージ 0件中、同期対象 0件 · \d{2}:\d{2} に更新",
                page.locator("#sw-pocket-count").text_content(),
            )
    finally:
        release_first.set()


# ---------------------------------------------------------------------------
# Pocket settings from the page: connect, change, disconnect
#
# The Pocket is the loopback fake from tests/pocket_fake.py, reached by the
# real server with the real HTTP client. That the requests succeed at all also
# shows the browser attaches Origin to a same-origin POST and DELETE: the
# endpoints refuse a request without it.
# ---------------------------------------------------------------------------
def _is_open(page, selector: str) -> bool:
    return page.locator(selector).evaluate("dialog => dialog.open")


def _open_settings(page) -> None:
    page.click("#sw-pocket-settings")
    page.wait_for_selector("#sw-pocket-settings-dialog[open]")


def _wait_connected_header(page) -> None:
    page.wait_for_selector("#sw-pocket-settings", state="visible")
    assert page.locator("#sw-pocket-banner").is_visible()
    assert page.locator("#sw-pocket-banner").text_content() == "Bunri Pocket 連携中"
    assert not page.locator("#sw-pocket-connect").is_visible()
    assert not page.locator("#sw-pocket-disconnected").is_visible()


def _wait_disconnected_header(page) -> None:
    page.wait_for_selector("#sw-pocket-connect", state="visible")
    assert page.locator("#sw-pocket-connect").text_content() == "Bunri Pocket と連携"
    assert page.locator("#sw-pocket-disconnected").text_content() == "Bunri Pocket に接続していません"
    assert page.locator("#sw-pocket-disconnected").is_visible()
    assert not page.locator("#sw-pocket-settings").is_visible()
    assert not page.locator("#sw-pocket-banner").is_visible()
    assert not page.locator("#sw-pocket-controls").is_visible()


@contextlib.contextmanager
def _page_with_fake_pocket(out_dir: Path, *, connected: bool):
    from bunri.pocket.config import PocketConfig, save_config

    with running_fake_pocket() as pocket:
        if connected:
            save_config(out_dir, PocketConfig(pocket.url, _FAKE_TOKEN))
        app = create_app(out_dir, runner=PageFakeRunner())
        with _running_server(app) as base_url, _open_page(base_url) as page:
            yield page, pocket


@_needs_browser
def test_connecting_from_the_page_saves_the_settings_without_showing_the_token(tmp_path):
    from bunri.pocket.config import PocketConfig, read_config
    from pocket_fake import error_envelope

    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=False) as (page, pocket):
        _wait_disconnected_header(page)

        page.click("#sw-pocket-connect")
        page.click("text=もう Bunri Pocket がある")
        page.wait_for_selector("#sw-connect-dialog[open]")
        assert page.locator("#sw-connect-title").text_content() == "Bunri Pocket に接続"
        assert page.locator("#sw-connect-submit").text_content() == "接続する"
        assert "分からないときは、Bunri Pocket の設定画面で再発行してください" in page.locator("#sw-connect-dialog").text_content()
        assert page.locator("#sw-connect-token").get_attribute("type") == "password"
        assert ".pocket ディレクトリを削除" not in page.locator("#sw-connect-dialog").text_content()

        # Nothing is sent while a field is empty.
        page.click("#sw-connect-submit")
        assert page.locator("#sw-connect-error").text_content() == "URL と upload token を入力してください。"
        assert pocket.requests == []

        # A refusal by the Pocket keeps the dialog open for another try.
        pocket.capabilities_reply = (401, {}, error_envelope("UNAUTHORIZED"))
        page.fill("#sw-connect-url", pocket.url)
        page.fill("#sw-connect-token", _FAKE_TOKEN)
        page.click("#sw-connect-submit")
        page.wait_for_function(
            "document.getElementById('sw-connect-error').textContent.includes('upload token が違います')"
        )
        assert _is_open(page, "#sw-connect-dialog")
        assert page.locator("#sw-connect-token").input_value() == ""
        assert page.locator("#sw-connect-submit").text_content() == "接続する"
        assert not (out_dir / ".pocket" / "config.json").exists()

        pocket.capabilities_reply = None
        page.fill("#sw-connect-token", _FAKE_TOKEN)
        page.click("#sw-connect-submit")
        _wait_connected_header(page)
        page.wait_for_selector("#sw-pocket-controls", state="visible")
        assert not _is_open(page, "#sw-connect-dialog")
        assert page.locator("#sw-connect-token").input_value() == ""
        assert read_config(out_dir) == PocketConfig(pocket.url, _FAKE_TOKEN)
        assert _FAKE_TOKEN not in page.content()
        assert pocket.recorded("GET", "/api/v1/upload/capabilities")[-1].header(
            "Authorization"
        ) == f"Bearer {_FAKE_TOKEN}"


@_needs_browser
def test_pocket_settings_dialog_leads_to_each_of_its_three_dialogs(tmp_path):
    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=True) as (page, _pocket):
        _wait_connected_header(page)
        config_before = (out_dir / ".pocket" / "config.json").read_bytes()

        _open_settings(page)
        assert page.locator("#sw-pocket-settings-title").text_content() == "Bunri Pocket の設定"
        assert page.locator("#sw-pocket-settings-dialog .sw-settings-list button").all_text_contents() == [
            "接続先を変更",
            "閲覧パスワードを再設定",
            "接続を解除",
        ]
        assert page.locator("#sw-pocket-settings-dialog .sw-settings-list p").all_text_contents() == [
            "URL や upload token を入れ直す",
            "忘れたときに、新しいパスワードを決め直す",
            "この出力先に保存した接続設定を消す",
        ]
        # Closing changes nothing.
        page.click("#sw-settings-close")
        assert not _is_open(page, "#sw-pocket-settings-dialog")
        assert not _is_open(page, "#sw-connect-dialog")
        assert not _is_open(page, "#sw-reset-dialog")
        assert not _is_open(page, "#sw-disconnect-dialog")
        _wait_connected_header(page)

        _open_settings(page)
        page.click("#sw-settings-reset")
        page.wait_for_selector("#sw-reset-dialog[open]")
        assert not _is_open(page, "#sw-pocket-settings-dialog")
        assert page.locator("#sw-reset-title").text_content() == "閲覧パスワードを再設定"
        for selector in ("#sw-reset-password", "#sw-reset-password-confirm"):
            assert page.locator(selector).get_attribute("type") == "password"
            assert page.locator(selector).get_attribute("autocomplete") == "new-password"
        page.click("#sw-reset-cancel")
        assert not _is_open(page, "#sw-reset-dialog")

        _open_settings(page)
        page.click("#sw-settings-change")
        page.wait_for_selector("#sw-connect-dialog[open]")
        assert not _is_open(page, "#sw-pocket-settings-dialog")
        assert page.locator("#sw-connect-title").text_content() == "接続先を変更"
        assert page.locator("#sw-connect-submit").text_content() == "置き換える"
        assert page.locator("#sw-connect-description").text_content().startswith("現在の接続を置き換えます。")
        page.click("#sw-connect-cancel")
        assert not _is_open(page, "#sw-connect-dialog")

        _open_settings(page)
        page.click("#sw-settings-disconnect")
        page.wait_for_selector("#sw-disconnect-dialog[open]")
        assert not _is_open(page, "#sw-pocket-settings-dialog")
        assert page.locator("#sw-disconnect-title").text_content() == "Bunri Pocket との接続を解除しますか？"
        assert page.locator("#sw-disconnect-dialog li").all_text_contents() == [
            "この出力先に保存した接続先と upload token を消します。",
            "Bunri Pocket にある曲と、手元の曲は消えません。",
            "もう一度使うには、接続し直してください。",
        ]
        # Cancelling changes nothing either.
        page.click("#sw-disconnect-cancel")
        assert not _is_open(page, "#sw-disconnect-dialog")
        _wait_connected_header(page)
        assert (out_dir / ".pocket" / "config.json").read_bytes() == config_before

        # The song list's own controls gained no button.
        assert page.locator("#sw-pocket-controls button").all_text_contents() == [
            "全曲アップロード",
            "状態を再読込",
        ]


@_needs_browser
def test_changing_the_connection_from_the_page_replaces_the_saved_settings(tmp_path):
    from bunri.pocket.config import PocketConfig, read_config

    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=True) as (page, _first), running_fake_pocket() as second:
        _wait_connected_header(page)
        _open_settings(page)
        page.click("#sw-settings-change")
        page.wait_for_selector("#sw-connect-dialog[open]")
        page.fill("#sw-connect-url", second.url)
        page.fill("#sw-connect-token", _OTHER_FAKE_TOKEN)
        with page.expect_response("**/api/pocket/connect") as connect_info:
            page.click("#sw-connect-submit")
        body = connect_info.value.json()
        assert body["replaced"] is True
        assert second.url not in connect_info.value.text() and _OTHER_FAKE_TOKEN not in connect_info.value.text()
        page.wait_for_function("!document.getElementById('sw-connect-dialog').open")
        _wait_connected_header(page)
        assert read_config(out_dir) == PocketConfig(second.url, _OTHER_FAKE_TOKEN)
        assert _OTHER_FAKE_TOKEN not in page.content() and _FAKE_TOKEN not in page.content()
        # The page now follows the new connection.
        assert page.evaluate(
            "fetch('/api/pocket/job').then(r => r.json()).then(b => b.connection_fingerprint)"
        ) == body["connection_fingerprint"]


@_needs_browser
def test_disconnecting_from_the_page_removes_the_settings_and_the_pocket_ui(tmp_path):
    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=True) as (page, _pocket):
        _wait_connected_header(page)
        page.wait_for_selector("#sw-pocket-controls", state="visible")

        _open_settings(page)
        page.click("#sw-settings-disconnect")
        page.wait_for_selector("#sw-disconnect-dialog[open]")
        with page.expect_request(
            lambda request: request.method == "DELETE" and "/api/pocket/connection" in request.url
        ) as request_info:
            page.click("#sw-disconnect-confirm")
        assert request_info.value.header_value("origin") is not None
        _wait_disconnected_header(page)
        assert not _is_open(page, "#sw-disconnect-dialog")
        assert not (out_dir / ".pocket" / "config.json").exists()
        assert page.locator("#sw-remote-only").is_hidden()
        assert page.evaluate("fetch('/api/pocket/job').then(r => r.json()).then(b => b.connected)") is False


@_needs_browser
def test_disconnect_conflict_shows_the_reason_and_rereads_the_connection(tmp_path):
    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=True) as (page, _pocket):
        _wait_connected_header(page)
        # The settings disappear behind the page's back.
        (out_dir / ".pocket" / "config.json").unlink()

        _open_settings(page)
        page.click("#sw-settings-disconnect")
        page.wait_for_selector("#sw-disconnect-dialog[open]")
        page.click("#sw-disconnect-confirm")
        page.wait_for_function(
            "document.getElementById('sw-disconnect-error').textContent === 'Pocket の接続設定がありません。'"
        )
        assert _is_open(page, "#sw-disconnect-dialog")
        assert page.locator("#sw-disconnect-confirm").text_content() == "解除する"
        page.click("#sw-disconnect-cancel")
        assert not _is_open(page, "#sw-disconnect-dialog")
        _wait_disconnected_header(page)


# ---------------------------------------------------------------------------
# Resetting the viewing password from the page
#
# The key is derived in the browser (WebCrypto) and in Python by two separate
# implementations; both are held against the same published test values, and
# against each other through what the fake Pocket receives.
# ---------------------------------------------------------------------------
_RESET_PATH = "/api/v1/password/reset"
_PAGE_PASSWORD = "pässwörd 日本語 \U0001f3b8 Zz"


def _open_reset_dialog(page) -> None:
    _wait_connected_header(page)
    _open_settings(page)
    page.click("#sw-settings-reset")
    page.wait_for_selector("#sw-reset-dialog[open]")


def _fill_reset(page, password: str, confirmation: str | None = None) -> None:
    page.fill("#sw-reset-password", password)
    page.fill("#sw-reset-password-confirm", password if confirmation is None else confirmation)


def _reset_result_lines(page) -> list[str]:
    page.wait_for_selector("#sw-reset-result:not([hidden])")
    return page.locator("#sw-reset-result p").all_text_contents()


@_needs_browser
def test_page_key_derivation_matches_the_published_test_values(tmp_path):
    app = create_app(tmp_path / "out", runner=PageFakeRunner())
    with _running_server(app) as base_url, _open_page(base_url) as page:
        derived = [
            page.evaluate(
                "([password, salt]) => window.__bunriWeb.deriveKey(password, salt)",
                [vector["password"], vector["salt"]],
            )
            for vector in VECTORS
        ]
        assert derived[1] == "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI" == VECTORS[1]["derived_key"]
        assert derived[0] == "amWJtD1HdCn6v6NI81RE6WC_ysbPDCbdF5mMBCbC-Ts" == VECTORS[0]["derived_key"]
        assert page.evaluate(
            "window.__bunriWeb.deriveKey('bunri-pocket-reset-passphrase', 'EBESExQVFhcYGRobHB0eHw')"
        ) == "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI"
        # Only the canonical, unpadded spelling of a salt is decoded.
        for bad_salt in ("EBESExQVFhcYGRobHB0eHx", "EBESExQVFhcYGRobHB0eHw==", "EBESExQVFhcYGRobHB0eH+"):
            assert page.evaluate(
                "salt => window.__bunriWeb.deriveKey('bunri-pocket-reset-passphrase', salt)"
                ".then(() => 'derived', () => 'refused')",
                bad_salt,
            ) == "refused"


@_needs_browser
def test_reset_dialog_checks_the_password_before_anything_is_sent(tmp_path):
    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=True) as (page, pocket):
        _open_reset_dialog(page)
        sent_to_bunri: list[str] = []
        page.on(
            "request",
            lambda request: sent_to_bunri.append(request.url)
            if "/api/pocket/password-reset" in request.url else None,
        )

        for password, confirmation, message in (
            ("elevenchars", "elevenchars", "閲覧パスワードは 12 文字以上にしてください。"),
            # Eleven code points, though twice as many UTF-16 units.
            ("\U0001f3b8" * 11, "\U0001f3b8" * 11, "閲覧パスワードは 12 文字以上にしてください。"),
            ("twelve chars", "twelve chars ", "2 回の入力が一致しません。"),
        ):
            _fill_reset(page, password, confirmation)
            page.click("#sw-reset-submit")
            assert page.locator("#sw-reset-error").text_content() == message
            assert page.locator("#sw-reset-submit").text_content() == "再設定する"
            # Typing again clears the message.
            page.fill("#sw-reset-password", "")
            assert page.locator("#sw-reset-error").text_content() == ""

        assert _is_open(page, "#sw-reset-dialog")
        assert sent_to_bunri == []
        assert pocket.recorded("POST", _RESET_PATH) == []


@_needs_browser
def test_reset_from_the_page_sends_only_a_key_derived_in_the_browser(tmp_path):
    from bunri.pocket.password import decode_b64url, derive_key

    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=True) as (page, pocket):
        config_before = (out_dir / ".pocket" / "config.json").read_bytes()
        _open_reset_dialog(page)
        _fill_reset(page, _PAGE_PASSWORD)
        with page.expect_request(
            lambda request: "/api/pocket/password-reset" in request.url
        ) as request_info:
            page.click("#sw-reset-submit")
        lines = _reset_result_lines(page)

        # What the browser hands to the Bunri server: the contract document
        # and nothing typed.
        to_bunri = request_info.value
        assert to_bunri.method == "POST"
        assert to_bunri.header_value("origin") is not None
        assert to_bunri.header_value("content-type") == "application/json"
        posted = json.loads(to_bunri.post_data)
        assert set(posted) == {"kdf", "derived_key"}
        assert _PAGE_PASSWORD not in to_bunri.post_data
        assert "pässwörd" not in to_bunri.post_data and "日本語" not in to_bunri.post_data

        # What the Pocket receives from the Bunri server.
        (reset,) = pocket.recorded("POST", _RESET_PATH)
        assert reset.header("Authorization") == f"Bearer {_FAKE_TOKEN}"
        assert reset.header("Content-Type") == "application/json"
        assert reset.header("Cookie") is None and reset.header("Origin") is None
        document = json.loads(reset.body)
        assert document["kdf"] == {
            "name": "PBKDF2-HMAC-SHA256",
            "iterations": 600000,
            "salt": posted["kdf"]["salt"],
            "dk_len": 32,
        }
        salt = decode_b64url(document["kdf"]["salt"], 16)
        assert len(salt) == 16
        assert decode_b64url(document["derived_key"], 32) == derive_key(
            _PAGE_PASSWORD.encode("utf-8"), salt
        )
        assert pocket.salt == document["kdf"]["salt"]

        assert lines[0] == "閲覧パスワードを決め直しました。"
        assert len(lines) == 4
        assert "is-completed" in page.locator("#sw-reset-result").get_attribute("class")
        assert page.locator("#sw-reset-password").input_value() == ""
        assert page.locator("#sw-reset-password-confirm").input_value() == ""
        assert page.locator("#sw-reset-form").is_hidden()
        assert page.locator("#sw-reset-submit").is_hidden() and page.locator("#sw-reset-cancel").is_hidden()
        assert _PAGE_PASSWORD not in page.content()
        assert document["derived_key"] not in page.content()

        page.click("#sw-reset-close")
        assert not _is_open(page, "#sw-reset-dialog")
        # Neither the connection nor its settings changed.
        _wait_connected_header(page)
        assert (out_dir / ".pocket" / "config.json").read_bytes() == config_before
        # A second reset uses another salt.
        _open_reset_dialog(page)
        assert page.locator("#sw-reset-form").is_visible()
        _fill_reset(page, _PAGE_PASSWORD)
        page.click("#sw-reset-submit")
        _reset_result_lines(page)
        first, second = pocket.recorded("POST", _RESET_PATH)
        assert json.loads(first.body)["kdf"]["salt"] != json.loads(second.body)["kdf"]["salt"]


@_needs_browser
def test_reset_dialog_shows_a_rejection_by_the_pocket_as_unchanged(tmp_path):
    from pocket_fake import error_envelope

    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=True) as (page, pocket):
        pocket.reset_reply = (401, {}, error_envelope("UNAUTHORIZED"))
        _open_reset_dialog(page)
        _fill_reset(page, _PAGE_PASSWORD)
        page.click("#sw-reset-submit")
        lines = _reset_result_lines(page)
        assert lines == [
            "upload token が無効です。Bunri Pocket で token を再発行した場合は接続し直してください。",
            "閲覧パスワードは変わっていません。",
        ]
        assert "is-failed" in page.locator("#sw-reset-result").get_attribute("class")
        assert page.locator("#sw-reset-close").is_visible()
        assert len(pocket.recorded("POST", _RESET_PATH)) == 1
        assert pocket.recorded("GET", "/api/v1/auth/params") == []


@_needs_browser
def test_reset_dialog_says_so_when_the_result_cannot_be_confirmed(tmp_path, monkeypatch):
    import bunri.pocket.password as password_module
    from pocket_fake import error_envelope

    monkeypatch.setattr(password_module, "CONFIRM_INTERVAL_SECONDS", 0)
    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=True) as (page, pocket):
        pocket.reset_reply = (500, {}, error_envelope("INTERNAL"))
        pocket.auth_params_reply = (503, {}, error_envelope("AUTH_UNAVAILABLE"))
        _open_reset_dialog(page)
        _fill_reset(page, _PAGE_PASSWORD)
        page.click("#sw-reset-submit")
        lines = _reset_result_lines(page)
        assert lines[0] == "Bunri Pocket からの応答を確認できなかったため、結果を問い合わせましたが、確認できませんでした。"
        assert "is-unknown" in page.locator("#sw-reset-result").get_attribute("class")
        (params,) = {item.header("Authorization") for item in pocket.recorded("GET", "/api/v1/auth/params")}
        assert params is None
        assert len(pocket.recorded("GET", "/api/v1/auth/params")) == 3


@_needs_browser
def test_reset_dialog_keeps_the_form_when_the_pocket_is_too_old(tmp_path):
    out_dir = tmp_path / "out"
    with _page_with_fake_pocket(out_dir, connected=True) as (page, pocket):
        pocket.capabilities_reply = (200, {}, json.dumps(capabilities(password_reset=False)).encode())
        _open_reset_dialog(page)
        _fill_reset(page, _PAGE_PASSWORD)
        page.click("#sw-reset-submit")
        page.wait_for_function(
            "document.getElementById('sw-reset-error').textContent.includes('0.4.0 以降へ更新')"
        )
        assert page.locator("#sw-reset-error").text_content() == (
            "この Bunri Pocket は閲覧パスワードの再設定に未対応です。Bunri Pocket を 0.4.0 以降へ更新してください。"
            "閲覧パスワードは変わっていません。"
        )
        assert page.locator("#sw-reset-form").is_visible()
        assert page.locator("#sw-reset-result").is_hidden()
        page.wait_for_function("document.getElementById('sw-reset-submit').textContent === '再設定する'")
        assert page.locator("#sw-reset-password").input_value() == ""
        assert pocket.recorded("POST", _RESET_PATH) == []
        # The connection itself is unchanged, so the header stays as it was.
        page.click("#sw-reset-cancel")
        _wait_connected_header(page)
