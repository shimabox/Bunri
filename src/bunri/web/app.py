"""FastAPI app: upload endpoint, job list/detail, static package serving, and
the single-page UI. Deliberately free of torch / audio_separator imports (see
web/jobs.py's docstring) so `import bunri.web.app` stays fast -- the actual
separation always happens in a subprocess of the existing `bunri` CLI.
"""

from __future__ import annotations

import hashlib
import os
import re
import tempfile
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional
from urllib.parse import quote, urlsplit

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from starlette.middleware.trustedhost import TrustedHostMiddleware

from bunri.favicon import FAVICON_HREF
from bunri.registry import REGISTRY
from bunri.pocket.config import connection_fingerprint, read_config
from bunri.pocket.http import PocketHTTPClient
from bunri.pocket.lock import SyncLockBusy
from bunri.local_package import package_name_key
from bunri.pocket.service import (
    PocketServiceError,
    inspect_packages,
    list_library_tracks,
    resolve_package,
    safe_delete_error,
    safe_error,
)
from bunri.web.jobs import (
    Job,
    JobStore,
    Runner,
    Song,
    SongDeleteConflict,
    SongNotFoundError,
    safe_filename,
)
from bunri.web.pocket_deploy import ROUTES as POCKET_DEPLOY_ROUTES
from bunri.web.pocket_deploy import Launch, PocketDeploy, register_pocket_deploy_routes
from bunri.web.pocket_settings import register_pocket_settings_routes

