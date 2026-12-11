"""Integration tests for LocalWindowProvider orchestration, locking, cleanup, and logs."""

from __future__ import annotations

import json
import logging
import threading
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from vod_sub_service.api.schemas import SubtitleCue, WindowRequest
from vod_sub_service.audio.extractor import (
    ExtractedAudioWindow,
    ExtractorConfig,
    SubprocessAudioExtractor,
    SubprocessOutcome,
    VodNotFoundError,
)
from vod_sub_service.cache.subtitle_cache import CacheConfig, DiskSubtitleCache
from vod_sub_service.pipeline.config import PipelineConfig
from vod_sub_service.pipeline.processor import MultilingualPipelineProcessor
from vod_sub_service.pipeline.types import (
    ComputeDevice,
    PipelineExecutionError,
    TranscribedSegment,
    UnsupportedLanguagePairError,
)
from vod_sub_service.provider import AudioProbeWindowProcessor, LocalWindowProvider

SAMPLE_CDN_URL = "https://d2e2de1etea730.cloudfront.net/abc123/audio_only/index-dvr.m3u8"


def write_pcm_wav(path: Path, *, duration_sec: float = 2.0) -> None:
    frame_count = int(duration_sec * 16000)
    with wave.open(str(path), "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(16000)
        wav_file.writeframes(b"\x00\x00" * frame_count)


def _window_request(window_start_sec: float = 0.0, window_end_sec: float = 30.0) -> WindowRequest:
    return WindowRequest(
        vod_id="2345678901",
        window_start_sec=window_start_sec,
        window_end_sec=window_end_sec,
        source_lang="en",
        target_lang="es",
        source_only=True,
    )


def test_local_window_provider_caches_across_restarts_and_emits_phase_timing_logs(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    cache_dir = tmp_path / "cache"
    temp_root = tmp_path / "temp"
    subprocess_calls: list[list[str]] = []

    def runner(argv: list[str], _timeout: float) -> SubprocessOutcome:
        subprocess_calls.append(argv)
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=SAMPLE_CDN_URL, stderr="")
        write_pcm_wav(Path(argv[-1]), duration_sec=30.0)
        return SubprocessOutcome(returncode=0, stdout="", stderr="")

    provider_1 = LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=temp_root),
            runner=runner,
            which=lambda _name: "/usr/bin/tool",
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=cache_dir)),
        processor=AudioProbeWindowProcessor(),
    )

    with caplog.at_level(logging.INFO, logger="vod_sub_service.provider"):
        first = provider_1.get_window(_window_request(30.0, 60.0))

    assert first.cached is False
    assert len(first.cues) == 1
    assert "Audio_Only extracted: 30.0s, 16kHz mono" in first.cues[0].text
    assert 30.0 <= first.cues[0].start_sec < first.cues[0].end_sec <= 60.0
    assert len(subprocess_calls) == 2
    assert list(temp_root.iterdir()) == []

    # Brand-new provider instance simulates service restart reading persistent disk cache.
    provider_2 = LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=temp_root),
            runner=runner,
            which=lambda _name: "/usr/bin/tool",
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=cache_dir)),
        processor=AudioProbeWindowProcessor(),
    )

    with caplog.at_level(logging.INFO, logger="vod_sub_service.provider"):
        second = provider_2.get_window(_window_request(30.0, 60.0))

    assert second.cached is True
    assert second.cues == first.cues
    assert len(subprocess_calls) == 2  # No additional yt-dlp/ffmpeg calls on cache hit.

    log_events = [json.loads(record.message) for record in caplog.records]
    assert len(log_events) == 2
    miss_log, hit_log = log_events

    for phase_field in (
        "cache_lookup_ms",
        "resolve_url_ms",
        "extract_audio_ms",
        "process_audio_ms",
        "cache_write_ms",
        "total_ms",
    ):
        assert isinstance(miss_log[phase_field], (int, float))
        assert isinstance(hit_log[phase_field], (int, float))

    assert miss_log["event"] == "window_processed"
    assert miss_log["cache_hit"] is False
    assert miss_log["vod_id"] == "2345678901"
    assert miss_log["audio_bytes"] > 44

    assert hit_log["event"] == "window_processed"
    assert hit_log["cache_hit"] is True
    assert hit_log["resolve_url_ms"] == 0.0
    assert hit_log["extract_audio_ms"] == 0.0
    assert hit_log["process_audio_ms"] == 0.0


