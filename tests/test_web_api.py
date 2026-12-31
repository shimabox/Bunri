"""FastAPI route tests: upload -> job lifecycle -> static package serving,
using TestClient. The subprocess runner is always a fake (see
tests/test_web_jobs.py's FakeRunner for the rationale; this one is kept
separate/decoupled the same way test_package.py's fake separator is kept
apart from test_separate.py's).
"""

from __future__ import annotations

import io
import hashlib
import json
import threading
import time
import unicodedata
from pathlib import Path
from typing import Any

import pytest
from web_client import TestClient

import bunri.web.app as app_module
from bunri.web.app import create_app
from bunri.web.jobs import safe_filename
from pocket_deploy_worker_launcher import ScriptedLauncher
from pocket_fake import OTHER_TOKEN as OTHER_POCKET_TOKEN
from pocket_fake import TOKEN as POCKET_TOKEN
from pocket_fake import FakePocketClient, running_fake_pocket


class ApiFakeRunner:
    def __init__(self, *, write_player: bool = True, returncode: int = 0) -> None:
        self.write_player = write_player
        self.returncode = returncode
        self.calls: list[dict[str, Any]] = []

    def __call__(self, upload_path: Path, out_dir: Path, title: str, target: str, log_path: Path) -> int:
        self.calls.append({"title": title, "target": target})
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text("fake bunri run\n" * 3, encoding="utf-8")
        if self.write_player:
            safe = safe_filename(title)
            pkg_dir = out_dir / safe
            pkg_dir.mkdir(parents=True, exist_ok=True)
            (pkg_dir / f"{safe}.{target}.player.html").write_text(
                "<html><body>player</body></html>", encoding="utf-8"
            )
            for suffix in ("", ".backing"):
                for audio_format in ("mp3", "wav"):
                    (pkg_dir / f"{safe}.{target}{suffix}.{audio_format}").write_bytes(
                        b"fake-audio"
                    )
        return self.returncode


def _wait_until(predicate, timeout: float = 5.0, interval: float = 0.02) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return
        time.sleep(interval)
    assert predicate(), "timed out waiting for condition"


@pytest.fixture()
def client(tmp_path):
    runner = ApiFakeRunner()
    app = create_app(tmp_path, runner=runner)
    with TestClient(app) as c:
        c.fake_runner = runner  # type: ignore[attr-defined]
        c.out_dir = tmp_path  # type: ignore[attr-defined]
        yield c


def _upload(client, *, name="song.mp3", content=b"fake-audio-bytes", title=None, targets=None):
    data = {"title": title} if title is not None else {}
    if targets is not None:
        data["targets"] = targets
    return client.post(
        "/api/jobs",
        files={"file": (name, io.BytesIO(content), "audio/mpeg")},
        data=data,
    )


def _job_status(client, job_id: str) -> str:
    return client.get(f"/api/jobs/{job_id}").json()["status"]


def _write_cli_package(out_dir: Path, name: str, digest: str, *, formats=("wav",)) -> Path:
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    package = out_dir / name
    package.mkdir(parents=True)
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            name,
            name,
            SourceIdentity("sha1", digest, digest[:12]),
            (TargetMetadata("guitar", formats),),
        ),
    )
    return package


@pytest.mark.parametrize("path", ["/docs", "/docs/oauth2-redirect", "/redoc", "/openapi.json"])
def test_generated_api_documentation_is_not_served(client, path):
    assert client.get(path).status_code == 404
    assert path not in {getattr(route, "path", None) for route in client.app.routes}


def test_cli_wav_package_is_listed_with_only_existing_downloads_and_can_be_deleted(tmp_path):
    digest = "a" * 40
    package = _write_cli_package(tmp_path, "CLI Song", digest)
    for suffix in ("guitar.wav", "guitar.backing.wav", "guitar.player.html"):
        (package / f"CLI Song.{suffix}").write_bytes(b"artifact")

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        song = client.get("/api/songs").json()[0]
        target = song["targets"][0]
        assert song["digest"] == digest
        assert song["package_name"] == "CLI Song"
        assert target["id"] is None
        assert target["status"] == "done"
        assert target["package_url"].endswith("CLI%20Song.guitar.player.html")
        assert {
            file["format"]
            for group in target["downloads"]
            for file in group["files"]
        } == {"wav"}
        assert client.delete(f"/api/songs/{song['id']}").status_code == 204
    assert not package.exists()


def test_missing_cli_artifacts_are_reported_but_do_not_block_local_delete(tmp_path):
    package = _write_cli_package(tmp_path, "Broken Song", "b" * 40, formats=("mp3",))
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        song = client.get("/api/songs").json()[0]
        target = song["targets"][0]
        assert target["status"] == "missing"
        assert target["missing_files"] is True
        assert target["package_url"] is None
        assert target["downloads"] == []
        assert client.delete(f"/api/songs/{song['id']}").status_code == 204
    assert not package.exists()


@pytest.mark.parametrize("damage", ["deleted", "empty"])
def test_done_web_job_becomes_missing_when_backing_is_unusable(tmp_path, damage):
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    content = b"web source"
    digest = hashlib.sha1(content).hexdigest()
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        created = _upload(client, content=content, title="Web Song")
        _wait_until(lambda: _job_status(client, created.json()["job_id"]) == "done")
        package = tmp_path / "Web Song"
        write_package_metadata(
            package / ".bunri-package.json",
            PackageMetadata(
                "Web Song",
                "Web Song",
                SourceIdentity("sha1", digest, digest[:12]),
                (TargetMetadata("guitar", ("mp3",)),),
            ),
        )
        backing = package / "Web Song.guitar.backing.mp3"
        if damage == "deleted":
            backing.unlink()
        else:
            backing.write_bytes(b"")

        target = client.get("/api/songs").json()[0]["targets"][0]

    assert target["status"] == "missing"
    assert target["missing_files"] is True
    assert target["package_url"] is None
    assert target["downloads"] == []


def test_song_list_inspects_each_package_artifacts_only_once(tmp_path, monkeypatch):
    import bunri.web.jobs as jobs_module

    _write_cli_package(tmp_path, "First", "a" * 40)
    _write_cli_package(tmp_path, "Second", "b" * 40)
    actual_inspect = jobs_module.inspect_package_artifacts
    inspected = []

    def count_inspection(package):
        inspected.append(package.name)
        return actual_inspect(package)

    monkeypatch.setattr(jobs_module, "inspect_package_artifacts", count_inspection)
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        assert client.get("/api/songs").status_code == 200

    assert sorted(inspected) == ["First", "Second"]


def test_legacy_and_invalid_packages_are_named_without_exposing_diagnostics(tmp_path):
    (tmp_path / "Legacy Song").mkdir()
    invalid = tmp_path / "Invalid Song"
    invalid.mkdir()
    (invalid / ".bunri-package.json").write_text("not json")
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        assert client.get("/api/songs").json() == []
        response = client.get("/api/songs-legacy").json()
    assert response == {"packages": ["Invalid Song", "Legacy Song"]}
    assert "json" not in str(response).lower()


def test_duplicate_identity_is_visible_and_blocks_delete_and_reupload(tmp_path):
    content = b"same source"
    digest = hashlib.sha1(content).hexdigest()
    first = _write_cli_package(tmp_path, "First", digest)
    second = _write_cli_package(tmp_path, "Second", digest)
    for package, name in ((first, "First"), (second, "Second")):
        for suffix in ("guitar.wav", "guitar.backing.wav"):
            (package / f"{name}.{suffix}").write_bytes(b"artifact")
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        song = client.get("/api/songs").json()[0]
        assert song["conflict"] is True
        assert song["conflict_packages"] == ["First", "Second"]
        assert song["targets"][0]["status"] == "conflict"
        assert song["targets"][0]["package_url"] is None
        assert song["targets"][0]["downloads"] == []
        assert client.delete(f"/api/songs/{song['id']}").status_code == 409
        response = _upload(client, content=content, title="First", targets=["bass"])
        assert response.status_code == 409
    assert first.exists() and second.exists()
    assert not list((tmp_path / "web" / "uploads").glob("*"))


def test_reupload_reuses_identity_matching_cli_package_title(tmp_path):
    content = b"same source"
    digest = hashlib.sha1(content).hexdigest()
    _write_cli_package(tmp_path, "CLI Song", digest)
    runner = ApiFakeRunner()
    app = create_app(tmp_path, runner=runner)
    with TestClient(app) as client:
        response = _upload(
            client, content=content, title="Different request", targets=["bass"]
        )
        assert response.status_code == 202
        job_id = response.json()["job_id"]
        _wait_until(lambda: _job_status(client, job_id) == "done")
        assert client.get(f"/api/jobs/{job_id}").json()["title"] == "CLI Song"
    assert runner.calls[0]["title"] == "CLI Song"
    assert not (tmp_path / "Different request").exists()
    assert not (tmp_path / "CLI Song-2").exists()


def test_reupload_rejects_cli_package_title_too_long_for_a_job_record(tmp_path):
    from bunri.web.jobs import MAX_TITLE_CHARS

    content = b"same source with a long package title"
    digest = hashlib.sha1(content).hexdigest()
    title = "T" * (MAX_TITLE_CHARS + 1)
    _write_cli_package(tmp_path, title, digest)
    app = create_app(tmp_path, runner=ApiFakeRunner())

    with TestClient(app) as client:
        response = _upload(client, content=content, title="Short", targets=["bass"])
        jobs = client.get("/api/jobs").json()

    assert response.status_code == 409
    assert jobs == []
    assert not list((tmp_path / "web" / "jobs").glob("*.json"))
    assert not list((tmp_path / "web" / "uploads").glob("*"))


def test_completed_web_job_hides_links_when_its_package_identity_conflicts(tmp_path):
    import shutil
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    content = b"web source copied under another name"
    digest = hashlib.sha1(content).hexdigest()
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        created = _upload(client, content=content, title="Web Song")
        _wait_until(lambda: _job_status(client, created.json()["job_id"]) == "done")
        package = tmp_path / "Web Song"
        write_package_metadata(
            package / ".bunri-package.json",
            PackageMetadata(
                "Web Song",
                "Web Song",
                SourceIdentity("sha1", digest, digest[:12]),
                (TargetMetadata("guitar", ("mp3", "wav")),),
            ),
        )
        shutil.copytree(package, tmp_path / "Copied Web Song")

        song = client.get("/api/songs").json()[0]

    assert song["conflict"] is True
    target = song["targets"][0]
    assert target["status"] == "conflict"
    assert target["package_url"] is None
    assert target["downloads"] == []


def test_completed_web_job_conflicts_when_only_renamed_package_copies_remain(tmp_path):
    import shutil
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    content = b"web source moved and copied under other names"
    digest = hashlib.sha1(content).hexdigest()
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        created = _upload(client, content=content, title="Web Song")
        _wait_until(lambda: _job_status(client, created.json()["job_id"]) == "done")
        package = tmp_path / "Web Song"
        write_package_metadata(
            package / ".bunri-package.json",
            PackageMetadata(
                "Web Song",
                "Web Song",
                SourceIdentity("sha1", digest, digest[:12]),
                (TargetMetadata("guitar", ("mp3", "wav")),),
            ),
        )
        moved = package.rename(tmp_path / "Moved Web Song")
        shutil.copytree(moved, tmp_path / "Copied Web Song")

        song = client.get("/api/songs").json()[0]

    assert song["conflict"] is True
    assert song["conflict_packages"] == ["Copied Web Song", "Moved Web Song"]
    assert song["targets"]
    assert all(target["status"] == "conflict" for target in song["targets"])
    assert all(target["package_url"] is None for target in song["targets"])
    assert all(target["downloads"] == [] for target in song["targets"])


def test_job_state_overrides_completed_package_artifacts(tmp_path):
    digest = "c" * 40
    package = _write_cli_package(tmp_path, "Song", digest, formats=("mp3",))
    for suffix in ("guitar.mp3", "guitar.backing.mp3", "guitar.player.html"):
        (package / f"Song.{suffix}").write_bytes(b"artifact")
    _write_job_file(
        tmp_path,
        "j-failed-package",
        digest=digest,
        title="Song",
        status="error",
        error="separation failed",
    )

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        target = client.get("/api/songs").json()[0]["targets"][0]

    assert target["status"] == "error"
    assert target["package_url"] is None
    assert target["downloads"] == []


def test_canonically_equal_package_names_conflict_even_with_different_digests(tmp_path):
    nfc = "ざらめのゆき"
    nfd = unicodedata.normalize("NFD", nfc)
    _write_cli_package(tmp_path, nfc, "d" * 40)
    try:
        _write_cli_package(tmp_path, nfd, "e" * 40)
    except FileExistsError:
        pytest.skip("filesystem does not distinguish NFC and NFD filenames")

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        songs = client.get("/api/songs").json()
        assert len(songs) == 2
        assert all(song["conflict"] for song in songs)
        assert all(set(song["conflict_packages"]) == {nfc, nfd} for song in songs)
        assert all(
            client.delete(f"/api/songs/{song['id']}").status_code == 409
            for song in songs
        )


def test_reupload_rejects_package_whose_title_does_not_derive_its_folder(tmp_path):
    from bunri.package_metadata import PackageMetadata, SourceIdentity, TargetMetadata, write_package_metadata

    content = b"same source"
    digest = hashlib.sha1(content).hexdigest()
    package = tmp_path / "Folder"
    package.mkdir()
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            "Different Title",
            "Folder",
            SourceIdentity("sha1", digest, digest[:12]),
            (TargetMetadata("guitar", ("wav",)),),
        ),
    )
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        response = _upload(client, content=content, title="Folder", targets=["bass"])
    assert response.status_code == 409
    assert not list((tmp_path / "web" / "uploads").glob("*"))


def test_reupload_rejects_existing_job_named_differently_from_matching_package(tmp_path):
    content = b"same source"
    digest = hashlib.sha1(content).hexdigest()
    _write_cli_package(tmp_path, "Package Name", digest)
    _write_job_file(
        tmp_path,
        "j-other-name",
        digest=digest,
        title="Job Name",
        status="error",
    )
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        response = _upload(client, content=content, title="Package Name", targets=["bass"])
    assert response.status_code == 409
    assert not list((tmp_path / "web" / "uploads").glob("*"))


def test_reupload_rejects_canonically_equal_metadata_title_for_another_directory(
    tmp_path,
):
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    nfc = "ざらめのゆき"
    nfd = unicodedata.normalize("NFD", nfc)
    package = tmp_path / nfd
    package.mkdir()
    if (tmp_path / nfc).exists():
        pytest.skip("filesystem does not distinguish NFC and NFD filenames")
    content = b"same source"
    digest = hashlib.sha1(content).hexdigest()
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            nfc,
            nfd,
            SourceIdentity("sha1", digest, digest[:12]),
            (TargetMetadata("guitar", ("wav",)),),
        ),
    )

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        response = _upload(client, content=content, title=nfc, targets=["bass"])

    assert response.status_code == 409
    assert not (tmp_path / nfc).exists()
    assert not list((tmp_path / "web" / "uploads").glob("*"))


def test_reupload_rejects_canonically_equal_job_title_for_another_directory(tmp_path):
    content = b"same source"
    digest = hashlib.sha1(content).hexdigest()
    nfc = "ざらめのゆき"
    nfd = unicodedata.normalize("NFD", nfc)
    _write_cli_package(tmp_path, nfd, digest)
    if (tmp_path / nfc).exists():
        pytest.skip("filesystem does not distinguish NFC and NFD filenames")
    _write_job_file(
        tmp_path,
        "j-canonical-title",
        digest=digest,
        title=nfc,
        status="error",
        error="separation failed",
    )

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        response = _upload(client, content=content, title=nfd, targets=["bass"])

    assert response.status_code == 409
    assert not list((tmp_path / "web" / "uploads").glob("*"))


def test_pocket_status_is_hidden_when_not_connected(client):
    response = client.get("/api/pocket/status")
    assert response.status_code == 200
    assert response.json() == {
        "connected": False,
        "connection_fingerprint": None,
        "target_count": 0,
        "songs": [],
    }
    assert "Bunri Pocket 連携中" in client.get("/").text


def test_pocket_local_status_is_hidden_when_not_connected(client):
    response = client.get("/api/pocket/local")
    assert response.status_code == 200
    assert response.json() == {
        "connected": False,
        "connection_fingerprint": None,
        "target_count": 0,
        "songs": [],
    }