# Audio formats plus the mp4/mov video containers, case-insensitive: the
# pipeline normalizes through ffmpeg, which extracts the audio track from a
# video file just as happily (verified against a real .mp4).
ALLOWED_EXTENSIONS = {".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".mp4", ".mov", ".webm"}
# 500MB: video uploads are legitimately much larger than audio-only files
# (a few minutes of 1080p can pass 200MB); local-only server, so be generous.
MAX_UPLOAD_BYTES = 500 * 1024 * 1024
UPLOAD_CHUNK_SIZE = 1 << 20

_TEMPLATES_DIR = Path(__file__).parent / "templates"


def _elapsed_seconds(job: Job) -> Optional[float]:
    if not job.started_at:
        return None
    start = datetime.fromisoformat(job.started_at)
    end = datetime.fromisoformat(job.finished_at) if job.finished_at else datetime.now(timezone.utc)
    return max(0.0, (end - start).total_seconds())


def _target_label(target: str) -> str:
    return REGISTRY[target].label_ja if target in REGISTRY else target


def _download_files(job: Job) -> list[dict]:
    if job.status != "done" or not job.package:
        return []

    package_name = job.package.split("/", 1)[0]
    title = safe_filename(job.title)
    target_label = _target_label(job.target)
    downloads = []
    for track, label, suffix in (
        ("target", f"{target_label}のみ", ""),
        ("backing", f"{target_label}なし", ".backing"),
    ):
        files = []
        for audio_format in ("mp3", "wav"):
            audio_name = f"{package_name}.{job.target}{suffix}.{audio_format}"
            files.append(
                {
                    "format": audio_format,
                    "url": f"/packages/{quote(f'{package_name}/{audio_name}')}",
                    "filename": f"{title}_{label}.{audio_format}",
                }
            )
        downloads.append({"track": track, "label": label, "files": files})
    return downloads


def _serialize_job(job: Job) -> dict:
    if job.kind != "separate":
        return {
            "id": job.id,
            "kind": job.kind,
            "song_id": job.pocket_song_id,
            "status": job.status,
            "created_at": job.created_at,
            "started_at": job.started_at,
            "finished_at": job.finished_at,
            "elapsed_seconds": _elapsed_seconds(job),
            "progress": job.progress,
            "result": job.result,
            "error": job.error,
        }
    return {
        "id": job.id,
        "title": job.title,
        "target": job.target,
        "status": job.status,
        "created_at": job.created_at,
        "started_at": job.started_at,
        "finished_at": job.finished_at,
        "elapsed_seconds": _elapsed_seconds(job),
        # quote()'s default safe="/" keeps the path structure readable while
        # percent-encoding anything that would otherwise break the URL --
        # notably "#" (would truncate the URL at a fragment) and spaces --
        # in job.package, which comes straight from job.title's sanitized
        # slug (see safe_filename) and the user-controlled title can still
        # contain those characters even though the slug itself never does.
        "package_url": f"/packages/{quote(job.package)}" if job.package else None,
        "downloads": _download_files(job),
        "error": job.error,
    }


def _serialize_song(song: Song, pocket_job: Job | None = None) -> dict:
    targets = []
    for target in song.targets:
        job = target.job
        if job is not None:
            serialized = _serialize_job(job)
            serialized.pop("title")
        else:
            serialized = {
                "id": None,
                "target": target.target,
                "status": target.status,
                "created_at": song.created_at,
                "started_at": None,
                "finished_at": None,
                "elapsed_seconds": None,
                "package_url": None,
                "downloads": [],
                "error": None,
            }
        serialized["status"] = target.status
        artifacts = target.artifacts
        if artifacts is not None:
            serialized["missing_files"] = not bool(artifacts.complete_formats)
            if target.status == "done" and artifacts.complete_formats and song.package_name:
                package_name = song.package_name
                label = _target_label(target.target)
                downloads = []
                tracks = [
                    ("target", f"{label}のみ", "", dict(artifacts.target_files)),
                    ("backing", f"{label}なし", ".backing", dict(artifacts.backing_files)),
                ]
                # L/R are listed only when the sidecar says they were made;
                # a missing file just drops out of the list below, without
                # touching the song's status.
                if artifacts.pan_split == "left_right":
                    tracks += [
                        ("left", "L のみ", ".left", dict(artifacts.left_files)),
                        ("right", "R のみ", ".right", dict(artifacts.right_files)),
                    ]
                for track, track_label, suffix, files in tracks:
                    track_files = [
                        {
                            "format": audio_format,
                            "url": f"/packages/{quote(f'{package_name}/{package_name}.{target.target}{suffix}.{audio_format}')}",
                            "filename": f"{safe_filename(song.title)}_{track_label}.{audio_format}",
                        }
                        for audio_format in artifacts.complete_formats
                        if files[audio_format].present
                    ]
                    if track in ("left", "right") and not track_files:
                        continue
                    downloads.append({
                        "track": track,
                        "label": track_label,
                        "files": track_files,
                    })
                serialized["downloads"] = downloads
                serialized["package_url"] = (
                    f"/packages/{quote(f'{package_name}/{package_name}.{target.target}.player.html')}"
                    if artifacts.player.present
                    else None
                )
            elif target.status != "done":
                serialized["package_url"] = None
                serialized["downloads"] = []
        else:
            serialized["missing_files"] = target.status == "missing"
            if target.status in ("missing", "conflict"):
                serialized["package_url"] = None
                serialized["downloads"] = []
        if target.status == "conflict":
            # A saved completed job can still carry its old links. Conflict
            # status always wins over those cached locations.
            serialized["package_url"] = None
            serialized["downloads"] = []
        serialized["target_label"] = _target_label(target.target)
        targets.append(serialized)
    result = {
        "id": song.id,
        "digest": song.digest,
        "title": song.title,
        "created_at": song.created_at,
        "package_name": song.package_name,
        "conflict": bool(song.conflicts),
        "conflict_packages": list(song.conflicts),
        "targets": targets,
    }
    result["pocket_job"] = _serialize_job(pocket_job) if pocket_job is not None else None
    return result


def create_app(
    out_dir: Path, runner: Optional[Runner] = None, deploy_launcher: Optional[Launch] = None
) -> FastAPI:
    """Build a configured FastAPI app. `out_dir` is where practice packages,
    uploads, job records and logs all live (the same directory the `bunri`
    CLI's `-o` points at). `runner` lets tests inject a fake subprocess
    launcher instead of actually running the CLI (see web/jobs.py), and
    `deploy_launcher` does the same for the process that installs a Bunri
    Pocket (see web/pocket_deploy.py)."""
    out_dir = Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    store = JobStore(out_dir, runner=runner) if runner is not None else JobStore(out_dir)

    pocket_deploy = PocketDeploy(out_dir, store, deploy_launcher)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        pocket_deploy.begin_cleaning()
        yield
        pocket_deploy.ask_to_stop()
        # Graceful stop (Ctrl-C / SIGTERM): take the running separation
        # subprocess down with us instead of orphaning it -- see
        # JobStore.shutdown / the sidecar reaping in jobs.py.
        store.shutdown()
        pocket_deploy.wait_until_stopped()

    # Nothing in Bunri uses FastAPI's generated documentation, and its pages
    # would load third-party scripts into the same origin as our own UI.
    app = FastAPI(
        title="Bunri Web",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.job_store = store
    app.state.out_dir = out_dir
    app.state.pocket_deploy = pocket_deploy

    # The server only ever binds 127.0.0.1, but a browser can still be lured
    # into sending requests here from a hostile page (CSRF) or via DNS
    # rebinding, where an attacker domain resolves to 127.0.0.1 and becomes
    # same-origin with us. Host-header pinning closes the rebinding read
    # path, as long as only names every browser resolves to this machine by
    # itself are listed.
    app.add_middleware(
        TrustedHostMiddleware,
        allowed_hosts=["127.0.0.1", "localhost", "::1"],
    )

    # CSRF: this server has no auth/session cookie to steal, but a POST from a
    # hostile page (or driven by DNS rebinding onto 127.0.0.1) could still
    # queue jobs / burn disk & CPU on someone else's behalf. Strict same-
    # origin enforcement on unsafe methods closes that off: the Origin header
    # is one browsers attach to every cross-origin request and cannot be
    # overridden by page script, so requiring it to name *this* origin
    # exactly (scheme+host+port) is sufficient -- no CSRF token needed for a
    # single-user local tool. Missing Origin (curl, same-origin non-CORS
    # requests some older browsers omit it for, etc.) is allowed: that header
    # is opt-in information a hostile *page* cannot suppress, so its absence
    # isn't itself suspicious the way a wrong value would be.
    _UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
    _DEFAULT_PORT_BY_SCHEME = {"http": 80, "https": 443}

    def _effective_port(scheme: str, port: Optional[int]) -> Optional[int]:
        return port if port is not None else _DEFAULT_PORT_BY_SCHEME.get(scheme)

    # Reads need a guard of their own: another site's page can't see the answer
    # to a GET, but the work behind it (inspecting every package, asking the
    # Pocket) would run all the same, and a GET carries no Origin header.
    # Browsers say where a request comes from in Sec-Fetch-Site, which page
    # script can't set. "none" is the user's own doing (address bar,
    # bookmark); a missing header is curl, a script or an older browser. Only
    # /api/ is covered, so that a link on another site can still open the page
    # or a player.
    _OWN_FETCH_SITES = {None, "same-origin", "none"}

    @app.middleware("http")
    async def _enforce_same_origin(request: Request, call_next):
        # scope["path"] is what the router matches on.
        if (
            request.scope["path"].startswith("/api/")
            and request.headers.get("sec-fetch-site") not in _OWN_FETCH_SITES
        ):
            return PlainTextResponse("Forbidden", status_code=403)
        if request.method in _UNSAFE_METHODS:
            origin = request.headers.get("origin")
            if origin is not None:
                try:
                    parsed = urlsplit(origin)
                    same_origin = (
                        bool(parsed.scheme)
                        and bool(parsed.hostname)
                        # .port parses lazily and raises ValueError on a
                        # malformed port ("http://host:not-a-port"), as does
                        # urlsplit itself on e.g. a broken IPv6 literal. An
                        # Origin we can't even parse is certainly not this
                        # origin, so it belongs in the 403 branch below --
                        # letting the ValueError escape would turn a hostile
                        # (or merely broken) header into a 500.
                        and parsed.scheme == request.url.scheme
                        and parsed.hostname == request.url.hostname
                        and _effective_port(parsed.scheme, parsed.port)
                        == _effective_port(request.url.scheme, request.url.port)
                    )
                except ValueError:
                    same_origin = False
                if not same_origin:
                    return PlainTextResponse("Forbidden", status_code=403)
        return await call_next(request)

    # Another site could otherwise show this page in an invisible frame and
    # have the user's clicks land on its buttons. Registered after every other
    # middleware, which makes it the outermost: the refusals of the inner ones
    # carry the headers too. Only framing is restricted; what a page or a
    # player loads is not.
    #
    # For the same reason, this is where the answers about an installation,
    # which can hold the code of a login, are kept out of every cache.
    @app.middleware("http")
    async def _refuse_framing(request: Request, call_next):
        response = await call_next(request)
        if request.scope["path"].startswith(POCKET_DEPLOY_ROUTES):
            response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = "frame-ancestors 'none'"
        response.headers["X-Frame-Options"] = "DENY"
        return response

    # /packages must expose only the practice packages. out_dir also holds
    # web/ (original uploads, job records, logs) and .cache/ (intermediate
    # stems) -- serving those would hand the uploaded source audio to anyone
    # who can make the browser fetch from us.
    #
    # The check is made on the file about to be served, in the function that
    # picks it (_PackageFiles.lookup_path below), and nowhere else. A check
    # on the request's URL would be about another string than the one the
    # file is opened from, and every difference between the two is a way past
    # it.
    #
    # Compare on normalized path segments, not string prefixes, so
    # "//web/..." can't slip through. casefold() so a differently-cased alias
    # of a blocked directory (e.g. a literal "WEB" folder -- distinct from
    # "web" on a case-sensitive Linux filesystem, even though the two collide
    # on macOS's default case-insensitive one) is blocked exactly like the
    # real one; the leading "." check on every segment (not just the top one)
    # blanket-blocks any dotfile/dotdir anywhere under a package path,
    # ".cache" included, instead of enumerating every private dotdir by name.
    #
    # The name a file is asked for by is not enough, though. A symlink inside
    # out_dir -- `out/Alias -> web` -- gives a name with no "web" in it, no
    # dot in it, and a target inside out_dir, so every one of those rules
    # says yes and /packages/Alias/uploads/song.mp3 hands over the private
    # original. The second half of the check therefore asks the same
    # questions of the resolved path, which is the one that gets opened.
    _BLOCKED_TOPDIRS_CF = {"web", ".cache"}

    def _names_something_private(parts: "tuple[str, ...] | list[str]") -> bool:
        """The single rule for which package paths are off limits, stated
        once and asked twice: of the segments a file is asked for by, and --
        after resolving -- of the components its path really has.

        Sharing it is the whole point. These were two rules before, and they
        disagreed: the name half casefolded, while the resolved half compared
        against a literal `out_dir/web`. So on a case-sensitive filesystem
        `/packages/WEB/...` was refused while `out/Alias -> WEB` served the
        very same directory, and one asymmetry in a pair of checks that are
        supposed to mean the same thing is all it takes. Any future rule goes
        here, where both callers get it.
        """
        if not parts:
            return False
        return parts[0].casefold() in _BLOCKED_TOPDIRS_CF or any(
            part.startswith(".") for part in parts
        )

    class _PackageFiles(StaticFiles):
        """Serves out_dir without its private parts.

        StaticFiles opens whatever lookup_path() returns and nothing else, so
        a file refused here is not served, however it was asked for. Refusing
        means answering like a file that does not exist.
        """

        def lookup_path(self, path: str) -> tuple[str, Optional[os.stat_result]]:
            not_found = ("", None)
            try:
                full_path, stat_result = super().lookup_path(path)
            except OSError:
                return not_found  # what can't be looked up can't be judged
            if stat_result is None:
                return full_path, stat_result
            # `path` is what was joined to out_dir, already normalized; a ".."
            # still in it starts with a dot like any other private name.
            if _names_something_private(Path(path).parts):
                return not_found
            real_out = out_dir.resolve()
            real = Path(full_path)
            if not real.is_relative_to(real_out):
                return not_found
            if _names_something_private(real.relative_to(real_out).parts):
                return not_found
            return full_path, stat_result

    register_pocket_settings_routes(app, out_dir, pocket_deploy.lock)
    register_pocket_deploy_routes(app, pocket_deploy)

    templates = Jinja2Templates(directory=str(_TEMPLATES_DIR))

    @app.get("/", response_class=HTMLResponse)
    def index(request: Request) -> HTMLResponse:
        return templates.TemplateResponse(
            request, "index.html.j2", {"favicon_href": FAVICON_HREF}
        )

    @app.post("/api/jobs")
    async def create_job(
        file: UploadFile = File(...),
        title: Optional[str] = Form(None),
        targets: Optional[list[str]] = Form(None),
    ) -> JSONResponse:
        requested_targets = ["guitar"] if targets is None else targets
        if (
            not requested_targets
            or any(not target or target not in REGISTRY for target in requested_targets)
            or len(set(requested_targets)) != len(requested_targets)
        ):
            raise HTTPException(status_code=400, detail="targets must be unique registered values")

        filename = file.filename or ""
        ext = Path(filename).suffix.lower()
        if ext not in ALLOWED_EXTENSIONS:
            raise HTTPException(
                status_code=400,
                detail=f"unsupported file type: {ext or '(none)'}; allowed: "
                + ", ".join(sorted(ALLOWED_EXTENSIONS)),
            )

        try:
            # Not `store.uploads_dir` directly: web/uploads is a fixed,
            # predictable name, so replacing it with a symlink would have
            # every upload land wherever it points. The read side already
            # checks this (JobStore._resolved_upload); this is its mirror,
            # and it runs before a single byte is written.
            uploads_dir = store.verified_uploads_dir()
        except OSError as exc:
            raise HTTPException(
                status_code=500,
                detail=f"upload directory is not usable, refusing to store the file: {exc}",
            )

        fd, tmp_name = tempfile.mkstemp(dir=uploads_dir, suffix=ext)
        tmp_path = Path(tmp_name)
        digest_hash = hashlib.sha1()
        size = 0
        try:
            with os.fdopen(fd, "wb") as out:
                while True:
                    chunk = await file.read(UPLOAD_CHUNK_SIZE)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > MAX_UPLOAD_BYTES:
                        raise HTTPException(
                            status_code=413,
                            detail=f"file too large (limit {MAX_UPLOAD_BYTES // (1024 * 1024)}MB)",
                        )
                    digest_hash.update(chunk)
                    out.write(chunk)
        except HTTPException:
            tmp_path.unlink(missing_ok=True)
            raise
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

        digest = digest_hash.hexdigest()
        dest = uploads_dir / f"{digest}{ext}"
        stored_new_upload = not dest.exists()
        if not stored_new_upload:
            tmp_path.unlink(missing_ok=True)  # already have this exact content on disk
        else:
            os.replace(tmp_path, dest)  # atomic rename on the same filesystem

        requested_title = (title or "").strip() or Path(filename).stem or "untitled"
        try:
            results = store.create_jobs(dest, digest, requested_title, requested_targets)
        except SongDeleteConflict as exc:
            if stored_new_upload:
                store.delete_unreferenced_upload(dest)
            raise HTTPException(status_code=409, detail=str(exc))
        jobs = [
            {"id": job.id, "target": job.target, "dedup": not created}
            for job, created in results
        ]
        all_dedup = all(not created for _, created in results)

        return JSONResponse(
            {"job_id": results[0][0].id, "dedup": all_dedup, "jobs": jobs},
            status_code=200 if all_dedup else 202,
        )

    @app.get("/api/jobs")
    def list_jobs() -> list[dict]:
        return [_serialize_job(j) for j in store.list_jobs()]

    @app.get("/api/songs")
    def list_songs() -> list[dict]:
        return [
            _serialize_song(
                song,
                store.latest_pocket_job(song.digest),
            )
            for song in store.list_songs()
        ]

    @app.get("/api/songs-legacy")
    def list_legacy_packages() -> dict:
        return {"packages": list(store.legacy_package_names())}

    @app.get("/api/pocket/job")
    def pocket_job() -> dict:
        """Which Pocket synchronization the page should be following.

        Deliberately reads only local connection state and job records: the
        remote Pocket inspection behind /api/pocket/status can take one
        timeout per song when Pocket is unreachable, and a page that had to
        wait for it would leave a running batch untracked -- no progress, no
        polling -- for that whole time after every reload.
        """
        try:
            config = read_config(out_dir)
        except (OSError, ValueError):
            config = None
        job = store.active_pocket_job() or store.latest_finished_pocket_all_job()
        return {
            "connected": config is not None,
            "connection_fingerprint": (
                connection_fingerprint(config) if config is not None else None
            ),
            "job": _serialize_job(job) if job is not None else None,
        }

    def _pocket_status(*, remote: bool) -> dict:
        try:
            config = read_config(out_dir)
        except (OSError, ValueError):
            return {
                "connected": False,
                "connection_fingerprint": None,
                "state": "unknown",
                "message": "Pocket の接続設定を確認できません。",
                "target_count": 0,
                "songs": [],
            }
        if config is None:
            return {
                "connected": False,
                "connection_fingerprint": None,
                "target_count": 0,
                "songs": [],
            }
        client = PocketHTTPClient(config.base_url, config.token) if remote else None
        packages = inspect_packages(out_dir, client)
        library_tracks = ()
        library_error = False
        if remote:
            try:
                library_tracks = list_library_tracks(out_dir, client=client)
            except (OSError, RuntimeError, ValueError):
                library_error = True
        digest_to_web_id = {
            song.digest: song.id
            for song in store.list_songs()
        }
        safe_to_web_id = {}
        for song in store.list_songs():
            package_name = song.package_name or next(
                (
                    Path(target.job.package).parent.name
                    for target in song.targets
                    if target.job is not None and target.job.package is not None
                ),
                safe_filename(song.title),
            )
            safe_to_web_id[package_name_key(package_name)] = song.id
        songs = []
        for item in packages:
            can_delete = False
            if item.song_id is not None and item.digest is not None and not item.remote.conflict:
                try:
                    resolve_package(
                        out_dir,
                        item.song_id,
                        resolution="song_id",
                        expected_digest=item.digest,
                        include_original=True,
                    )
                except PocketServiceError:
                    pass
                else:
                    can_delete = True
            songs.append({
                "web_song_id": (
                    digest_to_web_id.get(item.digest)
                    if item.digest is not None
                    else safe_to_web_id.get(package_name_key(item.safe_name))
                ),
                "song_id": item.song_id,
                "title": item.title,
                "safe_name": item.safe_name,
                "state": item.remote.state,
                "can_sync": item.remote.can_sync,
                "message": item.remote.message,
                "conflict": item.remote.conflict,
                "can_delete": can_delete,
            })
        response = {
            "connected": True,
            "connection_fingerprint": connection_fingerprint(config),
            "target_count": sum(item.song_id is not None for item in packages),
            "package_count": len(packages),
            "songs": songs,
        }
        if not remote:
            return response
        local_song_ids = {item.song_id for item in packages if item.song_id is not None}
        response["remote_only"] = [
            {"song_id": item.song_id, "title": item.title}
            for item in library_tracks
            if item.song_id not in local_song_ids
        ]
        if library_error:
            response.update(state="unknown", message="Bunri Pocket の状態を確認できません。")
        return response

    @app.get("/api/pocket/status")
    def pocket_status() -> dict:
        return _pocket_status(remote=True)

    @app.get("/api/pocket/local")
    def pocket_local() -> dict:
        """The part of the Pocket status that the output directory decides.

        Nothing is requested from the Pocket, so this answers at once: which
        songs can be sent or deleted, and under which song ID. The page uses
        it to keep upload and delete usable while /api/pocket/status is
        still comparing every package with the Pocket.
        """
        return _pocket_status(remote=False)

    def _pocket_config_or_409():
        try:
            config = read_config(out_dir)
        except (OSError, ValueError):
            raise HTTPException(status_code=409, detail="Pocket の接続設定を確認できません。")
        if config is None:
            raise HTTPException(status_code=409, detail="Pocket の接続設定がありません。")
        return config

    @app.post("/api/pocket/sync/{pocket_song_id}")
    def create_pocket_sync(
        pocket_song_id: str,
        pocket_fingerprint: str | None = None,
    ) -> JSONResponse:
        if pocket_fingerprint is None:
            raise HTTPException(
                status_code=409,
                detail=(
                    "Pocket の接続先を確認できないため同期を中止しました。"
                    "状態を再読込して確認し直してください。"
                ),
            )
        if re.fullmatch(r"[0-9a-f]{12}", pocket_song_id) is None:
            raise HTTPException(status_code=400, detail="song ID が不正です。")
        try:
            sync_lock = pocket_deploy.lock()
        except (OSError, SyncLockBusy) as exc:
            raise HTTPException(status_code=409, detail=safe_error(exc))
        try:
            config = _pocket_config_or_409()
            if pocket_fingerprint != connection_fingerprint(config):
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "Pocket の接続先が変更されたため同期を中止しました。"
                        "状態を再読込して確認し直してください。"
                    ),
                )
            package = resolve_package(
                out_dir,
                pocket_song_id,
                resolution="song_id",
                include_original=True,
            )
            job = store.create_pocket_job(
                song_id=pocket_song_id,
                digest=package.metadata.source.digest,
                safe_name=package.directory.name,
                connection_fingerprint=pocket_fingerprint,
                sync_lock=sync_lock,
            )
        except HTTPException:
            sync_lock.release()
            raise
        except PocketServiceError as exc:
            sync_lock.release()
            status = 404 if exc.kind == "not_found" else 409
            raise HTTPException(status_code=status, detail=safe_error(exc))
        except SyncLockBusy as exc:
            raise HTTPException(status_code=409, detail=safe_error(exc))
        except BaseException:
            sync_lock.release()
            raise
        return JSONResponse({"job_id": job.id}, status_code=202)

    @app.post("/api/pocket/sync")
    def create_pocket_sync_all(
        pocket_fingerprint: str | None = None,
    ) -> JSONResponse:
        if pocket_fingerprint is None:
            raise HTTPException(
                status_code=409,
                detail=(
                    "Pocket の接続先を確認できないため同期を中止しました。"
                    "状態を再読込して確認し直してください。"
                ),
            )
        try:
            sync_lock = pocket_deploy.lock()
        except (OSError, SyncLockBusy) as exc:
            raise HTTPException(status_code=409, detail=safe_error(exc))
        try:
            config = _pocket_config_or_409()
            if pocket_fingerprint != connection_fingerprint(config):
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "Pocket の接続先が変更されたため同期を中止しました。"
                        "状態を再読込して確認し直してください。"
                    ),
                )
            job = store.create_pocket_job(
                song_id=None,
                digest=None,
                safe_name=None,
                connection_fingerprint=pocket_fingerprint,
                sync_lock=sync_lock,
            )
        except HTTPException:
            sync_lock.release()
            raise
        except SyncLockBusy as exc:
            raise HTTPException(status_code=409, detail=safe_error(exc))
        except BaseException:
            sync_lock.release()
            raise
        return JSONResponse({"job_id": job.id}, status_code=202)

    @app.delete("/api/songs/{song_id}")
    def delete_song(
        song_id: str,
        pocket: bool = False,
        pocket_fingerprint: str | None = None,
    ) -> Response:
        if pocket:
            if pocket_fingerprint is None:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "Pocket の接続先を確認できないため削除を中止しました。"
                        "状態を再読込して確認し直してください。"
                    ),
                )
            song = next((item for item in store.list_songs() if item.id == song_id), None)
            if song is None:
                raise HTTPException(status_code=404, detail="song not found")
            if song.conflicts:
                raise HTTPException(
                    status_code=409,
                    detail="同じ音源のパッケージが複数あります: " + ", ".join(song.conflicts),
                )
            digest = song.digest
            try:
                mutation_lock = pocket_deploy.lock()
            except (OSError, SyncLockBusy) as exc:
                raise HTTPException(status_code=409, detail=safe_delete_error(exc))
            try:
                config = _pocket_config_or_409()
                if pocket_fingerprint != connection_fingerprint(config):
                    raise HTTPException(
                        status_code=409,
                        detail=(
                            "Pocket の接続先が変更されたため削除を中止しました。"
                            "状態を再読込して確認し直してください。"
                        ),
                    )
                package = resolve_package(
                    out_dir,
                    digest[:12],
                    resolution="song_id",
                    expected_digest=digest,
                    include_original=True,
                )
                job = store.create_pocket_delete_job(
                    song_id=package.metadata.source.cache_key,
                    digest=digest,
                    safe_name=package.directory.name,
                    connection_fingerprint=pocket_fingerprint,
                    sync_lock=mutation_lock,
                )
            except HTTPException:
                mutation_lock.release()
                raise
            except PocketServiceError as exc:
                mutation_lock.release()
                status = 404 if exc.kind == "not_found" else 409
                raise HTTPException(status_code=status, detail=safe_delete_error(exc))
            except SyncLockBusy as exc:
                raise HTTPException(status_code=409, detail=safe_delete_error(exc))
            except OSError:
                mutation_lock.release()
                raise HTTPException(
                    status_code=500,
                    detail="削除ジョブを安全に保存できません。",
                )
            except BaseException:
                mutation_lock.release()
                raise
            return JSONResponse({"job_id": job.id}, status_code=202)
        try:
            store.delete_song(song_id)
        except SongNotFoundError:
            raise HTTPException(status_code=404, detail="song not found")
        except SongDeleteConflict as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"song deletion failed: {exc}")
        return Response(status_code=204)

    @app.get("/api/jobs/{job_id}")
    def get_job(job_id: str) -> dict:
        job = store.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        return _serialize_job(job)

    # out_dir itself (not a subfolder) so completed packages, wherever their
    # safe-titled subfolder lands, are reachable at /packages/<safe>/<file>.
    # html=False (Starlette default) means no directory-listing / index.html
    # auto-serving -- only exact file paths resolve.
    app.mount("/packages", _PackageFiles(directory=str(out_dir), html=False), name="packages")

    return app
