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
from vod_sub_service.provider import LocalWindowProvider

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
    ).get_health()
    assert degraded.status == "degraded"
    assert degraded.mode == "local"
    assert degraded.capabilities.windowed_audio is False
    assert degraded.capabilities.cache is True