def test_pocket_local_status_answers_without_asking_the_pocket(tmp_path, monkeypatch):
    import base64

    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )
    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config

    digest = "a" * 40
    _write_job_file(tmp_path, "j-local", digest=digest, title="Local Song")
    package = tmp_path / "Local Song"
    package.mkdir(exist_ok=True)
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            "Local Song",
            "Local Song",
            SourceIdentity("sha1", digest, digest[:12]),
            (TargetMetadata("guitar", ("mp3",)),),
        ),
    )
    for suffix in ("original.mp3", "guitar.mp3", "guitar.backing.mp3"):
        (package / f"Local Song.{suffix}").write_bytes(b"audio")
    (tmp_path / "Legacy Song").mkdir()
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://example.invalid", token)
    save_config(tmp_path, config)

    def refuse(*_args, **_kwargs):
        pytest.fail("the local status must not reach the Pocket")

    monkeypatch.setattr(app_module, "PocketHTTPClient", refuse)
    monkeypatch.setattr(app_module, "list_library_tracks", refuse)

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        web_song_id = client.get("/api/songs").json()[0]["id"]
        response = client.get("/api/pocket/local")

    assert response.status_code == 200
    body = response.json()
    assert "example.invalid" not in response.text and token not in response.text
    assert body["connected"] is True
    assert body["connection_fingerprint"] == connection_fingerprint(config)
    assert (body["package_count"], body["target_count"]) == (2, 1)
    # Which tracks exist only on the Pocket is not known without asking it.
    assert "remote_only" not in body
    songs = {song["safe_name"]: song for song in body["songs"]}
    assert songs["Local Song"] == {
        "web_song_id": web_song_id,
        "song_id": digest[:12],
        "title": "Local Song",
        "safe_name": "Local Song",
        "state": "unchecked",
        "can_sync": True,
        "message": None,
        "conflict": False,
        "can_delete": True,
    }
    assert songs["Legacy Song"]["state"] == "legacy"
    assert songs["Legacy Song"]["can_sync"] is False
    assert songs["Legacy Song"]["can_delete"] is False


def test_pocket_status_matches_web_song_id_across_unicode_normalization(
    tmp_path, monkeypatch
):
    import base64
    from types import SimpleNamespace

    from bunri.pocket.config import PocketConfig, save_config

    nfc_name = "ガンバのバラード"
    nfd_name = unicodedata.normalize("NFD", nfc_name)
    digest = "a" * 40
    _write_job_file(tmp_path, "j-normalized", digest=digest, title=nfc_name)
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(tmp_path, PocketConfig("https://example.invalid", token))
    monkeypatch.setattr(app_module, "PocketHTTPClient", lambda *_args: object())
    monkeypatch.setattr(app_module, "list_library_tracks", lambda *_args, **_kwargs: ())
    monkeypatch.setattr(
        app_module,
        "inspect_packages",
        lambda *_args: (
            SimpleNamespace(
                safe_name=nfd_name,
                title=nfc_name,
                song_id=None,
                digest=None,
                remote=SimpleNamespace(
                    state="legacy",
                    can_sync=False,
                    message="regenerate",
                    conflict=False,
                ),
            ),
        ),
    )

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        web_song_id = client.get("/api/songs").json()[0]["id"]
        pocket_song = client.get("/api/pocket/status").json()["songs"][0]

    assert pocket_song["web_song_id"] == web_song_id


def test_pocket_sync_lock_conflict_returns_409_without_creating_job(client):
    import base64

    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config
    from bunri.pocket.lock import SyncLock

    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://example.invalid", token)
    save_config(client.out_dir, config)
    held = SyncLock(client.out_dir).acquire()
    try:
        response = client.post(
            "/api/pocket/sync?pocket_fingerprint=" + connection_fingerprint(config)
        )
    finally:
        held.release()
    assert response.status_code == 409
    assert client.get("/api/jobs").json() == []
    assert "example.invalid" not in response.text and token not in response.text


@pytest.mark.parametrize("path", ["/api/pocket/sync/" + "a" * 12, "/api/pocket/sync"])
def test_pocket_sync_requires_matching_connection_fingerprint(client, path):
    import base64

    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config

    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://example.invalid", token)
    save_config(client.out_dir, config)

    missing = client.post(path)
    changed = client.post(path + "?pocket_fingerprint=" + "f" * 64)

    assert missing.status_code == 409
    assert missing.json()["detail"] == (
        "Pocket の接続先を確認できないため同期を中止しました。"
        "状態を再読込して確認し直してください。"
    )
    assert changed.status_code == 409
    assert changed.json()["detail"] == (
        "Pocket の接続先が変更されたため同期を中止しました。"
        "状態を再読込して確認し直してください。"
    )
    assert client.get("/api/jobs").json() == []
    assert connection_fingerprint(config) not in missing.text + changed.text


def test_pocket_single_sync_is_queued_by_song_id_and_keeps_secrets_out(client, monkeypatch):
    import base64
    import json

    import bunri.web.jobs as jobs_module
    from bunri.package_metadata import PackageMetadata, SourceIdentity, TargetMetadata, write_package_metadata
    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config
    from bunri.pocket.sync import SyncResult

    token = base64.urlsafe_b64encode(b"secret" * 8).decode().rstrip("=")
    config = PocketConfig("https://example.invalid/private", token)
    save_config(client.out_dir, config)
    package = client.out_dir / "Song"
    package.mkdir()
    digest = "a" * 40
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
    sync_calls = []
    monkeypatch.setattr(
        jobs_module,
        "sync_one",
        lambda *args, **kwargs: sync_calls.append((args, kwargs)) or SyncResult(),
    )
    monkeypatch.setattr(
        app_module,
        "_download_files",
        lambda _job: pytest.fail("display downloads must not be a Pocket sync input"),
    )

    fingerprint = connection_fingerprint(config)
    response = client.post(
        "/api/pocket/sync/" + digest[:12] + "?pocket_fingerprint=" + fingerprint
    )
    assert response.status_code == 202
    job_id = response.json()["job_id"]
    _wait_until(lambda: _job_status(client, job_id) == "done")
    detail = client.get(f"/api/jobs/{job_id}").json()
    stored = json.loads((client.out_dir / "web" / "jobs" / f"{job_id}.json").read_text())
    assert detail["kind"] == stored["kind"] == "pocket_single"
    assert len(sync_calls) == 1
    assert sync_calls[0][1]["resolution"] == "song_id"
    assert sync_calls[0][1]["expected_digest"] == digest
    assert sync_calls[0][1]["include_original"] is True
    assert sync_calls[0][1]["expected_connection_fingerprint"] == fingerprint
    assert stored["pocket_connection_fingerprint"] == fingerprint
    assert token not in response.text + json.dumps(detail) + json.dumps(stored)
    assert "example.invalid" not in response.text + json.dumps(detail) + json.dumps(stored)


def test_pocket_single_sync_resolves_song_id_before_same_named_directory(
    client, monkeypatch
):
    import base64

    import bunri.web.jobs as jobs_module
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )
    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config
    from bunri.pocket.sync import SyncResult

    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://example.invalid", token)
    save_config(client.out_dir, config)

    def make_package(name: str, digest: str) -> None:
        package = client.out_dir / name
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
        for suffix in ("original.mp3", "guitar.mp3", "guitar.backing.mp3"):
            (package / f"{name}.{suffix}").write_bytes(b"audio")

    make_package("aaaaaaaaaaaa", "b" * 40)
    make_package("Actual Song", "a" * 40)
    monkeypatch.setattr(jobs_module, "sync_one", lambda *args, **kwargs: SyncResult())

    response = client.post(
        "/api/pocket/sync/" + "a" * 12
        + "?pocket_fingerprint=" + connection_fingerprint(config)
    )

    assert response.status_code == 202
    job_id = response.json()["job_id"]
    _wait_until(lambda: _job_status(client, job_id) == "done")
    saved = client.get(f"/api/jobs/{job_id}").json()
    assert saved["song_id"] == "a" * 12
    assert client.app.state.job_store.get_job(job_id).pocket_safe_name == "Actual Song"


def test_pocket_job_tracking_never_waits_for_the_remote_inspection(tmp_path, monkeypatch):
    """A reload must be able to resume following a batch even when the remote
    shelf is unreachable, so the tracking route inspects nothing remote."""
    import base64
    import json

    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config

    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(tmp_path, PocketConfig("https://example.invalid", token))
    jobs_dir = tmp_path / "web" / "jobs"
    jobs_dir.mkdir(parents=True)
    job_id = "j-pocket-finished"
    (jobs_dir / f"{job_id}.json").write_text(json.dumps({
        "id": job_id,
        "kind": "pocket_all",
        "status": "error",
        "created_at": "2026-09-05T00:00:00+00:00",
        "started_at": "2026-09-05T00:00:01+00:00",
        "finished_at": "2026-09-05T00:00:02+00:00",
        "error": "Pocket の同期に失敗しました。後で再実行してください。",
        "pocket_connection_fingerprint": connection_fingerprint(
            PocketConfig("https://example.invalid", token)
        ),
        "progress": {
            "total": 2,
            "completed": 1,
            "current": None,
            "legacy": [],
            "done": ["Done Song"],
            "failed": ["Failed Song"],
            "pending": [],
        },
        "result": {"total": 2, "completed": 1, "failed": 1, "pending": 0, "legacy": []},
    }), encoding="utf-8")
    monkeypatch.setattr(
        app_module,
        "inspect_packages",
        lambda *_args, **_kwargs: pytest.fail("job tracking must not inspect the remote shelf"),
    )

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        response = c.get("/api/pocket/job")

    assert response.status_code == 200
    assert response.json()["connected"] is True
    assert response.json()["connection_fingerprint"] == connection_fingerprint(
        PocketConfig("https://example.invalid", token)
    )
    assert response.json()["job"]["id"] == job_id
    assert response.json()["job"]["status"] == "error"
    assert response.json()["job"]["kind"] == "pocket_all"
    assert token not in response.text and "example.invalid" not in response.text


def test_queued_pocket_job_blocks_a_second_pocket_job_of_another_kind(tmp_path):
    """A `queued` Pocket job holds no cross-process lock yet -- it takes one
    when the worker reaches it. Letting a different kind register beside it
    would hand that lock to whichever ran first and fail the other."""
    import base64
    import json
    import threading

    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )
    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config

    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(tmp_path, PocketConfig("https://example.invalid", token))
    digest = "a" * 40
    package = tmp_path / "Song"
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

    uploads_dir = tmp_path / "web" / "uploads"
    uploads_dir.mkdir(parents=True)
    (uploads_dir / "song.mp3").write_bytes(b"fake-audio-bytes")
    # Recovery re-queues in created_at order, so the separation job occupies
    # the single worker and leaves the batch waiting in the queue -- exactly
    # the state a restart leaves behind.
    _write_job_file(
        tmp_path,
        "j-separate-busy",
        status="queued",
        started_at=None,
        finished_at=None,
        package=None,
        created_at="2026-09-05T00:00:00+00:00",
    )
    (tmp_path / "web" / "jobs" / "j-pocket-all.json").write_text(json.dumps({
        "id": "j-pocket-all",
        "kind": "pocket_all",
        "status": "running",
        "created_at": "2026-09-05T00:00:01+00:00",
        "started_at": "2026-09-05T00:00:02+00:00",
        "finished_at": None,
        "error": None,
        "pocket_connection_fingerprint": connection_fingerprint(
            PocketConfig("https://example.invalid", token)
        ),
        "progress": None,
        "result": None,
    }), encoding="utf-8")

    release = threading.Event()
    running = threading.Event()

    def blocking_runner(upload_path, out_dir, title, target, log_path):
        running.set()
        release.wait(timeout=10)
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text("blocked\n", encoding="utf-8")
        return 1

    app = create_app(tmp_path, runner=blocking_runner)
    with TestClient(app) as c:
        try:
            assert running.wait(timeout=5)
            _wait_until(lambda: _job_status(c, "j-pocket-all") == "queued")
            response = c.post(
                "/api/pocket/sync/" + digest[:12]
                + "?pocket_fingerprint="
                + connection_fingerprint(PocketConfig("https://example.invalid", token))
            )
            jobs = c.get("/api/jobs").json()
        finally:
            release.set()

    assert response.status_code == 409
    assert token not in response.text and "example.invalid" not in response.text
    assert sorted(job["id"] for job in jobs) == ["j-pocket-all", "j-separate-busy"]


def test_songs_apply_batch_results_only_to_matching_packages(tmp_path, monkeypatch):
    import json

    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    digests = {
        "Done Song": "1" * 40,
        "Failed Song": "2" * 40,
        "Pending Song": "3" * 40,
    }
    for index, (safe_name, digest) in enumerate(digests.items()):
        _write_job_file(
            tmp_path,
            f"j-separate-{index}",
            digest=digest,
            title=safe_name,
        )
        package = tmp_path / safe_name
        package.mkdir()
        write_package_metadata(
            package / ".bunri-package.json",
            PackageMetadata(
                safe_name,
                safe_name,
                SourceIdentity("sha1", digest, digest[:12]),
                (TargetMetadata("guitar", ("mp3",)),),
            ),
        )
    jobs_dir = tmp_path / "web" / "jobs"
    (jobs_dir / "j-pocket-all.json").write_text(json.dumps({
        "id": "j-pocket-all",
        "kind": "pocket_all",
        "status": "error",
        "created_at": "2026-09-05T00:00:00+00:00",
        "started_at": "2026-09-05T00:00:01+00:00",
        "finished_at": "2026-09-05T00:00:02+00:00",
        "error": "Pocket の同期に失敗しました。後で再実行してください。",
        "pocket_connection_fingerprint": "f" * 64,
        "progress": {
            "total": 3,
            "completed": 1,
            "current": None,
            "legacy": [],
            "done": ["Done Song"],
            "failed": ["Failed Song"],
            "pending": ["Pending Song"],
        },
        "result": {"total": 3, "completed": 1, "failed": 1, "pending": 1, "legacy": []},
    }), encoding="utf-8")
    monkeypatch.setattr(app_module, "_download_files", lambda _job: [])

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        songs = {song["title"]: song for song in c.get("/api/songs").json()}

    assert songs["Done Song"]["pocket_job"]["status"] == "done"
    assert songs["Done Song"]["pocket_job"]["error"] is None
    assert songs["Failed Song"]["pocket_job"]["status"] == "error"
    assert songs["Pending Song"]["pocket_job"] is None


def test_songs_match_batch_progress_across_unicode_normalization(tmp_path, monkeypatch):
    import json

    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    nfc_name = "ざらめのゆき"
    nfd_name = unicodedata.normalize("NFD", nfc_name)
    digest = "a" * 40
    _write_job_file(tmp_path, "j-separate-nfd", digest=digest, title=nfd_name)
    package = tmp_path / nfd_name
    package.mkdir()
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            nfc_name,
            nfc_name,
            SourceIdentity("sha1", digest, digest[:12]),
            (TargetMetadata("guitar", ("mp3",)),),
        ),
    )
    jobs_dir = tmp_path / "web" / "jobs"
    (jobs_dir / "j-pocket-all-nfc.json").write_text(
        json.dumps({
            "id": "j-pocket-all-nfc",
            "kind": "pocket_all",
            "status": "done",
            "created_at": "2026-09-05T00:00:00+00:00",
            "started_at": "2026-09-05T00:00:01+00:00",
            "finished_at": "2026-09-05T00:00:02+00:00",
            "error": None,
            "pocket_connection_fingerprint": "f" * 64,
            "progress": {
                "total": 1,
                "completed": 1,
                "current": None,
                "legacy": [],
                "done": [nfc_name],
                "failed": [],
                "pending": [],
            },
            "result": {
                "total": 1,
                "completed": 1,
                "failed": 0,
                "pending": 0,
                "legacy": [],
            },
        }),
        encoding="utf-8",
    )
    monkeypatch.setattr(app_module, "_download_files", lambda _job: [])

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        song = client.get("/api/songs").json()[0]

    assert song["pocket_job"]["status"] == "done"


