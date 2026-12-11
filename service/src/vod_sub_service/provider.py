"""Local window provider orchestrating cache lookup, bounded extraction, and logging."""

from __future__ import annotations

import json
import logging
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Literal, Protocol

from vod_sub_service.api.schemas import (
    API_VERSION,
    HealthCapabilities,
    SubtitleCue,
    WindowRequest,
    WindowResponse,
)
from vod_sub_service.audio.extractor import (
    AudioExtractionError,
    AudioExtractor,
    ExtractedAudioWindow,
)
from vod_sub_service.cache.subtitle_cache import CacheKey, SubtitleCache

logger = logging.getLogger("vod_sub_service.provider")

PHASE2_PIPELINE_ID = "audio-probe-v1"


@dataclass(frozen=True)
class ProviderHealthSnapshot:
    """Health and capability status reported by a window provider."""

    status: Literal["ok", "degraded"]
    device: Literal["cuda", "cpu"]
    mode: Literal["stub", "local"]
    capabilities: HealthCapabilities


class AudioWindowProcessor(Protocol):
    """Outbound port turning an extracted ephemeral WAV window into subtitle cues."""

    @property
    def pipeline_id(self) -> str: ...

    @property
    def supports_source_lang_filter(self) -> bool: ...

    def process_window(
        self,
        audio: ExtractedAudioWindow,
        request: WindowRequest,
    ) -> list[SubtitleCue]: ...


class AudioProbeWindowProcessor:
    """Phase 2 default audio processor verifying extracted Audio_Only PCM output."""

    pipeline_id: str = PHASE2_PIPELINE_ID
    supports_source_lang_filter: bool = False

    def process_window(
        self,
        audio: ExtractedAudioWindow,
        request: WindowRequest,
    ) -> list[SubtitleCue]:
        if not audio.audio_path.is_file():
            raise RuntimeError("Extracted audio file missing during window processing")

        duration = request.window_end_sec - request.window_start_sec
        cue_start = round(request.window_start_sec + min(1.0, duration * 0.1), 3)
        cue_end = round(min(request.window_end_sec, cue_start + min(4.0, duration * 0.6)), 3)
        if cue_end <= cue_start:
            cue_start = float(request.window_start_sec)
            cue_end = float(request.window_end_sec)
        channel_label = "mono" if audio.channels == 1 else f"{audio.channels}ch"
        if audio.sample_rate_hz % 1000 == 0:
            rate_label = f"{audio.sample_rate_hz // 1000}kHz"
        else:
            rate_label = f"{audio.sample_rate_hz / 1000.0:.1f}kHz"

        return [
            SubtitleCue(
                start_sec=cue_start,
                end_sec=cue_end,
                text=(
                    f"[Audio_Only extracted: {audio.audio_duration_sec:.1f}s, "
                    f"{rate_label} {channel_label}] "
                    f"VOD {request.vod_id} ({int(request.window_start_sec)}s-"
                    f"{int(request.window_end_sec)}s)"
                ),
                detected_lang=request.source_lang,
            )
        ]


def _emit_structured_log(record: dict[str, object], *, level: int = logging.INFO) -> None:
    logger.log(level, json.dumps(record, separators=(",", ":")))


