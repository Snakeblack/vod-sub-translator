"""FastAPI application factory for the local /v1 companion service."""

from __future__ import annotations

import json
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Protocol

from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from vod_sub_service.api.schemas import (
    API_VERSION,
    DEFAULT_WINDOW_DURATION_SEC,
    SERVICE_VERSION,
    ErrorDetail,
    ErrorPayload,
    ErrorResponse,
    HealthCapabilities,
    HealthResponse,
    SubtitleCue,
    WindowRequest,
    WindowResponse,
)
from vod_sub_service.api.security import (
    CLIENT_HEADER_NAME,
    TOKEN_HEADER_NAME,
    SecuritySettings,
    is_allowed_host_header,
    is_allowed_origin,
    is_valid_auth_token,
    is_valid_client_header,
)
from vod_sub_service.audio.extractor import (
    AudioExtractionError,
    ExtractorConfig,
    SubprocessAudioExtractor,
)
from vod_sub_service.cache.subtitle_cache import CacheConfig, DiskSubtitleCache
from vod_sub_service.pipeline.config import PipelineConfig
from vod_sub_service.pipeline.processor import MultilingualPipelineProcessor
from vod_sub_service.pipeline.types import PipelineError
from vod_sub_service.provider import (
    AudioWindowProcessor,
    LocalWindowProvider,
    ProviderHealthSnapshot,
)

logger = logging.getLogger("vod_sub_service.api")


class WindowProvider(Protocol):
    """Outbound application port for generating cues for one aligned VOD window."""

    def get_window(self, request: WindowRequest) -> WindowResponse: ...


class StubWindowProvider:
    """Deterministic Phase 1 walking-skeleton provider returning structured sample cues."""

    def get_health(self) -> ProviderHealthSnapshot:
        return ProviderHealthSnapshot(
            status="ok",
            device="cpu",
            mode="stub",
            capabilities=HealthCapabilities(
                windowed_audio=False,
                source_lang_filter=True,
                cache=False,
            ),
        )

    def get_window(self, request: WindowRequest) -> WindowResponse:
        duration = request.window_end_sec - request.window_start_sec
        cue_start = round(request.window_start_sec + min(1.0, duration * 0.1), 3)
        cue_end = round(min(request.window_end_sec, cue_start + min(4.0, duration * 0.6)), 3)
        mode_tag = "source-only" if request.source_only else "all-langs"
        cues = [
            SubtitleCue(
                start_sec=cue_start,
                end_sec=cue_end,
                text=(
                    f"[{request.source_lang}->{request.target_lang} {mode_tag}] "
                    f"VOD {request.vod_id} ({int(request.window_start_sec)}s-"
                    f"{int(request.window_end_sec)}s)"
                ),
                detected_lang=request.source_lang,
            )
        ]
        return WindowResponse(
            api_version=API_VERSION,
            vod_id=request.vod_id,
            window_start_sec=request.window_start_sec,
            window_end_sec=request.window_end_sec,
            source_lang=request.source_lang,
            target_lang=request.target_lang,
            source_only=request.source_only,
            cached=False,
            cues=cues,
        )


def _error_json(
    status_code: int,
    code: str,
    message: str,
    details: list[ErrorDetail] | None = None,
    allowed_origin: str | None = None,
) -> JSONResponse:
    body = ErrorResponse(error=ErrorPayload(code=code, message=message, details=details))
    response = JSONResponse(
        status_code=status_code,
        content=body.model_dump(exclude_none=True),
    )
    _apply_security_headers(response, allowed_origin)
    return response


def _apply_security_headers(response: Response, allowed_origin: str | None) -> None:
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Cache-Control"] = "no-store"
    response.headers["Vary"] = "Origin"
    if allowed_origin is not None:
        response.headers["Access-Control-Allow-Origin"] = allowed_origin


def _log_request(
    method: str,
    path: str,
    status_code: int,
    duration_ms: float,
    vod_id: str | None = None,
) -> None:
    record = {
        "event": "http_request",
        "method": method,
        "path": path,
        "status_code": status_code,
        "duration_ms": round(duration_ms, 2),
    }
    if vod_id is not None:
        record["vod_id"] = vod_id
    logger.info(json.dumps(record, separators=(",", ":")))


def _resolve_provider_health(provider: WindowProvider) -> ProviderHealthSnapshot:
    get_health_fn = getattr(provider, "get_health", None)
    if callable(get_health_fn):
        snapshot = get_health_fn()
        if isinstance(snapshot, ProviderHealthSnapshot):
            return snapshot
    return ProviderHealthSnapshot(
        status="ok",
        device="cpu",
        mode="stub",
        capabilities=HealthCapabilities(
            windowed_audio=False,
            source_lang_filter=False,
            cache=False,
        ),
    )


