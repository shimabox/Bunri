"""The secrets a new Bunri Pocket is given.

Three values go to the Worker. Only a hash of the setup token is among them;
the token itself stays in memory and is used once, for the first setup.
"""

from __future__ import annotations

import hashlib
import secrets
from dataclasses import dataclass, field
from typing import Callable

from bunri.pocket.password import b64url, decode_b64url

SECRET_LEN = 32
_SETUP_TOKEN_DOMAIN = b"bunri-pocket/setup-token/v1\x00"


@dataclass(frozen=True)
class SetupKeys:
    setup_token: str = field(repr=False)
    worker_secrets: dict[str, str] = field(repr=False)

    def values(self) -> tuple[str, ...]:
        return (self.setup_token, *self.worker_secrets.values())


def setup_token_hash(setup_token: str) -> str:
    """Hash the decoded 32 bytes, not the text, behind a fixed prefix."""
    raw = decode_b64url(setup_token, SECRET_LEN)
    return b64url(hashlib.sha256(_SETUP_TOKEN_DOMAIN + raw).digest())


def generate_setup_keys(random_bytes: Callable[[int], bytes] = secrets.token_bytes) -> SetupKeys:
    setup_token = b64url(random_bytes(SECRET_LEN))
    return SetupKeys(
        setup_token,
        {
            "SETUP_TOKEN_HASH": setup_token_hash(setup_token),
            "PASSWORD_PEPPER": b64url(random_bytes(SECRET_LEN)),
            "SESSION_HMAC_KEY": b64url(random_bytes(SECRET_LEN)),
        },
    )