class LocalWindowProvider:
    """Window provider combining disk subtitle cache, bounded Audio_Only extraction, and logs."""

    def __init__(
        self,
        extractor: AudioExtractor,
        cache: SubtitleCache,
        processor: AudioWindowProcessor | None = None,
    ) -> None:
        self._extractor = extractor
        self._cache = cache
        self._processor = processor or AudioProbeWindowProcessor()
        self._key_locks_guard = threading.Lock()
        self._key_locks: dict[str, tuple[threading.Lock, int]] = {}

    @contextmanager
    def _acquire_key_lock(self, cache_digest: str) -> Iterator[None]:
        with self._key_locks_guard:
            lock, waiters = self._key_locks.get(cache_digest, (threading.Lock(), 0))
            self._key_locks[cache_digest] = (lock, waiters + 1)
        try:
            with lock:
                yield
        finally:
            with self._key_locks_guard:
                current_lock, remaining = self._key_locks[cache_digest]
                if remaining <= 1:
                    self._key_locks.pop(cache_digest, None)
                else:
                    self._key_locks[cache_digest] = (current_lock, remaining - 1)

    def get_health(self) -> ProviderHealthSnapshot:
        """Report local companion mode and live extractor/cache capabilities."""
        extractor_ready = self._extractor.is_available()
        return ProviderHealthSnapshot(
            status="ok" if extractor_ready else "degraded",
            device="cpu",
            mode="local",
            capabilities=HealthCapabilities(
                windowed_audio=extractor_ready,
                source_lang_filter=self._processor.supports_source_lang_filter,
                cache=True,
            ),
        )

    def get_window(self, request: WindowRequest) -> WindowResponse:
        """Serve cached subtitle cues or extract bounded Audio_Only audio and cache the result."""
        total_started = time.perf_counter()
        cache_key = CacheKey.from_request(request, pipeline_id=self._processor.pipeline_id)
        cache_lookup_ms = 0.0
        resolve_url_ms = 0.0
        extract_audio_ms = 0.0
        process_audio_ms = 0.0
        cache_write_ms = 0.0

        try:
            with self._acquire_key_lock(cache_key.digest):
                lookup_started = time.perf_counter()
                cached_cues = self._cache.get(cache_key)
                cache_lookup_ms = (time.perf_counter() - lookup_started) * 1000.0

                if cached_cues is not None:
                    total_ms = (time.perf_counter() - total_started) * 1000.0
                    _emit_structured_log(
                        {
                            "event": "window_processed",
                            "vod_id": request.vod_id,
                            "window_start_sec": float(request.window_start_sec),
                            "window_end_sec": float(request.window_end_sec),
                            "source_lang": request.source_lang,
                            "target_lang": request.target_lang,
                            "source_only": request.source_only,
                            "pipeline_id": self._processor.pipeline_id,
                            "cache_hit": True,
                            "stream_url_cached": False,
                            "audio_bytes": 0,
                            "cue_count": len(cached_cues),
                            "cache_lookup_ms": round(cache_lookup_ms, 2),
                            "resolve_url_ms": 0.0,
                            "extract_audio_ms": 0.0,
                            "process_audio_ms": 0.0,
                            "cache_write_ms": 0.0,
                            "total_ms": round(total_ms, 2),
                        }
                    )
                    return WindowResponse(
                        api_version=API_VERSION,
                        vod_id=request.vod_id,
                        window_start_sec=float(request.window_start_sec),
                        window_end_sec=float(request.window_end_sec),
                        source_lang=request.source_lang,
                        target_lang=request.target_lang,
                        source_only=request.source_only,
                        cached=True,
                        cues=cached_cues,
                    )

                with self._extractor.extract_window(
                    vod_id=request.vod_id,
                    window_start_sec=float(request.window_start_sec),
                    window_end_sec=float(request.window_end_sec),
                ) as audio:
                    resolve_url_ms = audio.resolve_url_ms
                    extract_audio_ms = audio.extract_audio_ms
                    stream_url_cached = audio.stream_url_cached
                    audio_bytes = audio.size_bytes

                    process_started = time.perf_counter()
                    cues = self._processor.process_window(audio, request)
                    process_audio_ms = (time.perf_counter() - process_started) * 1000.0

                write_started = time.perf_counter()
                self._cache.put(cache_key, cues)
                cache_write_ms = (time.perf_counter() - write_started) * 1000.0

                total_ms = (time.perf_counter() - total_started) * 1000.0
                _emit_structured_log(
                    {
                        "event": "window_processed",
                        "vod_id": request.vod_id,
                        "window_start_sec": float(request.window_start_sec),
                        "window_end_sec": float(request.window_end_sec),
                        "source_lang": request.source_lang,
                        "target_lang": request.target_lang,
                        "source_only": request.source_only,
                        "pipeline_id": self._processor.pipeline_id,
                        "cache_hit": False,
                        "stream_url_cached": stream_url_cached,
                        "audio_bytes": audio_bytes,
                        "cue_count": len(cues),
                        "cache_lookup_ms": round(cache_lookup_ms, 2),
                        "resolve_url_ms": round(resolve_url_ms, 2),
                        "extract_audio_ms": round(extract_audio_ms, 2),
                        "process_audio_ms": round(process_audio_ms, 2),
                        "cache_write_ms": round(cache_write_ms, 2),
                        "total_ms": round(total_ms, 2),
                    }
                )
                return WindowResponse(
                    api_version=API_VERSION,
                    vod_id=request.vod_id,
                    window_start_sec=float(request.window_start_sec),
                    window_end_sec=float(request.window_end_sec),
                    source_lang=request.source_lang,
                    target_lang=request.target_lang,
                    source_only=request.source_only,
                    cached=False,
                    cues=cues,
                )
        except AudioExtractionError as exc:
            total_ms = (time.perf_counter() - total_started) * 1000.0
            _emit_structured_log(
                {
                    "event": "window_failed",
                    "vod_id": request.vod_id,
                    "window_start_sec": float(request.window_start_sec),
                    "window_end_sec": float(request.window_end_sec),
                    "source_lang": request.source_lang,
                    "target_lang": request.target_lang,
                    "source_only": request.source_only,
                    "pipeline_id": self._processor.pipeline_id,
                    "error_code": exc.code,
                    "http_status": exc.http_status,
                    "cache_lookup_ms": round(cache_lookup_ms, 2),
                    "total_ms": round(total_ms, 2),
                },
                level=logging.WARNING,
            )
            raise
        except Exception:
            total_ms = (time.perf_counter() - total_started) * 1000.0
            _emit_structured_log(
                {
                    "event": "window_failed",
                    "vod_id": request.vod_id,
                    "window_start_sec": float(request.window_start_sec),
                    "window_end_sec": float(request.window_end_sec),
                    "source_lang": request.source_lang,
                    "target_lang": request.target_lang,
                    "source_only": request.source_only,
                    "pipeline_id": self._processor.pipeline_id,
                    "error_code": "internal_error",
                    "http_status": 500,
                    "cache_lookup_ms": round(cache_lookup_ms, 2),
                    "total_ms": round(total_ms, 2),
                },
                level=logging.ERROR,
            )
            raise
