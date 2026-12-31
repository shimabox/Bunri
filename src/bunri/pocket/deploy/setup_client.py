"""The first setup of a Bunri Pocket, over HTTP, and how to wait for it.

Right after a deploy the previous version can still answer for a while, so no
single response is ever taken as the state of a Pocket: a reading only counts
once it has come back several times in a row. Even after that, Cloudflare can
answer in place of the Pocket until the new address is known everywhere; such
a request is sent again (`_never_arrived`).
"""

from __future__ import annotations

import http.client
import json
import re
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Collection, Literal, TypeVar
from urllib.parse import urlsplit

from bunri.pocket.config import validate_token
from bunri.pocket.deploy.messages import RETRY, DeployError
from bunri.pocket.http import JSON_LIMIT_BYTES, METADATA_TIMEOUT_SECONDS, USER_AGENT, _NoRedirect
from bunri.pocket.password import (
    DK_LEN,
    KDF_NAME,
    PBKDF2_ITERATIONS,
    SALT_LEN,
    PasswordResetError,
    b64url,
    decode_b64url,
)

# Waiting, in seconds. Read at call time.
STATUS_INTERVAL_SECONDS = 1.5
STATUS_LIMIT_SECONDS = 120.0
AUTHORIZE_LIMIT_SECONDS = 120.0
STALE_TOKEN_WAIT_SECONDS = 3.0
RETRY_AFTER_MARGIN_SECONDS = 0.5
VERSION_INTERVAL_SECONDS = 1.0
VERSION_LIMIT_SECONDS = 120.0
SAME_READINGS = 3
COMPLETE_RETRIES = 2
_clock = time.monotonic

# The only error codes that are shown. Any other text in their place is up to
# whoever answered, and could repeat something secret.
_KNOWN_CODES = frozenset(
    {
        "AUTH_UNAVAILABLE", "INVALID_CREDENTIALS", "LOGIN_THROTTLED", "NOT_FOUND", "ORIGIN_MISMATCH", "RATE_LIMITED",
        "UNAUTHENTICATED",
    }
)

T = TypeVar("T")
Sleep = Callable[[float], None]
# "waiting" covers what a deploy still settling looks like: a 404 that names no
# error, no connection, or an answer that is not a Pocket's.
SetupStatus = Literal["required", "configured", "unavailable", "waiting"]
Exposure = Literal["open", "stopped", "unknown"]


@dataclass(frozen=True)
class KdfParameters:
    salt: bytes
    name: str = KDF_NAME
    iterations: int = PBKDF2_ITERATIONS
    dk_len: int = DK_LEN


@dataclass(frozen=True)
class Response:
    status: int
    body: bytes = field(repr=False)
    retry_after: float | None = None

    def json(self) -> Any:
        try:
            return json.loads(self.body)
        except (ValueError, RecursionError):
            return None

    @property
    def code(self) -> str | None:
        value = self.json()
        error = value.get("error") if isinstance(value, dict) else None
        code = error.get("code") if isinstance(error, dict) else None
        return code if isinstance(code, str) else None

    def label(self) -> str:
        code = self.code
        return f"HTTP {self.status} {code}" if code in _KNOWN_CODES else f"HTTP {self.status}"


class SetupError(DeployError):
    """`kind` is "wrong_password", "configured", "response_lost" or "pocket"."""


class Waiter:
    """Keeps requests, and the sleeps between them, within one limit.

    A sleep counts whether or not `sleep` really takes time.
    """

    def __init__(self, limit: float, sleep: Sleep) -> None:
        self._limit, self._sleep = limit, sleep
        self._started, self._slept = _clock(), 0.0

    def _left(self) -> float:
        return self._limit - max(self._slept, _clock() - self._started)

    def read(self, send: Callable[[float], T]) -> T | None:
        """What `send` returns, or None once the limit has passed.

        `send` is told how many seconds it may wait for an answer. One that
        is complete only after the limit does not count.
        """
        left = self._left()
        if left <= 0:
            return None
        try:
            value = send(min(METADATA_TIMEOUT_SECONDS, left))
        except OSError:
            if self._left() > 0:
                raise
            return None
        return value if self._left() > 0 else None

    def wait(self, seconds: float) -> bool:
        """Sleep, or return False when the limit would be passed."""
        if seconds > self._left():
            return False
        self._sleep(seconds)
        self._slept += seconds
        return True