def test_songs_do_not_share_batch_progress_across_colliding_package_names(
    tmp_path, monkeypatch
):
    import json

    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    nfc_name = "ざらめのゆき"
    nfd_name = unicodedata.normalize("NFD", nfc_name)
    digests = ("a" * 40, "b" * 40)
    for index, (name, digest) in enumerate(zip((nfc_name, nfd_name), digests)):
        _write_job_file(tmp_path, f"j-collision-{index}", digest=digest, title=name)
        package = tmp_path / name
        try:
            package.mkdir()
        except FileExistsError:
            pytest.skip("filesystem does not distinguish NFC and NFD filenames")
        write_package_metadata(
            package / ".bunri-package.json",
            PackageMetadata(
                name,
                name,
                SourceIdentity("sha1", digest, digest[:12]),
                (TargetMetadata("guitar", ("mp3",)),),
            ),
        )
    jobs_dir = tmp_path / "web" / "jobs"
    (jobs_dir / "j-pocket-collision.json").write_text(
        json.dumps({
            "id": "j-pocket-collision",
            "kind": "pocket_all",
            "status": "error",
            "created_at": "2026-09-05T00:00:00+00:00",
            "started_at": "2026-09-05T00:00:01+00:00",
            "finished_at": "2026-09-05T00:00:02+00:00",
            "error": "failed",
            "pocket_connection_fingerprint": "f" * 64,
            "progress": {
                "total": 2,
                "completed": 0,
                "current": None,
                "legacy": [],
                "done": [],
                "failed": [nfc_name],
                "pending": [nfd_name],
            },
            "result": {
                "total": 2,
                "completed": 0,
                "failed": 1,
                "pending": 1,
                "legacy": [],
            },
        }),
        encoding="utf-8",
    )
    monkeypatch.setattr(app_module, "_download_files", lambda _job: [])

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        songs = client.get("/api/songs").json()

    assert len(songs) == 2
    assert all(song["pocket_job"] is None for song in songs)


# ---------------------------------------------------------------------------
def test_upload_returns_202_and_job_appears_queued_or_running(client):
    res = _upload(client, title="My Song")
    assert res.status_code == 202
    body = res.json()
    assert body["dedup"] is False
    assert body["jobs"] == [{"id": body["job_id"], "target": "guitar", "dedup": False}]
    job_id = body["job_id"]

    listed = client.get("/api/jobs").json()
    assert any(j["id"] == job_id for j in listed)
    job = next(j for j in listed if j["id"] == job_id)
    assert job["title"] == "My Song"
    assert job["status"] in ("queued", "running", "done")


def test_job_reaches_done_and_package_url_is_reachable(client):
    res = _upload(client, title="斜陽")
    job_id = res.json()["job_id"]

    _wait_until(lambda: _job_status(client, job_id) == "done")
    detail = client.get(f"/api/jobs/{job_id}").json()
    # package_url is percent-encoded (see _serialize_job); non-ASCII bytes
    # are encoded too, same as any other character outside quote()'s
    # unreserved set.
    assert detail["package_url"] == (
        "/packages/%E6%96%9C%E9%99%BD/%E6%96%9C%E9%99%BD.guitar.player.html"
    )
    assert detail["downloads"] == [
        {
            "track": "target",
            "label": "ギターのみ",
            "files": [
                {
                    "format": "mp3",
                    "url": "/packages/%E6%96%9C%E9%99%BD/%E6%96%9C%E9%99%BD.guitar.mp3",
                    "filename": "斜陽_ギターのみ.mp3",
                },
                {
                    "format": "wav",
                    "url": "/packages/%E6%96%9C%E9%99%BD/%E6%96%9C%E9%99%BD.guitar.wav",
                    "filename": "斜陽_ギターのみ.wav",
                },
            ],
        },
        {
            "track": "backing",
            "label": "ギターなし",
            "files": [
                {
                    "format": "mp3",
                    "url": (
                        "/packages/%E6%96%9C%E9%99%BD/"
                        "%E6%96%9C%E9%99%BD.guitar.backing.mp3"
                    ),
                    "filename": "斜陽_ギターなし.mp3",
                },
                {
                    "format": "wav",
                    "url": (
                        "/packages/%E6%96%9C%E9%99%BD/"
                        "%E6%96%9C%E9%99%BD.guitar.backing.wav"
                    ),
                    "filename": "斜陽_ギターなし.wav",
                },
            ],
        },
    ]
    assert client.get("/api/songs").json()[0]["targets"][0]["downloads"] == detail["downloads"]
    assert "original.mp3" not in str(detail["downloads"])

    import json

    stored = json.loads((client.out_dir / "web" / "jobs" / f"{job_id}.json").read_text())
    assert "downloads" not in stored

    player_res = client.get(detail["package_url"])
    assert player_res.status_code == 200
    assert "player" in player_res.text


def test_package_sidecar_is_never_served(client):
    package = client.out_dir / "Song"
    package.mkdir()
    (package / ".bunri-package.json").write_text('{"schema_version":1}')
    assert client.get("/packages/Song/.bunri-package.json").status_code == 404


def test_missing_download_file_only_makes_its_static_url_404(client):
    created = _upload(client, title="Missing Track")
    job_id = created.json()["job_id"]
    _wait_until(lambda: _job_status(client, job_id) == "done")

    package_dir = client.out_dir / "Missing Track"  # type: ignore[attr-defined]
    missing_file = package_dir / "Missing Track.guitar.backing.wav"
    missing_file.unlink()

    jobs = client.get("/api/jobs")
    assert jobs.status_code == 200
    job = next(item for item in jobs.json() if item["id"] == job_id)
    download_files = [
        file for track in job["downloads"] for file in track["files"]
    ]
    assert len(download_files) == 4
    missing_url = next(
        file["url"]
        for file in download_files
        if file["filename"] == "Missing Track_ギターなし.wav"
    )

    for file in download_files:
        response = client.get(file["url"])
        expected_status = 404 if file["url"] == missing_url else 200
        assert response.status_code == expected_status, file["url"]


def test_default_title_is_filename_stem_when_not_provided(client):
    res = _upload(client, name="my-track.wav", content=b"abc")
    job_id = res.json()["job_id"]
    job = client.get(f"/api/jobs/{job_id}").json()
    assert job["title"] == "my-track"


def test_unsupported_extension_is_rejected(client):
    res = _upload(client, name="notes.txt", content=b"hello")
    assert res.status_code == 400


def test_uppercase_extension_is_accepted(client):
    res = _upload(client, name="song.MP3", content=b"abc")
    assert res.status_code == 202


def test_oversized_upload_is_rejected_with_413(client, monkeypatch):
    monkeypatch.setattr(app_module, "MAX_UPLOAD_BYTES", 16)
    res = _upload(client, content=b"x" * 1000)
    assert res.status_code == 413


def test_reuploading_identical_content_dedups_once_done(client):
    first = _upload(client, title="Song")
    job_id = first.json()["job_id"]
    _wait_until(lambda: _job_status(client, job_id) == "done")

    second = _upload(client, title="Song (again)")
    assert second.status_code == 200
    body = second.json()
    assert body["dedup"] is True
    assert body["job_id"] == job_id
    assert len(client.fake_runner.calls) == 1


def test_reupload_adopts_completed_cli_target_without_changing_artifacts(tmp_path):
    content = b"completed by cli"
    digest = hashlib.sha1(content).hexdigest()
    package = _write_cli_package(tmp_path, "CLI Song", digest)
    for suffix in ("guitar.wav", "guitar.backing.wav", "guitar.player.html"):
        (package / f"CLI Song.{suffix}").write_bytes(f"cli-{suffix}".encode())
    before = {
        path.name: path.read_bytes()
        for path in package.iterdir()
        if path.is_file()
    }

    runner = ApiFakeRunner()
    app = create_app(tmp_path, runner=runner)
    with TestClient(app) as client:
        response = _upload(
            client,
            content=content,
            title="A different upload title",
            targets=["guitar"],
        )
        body = response.json()
        job_id = body["job_id"]

        assert response.status_code == 200
        assert body == {
            "job_id": job_id,
            "dedup": True,
            "jobs": [{"id": job_id, "target": "guitar", "dedup": True}],
        }
        assert client.get(f"/api/jobs/{job_id}").json()["status"] == "done"
        song = client.get("/api/songs").json()[0]
        assert song["title"] == "CLI Song"
        assert song["targets"][0]["id"] == job_id
        assert song["targets"][0]["status"] == "done"
        assert runner.calls == []

    assert {
        path.name: path.read_bytes()
        for path in package.iterdir()
        if path.is_file()
    } == before
    record = json.loads((tmp_path / f"web/jobs/{job_id}.json").read_text())
    assert record["log"] is None
    assert record["upload"] == f"web/uploads/{digest}.mp3"
    assert record["created_at"] == record["started_at"] == record["finished_at"]

    restarted_runner = ApiFakeRunner()
    restarted = create_app(tmp_path, runner=restarted_runner)
    with TestClient(restarted) as client:
        assert client.get(f"/api/jobs/{job_id}").json()["status"] == "done"
    assert restarted_runner.calls == []


def test_reupload_adopts_completed_cli_target_and_runs_only_missing_target(tmp_path):
    content = b"cli guitar plus web bass"
    digest = hashlib.sha1(content).hexdigest()
    package = _write_cli_package(tmp_path, "CLI Band", digest)
    for suffix in ("guitar.wav", "guitar.backing.wav", "guitar.player.html"):
        (package / f"CLI Band.{suffix}").write_bytes(f"cli-{suffix}".encode())
    guitar_before = {
        path.name: path.read_bytes()
        for path in package.glob("CLI Band.guitar.*")
    }

    runner = ApiFakeRunner()
    app = create_app(tmp_path, runner=runner)
    with TestClient(app) as client:
        response = _upload(
            client,
            content=content,
            title="Ignored title",
            targets=["bass", "guitar"],
        )
        jobs = response.json()["jobs"]

        assert response.status_code == 202
        assert jobs[0]["target"] == "guitar"
        assert jobs[0]["dedup"] is True
        assert jobs[1]["target"] == "bass"
        assert jobs[1]["dedup"] is False
        _wait_until(lambda: _job_status(client, jobs[1]["id"]) == "done")
        assert runner.calls == [{"title": "CLI Band", "target": "bass"}]
        song = client.get("/api/songs").json()[0]
        guitar = next(item for item in song["targets"] if item["target"] == "guitar")
        assert guitar["id"] == jobs[0]["id"]
        assert guitar["status"] == "done"

    assert {
        path.name: path.read_bytes()
        for path in package.glob("CLI Band.guitar.*")
    } == guitar_before


def test_multiple_targets_are_normalized_and_returned_per_target(client):
    res = _upload(client, title="Band", targets=["piano", "guitar", "vocals", "bass"])
    assert res.status_code == 202
    body = res.json()
    assert [job["target"] for job in body["jobs"]] == ["guitar", "bass", "vocals", "piano"]
    assert body["job_id"] == body["jobs"][0]["id"]
    assert body["dedup"] is False
    assert all(job["dedup"] is False for job in body["jobs"])
    _wait_until(lambda: len(client.fake_runner.calls) == 4)
    assert [call["target"] for call in client.fake_runner.calls] == [
        "guitar", "bass", "vocals", "piano",
    ]


@pytest.mark.parametrize("targets", [[""], ["guitar", "guitar"], ["violin"]])
def test_invalid_targets_are_rejected_before_upload_or_job_creation(client, targets):
    res = _upload(client, targets=targets)
    assert res.status_code == 400
    assert list((client.out_dir / "web" / "uploads").iterdir()) == []
    assert client.get("/api/jobs").json() == []


def test_partial_target_dedup_creates_only_the_missing_target(client):
    first = _upload(client, content=b"same", targets=["guitar"])
    first_id = first.json()["job_id"]
    _wait_until(lambda: _job_status(client, first_id) == "done")

    second = _upload(client, content=b"same", targets=["vocals", "guitar"])
    assert second.status_code == 202
    assert second.json()["dedup"] is False
    jobs = second.json()["jobs"]
    assert jobs[0] == {"id": first_id, "target": "guitar", "dedup": True}
    assert jobs[1]["target"] == "vocals"
    assert jobs[1]["dedup"] is False


def test_upload_conflicting_with_pending_delete_is_409_without_orphan(
    tmp_path, monkeypatch
):
    import bunri.web.jobs as jobs_module
    from bunri.pocket.lock import SyncLock

    release = threading.Event()
    remote_started = threading.Event()

    def blocking_delete(*_args, **_kwargs):
        remote_started.set()
        release.wait(timeout=5)

    monkeypatch.setattr(jobs_module, "delete_track", blocking_delete)
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        content = b"same audio in another container extension"
        first = _upload(c, name="song.mp3", content=content, title="Song")
        _wait_until(lambda: _job_status(c, first.json()["job_id"]) == "done")
        digest = hashlib.sha1(content).hexdigest()
        store = c.app.state.job_store
        store.create_pocket_delete_job(
            song_id=digest[:12],
            digest=digest,
            safe_name="Song",
            connection_fingerprint="f" * 64,
            sync_lock=SyncLock(tmp_path).acquire(),
        )
        assert remote_started.wait(timeout=5)
        try:
            response = _upload(c, name="song.wav", content=content, title="Song")
            uploads = {path.name for path in (tmp_path / "web" / "uploads").iterdir()}
            assert response.status_code == 409
            assert uploads == {f"{digest}.mp3"}
        finally:
            release.set()


def test_upload_with_another_digest_is_registered_during_pending_delete(
    tmp_path, monkeypatch
):
    import bunri.web.jobs as jobs_module
    from bunri.pocket.lock import SyncLock

    release = threading.Event()
    remote_started = threading.Event()

    def blocking_delete(*_args, **_kwargs):
        remote_started.set()
        release.wait(timeout=5)

    monkeypatch.setattr(jobs_module, "delete_track", blocking_delete)
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        deleting_content = b"audio being deleted"
        first = _upload(c, content=deleting_content, title="Deleting Song")
        _wait_until(lambda: _job_status(c, first.json()["job_id"]) == "done")
        deleting_digest = hashlib.sha1(deleting_content).hexdigest()
        store = c.app.state.job_store
        store.create_pocket_delete_job(
            song_id=deleting_digest[:12],
            digest=deleting_digest,
            safe_name="Deleting Song",
            connection_fingerprint="f" * 64,
            sync_lock=SyncLock(tmp_path).acquire(),
        )
        assert remote_started.wait(timeout=5)
        try:
            other_content = b"unrelated audio"
            response = _upload(c, content=other_content, title="Other Song")
            job = store.get_job(response.json()["job_id"])
            registered = (job.kind, job.digest, job.status)
        finally:
            release.set()

    assert response.status_code == 202
    assert registered == (
        "separate",
        hashlib.sha1(other_content).hexdigest(),
        "queued",
    )


def test_songs_group_digest_and_use_latest_jobs_in_target_order(tmp_path):
    _write_job_file(
        tmp_path, "j-old-guitar", digest="digest-a", title="Old title", target="guitar",
        created_at="2026-01-01T00:00:00+00:00",
    )
    _write_job_file(
        tmp_path, "j-new-guitar", digest="digest-a", title="New title", target="guitar",
        created_at="2026-01-02T00:00:00+00:00",
    )
    _write_job_file(
        tmp_path, "j-vocals", digest="digest-a", title="New title", target="vocals",
        created_at="2026-01-02T00:00:00+00:00",
    )
    _write_job_file(
        tmp_path, "j-legacy", digest="digest-a", title="New title", target="zither",
        created_at="2026-01-01T12:00:00+00:00",
    )
    _write_job_file(
        tmp_path, "j-other", digest="digest-b", title="Other", target="bass",
        created_at="2025-12-01T00:00:00+00:00",
    )
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        songs = c.get("/api/songs").json()
        legacy = c.get("/api/jobs/j-legacy").json()

    assert [song["title"] for song in songs] == ["New title", "Other"]
    song = songs[0]
    assert song["id"] == hashlib.sha256(b"digest-a").hexdigest()
    assert song["created_at"] == "2026-01-02T00:00:00+00:00"
    assert [target["target"] for target in song["targets"]] == ["guitar", "vocals", "zither"]
    assert song["targets"][0]["id"] == "j-new-guitar"
    assert [target["target_label"] for target in song["targets"]] == ["ギター", "ボーカル", "zither"]
    assert "title" not in song["targets"][0]
    assert legacy["status"] == "done"
    assert legacy["package_url"] == "/packages/New%20title/New%20title.zither.player.html"


def test_unknown_job_id_is_404(client):
    res = client.get("/api/jobs/j-does-not-exist")
    assert res.status_code == 404


def test_delete_song_returns_204_and_removes_it_from_both_lists(client):
    created = _upload(client, title="Delete me")
    job_id = created.json()["job_id"]
    _wait_until(lambda: _job_status(client, job_id) == "done")
    song_id = client.get("/api/songs").json()[0]["id"]

    deleted = client.delete(f"/api/songs/{song_id}")

    assert deleted.status_code == 204
    assert deleted.content == b""
    assert client.get("/api/songs").json() == []
    assert client.get("/api/jobs").json() == []
    assert client.delete(f"/api/songs/{song_id}").status_code == 404