def create_app(
    settings: SecuritySettings | None = None,
    window_provider: WindowProvider | None = None,
    extractor_config: ExtractorConfig | None = None,
    cache_config: CacheConfig | None = None,
    pipeline_config: PipelineConfig | None = None,
    window_processor: AudioWindowProcessor | None = None,
) -> FastAPI:
    """Build the FastAPI app with strict loopback/Origin/header enforcement."""
    effective_settings = settings or SecuritySettings()
    provider = window_provider or LocalWindowProvider(
        extractor=SubprocessAudioExtractor(config=extractor_config),
        cache=DiskSubtitleCache(config=cache_config),
        processor=window_processor or MultilingualPipelineProcessor(config=pipeline_config),
    )

    app = FastAPI(
        title="vod-sub-translator Local Service",
        version=SERVICE_VERSION,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    @app.middleware("http")
    async def loopback_security_middleware(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        started_at = time.perf_counter()
        validated_origin: str | None = None

        if not is_allowed_host_header(request.headers.get("host")):
            response = _error_json(
                status_code=403,
                code="forbidden_host",
                message="Only 127.0.0.1 Host header is permitted",
            )
            _log_request(
                request.method,
                request.url.path,
                response.status_code,
                (time.perf_counter() - started_at) * 1000,
            )
            return response

        has_origin = "origin" in request.headers
        if has_origin:
            origin = request.headers.get("origin", "")
            if not is_allowed_origin(origin, effective_settings.allowed_origins):
                response = _error_json(
                    status_code=403,
                    code="forbidden_origin",
                    message="Origin is not permitted",
                )
                _log_request(
                    request.method,
                    request.url.path,
                    response.status_code,
                    (time.perf_counter() - started_at) * 1000,
                )
                return response
            validated_origin = origin

        request.state.validated_origin = validated_origin

        if request.method == "OPTIONS":
            if validated_origin is None:
                response = _error_json(
                    status_code=403,
                    code="forbidden_origin",
                    message="Preflight requests require an allowed Origin header",
                )
                _log_request(
                    request.method,
                    request.url.path,
                    response.status_code,
                    (time.perf_counter() - started_at) * 1000,
                )
                return response

            preflight = Response(status_code=204)
            _apply_security_headers(preflight, validated_origin)
            preflight.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            preflight.headers["Access-Control-Allow-Headers"] = (
                f"Content-Type, {CLIENT_HEADER_NAME}, {TOKEN_HEADER_NAME}"
            )
            preflight.headers["Access-Control-Max-Age"] = "600"
            _log_request(
                request.method,
                request.url.path,
                preflight.status_code,
                (time.perf_counter() - started_at) * 1000,
            )
            return preflight

        if request.url.path.startswith("/v1/"):
            if not is_valid_client_header(request.headers.get(CLIENT_HEADER_NAME)):
                response = _error_json(
                    status_code=401,
                    code="unauthorized_client",
                    message=f"Missing or invalid {CLIENT_HEADER_NAME} header",
                    allowed_origin=validated_origin,
                )
                _log_request(
                    request.method,
                    request.url.path,
                    response.status_code,
                    (time.perf_counter() - started_at) * 1000,
                )
                return response

            if not is_valid_auth_token(
                request.headers.get(TOKEN_HEADER_NAME),
                effective_settings.auth_token,
            ):
                response = _error_json(
                    status_code=401,
                    code="unauthorized_token",
                    message=f"Missing or invalid {TOKEN_HEADER_NAME} header",
                    allowed_origin=validated_origin,
                )
                _log_request(
                    request.method,
                    request.url.path,
                    response.status_code,
                    (time.perf_counter() - started_at) * 1000,
                )
                return response

        try:
            response = await call_next(request)
        except Exception:
            logger.exception(
                "Unhandled error while processing %s %s",
                request.method,
                request.url.path,
            )
            response = _error_json(
                status_code=500,
                code="internal_error",
                message="Internal server error",
                allowed_origin=validated_origin,
            )

        _apply_security_headers(response, validated_origin)
        _log_request(
            request.method,
            request.url.path,
            response.status_code,
            (time.perf_counter() - started_at) * 1000,
            vod_id=getattr(request.state, "vod_id", None),
        )
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(
        request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        details = [
            ErrorDetail(
                field=".".join(str(part) for part in err.get("loc", ()) if part != "body") or None,
                message=str(err.get("msg", "Invalid value")),
                code=str(err.get("type", "validation_error")),
            )
            for err in exc.errors()
        ]
        return _error_json(
            status_code=422,
            code="validation_error",
            message="Request validation failed",
            details=details,
            allowed_origin=getattr(request.state, "validated_origin", None),
        )

    @app.exception_handler(AudioExtractionError)
    async def audio_extraction_exception_handler(
        request: Request,
        exc: AudioExtractionError,
    ) -> JSONResponse:
        return _error_json(
            status_code=exc.http_status,
            code=exc.code,
            message=exc.message,
            allowed_origin=getattr(request.state, "validated_origin", None),
        )

    @app.exception_handler(PipelineError)
    async def pipeline_exception_handler(
        request: Request,
        exc: PipelineError,
    ) -> JSONResponse:
        return _error_json(
            status_code=exc.http_status,
            code=exc.code,
            message=exc.message,
            allowed_origin=getattr(request.state, "validated_origin", None),
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_exception_handler(
        request: Request,
        exc: StarletteHTTPException,
    ) -> JSONResponse:
        code = "not_found" if exc.status_code == 404 else "http_error"
        message = str(exc.detail) if exc.detail else "Request failed"
        return _error_json(
            status_code=exc.status_code,
            code=code,
            message=message,
            allowed_origin=getattr(request.state, "validated_origin", None),
        )

    @app.get("/v1/health", response_model=HealthResponse)
    def get_health() -> HealthResponse:
        health = _resolve_provider_health(provider)
        return HealthResponse(
            status=health.status,
            api_version=API_VERSION,
            service_version=SERVICE_VERSION,
            device=health.device,
            mode=health.mode,
            default_window_sec=DEFAULT_WINDOW_DURATION_SEC,
            capabilities=health.capabilities,
        )

    @app.post("/v1/windows", response_model=WindowResponse)
    def post_window(payload: WindowRequest, request: Request) -> WindowResponse:
        request.state.vod_id = payload.vod_id
        return provider.get_window(payload)

    return app