class SetupClient:
    """Calls the setup and session routes of one Pocket.

    Modelled on `PocketHTTPClient`: no redirects, only an https proxy, a named
    user agent. The two short-lived cookies are kept here and go nowhere else.
    """

    def __init__(self, base_url: str, *, on_secret: Callable[[str], None] = lambda _value: None) -> None:
        self.base_url = base_url.rstrip("/")
        parts = urlsplit(self.base_url)
        self._origin = f"{parts.scheme}://{parts.netloc}"
        self._cookies: dict[str, str] = {}
        self._on_secret = on_secret
        self._opener = urllib.request.build_opener(
            _NoRedirect(),
            urllib.request.ProxyHandler(
                {key: value for key, value in urllib.request.getproxies().items() if key == "https"}
            ),
        )

    def _request(
        self,
        method: str,
        path: str,
        document: dict[str, str] | None = None,
        cookie: str | None = None,
        *,
        timeout: float = METADATA_TIMEOUT_SECONDS,
    ) -> Response:
        headers = {"User-Agent": USER_AGENT, "Origin": self._origin}
        data = None
        if document is not None:
            data = json.dumps(document, separators=(",", ":")).encode("ascii")
            headers |= {"Content-Type": "application/json", "Content-Length": str(len(data))}
        if cookie is not None:
            headers["Cookie"] = f"{cookie}={self._cookies.get(cookie, '')}"
        request = urllib.request.Request(f"{self.base_url}/api/v1/{path}", data=data, headers=headers, method=method)
        try:
            try:
                response = self._opener.open(request, timeout=timeout)
            except urllib.error.HTTPError as exc:
                response = exc
            with response:
                body = response.read(JSON_LIMIT_BYTES)
                self._keep_cookies(response.headers)
                retry_after = response.headers.get("Retry-After")
                status = response.status
        except http.client.HTTPException as exc:
            raise OSError(f"unreadable response: {type(exc).__name__}") from None
        seconds = float(retry_after) if isinstance(retry_after, str) and re.fullmatch(r"\d{1,9}", retry_after) else None
        return Response(status, body, seconds)

    def _keep_cookies(self, headers: Any) -> None:
        for line in headers.get_all("Set-Cookie") or []:
            name, separator, value = line.split(";", 1)[0].strip().partition("=")
            if separator and name in ("bp_setup", "bp_session") and re.fullmatch(r"[\x21-\x3a\x3c-\x7e]*", value):
                self._cookies[name] = value
                self._on_secret(value)

    def status(self, timeout: float) -> Response:
        return self._request("GET", "setup/status", timeout=timeout)

    def authorize(self, setup_token: str, timeout: float) -> Response:
        return self._request("POST", "setup/authorize", {"setup_token": setup_token}, timeout=timeout)

    def complete(self, derived_key: bytes) -> Response:
        return self._request("POST", "setup/complete", {"derived_key": b64url(derived_key)}, cookie="bp_setup")

    def auth_params(self, timeout: float) -> Response:
        return self._request("GET", "auth/params", timeout=timeout)

    def session(self, derived_key: bytes, timeout: float) -> Response:
        return self._request("POST", "session", {"derived_key": b64url(derived_key)}, timeout=timeout)

    def rotate_upload_token(self, derived_key: bytes, timeout: float) -> Response:
        document = {"derived_key": b64url(derived_key)}
        return self._request("POST", "upload-token/rotate", document, cookie="bp_session", timeout=timeout)

    def has_session(self) -> bool:
        return bool(self._cookies.get("bp_session"))


# -- reading a state -------------------------------------------------------


def _is_required(response: Response) -> bool:
    value = response.json()
    return (
        response.status == 200
        and isinstance(value, dict)
        and set(value) == {"schema_version", "state"}
        and type(value["schema_version"]) is int
        and value["schema_version"] == 1
        and value["state"] == "required"
    )


def classify_status(response: Response) -> SetupStatus:
    if _is_required(response):
        return "required"
    if response.status == 404 and response.code == "NOT_FOUND":
        return "configured"
    if response.status == 503:
        return "unavailable"
    return "waiting"