def test_cli_song_keeps_identity_until_cache_deletion_can_be_retried(
    tmp_path, monkeypatch
):
    import bunri.safepath as safepath_module

    digest = "c" * 40
    package = _write_cli_package(tmp_path, "Retry CLI Delete", digest)
    sidecar = package / ".bunri-package.json"
    cache = tmp_path / ".cache" / digest[:12]
    cache.mkdir(parents=True)
    (cache / "stem.wav").write_bytes(b"cached stem")
    real_rmtree = safepath_module.shutil.rmtree

    def fail_cache(path, *args, **kwargs):
        if path == cache.resolve():
            raise OSError("simulated cache delete failure")
        return real_rmtree(path, *args, **kwargs)

    monkeypatch.setattr(safepath_module.shutil, "rmtree", fail_cache)
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        song_id = client.get("/api/songs").json()[0]["id"]

        failed = client.delete(f"/api/songs/{song_id}")

        assert failed.status_code == 500
        assert package.is_dir()
        assert sidecar.is_file()
        assert cache.is_dir()
        assert client.get("/api/songs").json()[0]["id"] == song_id

        monkeypatch.setattr(safepath_module.shutil, "rmtree", real_rmtree)
        retried = client.delete(f"/api/songs/{song_id}")

        assert retried.status_code == 204
        assert client.get("/api/songs").json() == []

    assert not package.exists()
    assert not cache.exists()


def test_cli_song_keeps_identity_when_package_file_deletion_fails(
    tmp_path, monkeypatch
):
    import bunri.safepath as safepath_module

    digest = "d" * 40
    package = _write_cli_package(tmp_path, "Retry Package Delete", digest)
    sidecar = package / ".bunri-package.json"
    audio = package / "Retry Package Delete.guitar.wav"
    audio.write_bytes(b"audio")
    cache = tmp_path / ".cache" / digest[:12]
    cache.mkdir(parents=True)
    (cache / "stem.wav").write_bytes(b"cached stem")
    real_unlink = safepath_module.os.unlink

    def fail_audio(path, *args, **kwargs):
        if path == audio.name and kwargs.get("dir_fd") is not None:
            raise OSError("simulated audio delete failure")
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(safepath_module.os, "unlink", fail_audio)
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        listed = client.get("/api/songs").json()
        song_id = listed[0]["id"]

        failed = client.delete(f"/api/songs/{song_id}")

        assert failed.status_code == 500
        assert sidecar.is_file()
        assert audio.is_file()
        assert client.get("/api/songs").json()[0]["id"] == song_id

        monkeypatch.setattr(safepath_module.os, "unlink", real_unlink)
        retried = client.delete(f"/api/songs/{song_id}")

        assert retried.status_code == 204
        assert client.get("/api/songs").json() == []

    assert not package.exists()
    assert not cache.exists()


def test_delete_package_unlinks_external_symlink_without_touching_target(tmp_path):
    digest = "e" * 40
    package = _write_cli_package(tmp_path, "Linked Package", digest)
    external = tmp_path.parent / f"{tmp_path.name}-external.txt"
    external.write_bytes(b"keep")
    link = package / "external-link"
    link.symlink_to(external)

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        song_id = client.get("/api/songs").json()[0]["id"]
        deleted = client.delete(f"/api/songs/{song_id}")

        assert deleted.status_code == 204

    assert not package.exists()
    assert not link.exists()
    assert external.read_bytes() == b"keep"


def test_delete_package_does_not_follow_replacement_parent_symlink(
    tmp_path, monkeypatch
):
    import bunri.safepath as safepath_module

    digest = "0" * 40
    package = _write_cli_package(tmp_path, "Swapped Package", digest)
    audio_name = "Swapped Package.guitar.wav"
    (package / audio_name).write_bytes(b"package audio")
    moved_package = tmp_path / "moved-package"
    external = tmp_path / "external-package"
    external.mkdir()
    external_audio = external / audio_name
    external_identity = external / ".bunri-package.json"
    external_audio.write_bytes(b"external audio")
    external_identity.write_bytes(b"external identity")
    real_scandir = safepath_module.os.scandir
    swapped = False

    def swap_package(scandir_path):
        nonlocal swapped
        if isinstance(scandir_path, int) and not swapped:
            swapped = True
            package.rename(moved_package)
            package.symlink_to(external, target_is_directory=True)
        return real_scandir(scandir_path)

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        song_id = client.get("/api/songs").json()[0]["id"]
        monkeypatch.setattr(safepath_module.os, "scandir", swap_package)

        failed = client.delete(f"/api/songs/{song_id}")

        assert failed.status_code == 500

    assert swapped
    assert package.is_symlink()
    assert external_audio.read_bytes() == b"external audio"
    assert external_identity.read_bytes() == b"external identity"


def test_delete_song_reports_failure_when_package_rmdir_fails(tmp_path, monkeypatch):
    import bunri.safepath as safepath_module

    digest = "1" * 40
    package = _write_cli_package(tmp_path, "Rmdir Failure", digest)
    sidecar = package / ".bunri-package.json"
    real_rmdir = safepath_module.os.rmdir

    def fail_package(path, *args, **kwargs):
        if path == package.name and kwargs.get("dir_fd") is not None:
            raise OSError("simulated package rmdir failure")
        return real_rmdir(path, *args, **kwargs)

    monkeypatch.setattr(safepath_module.os, "rmdir", fail_package)
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        song_id = client.get("/api/songs").json()[0]["id"]
        failed = client.delete(f"/api/songs/{song_id}")

        assert failed.status_code == 500

    assert package.is_dir()
    assert not sidecar.exists()


def test_delete_song_returns_204_while_unrelated_pocket_single_is_active(client):
    from bunri.web.jobs import Job

    created = _upload(client, title="Delete while syncing another song")
    _wait_until(lambda: _job_status(client, created.json()["job_id"]) == "done")
    web_song_id = client.get("/api/songs").json()[0]["id"]
    unrelated = Job(
        id="j-unrelated-pocket-single",
        digest="",
        title="",
        target="",
        status="running",
        created_at="2026-09-07T00:00:00+00:00",
        kind="pocket_single",
        pocket_song_id="b" * 12,
        pocket_digest="b" * 40,
        pocket_safe_name="Other",
        pocket_connection_fingerprint="f" * 64,
    )
    store = client.app.state.job_store
    with store._lock:
        store._jobs[unrelated.id] = unrelated

    deleted = client.delete(f"/api/songs/{web_song_id}")

    assert deleted.status_code == 204
    assert deleted.content == b""


def test_delete_song_with_pocket_flag_returns_202_and_uses_server_side_identity(client, monkeypatch):
    import base64
    import bunri.web.jobs as jobs_module
    from bunri.package_metadata import PackageMetadata, SourceIdentity, TargetMetadata, write_package_metadata
    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config

    content = b"pocket-delete"
    digest = hashlib.sha1(content).hexdigest()
    created = _upload(client, content=content, title="Delete Pocket")
    _wait_until(lambda: _job_status(client, created.json()["job_id"]) == "done")
    package = client.out_dir / "Delete Pocket"
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            "Delete Pocket",
            "Delete Pocket",
            SourceIdentity("sha1", digest, digest[:12]),
            (TargetMetadata("guitar", ("mp3", "wav")),),
        ),
    )
    (package / "Delete Pocket.original.mp3").write_bytes(content)
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://example.invalid", token)
    save_config(client.out_dir, config)
    calls = []
    monkeypatch.setattr(jobs_module, "delete_track", lambda _out, target, **kwargs: calls.append(target))
    web_song_id = client.get("/api/songs").json()[0]["id"]

    fingerprint = connection_fingerprint(config)
    response = client.delete(
        f"/api/songs/{web_song_id}?pocket=true&pocket_fingerprint={fingerprint}"
    )

    assert response.status_code == 202
    assert set(response.json()) == {"job_id"}
    _wait_until(lambda: client.get(f"/api/jobs/{response.json()['job_id']}").json()["status"] == "done")
    assert client.app.state.job_store.get_job(
        response.json()["job_id"]
    ).pocket_connection_fingerprint == fingerprint
    assert calls[0].song_id == digest[:12]
    assert calls[0].digest == digest


def test_pocket_delete_rejects_changed_connection_before_registering_job(client):
    import base64

    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config
    from bunri.pocket.lock import SyncLock

    created = _upload(client, title="Connection Changed")
    _wait_until(lambda: _job_status(client, created.json()["job_id"]) == "done")
    web_song_id = client.get("/api/songs").json()[0]["id"]
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    displayed = PocketConfig("https://shelf-a.invalid", token)
    save_config(client.out_dir, PocketConfig("https://shelf-b.invalid", token))
    store = client.app.state.job_store
    before_ids = {job.id for job in store.list_jobs()}

    response = client.delete(
        f"/api/songs/{web_song_id}?pocket=true&"
        f"pocket_fingerprint={connection_fingerprint(displayed)}"
    )

    assert response.status_code == 409
    assert response.json() == {
        "detail": (
            "Pocket の接続先が変更されたため削除を中止しました。"
            "状態を再読込して確認し直してください。"
        )
    }
    assert {job.id for job in store.list_jobs()} == before_ids
    assert store._queue.empty()
    reacquired = SyncLock(client.out_dir).acquire()
    reacquired.release()


def test_pocket_delete_rejects_request_without_connection_fingerprint(client):
    created = _upload(client, title="Missing Fingerprint")
    _wait_until(lambda: _job_status(client, created.json()["job_id"]) == "done")
    web_song_id = client.get("/api/songs").json()[0]["id"]
    store = client.app.state.job_store
    before_ids = {job.id for job in store.list_jobs()}

    response = client.delete(f"/api/songs/{web_song_id}?pocket=true")

    assert response.status_code == 409
    assert "状態を再読込して確認し直してください" in response.json()["detail"]
    assert {job.id for job in store.list_jobs()} == before_ids
    assert store._queue.empty()


def test_pocket_delete_refuses_unsaved_job_without_remote_side_effect(
    client, monkeypatch
):
    import base64

    import bunri.web.jobs as jobs_module
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )
    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config
    from bunri.pocket.lock import SyncLock

    content = b"pocket-delete-with-unsafe-job-directory"
    digest = hashlib.sha1(content).hexdigest()
    created = _upload(client, content=content, title="Unsafe Pocket Delete")
    _wait_until(lambda: _job_status(client, created.json()["job_id"]) == "done")
    package = client.out_dir / "Unsafe Pocket Delete"
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            "Unsafe Pocket Delete",
            "Unsafe Pocket Delete",
            SourceIdentity("sha1", digest, digest[:12]),
            (TargetMetadata("guitar", ("mp3", "wav")),),
        ),
    )
    (package / "Unsafe Pocket Delete.original.mp3").write_bytes(content)
    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://example.invalid", token)
    save_config(client.out_dir, config)

    jobs_dir = client.out_dir / "web" / "jobs"
    saved_jobs = client.out_dir / "saved-jobs"
    jobs_dir.rename(saved_jobs)
    outside = client.out_dir / "outside-jobs"
    outside.mkdir()
    jobs_dir.symlink_to(outside, target_is_directory=True)
    remote_calls = []
    monkeypatch.setattr(
        jobs_module,
        "delete_track",
        lambda *_args, **_kwargs: remote_calls.append("delete"),
    )
    store = client.app.state.job_store
    before_ids = {job.id for job in store.list_jobs()}
    web_song_id = client.get("/api/songs").json()[0]["id"]

    response = client.delete(
        f"/api/songs/{web_song_id}?pocket=true&"
        f"pocket_fingerprint={connection_fingerprint(config)}"
    )

    assert response.status_code == 500
    assert response.json() == {"detail": "削除ジョブを安全に保存できません。"}
    assert {job.id for job in store.list_jobs()} == before_ids
    assert store._queue.empty()
    assert remote_calls == []
    reacquired = SyncLock(client.out_dir).acquire()
    reacquired.release()
    assert list(outside.iterdir()) == []


def test_pocket_status_reports_validated_remote_only_tracks(client, monkeypatch):
    import base64
    from bunri.pocket.config import PocketConfig, connection_fingerprint, save_config
    from bunri.pocket.service import LibraryTrack

    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    config = PocketConfig("https://example.invalid", token)
    save_config(client.out_dir, config)
    monkeypatch.setattr(app_module, "inspect_packages", lambda *_args: ())
    monkeypatch.setattr(
        app_module,
        "list_library_tracks",
        lambda *_args, **_kwargs: (LibraryTrack("abcdef123456", "Remote <script>"),),
    )

    response = client.get("/api/pocket/status")

    assert response.status_code == 200
    assert response.json()["connection_fingerprint"] == connection_fingerprint(config)
    assert "example.invalid" not in response.text and token not in response.text
    assert response.json()["remote_only"] == [
        {"song_id": "abcdef123456", "title": "Remote <script>"}
    ]


def test_pocket_status_distinguishes_library_failure_from_an_empty_shelf(
    client, monkeypatch
):
    import base64
    from bunri.pocket.config import PocketConfig, save_config

    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(client.out_dir, PocketConfig("https://example.invalid", token))
    monkeypatch.setattr(app_module, "inspect_packages", lambda *_args: ())

    monkeypatch.setattr(app_module, "list_library_tracks", lambda *_args, **_kwargs: ())
    empty = client.get("/api/pocket/status").json()

    def fail_library(*_args, **_kwargs):
        raise RuntimeError("private remote detail")

    monkeypatch.setattr(app_module, "list_library_tracks", fail_library)
    unknown = client.get("/api/pocket/status").json()

    assert "state" not in empty
    assert empty["remote_only"] == []
    assert unknown["state"] == "unknown"
    assert unknown["message"] == "Bunri Pocket の状態を確認できません。"
    assert unknown["remote_only"] == []
    assert "private remote detail" not in str(unknown)


def test_pocket_status_survives_a_capabilities_failure_with_unknown_songs(
    client, monkeypatch
):
    import base64

    from bunri.pocket.config import PocketConfig, save_config
    from bunri.pocket.http import PocketHTTPError

    token = base64.urlsafe_b64encode(b"x" * 32).decode().rstrip("=")
    save_config(client.out_dir, PocketConfig("https://example.invalid", token))
    for name, digest in (("First", "a" * 40), ("Second", "b" * 40)):
        package = _write_cli_package(client.out_dir, name, digest, formats=("mp3",))
        for suffix in ("original", "guitar", "guitar.backing"):
            (package / f"{name}.{suffix}.mp3").write_bytes(b"audio")
    (client.out_dir / "Legacy").mkdir()

    requests = []

    class UnauthorizedPocket:
        def capabilities(self):
            requests.append("capabilities")
            raise PocketHTTPError(401, "UNAUTHORIZED", "https://example.invalid")

        def get_json(self, path):
            requests.append(path)
            raise PocketHTTPError(401, "UNAUTHORIZED", "https://example.invalid")

        def head_media(self, song_id, name):
            pytest.fail("media must not be checked when capabilities failed")

    monkeypatch.setattr(app_module, "PocketHTTPClient", lambda *_args: UnauthorizedPocket())

    response = client.get("/api/pocket/status")

    assert response.status_code == 200
    songs = {song["safe_name"]: song for song in response.json()["songs"]}
    assert songs["Legacy"]["state"] == "legacy"
    for name in ("First", "Second"):
        assert songs[name]["state"] == "unknown"
        assert songs[name]["can_sync"] is False
        assert songs[name]["message"] == "Bunri Pocket の状態を確認できません。"
    # One capabilities read for the listing; the library read is the
    # remote-only list, which is unchanged.
    assert requests == ["capabilities", "library"]


def test_delete_unknown_song_is_404(client):
    assert client.delete("/api/songs/not-a-song").status_code == 404


def test_delete_active_song_is_409_without_side_effects(tmp_path):
    hold = threading.Event()
    release = threading.Event()

    class HoldingRunner(ApiFakeRunner):
        def __call__(self, *args, **kwargs):
            hold.set()
            release.wait(timeout=5)
            return super().__call__(*args, **kwargs)

    app = create_app(tmp_path, runner=HoldingRunner())
    with TestClient(app) as c:
        created = _upload(c, title="Active")
        job_id = created.json()["job_id"]
        assert hold.wait(timeout=5)
        song_id = c.get("/api/songs").json()[0]["id"]
        response = c.delete(f"/api/songs/{song_id}")
        assert response.status_code == 409
        detail = c.get(f"/api/jobs/{job_id}")
        assert detail.status_code == 200
        assert detail.json()["downloads"] == []
        release.set()


