"""The guards of the web app cover the routes and mounts added to it later.

These look at the app that `create_app` puts together, not at what its
functions do: a route that opens a file and returns it itself is not found.
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from starlette.middleware.gzip import GZipMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.routing import Mount

from bunri.web.app import create_app


@pytest.fixture()
def app(tmp_path: Path) -> Iterator[FastAPI]:
    app = create_app(tmp_path, runner=lambda *args, **kwargs: 0)
    yield app
    # The thread that waits for jobs would stay otherwise.
    app.state.job_store.shutdown()


# --- Middleware ---------------------------------------------------------------


def allowed_hosts(app: FastAPI) -> list[list[str]]:
    """The names each host check answers to."""
    return [sorted(entry.kwargs["allowed_hosts"]) for entry in app.user_middleware if entry.cls is TrustedHostMiddleware]


def outermost_middleware(app: FastAPI) -> str:
    """The function of the middleware every answer passes last, or its class."""
    entry = app.user_middleware[0]
    return getattr(entry.kwargs.get("dispatch"), "__name__", entry.cls.__name__)


def test_only_the_names_of_this_machine_are_allowed_hosts(app):
    assert allowed_hosts(app) == [["127.0.0.1", "::1", "localhost"]]


def test_a_second_host_check_is_found(app):
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["*"])
    assert allowed_hosts(app) == [["*"], ["127.0.0.1", "::1", "localhost"]]


def test_framing_is_refused_by_the_outermost_middleware(app):
    # The refusals of the other middleware must say that they are not to be framed, too.
    assert outermost_middleware(app) == "_refuse_framing"


def test_a_middleware_outside_the_framing_refusal_is_found(app):
    app.add_middleware(GZipMiddleware)
    assert outermost_middleware(app) == "GZipMiddleware"


# --- Routes and mounts ---------------------------------------------------------

# Requests of other sites are refused for /api/ only.
_ALLOWED_OUTSIDE_API = {
    "/": "the page itself: a link on another site may open it, and it does no work",
    "/packages": "the finished packages: a link may open a player; the mount decides what is served",
}


def paths_outside_api(app: FastAPI) -> list[str]:
    """One entry for each route, so that a second one on an allowed path shows."""
    paths = [str(getattr(route, "path", route)) for route in app.routes]
    return sorted(path for path in paths if not path.startswith("/api/"))


def unchecked_mounts(app: FastAPI) -> list[str]:
    """The mounts that don't pick their files with a lookup_path of their own,
    where the private parts of the output directory are refused."""
    return [
        route.path
        for route in app.routes
        if isinstance(route, Mount)
        and not (isinstance(route.app, StaticFiles) and type(route.app).lookup_path is not StaticFiles.lookup_path)
    ]


def test_every_route_is_under_api_or_allowed_with_a_reason(app):
    assert paths_outside_api(app) == sorted(_ALLOWED_OUTSIDE_API)
    assert all(_ALLOWED_OUTSIDE_API.values())


@pytest.mark.parametrize("path", ["/status", "/"])
def test_another_route_outside_api_is_found(app, path):
    app.add_api_route(path, lambda: {}, methods=["POST"])
    assert paths_outside_api(app) == sorted([*_ALLOWED_OUTSIDE_API, path])


def test_every_mount_checks_the_files_it_serves(app):
    assert "/packages" in [route.path for route in app.routes if isinstance(route, Mount)]
    assert unchecked_mounts(app) == []


def test_a_mount_that_serves_everything_is_found(app, tmp_path):
    app.mount("/api/files", StaticFiles(directory=tmp_path))
    app.mount("/api/other", FastAPI())
    assert unchecked_mounts(app) == ["/api/files", "/api/other"]
