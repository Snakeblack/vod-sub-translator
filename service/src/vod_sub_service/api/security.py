"""Loopback, Origin, Host, and protocol header security guards for /v1."""

from __future__ import annotations

import hmac
import os
import re
from dataclasses import dataclass

LOOPBACK_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
CLIENT_HEADER_NAME = "X-VST-Client"
TOKEN_HEADER_NAME = "X-VST-Token"  # noqa: S105

CHROME_EXTENSION_ORIGIN_PATTERN = re.compile(r"^chrome-extension://[a-p]{32}$")
CLIENT_HEADER_PATTERN = re.compile(r"^[A-Za-z0-9._/-]{1,64}$")
LOOPBACK_HOST_HEADER_PATTERN = re.compile(r"^127\.0\.0\.1(?::([0-9]{1,5}))?$")


@dataclass(frozen=True)
class SecuritySettings:
    """Validated security configuration for the local companion service."""

    host: str = LOOPBACK_HOST
    port: int = DEFAULT_PORT
    allowed_origins: tuple[str, ...] = ()
    auth_token: str | None = None

    def __post_init__(self) -> None:
        if self.host != LOOPBACK_HOST:
            raise ValueError(f"Service must bind exclusively to {LOOPBACK_HOST}")
        if not (1 <= self.port <= 65535):
            raise ValueError("port must be between 1 and 65535")
        for origin in self.allowed_origins:
            if not CHROME_EXTENSION_ORIGIN_PATTERN.fullmatch(origin):
                raise ValueError(
                    "allowed_origins entries must match chrome-extension://<32 a-p chars>"
                )
        if self.auth_token is not None and len(self.auth_token.strip()) == 0:
            raise ValueError("auth_token must be non-empty when configured")

    @classmethod
    def from_env(cls) -> SecuritySettings:
        host = os.environ.get("VST_HOST", LOOPBACK_HOST).strip()
        raw_port = os.environ.get("VST_PORT", str(DEFAULT_PORT)).strip()
        try:
            port = int(raw_port)
        except ValueError as exc:
            raise ValueError("VST_PORT must be a valid integer") from exc

        raw_origins = os.environ.get("VST_ALLOWED_ORIGINS", "").strip()
        allowed_origins = (
            tuple(part.strip() for part in raw_origins.split(",") if part.strip())
            if raw_origins
            else ()
        )

        raw_token = os.environ.get("VST_AUTH_TOKEN")
        auth_token = raw_token.strip() if raw_token and raw_token.strip() else None

        return cls(
            host=host,
            port=port,
            allowed_origins=allowed_origins,
            auth_token=auth_token,
        )


def is_allowed_host_header(host_header: str | None) -> bool:
    """Allow only 127.0.0.1[:port] Host headers to prevent DNS rebinding."""
    if not host_header:
        return False
    match = LOOPBACK_HOST_HEADER_PATTERN.fullmatch(host_header.strip())
    if not match:
        return False
    port_str = match.group(1)
    if port_str is None:
        return True
    port = int(port_str)
    return 1 <= port <= 65535


def is_allowed_origin(origin: str, allowed_origins: tuple[str, ...]) -> bool:
    """Validate Origin against explicit extension allowlist or strict extension pattern."""
    if not origin or origin == "null" or origin == "*":
        return False
    if allowed_origins:
        return origin in allowed_origins
    return bool(CHROME_EXTENSION_ORIGIN_PATTERN.fullmatch(origin))


def is_valid_client_header(value: str | None) -> bool:
    """Verify the required X-VST-Client protocol header."""
    if value is None:
        return False
    return bool(CLIENT_HEADER_PATTERN.fullmatch(value.strip()))


def is_valid_auth_token(provided: str | None, expected: str | None) -> bool:
    """Verify optional X-VST-Token using constant-time comparison."""
    if expected is None:
        return True
    if provided is None:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))
