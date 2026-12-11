"""Request and response schemas for the local /v1 HTTP contract."""

from __future__ import annotations

import math
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, StrictBool, StrictStr, field_validator, model_validator

from vod_sub_service import __version__

API_VERSION = "1"
SERVICE_VERSION = __version__
DEFAULT_WINDOW_DURATION_SEC = 30
MAX_WINDOW_DURATION_SEC = 120.0

VOD_ID_PATTERN = re.compile(r"^[0-9]{1,20}$")
LANG_CODE_PATTERN = re.compile(r"^[a-z]{2,3}$")


class ErrorDetail(BaseModel):
    """Field-level validation error detail."""

    model_config = ConfigDict(extra="forbid")

    field: str | None = None
    message: str
    code: str


class ErrorPayload(BaseModel):
    """Structured error body returned by all non-2xx responses."""

    model_config = ConfigDict(extra="forbid")

    code: str
    message: str
    details: list[ErrorDetail] | None = None


class ErrorResponse(BaseModel):
    """Top-level error envelope."""

    model_config = ConfigDict(extra="forbid")

    error: ErrorPayload


class HealthCapabilities(BaseModel):
    """Feature capabilities currently active in the companion service."""

    model_config = ConfigDict(extra="forbid")

    windowed_audio: bool
    source_lang_filter: bool
    cache: bool


class HealthResponse(BaseModel):
    """Health and capability summary returned by GET /v1/health."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["ok", "degraded"]
    api_version: str = API_VERSION
    service_version: str = SERVICE_VERSION
    device: Literal["cuda", "cpu"]
    mode: Literal["stub", "local"]
    default_window_sec: int = DEFAULT_WINDOW_DURATION_SEC
    capabilities: HealthCapabilities


class WindowRequest(BaseModel):
    """Input payload for POST /v1/windows."""

    model_config = ConfigDict(extra="forbid")

    vod_id: StrictStr
    window_start_sec: int | float
    window_end_sec: int | float
    source_lang: StrictStr
    target_lang: StrictStr
    source_only: StrictBool = True

    @field_validator("vod_id")
    @classmethod
    def validate_vod_id(cls, value: str) -> str:
        if not VOD_ID_PATTERN.fullmatch(value):
            raise ValueError("vod_id must contain 1 to 20 ASCII digits")
        return value

    @field_validator("source_lang", "target_lang")
    @classmethod
    def validate_lang_code(cls, value: str) -> str:
        if not LANG_CODE_PATTERN.fullmatch(value):
            raise ValueError("language code must be 2 or 3 lowercase ASCII letters")
        return value

    @field_validator("window_start_sec", "window_end_sec", mode="before")
    @classmethod
    def reject_booleans_and_non_finite(cls, value: object) -> float:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("window bound must be a finite number")
        numeric = float(value)
        if not math.isfinite(numeric):
            raise ValueError("window bound must be a finite number")
        return numeric

    @model_validator(mode="after")
    def validate_window_bounds(self) -> WindowRequest:
        if self.window_start_sec < 0:
            raise ValueError("window_start_sec must be greater than or equal to 0")
        if self.window_end_sec <= self.window_start_sec:
            raise ValueError("window_end_sec must be greater than window_start_sec")
        if (self.window_end_sec - self.window_start_sec) > MAX_WINDOW_DURATION_SEC:
            raise ValueError(
                f"window duration must not exceed {int(MAX_WINDOW_DURATION_SEC)} seconds"
            )
        return self


class SubtitleCue(BaseModel):
    """Single translated subtitle cue aligned to VOD timestamps."""

    model_config = ConfigDict(extra="forbid")

    start_sec: float
    end_sec: float
    text: str
    detected_lang: str


class WindowResponse(BaseModel):
    """Response payload for POST /v1/windows."""

    model_config = ConfigDict(extra="forbid")

    api_version: str = API_VERSION
    vod_id: str
    window_start_sec: float
    window_end_sec: float
    source_lang: str
    target_lang: str
    source_only: bool
    cached: bool
    cues: list[SubtitleCue]
