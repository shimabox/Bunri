"""The TestClient for tests of the web app."""

from __future__ import annotations

from typing import Any

from fastapi import testclient


class TestClient(testclient.TestClient):
    """Sends its requests to an address the app really answers.

    Starlette's default host name is not one of them, and allowing it for the
    tests would allow it for everyone.
    """

    __test__ = False  # not a test class, whatever its name says to pytest

    def __init__(self, app: Any, base_url: str = "http://127.0.0.1", **kwargs: Any) -> None:
        super().__init__(app, base_url=base_url, **kwargs)