def test_delete_shared_package_is_409_without_side_effects(tmp_path):
    shared = "Shared/Shared.guitar.player.html"
    _write_job_file(tmp_path, "j-one", digest="one", title="One", package=shared)
    _write_job_file(tmp_path, "j-two", digest="two", title="Two", package=shared)
    (tmp_path / "Shared").mkdir()
    marker = tmp_path / "Shared/marker"
    marker.write_text("keep", encoding="utf-8")
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        song = next(song for song in c.get("/api/songs").json() if song["title"] == "One")
        response = c.delete(f"/api/songs/{song['id']}")
        assert response.status_code == 409
        assert len(c.get("/api/jobs").json()) == 2
    assert marker.exists()


def test_delete_path_refusal_is_500_and_keeps_job(client):
    created = _upload(client, title="Unsafe")
    job_id = created.json()["job_id"]
    _wait_until(lambda: _job_status(client, job_id) == "done")
    package = client.out_dir / "Unsafe"  # type: ignore[attr-defined]
    outside = client.out_dir / "outside"  # type: ignore[attr-defined]
    package.rename(outside)
    package.symlink_to(outside, target_is_directory=True)
    song_id = client.get("/api/songs").json()[0]["id"]

    response = client.delete(f"/api/songs/{song_id}")

    assert response.status_code == 500
    assert client.get(f"/api/jobs/{job_id}").status_code == 200
    assert (outside / "Unsafe.guitar.player.html").exists()


def test_job_list_is_newest_first(client):
    first = _upload(client, name="a.mp3", content=b"aaa", title="A").json()["job_id"]
    _wait_until(lambda: _job_status(client, first) == "done")
    second = _upload(client, name="b.mp3", content=b"bbb", title="B").json()["job_id"]

    ids = [j["id"] for j in client.get("/api/jobs").json()]
    assert ids.index(second) < ids.index(first)


def test_index_page_serves_html(client):
    res = client.get("/")
    assert res.status_code == 200
    assert "text/html" in res.headers["content-type"]
    assert "Bunri" in res.text


def test_index_page_embeds_the_favicon_once(client):
    from bunri.favicon import FAVICON_HREF

    html = client.get("/").text

    assert html.count('rel="icon"') == 1
    assert f'<link rel="icon" type="image/svg+xml" href="{FAVICON_HREF}">' in html


def test_failed_job_reports_log_tail_as_error(client):
    failing_client_runner = ApiFakeRunner(returncode=1)
    app = create_app(client.out_dir / "other", runner=failing_client_runner)
    with TestClient(app) as c:
        res = _upload(c, title="Boom")
        job_id = res.json()["job_id"]
        _wait_until(lambda: _job_status(c, job_id) == "error")
        detail = c.get(f"/api/jobs/{job_id}").json()
        assert detail["error"] is not None
        assert "fake bunri run" in detail["error"]
        assert detail["package_url"] is None
        assert detail["downloads"] == []


def test_directory_listing_is_not_exposed(client):
    res = _upload(client, title="Song")
    job_id = res.json()["job_id"]
    _wait_until(lambda: _job_status(client, job_id) == "done")

    res = client.get("/packages/Song/")
    assert res.status_code in (404, 403)


def test_private_out_dir_areas_are_not_served(client):
    """/packages must expose packages only: the uploaded source audio, job
    records and logs under web/, and .cache/ intermediates all live in the
    same out_dir but must not resolve."""
    resp = _upload(client)
    job_id = resp.json()["job_id"]
    _wait_until(lambda: _job_status(client, job_id) == "done")
    job = client.get(f"/api/jobs/{job_id}").json()
    assert client.get(job["package_url"]).status_code == 200  # packages do serve

    uploads = [p for p in (client.out_dir / "web" / "uploads").iterdir() if p.is_file()]
    assert uploads, "expected the uploaded source to be stored"
    assert client.get(f"/packages/web/uploads/{uploads[0].name}").status_code == 404
    # Double slash must not bypass the segment check.
    assert client.get(f"/packages//web/uploads/{uploads[0].name}").status_code == 404
    assert client.get(f"/packages/web/jobs/{job_id}.json").status_code == 404
    assert client.get(f"/packages/web/logs/{job_id}.log").status_code == 404
    assert client.get("/packages/.cache/anything").status_code == 404


def test_uppercase_private_dir_aliases_are_blocked_via_casefold(client):
    """Regression for the case-insensitivity bypass: a literal, differently-
    cased "WEB"/".CACHE" directory must be blocked exactly like the real
    "web"/".cache" ones -- created here with their real (uppercase) names
    rather than relying on a lowercase directory being reachable through an
    uppercase URL, so the bug reproduces on a case-sensitive filesystem
    (Linux CI) too, not just on macOS's case-insensitive default."""
    secret_web_dir = client.out_dir / "WEB"
    secret_web_dir.mkdir(parents=True, exist_ok=True)
    (secret_web_dir / "secret.txt").write_text("do not leak", encoding="utf-8")

    secret_cache_dir = client.out_dir / ".CACHE"
    secret_cache_dir.mkdir(parents=True, exist_ok=True)
    (secret_cache_dir / "secret.txt").write_text("do not leak", encoding="utf-8")

    assert client.get("/packages/WEB/secret.txt").status_code == 404
    assert client.get("/packages/.CACHE/secret.txt").status_code == 404


def test_dotfile_anywhere_under_a_package_path_is_blocked(client):
    package_dir = client.out_dir / "Song"
    package_dir.mkdir(parents=True, exist_ok=True)
    (package_dir / ".secret").write_text("do not leak", encoding="utf-8")

    assert client.get("/packages/Song/.secret").status_code == 404


def _write_job_file(out_dir: Path, job_id: str, **overrides) -> None:
    """A persisted job record. `package` and `log` default to the values the
    store derives from the title/target/id, because those are the only ones
    the loader accepts -- a record may only claim its own package and write
    its own log."""
    import json

    title = overrides.get("title", "Song 1")
    target = overrides.get("target", "guitar")
    payload = {
        "id": job_id,
        "digest": "d-legacy",
        "title": title,
        "target": target,
        "status": "done",
        "created_at": "2026-01-01T00:00:00+00:00",
        "started_at": "2026-01-01T00:00:01+00:00",
        "finished_at": "2026-01-01T00:00:02+00:00",
        "error": None,
        "package": f"{safe_filename(title)}/{safe_filename(title)}.{target}.player.html",
        "log": f"web/logs/{job_id}.log",
        "upload": "web/uploads/song.mp3",
    }
    payload.update(overrides)
    jobs_dir = out_dir / "web" / "jobs"
    jobs_dir.mkdir(parents=True, exist_ok=True)
    (jobs_dir / f"{job_id}.json").write_text(json.dumps(payload), encoding="utf-8")


def test_package_url_is_percent_encoded_for_spaces(tmp_path):
    """A space survives safe_filename, so it reaches the URL and has to be
    encoded there -- otherwise the link breaks in the browser."""
    _write_job_file(tmp_path, "j-spaced", title="Song 1")
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        detail = c.get("/api/jobs/j-spaced").json()
        assert detail["package_url"] == "/packages/Song%201/Song%201.guitar.player.html"


def test_package_url_is_percent_encoded_for_hash_and_space(tmp_path):
    """A job record persisted by a released version, whose sanitizer left
    "#" in the slug. It is still that user's finished package, so it loads
    and is served -- with the "#" percent-encoded, or the URL would truncate
    at a fragment.

    The record's `package` is checked for shape rather than for matching what
    today's sanitizer would produce. Requiring the latter quarantined records
    like this one, discarding real packages over a slug rule that changed
    after they were written."""
    _write_job_file(
        tmp_path, "j-legacy-hash", title="Song #1",
        package="Song #1/Song #1.guitar.player.html",
    )
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        detail = c.get("/api/jobs/j-legacy-hash").json()
        assert detail["package_url"] == "/packages/Song%20%231/Song%20%231.guitar.player.html"


def test_download_urls_use_legacy_package_name_and_current_safe_title(tmp_path):
    _write_job_file(
        tmp_path,
        "j-legacy-downloads",
        title="新 曲#100%",
        package="旧 名#100%/旧 名#100%.zither.player.html",
        target="zither",
    )
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        detail = c.get("/api/jobs/j-legacy-downloads").json()

    assert [
        file["url"] for track in detail["downloads"] for file in track["files"]
    ] == [
        "/packages/%E6%97%A7%20%E5%90%8D%23100%25/%E6%97%A7%20%E5%90%8D%23100%25.zither.mp3",
        "/packages/%E6%97%A7%20%E5%90%8D%23100%25/%E6%97%A7%20%E5%90%8D%23100%25.zither.wav",
        (
            "/packages/%E6%97%A7%20%E5%90%8D%23100%25/"
            "%E6%97%A7%20%E5%90%8D%23100%25.zither.backing.mp3"
        ),
        (
            "/packages/%E6%97%A7%20%E5%90%8D%23100%25/"
            "%E6%97%A7%20%E5%90%8D%23100%25.zither.backing.wav"
        ),
    ]
    assert [track["label"] for track in detail["downloads"]] == ["zitherのみ", "zitherなし"]
    assert [
        file["filename"] for track in detail["downloads"] for file in track["files"]
    ] == [
        "新 曲_100__zitherのみ.mp3",
        "新 曲_100__zitherのみ.wav",
        "新 曲_100__zitherなし.mp3",
        "新 曲_100__zitherなし.wav",
    ]


@pytest.mark.parametrize(
    "package",
    [
        "Song/Somebody-elses.guitar.player.html",  # file half doesn't match the dir
        "Song/Song.vocals.player.html",  # a different target's package
        "../outside/outside.guitar.player.html",
        "/etc/etc.guitar.player.html",
        "web/web.guitar.player.html",  # the server's own directory
        ".hidden/.hidden.guitar.player.html",
        "Song.guitar.player.html",  # no directory at all
    ],
)
def test_a_record_claiming_a_package_of_the_wrong_shape_is_rejected(tmp_path, package):
    """Shape is not the same as "anything goes": `package` is what the API
    tells the browser to fetch, so it must still be one package directory
    containing its own player for this record's target, and nothing else."""
    _write_job_file(tmp_path, "j-claims", title="Song", package=package)
    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        assert c.get("/api/jobs/j-claims").status_code == 404
        assert c.get("/api/jobs").json() == []


@pytest.mark.parametrize(
    "url",
    [
        "/packages/Alias/uploads/secret.mp3",
        "/packages/Alias/jobs/j-x.json",
        "/packages/Alias/logs/j-x.log",
        "/packages/AliasC/stem.wav",
    ],
)
def test_an_internal_alias_symlink_cannot_serve_the_private_directories(tmp_path, url):
    """The segment rules describe the URL, and a symlink inside out_dir can
    make the URL innocent while the file is not: `out/Alias -> web` has no
    "web" in the path, no leading dot, and resolves inside out_dir, so every
    one of those checks passed and the user's own uploaded audio was served.

    The check now also asks where the path really lands.
    """
    out_dir = tmp_path
    (out_dir / "web" / "uploads").mkdir(parents=True)
    (out_dir / "web" / "uploads" / "secret.mp3").write_bytes(b"the user's source audio")
    (out_dir / "web" / "jobs").mkdir(parents=True, exist_ok=True)
    (out_dir / "web" / "jobs" / "j-x.json").write_text("{}", encoding="utf-8")
    (out_dir / "web" / "logs").mkdir(parents=True, exist_ok=True)
    (out_dir / "web" / "logs" / "j-x.log").write_text("log", encoding="utf-8")
    (out_dir / ".cache").mkdir(parents=True)
    (out_dir / ".cache" / "stem.wav").write_bytes(b"an expensive intermediate")

    (out_dir / "Alias").symlink_to(out_dir / "web", target_is_directory=True)
    (out_dir / "AliasC").symlink_to(out_dir / ".cache", target_is_directory=True)

    app = create_app(out_dir, runner=ApiFakeRunner())
    with TestClient(app) as c:
        assert c.get(url).status_code == 404


@pytest.mark.parametrize(
    ("real_dir", "url"),
    [
        # The case that was getting through: the URL rule casefolded, the
        # resolved-path rule compared against a literal "web", so the two
        # disagreed about a directory named WEB. On a case-sensitive
        # filesystem that is a directory of its own; on a case-insensitive
        # one it *is* web/, which makes the leak the user's real audio.
        ("WEB", "/packages/Alias/secret.txt"),
        ("Web", "/packages/Alias/secret.txt"),
        (".CACHE", "/packages/Alias/secret.txt"),
    ],
)
def test_an_alias_to_a_differently_cased_private_directory_is_refused(tmp_path, real_dir, url):
    """Asking the same question of the URL and of the resolved path only
    works if it really is the same question. It was two questions before, and
    an alias to `WEB` answered "no" to one and "yes" to the other."""
    out_dir = tmp_path
    (out_dir / real_dir).mkdir(parents=True, exist_ok=True)
    (out_dir / real_dir / "secret.txt").write_bytes(b"private to the server")
    (out_dir / "Alias").symlink_to(out_dir / real_dir, target_is_directory=True)

    app = create_app(out_dir, runner=ApiFakeRunner())
    with TestClient(app) as c:
        res = c.get(url)
        assert res.status_code == 404, f"served {res.content!r} from {real_dir}/"
        # Direct access stays refused too -- the URL rule was never the
        # broken half.
        assert c.get(f"/packages/{real_dir}/secret.txt").status_code == 404


def test_an_alias_to_a_dot_directory_deeper_in_the_tree_is_refused(tmp_path):
    """The dot rule applies to every component of the real path, not just its
    first: an alias can point at a private directory nested inside an
    otherwise ordinary package."""
    out_dir = tmp_path
    hidden = out_dir / "Song" / ".hidden"
    hidden.mkdir(parents=True)
    (hidden / "secret.txt").write_bytes(b"private to the server")
    (out_dir / "Alias2").symlink_to(hidden, target_is_directory=True)

    app = create_app(out_dir, runner=ApiFakeRunner())
    with TestClient(app) as c:
        assert c.get("/packages/Alias2/secret.txt").status_code == 404
        assert c.get("/packages/Song/.hidden/secret.txt").status_code == 404


def test_a_real_package_is_still_served_alongside_the_alias_check(tmp_path):
    """The resolve-based check must not cost the ordinary case: a genuine
    package directory still serves."""
    out_dir = tmp_path
    package = out_dir / "Song 1"
    package.mkdir(parents=True)
    (package / "Song 1.guitar.player.html").write_text("<html>player</html>", encoding="utf-8")

    app = create_app(out_dir, runner=ApiFakeRunner())
    with TestClient(app) as c:
        res = c.get("/packages/Song%201/Song%201.guitar.player.html")
        assert res.status_code == 200
        assert "player" in res.text


_PRIVATE_CONTENT = "do not leak"


def _write_private(out_dir: Path, name: str) -> None:
    path = out_dir / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(_PRIVATE_CONTENT, encoding="utf-8")


@pytest.mark.parametrize(
    "private",
    [".pocket/config.json", "web/uploads/a.mp3", "web/jobs/j-x.json", "web/logs/j-x.log", ".cache/stem.wav"],
)
@pytest.mark.parametrize(
    "spelling",
    ["%23/%2e%2e/", "%3F/%2e%2e/", "%23%2F..%2F", "%3f%2f%2e%2e%2f", "Song%23/%2e%2e/", "Alias%23/%2e%2e/Alias/"],
)
def test_no_spelling_of_a_path_reaches_a_private_file(client, spelling, private):
    """The check asks about the file that is about to be served, so how the
    request spells the way there makes no difference. Only spellings the test
    client sends as they are belong here; see
    test_web_page.py::test_no_raw_request_path_reaches_a_private_file for the
    others."""
    _write_private(client.out_dir, private)
    (client.out_dir / "Alias").symlink_to(client.out_dir, target_is_directory=True)
    for method in ("GET", "HEAD"):
        response = client.request(method, f"/packages/{spelling}{private}")
        assert response.status_code == 404
        assert _PRIVATE_CONTENT not in response.text


def test_a_package_file_with_a_hash_in_its_name_is_served(client):
    package = client.out_dir / "Song #1"
    package.mkdir()
    (package / "Song #1.guitar.mp3").write_bytes(b"fake-audio")
    response = client.get("/packages/Song%20%231/Song%20%231.guitar.mp3")
    assert response.status_code == 200
    assert response.content == b"fake-audio"