def test_concurrent_requests_for_same_window_coalesce_via_per_key_lock(tmp_path: Path) -> None:
    cache_dir = tmp_path / "cache"
    temp_root = tmp_path / "temp"
    entered_extract = threading.Event()
    release_extract = threading.Event()
    extract_invocations = 0
    counter_lock = threading.Lock()

    def slow_runner(argv: list[str], _timeout: float) -> SubprocessOutcome:
        nonlocal extract_invocations
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=SAMPLE_CDN_URL, stderr="")
        with counter_lock:
            extract_invocations += 1
        entered_extract.set()
        release_extract.wait(timeout=5.0)
        write_pcm_wav(Path(argv[-1]), duration_sec=10.0)
        return SubprocessOutcome(returncode=0, stdout="", stderr="")

    provider = LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=temp_root),
            runner=slow_runner,
            which=lambda _name: "/usr/bin/tool",
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=cache_dir)),
        processor=AudioProbeWindowProcessor(),
    )

    request = _window_request(0.0, 30.0)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first_future = pool.submit(provider.get_window, request)
        assert entered_extract.wait(timeout=5.0)
        second_future = pool.submit(provider.get_window, request)
        release_extract.set()
        responses = [first_future.result(timeout=5.0), second_future.result(timeout=5.0)]

    assert extract_invocations == 1
    assert sorted(resp.cached for resp in responses) == [False, True]
    assert responses[0].cues == responses[1].cues
    assert list(temp_root.iterdir()) == []


def test_processor_failure_cleans_temp_audio_skips_cache_and_logs_sanitized_failure(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    cache_dir = tmp_path / "cache"
    temp_root = tmp_path / "temp"

    def runner(argv: list[str], _timeout: float) -> SubprocessOutcome:
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=SAMPLE_CDN_URL, stderr="")
        write_pcm_wav(Path(argv[-1]), duration_sec=4.0)
        return SubprocessOutcome(returncode=0, stdout="", stderr="")

    class CrashingProcessor:
        pipeline_id = "crashing-test-v1"
        supports_source_lang_filter = False

        def process_window(
            self,
            audio: ExtractedAudioWindow,
            request: WindowRequest,
        ) -> list[SubtitleCue]:
            assert audio.audio_path.is_file()
            raise RuntimeError("secret-internal-whisper-path /home/user/model.bin")

    provider = LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=temp_root),
            runner=runner,
            which=lambda _name: "/usr/bin/tool",
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=cache_dir)),
        processor=CrashingProcessor(),
    )

    with caplog.at_level(logging.INFO, logger="vod_sub_service.provider"):
        with pytest.raises(RuntimeError):
            provider.get_window(_window_request(0.0, 30.0))

    assert list(temp_root.iterdir()) == []
    assert not cache_dir.exists() or list(cache_dir.iterdir()) == []

    event = json.loads(caplog.records[-1].message)
    assert event["event"] == "window_failed"
    assert event["error_code"] == "internal_error"
    assert "secret-internal-whisper-path" not in caplog.records[-1].message