def classify_exposure(response: Response) -> Exposure:
    """Whether the Worker answers on its workers.dev address."""
    if _is_required(response) or (400 <= response.status < 500 and response.code is not None):
        return "open"
    if response.status == 404 and b"error code: 1042" in response.body:
        return "stopped"
    return "unknown"


def read_status(client: SetupClient, waiter: Waiter) -> SetupStatus:
    try:
        response = waiter.read(client.status)
    except OSError:
        response = None
    return "waiting" if response is None else classify_status(response)


def read_exposure(client: SetupClient, waiter: Waiter) -> Exposure:
    try:
        response = waiter.read(client.status)
    except OSError:
        response = None
    return "unknown" if response is None else classify_exposure(response)


def settled_status(client: SetupClient, *, accept: Collection[SetupStatus], sleep: Sleep) -> SetupStatus | None:
    """The reading in `accept` that came back three times in a row, or None."""
    waiter = Waiter(STATUS_LIMIT_SECONDS, sleep)
    last: SetupStatus | None = None
    count = 0
    while True:
        current = read_status(client, waiter)
        count = count + 1 if current == last else 1
        last = current
        if count >= SAME_READINGS and current in accept:
            return current
        if not waiter.wait(STATUS_INTERVAL_SECONDS):
            return None


def settled_exposure(client: SetupClient, *, sleep: Sleep) -> Exposure:
    waiter = Waiter(STATUS_LIMIT_SECONDS, sleep)
    last: Exposure | None = None
    count = 0
    while True:
        current = read_exposure(client, waiter)
        count = count + 1 if current == last else 1
        last = current
        if count >= SAME_READINGS:
            return current
        if not waiter.wait(STATUS_INTERVAL_SECONDS):
            return "unknown"


# -- the first setup and signing in ----------------------------------------


def _never_arrived(response: Response) -> bool:
    """Whether Cloudflare answered in place of the Pocket.

    A Pocket names an error in every 404 of its own. One that names none means
    that nothing was applied, so even a request that writes can be sent again.
    """
    return response.status == 404 and response.code is None


def _unexpected(what: str, response: Response) -> SetupError:
    return SetupError("pocket", f"Bunri Pocket の{what}に失敗しました({response.label()})。{RETRY}")


def _unreachable(what: str) -> SetupError:
    return SetupError("pocket", f"Bunri Pocket の{what}の途中で、接続できなくなりました。{RETRY}")


def parse_kdf(response: Response) -> KdfParameters:
    """Accept only the fixed parameters; nothing is derived from others."""
    value = response.json()
    kdf = value.get("kdf") if isinstance(value, dict) else None
    try:
        if not isinstance(kdf, dict) or kdf.get("name") != KDF_NAME:
            raise ValueError
        for key, expected in (("iterations", PBKDF2_ITERATIONS), ("dk_len", DK_LEN)):
            if type(kdf.get(key)) is not int or kdf[key] != expected:
                raise ValueError
        return KdfParameters(decode_b64url(kdf.get("salt"), SALT_LEN))  # type: ignore[arg-type]
    except (ValueError, PasswordResetError):
        raise SetupError(
            "pocket",
            "Bunri Pocket が返した鍵の導出条件が、この Bunri の対応するものと違うため、止めました。Bunri を更新してください。",
        ) from None


def _upload_token(response: Response) -> str | None:
    value = response.json()
    token = value.get("upload_token") if isinstance(value, dict) else None
    try:
        return validate_token(token) if isinstance(token, str) else None
    except ValueError:
        return None


def _throttle_wait(response: Response) -> float:
    seconds = STALE_TOKEN_WAIT_SECONDS if response.retry_after is None else response.retry_after
    return seconds + RETRY_AFTER_MARGIN_SECONDS