def test_dot_segments_are_judged_by_where_they_lead(client):
    package = client.out_dir / "Song"
    package.mkdir()
    (package / "Song.guitar.mp3").write_bytes(b"fake-audio")
    _write_private(client.out_dir.parent, "outside.txt")
    response = client.get("/packages/Other/%2e%2e/Song/Song.guitar.mp3")
    assert response.status_code == 200
    assert response.content == b"fake-audio"
    assert client.get("/packages/%2e%2e/outside.txt").status_code == 404
    assert client.get("/packages/Song/%2e%2e/%2e%2e/outside.txt").status_code == 404


def test_a_package_path_that_cannot_be_looked_up_is_not_found(client):
    (client.out_dir / "Loop").symlink_to(client.out_dir / "Loop")
    assert client.get("/packages/Loop/Song.mp3").status_code == 404
    assert client.get("/packages/" + "x" * 5000).status_code == 404


def test_a_private_file_cannot_be_written_through_packages(client):
    _write_private(client.out_dir, "web/uploads/a.mp3")
    for method in ("POST", "PUT", "DELETE"):
        assert client.request(method, "/packages/web/uploads/a.mp3").status_code == 405
    assert (client.out_dir / "web/uploads/a.mp3").read_text(encoding="utf-8") == _PRIVATE_CONTENT


# ---------------------------------------------------------------------------
# No answer can be shown inside another site's frame
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("method", "path", "headers", "status"),
    [
        ("GET", "/", {}, 200),
        ("GET", "/api/songs", {}, 200),
        ("GET", "/packages/Song/Song.guitar.player.html", {}, 200),
        ("GET", "/packages/Song/Song.guitar.mp3", {}, 200),
        ("GET", "/packages/Song/Song.guitar.mp3", {"Range": "bytes=0-3"}, 206),
        ("GET", "/packages/Song/missing.mp3", {}, 404),
        ("GET", "/packages/web/uploads/a.mp3", {}, 404),
        ("GET", "/nowhere", {}, 404),
        ("POST", "/api/pocket/sync", {"Origin": "http://evil.example.com"}, 403),
        ("GET", "/api/songs", {"Host": "evil.example.com"}, 400),
        ("POST", "/", {}, 405),
    ],
)
def test_every_answer_refuses_to_be_framed(client, method, path, headers, status):
    package = client.out_dir / "Song"
    package.mkdir()
    (package / "Song.guitar.player.html").write_text("<html>player</html>", encoding="utf-8")
    (package / "Song.guitar.mp3").write_bytes(b"fake-audio")
    response = client.request(method, path, headers=headers)
    assert response.status_code == status
    # Nothing but framing is restricted: the page and the player keep loading
    # their own scripts, styles and audio.
    assert response.headers.get_list("content-security-policy") == ["frame-ancestors 'none'"]
    assert response.headers.get_list("x-frame-options") == ["DENY"]


# ---------------------------------------------------------------------------
# CSRF: strict same-origin enforcement on unsafe methods
# ---------------------------------------------------------------------------
def _post_job(client, *, origin: str | None):
    headers = {"origin": origin} if origin is not None else {}
    return client.post(
        "/api/jobs",
        files={"file": ("song.mp3", io.BytesIO(b"abc"), "audio/mpeg")},
        headers=headers,
    )


def _completed_song_id(client) -> str:
    created = _upload(client, content=b"delete-origin-test", title="Origin")
    _wait_until(lambda: _job_status(client, created.json()["job_id"]) == "done")
    return client.get("/api/songs").json()[0]["id"]


@pytest.mark.parametrize("origin", [None, "http://127.0.0.1"])
def test_delete_allows_missing_or_same_origin(client, origin):
    song_id = _completed_song_id(client)
    headers = {"origin": origin} if origin is not None else {}
    assert client.delete(f"/api/songs/{song_id}", headers=headers).status_code == 204


@pytest.mark.parametrize(
    "origin",
    ["http://evil.example.com", "http://127.0.0.1:9999", "http://127.0.0.1:not-a-port"],
)
def test_delete_rejects_bad_origins_without_side_effects(client, origin):
    song_id = _completed_song_id(client)
    before_jobs = client.get("/api/jobs").json()
    response = client.delete(f"/api/songs/{song_id}", headers={"origin": origin})
    assert response.status_code == 403
    assert client.get("/api/jobs").json() == before_jobs
    assert client.get("/api/songs").json()[0]["id"] == song_id


def test_same_origin_post_is_allowed(client):
    res = _post_job(client, origin="http://127.0.0.1")
    assert res.status_code in (200, 202)


def test_missing_origin_header_is_allowed(client):
    res = _post_job(client, origin=None)
    assert res.status_code in (200, 202)


def test_cross_port_origin_is_rejected_with_403(client):
    res = _post_job(client, origin="http://127.0.0.1:9999")
    assert res.status_code == 403


def test_hostile_origin_is_rejected_with_403(client):
    res = _post_job(client, origin="http://evil.example.com")
    assert res.status_code == 403


def test_unparseable_origin_port_is_rejected_with_403_not_500(client):
    """A non-numeric port makes urlsplit's .port raise ValueError. An Origin
    we can't even parse is certainly not our origin, so it must take the 403
    branch -- previously the ValueError escaped the middleware and turned a
    malformed header into a server error."""
    res = _post_job(client, origin="http://127.0.0.1:not-a-port")
    assert res.status_code == 403


# ---------------------------------------------------------------------------
# Another site's page cannot start any part of the API, reads included
# ---------------------------------------------------------------------------
@pytest.fixture()
def counted_status(client, monkeypatch):
    """A connected output directory; `calls` counts the package inspections."""
    from bunri.pocket.config import PocketConfig, save_config

    save_config(client.out_dir, PocketConfig("https://example.invalid", POCKET_TOKEN))
    client.calls = []  # type: ignore[attr-defined]
    monkeypatch.setattr(app_module, "inspect_packages", lambda *args: client.calls.append(args) or ())
    monkeypatch.setattr(app_module, "list_library_tracks", lambda *_args, **_kwargs: ())
    return client


@pytest.mark.parametrize("path", ["/api/pocket/status", "/api/pocket/local"])
@pytest.mark.parametrize("site", ["cross-site", "same-site", "something-new", ""])
def test_api_reads_from_another_site_are_refused_before_any_work(counted_status, path, site):
    response = counted_status.get(path, headers={"Sec-Fetch-Site": site})
    assert response.status_code == 403
    assert response.text == "Forbidden"
    assert counted_status.calls == []


def test_the_whole_api_is_closed_to_another_site(client):
    headers = {"Sec-Fetch-Site": "cross-site"}
    for method, path in (
        ("GET", "/api/songs"),
        ("GET", "/api/jobs"),
        ("GET", "/api/nowhere"),
        ("HEAD", "/api/songs"),
        ("OPTIONS", "/api/songs"),
        ("POST", "/api/jobs"),
        ("DELETE", "/api/songs/s-1"),
    ):
        assert client.request(method, path, headers=headers).status_code == 403, (method, path)


@pytest.mark.parametrize("path", ["/api/pocket/status", "/api/pocket/local"])
@pytest.mark.parametrize("headers", [{}, {"Sec-Fetch-Site": "same-origin"}, {"Sec-Fetch-Site": "none"}])
def test_api_reads_from_this_page_the_address_bar_or_a_script_are_answered(counted_status, path, headers):
    response = counted_status.get(path, headers=headers)
    assert response.status_code == 200
    assert response.json()["connected"] is True
    assert len(counted_status.calls) == 1


def test_a_same_origin_fetch_does_not_excuse_a_foreign_origin(client):
    response = client.post(
        "/api/pocket/sync", headers={"Sec-Fetch-Site": "same-origin", "Origin": "http://evil.example.com"}
    )
    assert response.status_code == 403


def test_the_page_and_a_player_can_be_opened_from_another_site(client):
    package = client.out_dir / "Song"
    package.mkdir()
    (package / "Song.guitar.player.html").write_text("<html>player</html>", encoding="utf-8")
    for path in ("/", "/packages/Song/Song.guitar.player.html"):
        assert client.get(path, headers={"Sec-Fetch-Site": "cross-site"}).status_code == 200


def test_timezone_naive_job_file_does_not_break_the_job_list(tmp_path):
    """A hand-written/legacy job record with a timezone-naive started_at and
    no finished_at used to make _elapsed_seconds subtract a naive datetime
    from an aware "now" -> TypeError -> GET /api/jobs 500 for *every* job.
    Such a record is now rejected at load time (quarantined) instead."""
    _write_job_file(
        tmp_path,
        "j-naive",
        status="done",
        started_at="2026-01-01T00:00:01",  # no UTC offset
        finished_at=None,
    )
    _write_job_file(tmp_path, "j-fine")

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as c:
        res = c.get("/api/jobs")
        assert res.status_code == 200
        ids = [j["id"] for j in res.json()]
        assert "j-naive" not in ids
        assert "j-fine" in ids


def test_non_local_host_header_is_rejected(client):
    """DNS rebinding pins an attacker domain to 127.0.0.1; the Host header is
    the one thing the browser still reports truthfully, so reject foreign ones."""
    resp = client.get("/api/jobs", headers={"host": "evil.example.com"})
    assert resp.status_code == 400


# Starlette's TestClient calls itself this. It is a name like any other: whoever
# answers for it in the user's name resolution would share this page's origin.
_TEST_ONLY_HOST = "testserver"


@pytest.mark.parametrize("host", [_TEST_ONLY_HOST, f"{_TEST_ONLY_HOST}:8330"])
def test_a_host_name_only_tests_use_is_rejected(client, host):
    for path in ("/", "/api/jobs", "/packages/Song/Song.guitar.mp3"):
        assert client.get(path, headers={"host": host}).status_code == 400


def test_a_host_name_only_tests_use_cannot_create_a_job(client):
    response = client.post(
        "/api/jobs",
        files={"file": ("song.mp3", io.BytesIO(b"abc"), "audio/mpeg")},
        headers={"host": _TEST_ONLY_HOST, "origin": f"http://{_TEST_ONLY_HOST}"},
    )
    assert response.status_code == 400
    assert client.get("/api/jobs").json() == []
    assert client.fake_runner.calls == []


@pytest.mark.parametrize(
    "endpoint",
    [
        "connect",
        "password-reset",
        "disconnect",
        "deploy-status",
        "deploy-start",
        "deploy-password",
        "deploy-key",
        "deploy-cancel",
        "deploy-close",
    ],
)
def test_a_host_name_only_tests_use_cannot_change_the_pocket_settings(settings, endpoint):
    fingerprint = _save_shelf(settings.out_dir)
    before = _config_bytes(settings.out_dir)
    files = _pocket_files(settings.out_dir)
    headers = {
        "Host": _TEST_ONLY_HOST,
        "Origin": f"http://{_TEST_ONLY_HOST}",
        "Content-Type": "application/json",
    }
    response = _settings_request(settings, endpoint, headers=headers, fingerprint=fingerprint)
    assert response.status_code == 400
    assert _config_bytes(settings.out_dir) == before
    assert settings.pocket.created == [] and settings.pocket.bodies == []
    _assert_refused_without_effect(settings, endpoint, response, files)


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost", "127.0.0.1:8330", "localhost:8330"])
def test_the_names_of_this_machine_are_accepted_with_or_without_a_port(client, host):
    assert client.get("/", headers={"host": host}).status_code == 200
    assert client.get("/api/jobs", headers={"host": host}).status_code == 200


def test_aac_upload_is_accepted(client):
    res = _upload(client, name="song.aac", content=b"abc")
    assert res.status_code == 202


def test_mp4_video_upload_is_accepted(client):
    """Video containers are allowed: ffmpeg extracts the audio track during
    normalization (verified against a real .mp4), so the web whitelist must
    not reject them."""
    resp = _upload(client, name="live-video.mp4", content=b"fake-video-bytes")
    assert resp.status_code == 202
    job_id = resp.json()["job_id"]
    _wait_until(lambda: _job_status(client, job_id) == "done")


# ---------------------------------------------------------------------------
# L/R (stereo position split) downloads
# ---------------------------------------------------------------------------
def _write_lr_package(out_dir: Path, pan_split: str | None, *, lr_files: bool) -> Path:
    from bunri.package_metadata import (
        PackageMetadata,
        SourceIdentity,
        TargetMetadata,
        write_package_metadata,
    )

    package = out_dir / "LR Song"
    package.mkdir(parents=True)
    write_package_metadata(
        package / ".bunri-package.json",
        PackageMetadata(
            "LR Song",
            "LR Song",
            SourceIdentity("sha1", "c" * 40, "c" * 12),
            (TargetMetadata("guitar", ("mp3", "wav"), pan_split),),
        ),
    )
    suffixes = ["", ".backing"] + ([".left", ".right"] if lr_files else [])
    for suffix in suffixes:
        for audio_format in ("mp3", "wav"):
            (package / f"LR Song.guitar{suffix}.{audio_format}").write_bytes(b"artifact")
    (package / "LR Song.guitar.player.html").write_bytes(b"<html>")
    (package / "LR Song.original.mp3").write_bytes(b"artifact")
    return package


def _song_target(out_dir: Path) -> dict:
    app = create_app(out_dir, runner=ApiFakeRunner())
    with TestClient(app) as client:
        return client.get("/api/songs").json()[0]["targets"][0]


def test_left_right_package_lists_four_download_rows(tmp_path):
    _write_lr_package(tmp_path, "left_right", lr_files=True)

    target = _song_target(tmp_path)

    assert target["status"] == "done" and target["missing_files"] is False
    assert [(g["track"], g["label"]) for g in target["downloads"]] == [
        ("target", "ギターのみ"),
        ("backing", "ギターなし"),
        ("left", "L のみ"),
        ("right", "R のみ"),
    ]
    left = target["downloads"][2]["files"]
    assert [f["format"] for f in left] == ["mp3", "wav"]
    assert left[0]["url"] == "/packages/LR%20Song/LR%20Song.guitar.left.mp3"
    assert left[0]["filename"] == "LR Song_L のみ.mp3"


@pytest.mark.parametrize(
    ("pan_split", "lr_files"),
    [("single", False), ("single", True), (None, True), ("left_right", False)],
)
def test_lr_rows_need_both_the_record_and_the_files(tmp_path, pan_split, lr_files):
    _write_lr_package(tmp_path, pan_split, lr_files=lr_files)

    target = _song_target(tmp_path)

    # The split never changes whether the song counts as complete.
    assert target["status"] == "done" and target["missing_files"] is False
    assert [g["track"] for g in target["downloads"]] == ["target", "backing"]


def test_lr_split_added_later_shows_up_in_the_song_list(tmp_path, monkeypatch):
    import shutil as _shutil

    if _shutil.which("ffmpeg") is None:
        pytest.skip("needs ffmpeg")
    import numpy as np
    import soundfile as sf

    from bunri.package import add_pan_split, build_package
    from pan_split_helpers import FakeSeparator, install_fake_separator, strip_pan_split

    install_fake_separator(monkeypatch, FakeSeparator)
    source = tmp_path / "input.wav"
    sf.write(str(source), np.zeros((13230, 2), dtype=np.float32), 44100)
    build_package(source, tmp_path, title="Song")
    strip_pan_split(tmp_path, "Song")

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with TestClient(app) as client:
        before = client.get("/api/songs").json()[0]["targets"][0]
        assert [g["track"] for g in before["downloads"]] == ["target", "backing"]

        assert add_pan_split(tmp_path, "Song").status == "done"

        after = client.get("/api/songs").json()[0]["targets"][0]
        assert [g["track"] for g in after["downloads"]] == ["target", "backing", "left", "right"]
        assert after["status"] == before["status"] == "done"


# ---------------------------------------------------------------------------
# Pocket connection settings: connect, reset the viewing password, disconnect
# ---------------------------------------------------------------------------
_SAME_ORIGIN = {"Origin": "http://127.0.0.1"}
_JSON = {**_SAME_ORIGIN, "Content-Type": "application/json"}
_SHELF_URL = "https://settings-pocket.invalid/shelf"
_OTHER_SHELF_URL = "https://other-pocket.invalid"
_RESET_SALT = bytes(range(16, 32))
_RESET_KEY = bytes(range(100, 132))
_BUSY_DETAIL = "別の Pocket 操作が実行中です。完了後に再実行してください。"
_UNCHANGED = "閲覧パスワードは変わっていません。"