def test_extractor_error_logs_typed_error_without_leaking_cdn_url(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    def missing_vod_runner(_argv: list[str], _timeout: float) -> SubprocessOutcome:
        return SubprocessOutcome(
            returncode=1,
            stdout="",
            stderr="ERROR: HTTP Error 404: Not Found https://signed.secret.cdn/token=abc",
        )

    provider = LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=tmp_path / "temp"),
            runner=missing_vod_runner,
            which=lambda _name: "/usr/bin/tool",
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=tmp_path / "cache")),
        processor=AudioProbeWindowProcessor(),
    )

    with caplog.at_level(logging.INFO, logger="vod_sub_service.provider"):
        with pytest.raises(VodNotFoundError):
            provider.get_window(_window_request(0.0, 30.0))

    event = json.loads(caplog.records[-1].message)
    assert event["event"] == "window_failed"
    assert event["error_code"] == "vod_not_found"
    assert event["http_status"] == 404
    assert "signed.secret.cdn" not in caplog.records[-1].message


def test_health_reflects_local_mode_and_degrades_when_binaries_are_missing(tmp_path: Path) -> None:
    healthy = LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=tmp_path / "t1"),
            which=lambda _name: "/usr/bin/tool",
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=tmp_path / "c1")),
        processor=AudioProbeWindowProcessor(),
    ).get_health()
    assert healthy.status == "ok"
    assert healthy.mode == "local"
    assert healthy.capabilities.windowed_audio is True
    assert healthy.capabilities.source_lang_filter is False
    assert healthy.capabilities.cache is True

    degraded = LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=tmp_path / "t2"),
            which=lambda name: None if name == "ffmpeg" else "/usr/bin/yt-dlp",
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=tmp_path / "c2")),
        processor=AudioProbeWindowProcessor(),
    ).get_health()
    assert degraded.status == "degraded"
    assert degraded.mode == "local"
    assert degraded.capabilities.windowed_audio is False
    assert degraded.capabilities.cache is True


class _StubPipelineTranscriber:
    def __init__(
        self,
        segments: list[TranscribedSegment],
        *,
        device: ComputeDevice = "cuda",
        available: bool = True,
        fail: bool = False,
    ) -> None:
        self._segments = segments
        self._device: ComputeDevice = device
        self._available = available
        self._fail = fail

    @property
    def device(self) -> ComputeDevice:
        return self._device

    def is_available(self) -> bool:
        return self._available

    def transcribe_window(
        self,
        audio: ExtractedAudioWindow,
        *,
        source_lang: str,
        source_only: bool,
    ) -> list[TranscribedSegment]:
        _ = (source_lang, source_only)
        assert audio.audio_path.is_file()
        if self._fail:
            raise PipelineExecutionError("Multilingual transcription failed")
        return list(self._segments)