def _authorize(client: SetupClient, setup_token: str, sleep: Sleep) -> KdfParameters:
    waiter = Waiter(AUTHORIZE_LIMIT_SECONDS, sleep)
    seen = ""
    while True:
        try:
            response = waiter.read(lambda timeout: client.authorize(setup_token, timeout))
        except OSError:
            raise _unreachable("初回設定") from None
        if response is None:
            break
        if response.status == 200:
            return parse_kdf(response)
        if response.status == 401 and response.code == "INVALID_CREDENTIALS":
            # The version before the last change of secrets may be answering.
            seconds = STALE_TOKEN_WAIT_SECONDS
        elif response.status == 429 and response.code in ("LOGIN_THROTTLED", "RATE_LIMITED"):
            seconds = _throttle_wait(response)
        elif _never_arrived(response):
            seconds = STATUS_INTERVAL_SECONDS
        else:
            raise _unexpected("初回設定", response)
        seen = f"({response.label()})"
        if not waiter.wait(seconds):
            break
    raise SetupError("pocket", f"Bunri Pocket の初回設定を、時間内に始められませんでした{seen}。少し待ってから、{RETRY}")


def run_setup(
    client: SetupClient,
    setup_token: str,
    derive: Callable[[KdfParameters], bytes],
    *,
    sleep: Sleep,
) -> str:
    """Finish the first setup and return the upload token.

    Raises kind "configured" when the Pocket says it is already set up, and
    "response_lost" when it is unknown whether the setup was applied.
    """
    waiter: Waiter | None = None
    for attempt in range(COMPLETE_RETRIES + 1):
        # The salt is new for every authorization, so the key is, too.
        derived_key = derive(_authorize(client, setup_token, sleep))
        try:
            # One limit for every attempt. It starts here, not earlier, so that
            # the first authorization takes nothing from it.
            if waiter is None:
                waiter = Waiter(AUTHORIZE_LIMIT_SECONDS, sleep)
            # Only the sleeps are limited: a late success must still count,
            # because the setup is then done and its token is in the answer.
            response = client.complete(derived_key)
            while _never_arrived(response) and waiter.wait(STATUS_INTERVAL_SECONDS):
                response = client.complete(derived_key)
        except OSError:
            raise SetupError("response_lost", "初回設定の応答を受け取れませんでした。") from None
        finally:
            del derived_key
        if response.status == 200:
            token = _upload_token(response)
            if token is None:
                raise SetupError("response_lost", "初回設定の応答を読み取れませんでした。")
            return token
        if response.status == 404 and response.code == "NOT_FOUND":
            raise SetupError("configured", "Bunri Pocket は、すでに初回設定が済んでいます。")
        if response.status == 401 and response.code == "UNAUTHENTICATED" and attempt < COMPLETE_RETRIES:
            continue
        raise _unexpected("初回設定", response)
    raise AssertionError("unreachable")


def issue_upload_token(
    client: SetupClient,
    derive: Callable[[KdfParameters], bytes],
    *,
    sleep: Sleep,
) -> str:
    """Sign in with the viewing password and have a new upload token issued."""
    waiter = Waiter(AUTHORIZE_LIMIT_SECONDS, sleep)

    def call(send: Callable[[float], Response], wanted: int) -> Response:
        seen = ""
        while True:
            try:
                response = waiter.read(send)
            except OSError:
                raise _unreachable("接続のやり直し") from None
            if response is None:
                raise SetupError("pocket", f"Bunri Pocket の接続のやり直しが、時間内に終わりませんでした{seen}。少し待ってから、{RETRY}")
            if response.status == wanted:
                return response
            if response.status == 429:
                seconds, seen = _throttle_wait(response), ""
            elif _never_arrived(response):
                seconds, seen = STATUS_INTERVAL_SECONDS, f"({response.label()})"
            else:
                return response
            if not waiter.wait(seconds):
                return response

    parameters = call(client.auth_params, 200)
    if parameters.status != 200:
        raise _unexpected("接続のやり直し", parameters)
    derived_key = derive(parse_kdf(parameters))
    try:
        session = call(lambda timeout: client.session(derived_key, timeout), 204)
        # Only the Pocket's own refusal says so. Any other 401, from a proxy
        # for example, must not lead to an offer to delete the settings.
        if session.status == 401 and session.code == "INVALID_CREDENTIALS":
            raise SetupError("wrong_password", "閲覧パスワードが違います。もう一度実行すると、入力し直せます。")
        if session.status != 204 or not client.has_session():
            raise _unexpected("ログイン", session)
        rotated = call(lambda timeout: client.rotate_upload_token(derived_key, timeout), 200)
    finally:
        del derived_key
    token = _upload_token(rotated) if rotated.status == 200 else None
    if token is None:
        raise _unexpected("upload token の再発行", rotated)
    return token