def _fingerprint(url: str) -> str:
    return hashlib.sha256(url.encode("utf-8")).hexdigest()


def _save_shelf(out_dir: Path, url: str = _SHELF_URL, token: str = POCKET_TOKEN) -> str:
    from bunri.pocket.config import PocketConfig, save_config

    save_config(out_dir, PocketConfig(url, token))
    return _fingerprint(url)


def _config_bytes(out_dir: Path) -> bytes | None:
    path = out_dir / ".pocket" / "config.json"
    return path.read_bytes() if path.exists() else None


def _reset_document() -> dict:
    from bunri.pocket.password import build_reset_body

    return json.loads(build_reset_body(_RESET_SALT, _RESET_KEY))


@pytest.fixture()
def settings(tmp_path, monkeypatch):
    """A TestClient whose Pocket is a fake; `settings.pocket` can be replaced
    before a request to choose how that Pocket answers."""
    import bunri.pocket.password as password_module
    import bunri.web.pocket_settings as pocket_settings

    class Holder:
        pocket = FakePocketClient()

    holder = Holder()
    monkeypatch.setattr(
        pocket_settings, "PocketHTTPClient", lambda *args: holder.pocket(*args)
    )
    monkeypatch.setattr(password_module, "CONFIRM_INTERVAL_SECONDS", 0)
    holder.launcher = ScriptedLauncher()
    app = create_app(tmp_path, runner=ApiFakeRunner(), deploy_launcher=holder.launcher)
    with TestClient(app) as c:
        holder.client = c
        holder.out_dir = tmp_path
        yield holder


# Every route of the settings that changes something, and all those of an
# installation: reading its state is a POST too.
_SETTINGS_ENDPOINTS = {
    "connect": ("POST", "/api/pocket/connect"),
    "password-reset": ("POST", "/api/pocket/password-reset"),
    "disconnect": ("DELETE", "/api/pocket/connection"),
    "deploy-status": ("POST", "/api/pocket/deploy/status"),
    "deploy-start": ("POST", "/api/pocket/deploy/start"),
    "deploy-password": ("POST", "/api/pocket/deploy/password"),
    "deploy-key": ("POST", "/api/pocket/deploy/key"),
    "deploy-cancel": ("POST", "/api/pocket/deploy/cancel"),
    "deploy-close": ("POST", "/api/pocket/deploy/close"),
}
_BODY_ENDPOINTS = [endpoint for endpoint in _SETTINGS_ENDPOINTS if endpoint != "disconnect"]
# What each answers once the guard let the request through: nobody waits for
# a password or a key without an installation.
_PASSED_THE_GUARD = dict.fromkeys(_BODY_ENDPOINTS, 200) | {"deploy-password": 409, "deploy-key": 409}


def _settings_body(endpoint: str) -> bytes:
    from bunri.pocket.password import b64url

    documents = {
        "connect": {"url": _OTHER_SHELF_URL, "token": OTHER_POCKET_TOKEN},
        "password-reset": _reset_document(),
        "deploy-password": {"id": 1},
        "deploy-key": {"id": 1, "key": b64url(_RESET_KEY)},
    }
    return json.dumps(documents.get(endpoint, {})).encode()


def _settings_request(settings, endpoint: str, *, headers: dict, fingerprint: str | None = None, content: bytes | None = None):
    method, path = _SETTINGS_ENDPOINTS[endpoint]
    if endpoint == "connect" or endpoint.startswith("deploy-"):
        body = content if content is not None else _settings_body(endpoint)
        return settings.client.request(method, path, content=body, headers=headers)
    query = f"?pocket_fingerprint={fingerprint}" if fingerprint is not None else ""
    if endpoint == "password-reset":
        body = content if content is not None else _settings_body(endpoint)
        return settings.client.request(method, f"{path}{query}", content=body, headers=headers)
    assert endpoint == "disconnect"
    return settings.client.request(method, f"{path}{query}", headers=headers)


def _assert_no_pocket_secrets(response) -> None:
    from bunri.pocket.password import b64url

    text = response.text
    for secret in (
        POCKET_TOKEN,
        OTHER_POCKET_TOKEN,
        "settings-pocket.invalid",
        "other-pocket.invalid",
        b64url(_RESET_SALT),
        b64url(_RESET_KEY),
    ):
        assert secret not in text
    assert "127.0.0.1:" not in text


def _pocket_files(out_dir: Path) -> dict[str, bytes | None]:
    """Everything below `.pocket`, with the content of the files."""
    return {
        str(path.relative_to(out_dir)): path.read_bytes() if path.is_file() else None
        for path in (out_dir / ".pocket").rglob("*")
    }


def _assert_refused_without_effect(settings, endpoint: str, response, files: dict[str, bytes | None]) -> None:
    assert settings.launcher.started == []
    assert _pocket_files(settings.out_dir) == files
    if endpoint.startswith("deploy-"):
        assert response.headers["cache-control"] == "no-store"


_SETTINGS_MODULES = ("bunri.web.pocket_settings", "bunri.web.pocket_deploy")


def _changing_settings_routes(app) -> list[tuple[str, str]]:
    """The routes of the settings modules for anything but a read."""
    return sorted(
        (method, route.path)
        for route in app.routes
        if getattr(getattr(route, "endpoint", None), "__module__", None) in _SETTINGS_MODULES
        for method in (getattr(route, "methods", None) or {"any"}) - {"GET", "HEAD", "OPTIONS"}
    )


@pytest.mark.parametrize("module", _SETTINGS_MODULES)
def test_the_settings_endpoints_are_all_that_change_something(settings, module):
    """A route missing from the list would not be sent the requests below."""
    app = settings.client.app
    assert _changing_settings_routes(app) == sorted(_SETTINGS_ENDPOINTS.values())

    def added() -> dict:
        return {}

    added.__module__ = module
    app.add_api_route("/api/pocket/added", added, methods=["GET", "PUT"])
    assert set(_changing_settings_routes(app)) - set(_SETTINGS_ENDPOINTS.values()) == {("PUT", "/api/pocket/added")}


@pytest.mark.parametrize("endpoint", _SETTINGS_ENDPOINTS)
@pytest.mark.parametrize(
    "origin",
    [None, "http://evil.example.com", "http://127.0.0.1:9999", "http://127.0.0.1:not-a-port", "null"],
)
def test_pocket_settings_need_this_origin(settings, endpoint, origin):
    fingerprint = _save_shelf(settings.out_dir)
    before = _config_bytes(settings.out_dir)
    files = _pocket_files(settings.out_dir)
    headers = {"Content-Type": "application/json"}
    if origin is not None:
        headers["Origin"] = origin
    response = _settings_request(settings, endpoint, headers=headers, fingerprint=fingerprint)
    assert response.status_code == 403
    if origin is None:
        assert response.json()["detail"] == "この操作はブラウザの Bunri 画面からだけ実行できます。"
    assert settings.pocket.created == [] and settings.pocket.bodies == []
    assert _config_bytes(settings.out_dir) == before
    _assert_no_pocket_secrets(response)
    _assert_refused_without_effect(settings, endpoint, response, files)


@pytest.mark.parametrize("endpoint", _BODY_ENDPOINTS)
@pytest.mark.parametrize(
    "content_type",
    ["text/plain", "multipart/form-data; boundary=x", "application/x-www-form-urlencoded", None],
)
def test_pocket_settings_with_a_body_need_json(settings, endpoint, content_type):
    fingerprint = _save_shelf(settings.out_dir)
    before = _config_bytes(settings.out_dir)
    files = _pocket_files(settings.out_dir)
    headers = dict(_SAME_ORIGIN)
    if content_type is not None:
        headers["Content-Type"] = content_type
    response = _settings_request(settings, endpoint, headers=headers, fingerprint=fingerprint)
    assert response.status_code == 415
    assert response.json()["detail"] == "Content-Type は application/json にしてください。"
    assert settings.pocket.created == []
    assert _config_bytes(settings.out_dir) == before
    _assert_refused_without_effect(settings, endpoint, response, files)


@pytest.mark.parametrize("endpoint", _BODY_ENDPOINTS)
@pytest.mark.parametrize("content_type", ["application/json", "application/json; charset=utf-8", "Application/JSON"])
def test_pocket_settings_json_passes_the_guard(settings, endpoint, content_type):
    fingerprint = _save_shelf(settings.out_dir)
    response = _settings_request(
        settings, endpoint, headers={**_SAME_ORIGIN, "Content-Type": content_type}, fingerprint=fingerprint
    )
    assert response.status_code == _PASSED_THE_GUARD[endpoint], response.text
    _assert_no_pocket_secrets(response)
    assert len(settings.launcher.started) == (endpoint == "deploy-start")


def test_pocket_disconnect_passes_the_guard_without_a_content_type(settings):
    fingerprint = _save_shelf(settings.out_dir)
    response = _settings_request(settings, "disconnect", headers=_SAME_ORIGIN, fingerprint=fingerprint)
    assert response.status_code == 204


@pytest.mark.parametrize("endpoint", _BODY_ENDPOINTS)
@pytest.mark.parametrize("declare_length", [True, False])
def test_pocket_settings_refuse_a_body_over_4096_bytes(settings, endpoint, declare_length):
    fingerprint = _save_shelf(settings.out_dir)
    before = _config_bytes(settings.out_dir)
    files = _pocket_files(settings.out_dir)
    body = _settings_body(endpoint)
    oversized = body + b" " * (4097 - len(body))
    assert len(oversized) == 4097
    # Without a declared length the body arrives chunked and is counted as read.
    content = oversized if declare_length else iter([oversized[:2000], oversized[2000:]])
    response = _settings_request(settings, endpoint, headers=_JSON, fingerprint=fingerprint, content=content)
    assert response.status_code == 413
    assert settings.pocket.created == []
    assert _config_bytes(settings.out_dir) == before
    _assert_refused_without_effect(settings, endpoint, response, files)
    # One byte less is read and handled.
    accepted = _settings_request(settings, endpoint, headers=_JSON, fingerprint=fingerprint, content=oversized[:-1])
    assert accepted.status_code == _PASSED_THE_GUARD[endpoint], accepted.text


# -- connect ----------------------------------------------------------------


def _post_connect(settings, document=None, *, content: bytes | None = None):
    body = content if content is not None else json.dumps(document).encode()
    return settings.client.post("/api/pocket/connect", content=body, headers=_JSON)


def test_pocket_connect_saves_the_settings_and_returns_only_the_fingerprint(settings):
    import stat

    from bunri.pocket.config import PocketConfig, read_config

    response = _post_connect(settings, {"url": _SHELF_URL + "/", "token": POCKET_TOKEN})
    assert response.status_code == 200, response.text
    assert response.json() == {
        "connection_fingerprint": _fingerprint(_SHELF_URL),
        "replaced": False,
        "warnings": [],
    }
    assert settings.pocket.created == [(_SHELF_URL, POCKET_TOKEN)]
    assert read_config(settings.out_dir) == PocketConfig(_SHELF_URL, POCKET_TOKEN)
    assert stat.S_IMODE((settings.out_dir / ".pocket").stat().st_mode) == 0o700
    assert stat.S_IMODE((settings.out_dir / ".pocket" / "config.json").stat().st_mode) == 0o600
    assert settings.client.get("/api/pocket/job").json()["connection_fingerprint"] == _fingerprint(_SHELF_URL)
    _assert_no_pocket_secrets(response)


def test_pocket_connect_replaces_an_existing_connection(settings):
    from bunri.pocket.config import PocketConfig, read_config

    _save_shelf(settings.out_dir)
    response = _post_connect(settings, {"url": _OTHER_SHELF_URL, "token": OTHER_POCKET_TOKEN})
    assert response.status_code == 200, response.text
    assert response.json()["replaced"] is True
    assert response.json()["connection_fingerprint"] == _fingerprint(_OTHER_SHELF_URL)
    assert read_config(settings.out_dir) == PocketConfig(_OTHER_SHELF_URL, OTHER_POCKET_TOKEN)
    assert POCKET_TOKEN.encode() not in _config_bytes(settings.out_dir)
    _assert_no_pocket_secrets(response)


def test_pocket_connect_overwrites_unreadable_settings(settings):
    from bunri.pocket.config import PocketConfig, read_config

    (settings.out_dir / ".pocket").mkdir()
    (settings.out_dir / ".pocket" / "config.json").write_text("{ not json", encoding="utf-8")
    response = _post_connect(settings, {"url": _SHELF_URL, "token": POCKET_TOKEN})
    assert response.status_code == 200, response.text
    assert response.json()["replaced"] is False
    assert read_config(settings.out_dir) == PocketConfig(_SHELF_URL, POCKET_TOKEN)
    _assert_no_pocket_secrets(response)


@pytest.mark.parametrize(
    "content",
    [
        json.dumps({"url": _SHELF_URL, "token": POCKET_TOKEN, "output": "elsewhere"}).encode(),
        json.dumps({"url": _SHELF_URL}).encode(),
        json.dumps({"token": POCKET_TOKEN}).encode(),
        json.dumps({"url": [_SHELF_URL], "token": POCKET_TOKEN}).encode(),
        json.dumps({"url": _SHELF_URL, "token": 12345}).encode(),
        json.dumps([_SHELF_URL, POCKET_TOKEN]).encode(),
        b"url=" + _SHELF_URL.encode(),
        b"\xff\xfe",
        b"",
    ],
)
def test_pocket_connect_rejects_any_other_body(settings, content):
    response = _post_connect(settings, content=content)
    assert response.status_code == 400
    assert response.json()["detail"] == "要求の形式が不正です。"
    assert settings.pocket.created == []
    assert not (settings.out_dir / ".pocket").exists()
    _assert_no_pocket_secrets(response)


@pytest.mark.parametrize(
    ("url", "token", "detail"),
    [
        ("ftp://settings-pocket.invalid", POCKET_TOKEN, "Pocket URL には https と host が必要です"),
        ("https://user:pass@settings-pocket.invalid", POCKET_TOKEN, "Pocket URL に userinfo、query、fragment は指定できません"),
        ("http://example.com", POCKET_TOKEN, "http は localhost または loopback address だけで使用できます"),
        (_SHELF_URL, "c2hvcnQ", "upload token が短すぎます"),
        (_SHELF_URL, "not a token!", "upload token の形式が不正です"),
    ],
)
def test_pocket_connect_reports_bad_input_without_asking_the_pocket(settings, url, token, detail):
    response = _post_connect(settings, {"url": url, "token": token})
    assert response.status_code == 400
    assert response.json()["detail"] == detail
    assert settings.pocket.created == []
    assert _config_bytes(settings.out_dir) is None
    assert "user:pass" not in response.text and "not a token!" not in response.text
    _assert_no_pocket_secrets(response)


def _connect_failures():
    from bunri.pocket.http import PocketHTTPError

    return {
        "401": (PocketHTTPError(401, "UNAUTHORIZED", _SHELF_URL), "upload token が違います。分からないときは、Bunri Pocket の設定画面で再発行してください。"),
        "404": (PocketHTTPError(404, None, _SHELF_URL), "接続先に Bunri Pocket の API が見つかりません。URL を確認してください。"),
        "500": (PocketHTTPError(500, "INTERNAL", _SHELF_URL), "Bunri Pocket との通信に失敗しました(HTTP 500)。"),
        "os_error": (OSError("getaddrinfo failed for settings-pocket.invalid"), "Bunri Pocket に接続できませんでした。URL を確認してください。"),
        "incompatible": ({"api": {"major": 2}}, "Pocket capabilities の api.major が対応していません"),
        "not_an_object": (["api"], "Pocket capabilities に api.major がありません"),
    }


@pytest.mark.parametrize("name", ["401", "404", "500", "os_error", "incompatible", "not_an_object"])
def test_pocket_connect_saves_nothing_when_the_pocket_does_not_answer_well(settings, name):
    answer, detail = _connect_failures()[name]
    settings.pocket = FakePocketClient(answer)
    response = _post_connect(settings, {"url": _SHELF_URL, "token": POCKET_TOKEN})
    assert response.status_code == 502
    assert response.json()["detail"] == detail
    assert len(settings.pocket.created) == 1
    assert _config_bytes(settings.out_dir) is None
    _assert_no_pocket_secrets(response)