class _StubPipelineTranslator:
    def __init__(self, *, available: bool = True) -> None:
        self._available = available

    def supports_pair(self, source_lang: str, target_lang: str) -> bool:
        return source_lang == target_lang or (source_lang, target_lang) == ("en", "es")

    def is_available(self) -> bool:
        return self._available

    def translate_batch(
        self,
        texts: list[str] | tuple[str, ...],
        *,
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        _ = (source_lang, target_lang)
        return [f"ES: {text}" for text in texts]


def test_local_window_provider_with_multilingual_pipeline_extracts_overlap_caches_and_logs(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    cache_dir = tmp_path / "cache"
    temp_root = tmp_path / "temp"
    ffmpeg_calls: list[list[str]] = []

    def runner(argv: list[str], _timeout: float) -> SubprocessOutcome:
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=SAMPLE_CDN_URL, stderr="")
        ffmpeg_calls.append(argv)
        duration = float(argv[argv.index("-t") + 1])
        write_pcm_wav(Path(argv[-1]), duration_sec=duration)
        return SubprocessOutcome(returncode=0, stdout="", stderr="")

    segments = [
        TranscribedSegment(31.0, 34.0, "Secret transcript line one", "en", 0.96, 0.04),
        TranscribedSegment(35.0, 38.0, "Comentario del streamer", "es", 0.99, 0.02),
    ]
    processor = MultilingualPipelineProcessor(
        config=PipelineConfig(window_overlap_sec=2.0),
        transcriber=_StubPipelineTranscriber(segments, device="cuda", available=True),
        translator=_StubPipelineTranslator(available=True),
    )

    provider = LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=temp_root),
            runner=runner,
            which=lambda _name: "/usr/bin/tool",
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=cache_dir)),
        processor=processor,
    )

    health = provider.get_health()
    assert health.status == "ok"
    assert health.device == "cuda"
    assert health.capabilities.source_lang_filter is True

    with caplog.at_level(logging.INFO, logger="vod_sub_service.provider"):
        res = provider.get_window(_window_request(30.0, 60.0))

    assert res.cached is False
    assert [(c.start_sec, c.end_sec, c.text, c.detected_lang) for c in res.cues] == [
        (31.0, 34.0, "ES: Secret transcript line one", "en"),
    ]
    # Bounded symmetric overlap (28..62 -> 34s) requested from ffmpeg; temp dir empty afterward.
    assert ffmpeg_calls[0][ffmpeg_calls[0].index("-ss") + 1] == "28.000"
    assert ffmpeg_calls[0][ffmpeg_calls[0].index("-t") + 1] == "34.000"
    assert list(temp_root.iterdir()) == []

    # Cache hit on repeat request with Phase 3 pipeline_id, isolated from Phase 2 probe entries.
    repeat = provider.get_window(_window_request(30.0, 60.0))
    assert repeat.cached is True
    assert repeat.cues == res.cues
    assert len(ffmpeg_calls) == 1

    miss_log = json.loads(caplog.records[0].message)
    assert miss_log["device"] == "cuda"
    for field in (
        "transcribe_ms",
        "filter_ms",
        "translate_ms",
        "deduplicate_ms",
        "segments_total",
        "segments_retained",
        "segments_filtered",
        "cues_deduplicated",
    ):
        assert field in miss_log
    assert miss_log["segments_total"] == 2
    assert miss_log["segments_retained"] == 1
    assert miss_log["segments_filtered"] == 1
    assert "Secret transcript line one" not in caplog.records[0].message


def test_local_window_provider_fails_fast_on_unsupported_pair_and_cleans_temp_on_pipeline_error(
    tmp_path: Path,
) -> None:
    temp_root = tmp_path / "temp"
    cache_dir = tmp_path / "cache"
    subprocess_calls: list[list[str]] = []

    def runner(argv: list[str], _timeout: float) -> SubprocessOutcome:
        subprocess_calls.append(argv)
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=SAMPLE_CDN_URL, stderr="")
        write_pcm_wav(Path(argv[-1]), duration_sec=34.0)
        return SubprocessOutcome(returncode=0, stdout="", stderr="")

    processor = MultilingualPipelineProcessor(
        config=PipelineConfig(window_overlap_sec=2.0),
        transcriber=_StubPipelineTranscriber([], device="cpu", fail=True),
        translator=_StubPipelineTranslator(available=True),
    )
    provider = LocalWindowProvider(
        extractor=SubprocessAudioExtractor(
            config=ExtractorConfig(temp_root=temp_root),
            runner=runner,
            which=lambda _name: "/usr/bin/tool",
        ),
        cache=DiskSubtitleCache(CacheConfig(cache_dir=cache_dir)),
        processor=processor,
    )

    # Unsupported language pair fails fast BEFORE calling yt-dlp/ffmpeg.
    unsupported = WindowRequest(
        vod_id="2345678901",
        window_start_sec=0.0,
        window_end_sec=30.0,
        source_lang="ja",
        target_lang="es",
        source_only=True,
    )
    with pytest.raises(UnsupportedLanguagePairError):
        provider.get_window(unsupported)
    assert subprocess_calls == []

    # Pipeline execution error cleans temp WAV unconditionally and skips cache write.
    with pytest.raises(PipelineExecutionError):
        provider.get_window(_window_request(0.0, 30.0))
    assert list(temp_root.iterdir()) == []
    assert not cache_dir.exists() or list(cache_dir.iterdir()) == []