def test_pocket_connect_reports_a_failed_save(settings, monkeypatch):
    import bunri.pocket.connect as connect_module

    def refuse(*_args):
        raise OSError(f"cannot write {settings.out_dir}/.pocket/config.json")

    monkeypatch.setattr(connect_module, "save_config", refuse)
    response = _post_connect(settings, {"url": _SHELF_URL, "token": POCKET_TOKEN})
    assert response.status_code == 500
    assert response.json()["detail"] == "接続設定を保存できませんでした。"
    assert _config_bytes(settings.out_dir) is None
    _assert_no_pocket_secrets(response)


def test_pocket_connect_waits_for_a_running_pocket_operation(settings):
    from bunri.pocket.lock import SyncLock

    _save_shelf(settings.out_dir)
    before = _config_bytes(settings.out_dir)
    with SyncLock(settings.out_dir):
        response = _post_connect(settings, {"url": _OTHER_SHELF_URL, "token": OTHER_POCKET_TOKEN})
    assert response.status_code == 409
    assert response.json()["detail"] == _BUSY_DETAIL
    assert settings.pocket.created == []
    assert _config_bytes(settings.out_dir) == before
    _assert_no_pocket_secrets(response)
    # The lock is released again afterwards.
    assert _post_connect(settings, {"url": _OTHER_SHELF_URL, "token": OTHER_POCKET_TOKEN}).status_code == 200


def test_pocket_connect_reaches_a_loopback_pocket_over_http(tmp_path):
    from bunri.pocket.config import PocketConfig, read_config

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with running_fake_pocket() as pocket, TestClient(app) as c:
        response = c.post(
            "/api/pocket/connect",
            content=json.dumps({"url": pocket.url, "token": POCKET_TOKEN}).encode(),
            headers=_JSON,
        )
        assert response.status_code == 200, response.text
        assert response.json()["connection_fingerprint"] == _fingerprint(pocket.url)
        (request,) = pocket.requests
        assert (request.method, request.path) == ("GET", "/api/v1/upload/capabilities")
        assert request.header("Authorization") == f"Bearer {POCKET_TOKEN}"
        assert read_config(tmp_path) == PocketConfig(pocket.url, POCKET_TOKEN)
        _assert_no_pocket_secrets(response)


# -- disconnect -------------------------------------------------------------


def _delete_connection(settings, fingerprint: str | None):
    return _settings_request(settings, "disconnect", headers=_SAME_ORIGIN, fingerprint=fingerprint)


def test_pocket_disconnect_needs_the_fingerprint_of_the_saved_connection(settings):
    missing = _delete_connection(settings, None)
    assert missing.status_code == 409
    assert missing.json()["detail"] == (
        "Pocket の接続先を確認できないため解除を中止しました。状態を再読込して確認し直してください。"
    )
    not_connected = _delete_connection(settings, _fingerprint(_SHELF_URL))
    assert not_connected.status_code == 409
    assert not_connected.json()["detail"] == "Pocket の接続設定がありません。"

    _save_shelf(settings.out_dir)
    before = _config_bytes(settings.out_dir)
    changed = _delete_connection(settings, _fingerprint(_OTHER_SHELF_URL))
    assert changed.status_code == 409
    assert changed.json()["detail"] == (
        "Pocket の接続先が変更されたため解除を中止しました。状態を再読込して確認し直してください。"
    )
    assert _config_bytes(settings.out_dir) == before
    for response in (missing, not_connected, changed):
        _assert_no_pocket_secrets(response)


def test_pocket_disconnect_reports_unreadable_settings(settings):
    (settings.out_dir / ".pocket").mkdir()
    (settings.out_dir / ".pocket" / "config.json").write_text("{ not json", encoding="utf-8")
    response = _delete_connection(settings, _fingerprint(_SHELF_URL))
    assert response.status_code == 409
    assert response.json()["detail"] == "Pocket の接続設定を確認できません。"
    assert (settings.out_dir / ".pocket" / "config.json").exists()


def test_pocket_disconnect_waits_for_a_running_pocket_operation(settings):
    from bunri.pocket.lock import SyncLock

    fingerprint = _save_shelf(settings.out_dir)
    before = _config_bytes(settings.out_dir)
    with SyncLock(settings.out_dir):
        response = _delete_connection(settings, fingerprint)
    assert response.status_code == 409
    assert response.json()["detail"] == _BUSY_DETAIL
    assert _config_bytes(settings.out_dir) == before
    _assert_no_pocket_secrets(response)


def test_pocket_disconnect_removes_only_the_saved_settings(settings):
    fingerprint = _save_shelf(settings.out_dir)
    assert settings.client.get("/api/pocket/job").json()["connected"] is True
    response = _delete_connection(settings, fingerprint)
    assert response.status_code == 204
    assert response.content == b""
    assert not (settings.out_dir / ".pocket" / "config.json").exists()
    assert (settings.out_dir / ".pocket").is_dir()
    assert (settings.out_dir / ".pocket" / "sync.lock").exists()
    job = settings.client.get("/api/pocket/job").json()
    assert job["connected"] is False and job["connection_fingerprint"] is None
    assert settings.pocket.created == []
    _assert_no_pocket_secrets(response)
    # The lock is released: connecting again works.
    assert _post_connect(settings, {"url": _SHELF_URL, "token": POCKET_TOKEN}).status_code == 200


def test_pocket_disconnect_reports_a_failed_removal(settings, monkeypatch):
    import bunri.web.pocket_settings as pocket_settings

    fingerprint = _save_shelf(settings.out_dir)

    def refuse(_out_dir):
        raise OSError(f"cannot remove {_SHELF_URL}")

    monkeypatch.setattr(pocket_settings, "delete_config", refuse)
    response = _delete_connection(settings, fingerprint)
    assert response.status_code == 500
    assert response.json()["detail"] == "接続設定を削除できませんでした。"
    assert _config_bytes(settings.out_dir) is not None
    _assert_no_pocket_secrets(response)


# -- password reset ---------------------------------------------------------


def _post_reset(settings, fingerprint: str | None, document=None, *, content: bytes | None = None):
    body = content if content is not None else json.dumps(_reset_document() if document is None else document).encode()
    return _settings_request(settings, "password-reset", headers=_JSON, fingerprint=fingerprint, content=body)


def test_pocket_password_reset_needs_the_fingerprint_of_the_saved_connection(settings):
    missing = _post_reset(settings, None)
    assert missing.status_code == 409
    assert missing.json()["detail"] == (
        "Pocket の接続先を確認できないため再設定を中止しました。状態を再読込して確認し直してください。"
    )
    not_connected = _post_reset(settings, _fingerprint(_SHELF_URL))
    assert not_connected.status_code == 409
    assert not_connected.json()["detail"] == "Pocket の接続設定がありません。"

    _save_shelf(settings.out_dir)
    changed = _post_reset(settings, _fingerprint(_OTHER_SHELF_URL))
    assert changed.status_code == 409
    assert changed.json()["detail"] == (
        "Pocket の接続先が変更されたため再設定を中止しました。状態を再読込して確認し直してください。"
    )
    assert settings.pocket.created == [] and settings.pocket.bodies == []
    for response in (missing, not_connected, changed):
        assert response.headers["cache-control"] == "no-store"
        _assert_no_pocket_secrets(response)


def test_pocket_password_reset_rebuilds_the_document_it_sends(settings):
    from bunri.pocket.password import build_reset_body

    fingerprint = _save_shelf(settings.out_dir)
    document = _reset_document()
    # Same values, another key order and spacing: what reaches the Pocket is
    # built here, not passed through.
    reordered = {
        "derived_key": document["derived_key"],
        "kdf": dict(reversed(list(document["kdf"].items()))),
    }
    content = json.dumps(reordered, indent=2).encode()
    assert content != build_reset_body(_RESET_SALT, _RESET_KEY)
    response = _post_reset(settings, fingerprint, content=content)
    assert response.status_code == 200, response.text
    assert settings.pocket.created == [(_SHELF_URL, POCKET_TOKEN)]
    assert settings.pocket.bodies == [build_reset_body(_RESET_SALT, _RESET_KEY)]
    body = response.json()
    assert set(body) == {"state", "via", "messages"}
    assert (body["state"], body["via"]) == ("completed", "response")
    assert body["messages"][0] == "閲覧パスワードを決め直しました。"
    assert len(body["messages"]) == 4
    assert response.headers["cache-control"] == "no-store"
    assert settings.pocket.auth_calls == 0
    assert settings.client.get("/api/jobs").json() == []
    _assert_no_pocket_secrets(response)


def _bad_reset_documents():
    from bunri.pocket.password import b64url

    def changed(**kdf):
        document = _reset_document()
        document["kdf"].update(kdf)
        return document

    extra = _reset_document()
    extra["password"] = "plain-text-must-not-echo"
    missing = _reset_document()
    del missing["kdf"]["dk_len"]
    short_key = _reset_document()
    short_key["derived_key"] = b64url(_RESET_KEY[:31])
    return {
        "extra key": extra,
        "missing kdf key": missing,
        "salt of 15 bytes": changed(salt=b64url(_RESET_SALT[:15])),
        "non-canonical salt": changed(salt=b64url(_RESET_SALT)[:-1] + "x"),
        "fewer iterations": changed(iterations=1000),
        "derived_key of 31 bytes": short_key,
        "not an object": [_reset_document()],
    }


@pytest.mark.parametrize(
    "name",
    ["extra key", "missing kdf key", "salt of 15 bytes", "non-canonical salt", "fewer iterations", "derived_key of 31 bytes", "not an object"],
)
def test_pocket_password_reset_rejects_any_other_document(settings, name):
    fingerprint = _save_shelf(settings.out_dir)
    response = _post_reset(settings, fingerprint, _bad_reset_documents()[name])
    assert response.status_code == 400
    assert response.json()["detail"] == "要求の形式が不正です。画面を再読込してやり直してください。"
    assert settings.pocket.created == [] and settings.pocket.bodies == []
    assert "plain-text-must-not-echo" not in response.text
    assert response.headers["cache-control"] == "no-store"
    _assert_no_pocket_secrets(response)


def test_pocket_password_reset_rejects_a_body_that_is_not_json(settings):
    fingerprint = _save_shelf(settings.out_dir)
    for content in (b"{ not json", b"\xff\xfe", b""):
        response = _post_reset(settings, fingerprint, content=content)
        assert response.status_code == 400
        assert response.json()["detail"] == "要求の形式が不正です。画面を再読込してやり直してください。"
    assert settings.pocket.created == []


def _probe_failures():
    from bunri.pocket.http import PocketHTTPError

    unsupported = "この Bunri Pocket は閲覧パスワードの再設定に未対応です。Bunri Pocket を 0.4.0 以降へ更新してください。"
    return {
        "older": ({"api": {"major": 1}, "features": {"pan_split": True}}, 409, unsupported),
        "flag_off": ({"api": {"major": 1}, "features": {"password_reset": False}}, 409, unsupported),
        "list": (["features"], 502, "Bunri Pocket の対応状況を確認できませんでした。"),
        "text": ("password_reset", 502, "Bunri Pocket の対応状況を確認できませんでした。"),
        "os_error": (OSError("cannot reach settings-pocket.invalid"), 502, "Bunri Pocket に接続できませんでした。"),
        "401": (PocketHTTPError(401, "UNAUTHORIZED", _SHELF_URL), 502, "upload token が無効です。Bunri Pocket で token を再発行した場合は接続し直してください。"),
    }


@pytest.mark.parametrize("name", ["older", "flag_off", "list", "text", "os_error", "401"])
def test_pocket_password_reset_stops_before_sending_when_support_is_not_confirmed(settings, name):
    answer, status, message = _probe_failures()[name]
    fingerprint = _save_shelf(settings.out_dir)
    settings.pocket = FakePocketClient(answer)
    response = _post_reset(settings, fingerprint)
    assert response.status_code == status
    assert response.json()["detail"] == message + _UNCHANGED
    if status == 502:
        assert "未対応" not in response.text
    assert settings.pocket.bodies == []
    assert response.headers["cache-control"] == "no-store"
    _assert_no_pocket_secrets(response)


def _reset_rejections():
    from bunri.pocket.http import PocketHTTPError

    return {
        "401": (PocketHTTPError(401, "UNAUTHORIZED", _SHELF_URL), "upload token が無効です。Bunri Pocket で token を再発行した場合は接続し直してください。"),
        "404": (PocketHTTPError(404, "NOT_FOUND", _SHELF_URL), "Bunri Pocket に再設定の経路がありません。Bunri Pocket を 0.4.0 以降へ更新するか、接続先 URL を確認してください。"),
        "422": (PocketHTTPError(422, "UNSUPPORTED_KDF", _SHELF_URL), "この Bunri の鍵導出方式を Bunri Pocket が受け付けません。Bunri を更新してください。"),
    }


@pytest.mark.parametrize("name", ["401", "404", "422"])
def test_pocket_password_reset_reports_a_rejection_as_a_result(settings, name):
    failure, message = _reset_rejections()[name]
    fingerprint = _save_shelf(settings.out_dir)
    settings.pocket = FakePocketClient(reset=failure)
    response = _post_reset(settings, fingerprint)
    assert response.status_code == 200, response.text
    assert response.json() == {
        "state": "not_applied",
        "via": "response",
        "messages": [message, _UNCHANGED],
    }
    assert settings.pocket.auth_calls == 0
    _assert_no_pocket_secrets(response)


def test_pocket_password_reset_503_is_retry_later(settings):
    from bunri.pocket.http import PocketHTTPError

    fingerprint = _save_shelf(settings.out_dir)
    settings.pocket = FakePocketClient(reset=PocketHTTPError(503, "AUTH_UNAVAILABLE", _SHELF_URL))
    response = _post_reset(settings, fingerprint)
    assert response.status_code == 200, response.text
    assert response.json() == {
        "state": "retry_later",
        "via": "response",
        "messages": ["Bunri Pocket の認証情報または保存領域を利用できませんでした。時間をおいて同じ操作を再実行してください。"],
    }
    assert settings.pocket.auth_calls == 0
    _assert_no_pocket_secrets(response)


@pytest.mark.parametrize(
    ("params", "state", "calls", "first_line"),
    [
        ([FakePocketClient.MATCH], "completed", 1, "Bunri Pocket からの応答を確認できなかったため、結果を問い合わせました。再設定は完了していました。"),
        (["AAECAwQFBgcICQoLDA0ODw"] * 3, "not_applied", 3, "Bunri Pocket からの応答を確認できなかったため、結果を問い合わせました。再設定は反映されていません。閲覧パスワードは以前のままです。"),
        ([], "unknown", 3, "Bunri Pocket からの応答を確認できなかったため、結果を問い合わせましたが、確認できませんでした。"),
    ],
)
def test_pocket_password_reset_settles_a_lost_response_by_asking(settings, params, state, calls, first_line):
    fingerprint = _save_shelf(settings.out_dir)
    settings.pocket = FakePocketClient(
        reset=OSError("timed out talking to settings-pocket.invalid"), params=params
    )
    response = _post_reset(settings, fingerprint)
    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["state"], body["via"]) == (state, "auth_params")
    assert body["messages"][0] == first_line
    assert settings.pocket.auth_calls == calls
    _assert_no_pocket_secrets(response)


def test_pocket_password_reset_runs_while_the_mutation_lock_is_held(settings):
    from bunri.pocket.lock import SyncLock

    fingerprint = _save_shelf(settings.out_dir)
    with SyncLock(settings.out_dir):
        response = _post_reset(settings, fingerprint)
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "completed"
    assert len(settings.pocket.bodies) == 1
    assert settings.client.get("/api/jobs").json() == []


def test_pocket_password_reset_reaches_a_loopback_pocket(tmp_path):
    """The whole path with the real HTTP client: the request the Pocket sees
    carries the saved token and the rebuilt document, and nothing else."""
    from bunri.pocket.password import b64url, build_reset_body

    app = create_app(tmp_path, runner=ApiFakeRunner())
    with running_fake_pocket() as pocket, TestClient(app) as c:
        fingerprint = _save_shelf(tmp_path, pocket.url)
        response = c.post(
            f"/api/pocket/password-reset?pocket_fingerprint={fingerprint}",
            content=json.dumps(_reset_document()).encode(),
            headers=_JSON,
        )
        assert response.status_code == 200, response.text
        assert response.json()["state"] == "completed"
        (reset,) = pocket.recorded("POST", "/api/v1/password/reset")
        assert reset.body == build_reset_body(_RESET_SALT, _RESET_KEY)
        assert reset.header("Authorization") == f"Bearer {POCKET_TOKEN}"
        assert reset.header("Origin") is None and reset.header("Cookie") is None
        assert pocket.salt == b64url(_RESET_SALT)
        _assert_no_pocket_secrets(response)
