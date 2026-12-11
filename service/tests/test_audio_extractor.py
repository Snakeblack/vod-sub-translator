"""Unit and integration tests for bounded Audio_Only yt-dlp/ffmpeg extraction."""

from __future__ import annotations

import subprocess
import wave
from pathlib import Path
from unittest.mock import patch

import pytest

from vod_sub_service.audio.extractor import (
    AUDIO_FORMAT_SELECTOR,
    FFMPEG_PROTOCOL_WHITELIST,
    AudioExtractionFailedError,
    AudioExtractionTimeoutError,
    ExtractorConfig,
    ExtractorUnavailableError,
    SubprocessAudioExtractor,
    SubprocessOutcome,
    VodNotFoundError,
    VodUnavailableError,
    _default_subprocess_runner,
    build_twitch_vod_url,
    validate_resolved_stream_url,
)

SAMPLE_CDN_URL = "https://d2e2de1etea730.cloudfront.net/abc123/audio_only/index-dvr.m3u8"
REFRESHED_CDN_URL = "https://d2e2de1etea730.cloudfront.net/refreshed/audio_only/index-dvr.m3u8"


def write_pcm_wav(
    path: Path,
    *,
    duration_sec: float = 2.0,
    sample_rate_hz: int = 16000,
    channels: int = 1,
) -> None:
    """Create a deterministic silent 16-bit PCM WAV file for offline tests."""
    frame_count = int(duration_sec * sample_rate_hz)
    with wave.open(str(path), "wb") as wav_file:
        wav_file.setnchannels(channels)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate_hz)
        wav_file.writeframes(b"\x00\x00" * frame_count * channels)


def test_build_twitch_vod_url_accepts_numeric_and_rejects_arbitrary_inputs() -> None:
    assert build_twitch_vod_url("2345678901") == "https://www.twitch.tv/videos/2345678901"

    for bad_id in (
        "",
        "abc",
        "https://www.twitch.tv/videos/123",
        "123;rm -rf /",
        "../123",
        "1" * 21,
    ):
        with pytest.raises(ValueError, match="vod_id"):
            build_twitch_vod_url(bad_id)


@pytest.mark.parametrize(
    "bad_output",
    [
        "",
        "   \n  ",
        f"{SAMPLE_CDN_URL}\nhttps://cdn.example/video.m3u8",
        "http://cdn.example/audio.m3u8",
        "file:///etc/passwd",
        "https://user:pass@cdn.example/audio.m3u8",
        "https://localhost/audio.m3u8",
        "https://stream.local/audio.m3u8",
        "https://meta.internal/audio.m3u8",
        "https://127.0.0.1/audio.m3u8",
        "https://10.0.0.5/audio.m3u8",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/audio.m3u8",
        "https://[::ffff:127.0.0.1]/audio.m3u8",
        "https://cdn.example/audio with spaces.m3u8",
        "https://cdn.example/" + ("a" * 5000),
    ],
)
def test_validate_resolved_stream_url_rejects_unsafe_or_multi_stream_outputs(
    bad_output: str,
) -> None:
    with pytest.raises(AudioExtractionFailedError):
        validate_resolved_stream_url(bad_output)


def test_validate_resolved_stream_url_accepts_single_public_https_url() -> None:
    assert validate_resolved_stream_url(f"  {SAMPLE_CDN_URL}\n") == SAMPLE_CDN_URL


def test_extract_window_invokes_bounded_audio_only_commands_and_cleans_temp_dir(
    tmp_path: Path,
) -> None:
    temp_root = tmp_path / "ephemeral"
    calls: list[tuple[list[str], float]] = []

    def fake_runner(argv: list[str], timeout_sec: float) -> SubprocessOutcome:
        calls.append((argv, timeout_sec))
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=f"{SAMPLE_CDN_URL}\n", stderr="")
        if argv[0] == "ffmpeg":
            write_pcm_wav(Path(argv[-1]), duration_sec=30.0)
            return SubprocessOutcome(returncode=0, stdout="", stderr="")
        raise AssertionError(f"Unexpected binary: {argv[0]}")

    extractor = SubprocessAudioExtractor(
        config=ExtractorConfig(
            temp_root=temp_root,
            ytdlp_timeout_sec=12.0,
            ffmpeg_timeout_sec=40.0,
        ),
        runner=fake_runner,
    )

    with extractor.extract_window("2345678901", 30.0, 60.0) as audio:
        assert audio.vod_id == "2345678901"
        assert audio.window_start_sec == 30.0
        assert audio.window_end_sec == 60.0
        assert audio.audio_duration_sec == 30.0
        assert audio.sample_rate_hz == 16000
        assert audio.channels == 1
        assert audio.size_bytes > 44
        assert audio.stream_url_cached is False
        assert audio.audio_path.is_file()
        assert audio.audio_path.parent.parent == temp_root

    # ADR 0005: ephemeral audio temp directory must be empty immediately after exit.
    assert list(temp_root.iterdir()) == []
    assert len(calls) == 2

    ytdlp_argv, ytdlp_timeout = calls[0]
    assert ytdlp_timeout == 12.0
    assert "--ignore-config" in ytdlp_argv
    assert "--no-playlist" in ytdlp_argv
    assert "-f" in ytdlp_argv
    assert ytdlp_argv[ytdlp_argv.index("-f") + 1] == AUDIO_FORMAT_SELECTOR
    assert ytdlp_argv[-2:] == ["--", "https://www.twitch.tv/videos/2345678901"]

    ffmpeg_argv, ffmpeg_timeout = calls[1]
    assert ffmpeg_timeout == 40.0
    assert ffmpeg_argv[ffmpeg_argv.index("-protocol_whitelist") + 1] == FFMPEG_PROTOCOL_WHITELIST
    assert ffmpeg_argv[ffmpeg_argv.index("-ss") + 1] == "30.000"
    assert ffmpeg_argv[ffmpeg_argv.index("-t") + 1] == "30.000"
    assert ffmpeg_argv[ffmpeg_argv.index("-i") + 1] == SAMPLE_CDN_URL
    assert "-vn" in ffmpeg_argv
    assert "-sn" in ffmpeg_argv
    assert "-dn" in ffmpeg_argv
    assert "-fs" in ffmpeg_argv
    assert int(ffmpeg_argv[ffmpeg_argv.index("-fs") + 1]) > 0
    assert ffmpeg_argv[ffmpeg_argv.index("-ar") + 1] == "16000"
    assert ffmpeg_argv[ffmpeg_argv.index("-ac") + 1] == "1"


def test_extract_window_cleans_temp_files_on_caller_error_and_ffmpeg_failure(
    tmp_path: Path,
) -> None:
    temp_root = tmp_path / "ephemeral"

    def succeeding_runner(argv: list[str], _timeout: float) -> SubprocessOutcome:
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=SAMPLE_CDN_URL, stderr="")
        write_pcm_wav(Path(argv[-1]), duration_sec=5.0)
        return SubprocessOutcome(returncode=0, stdout="", stderr="")

    extractor = SubprocessAudioExtractor(
        config=ExtractorConfig(temp_root=temp_root),
        runner=succeeding_runner,
    )

    with pytest.raises(RuntimeError, match="forced transcription crash"):
        with extractor.extract_window("2345678901", 0.0, 30.0) as audio:
            assert audio.audio_path.is_file()
            raise RuntimeError("forced transcription crash")

    assert list(temp_root.iterdir()) == []

    def failing_ffmpeg_runner(argv: list[str], _timeout: float) -> SubprocessOutcome:
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=SAMPLE_CDN_URL, stderr="")
        Path(argv[-1]).write_bytes(b"partial corrupt bytes")
        return SubprocessOutcome(returncode=1, stdout="", stderr="ffmpeg upstream error")

    failing_extractor = SubprocessAudioExtractor(
        config=ExtractorConfig(temp_root=temp_root),
        runner=failing_ffmpeg_runner,
    )
    with pytest.raises(AudioExtractionFailedError):
        with failing_extractor.extract_window("2345678901", 0.0, 30.0):
            pass

    assert list(temp_root.iterdir()) == []


def test_stream_url_cache_reuses_url_expires_by_ttl_and_refreshes_once_on_ffmpeg_failure(
    tmp_path: Path,
) -> None:
    temp_root = tmp_path / "ephemeral"
    now = [1000.0]
    ytdlp_calls = 0
    ffmpeg_urls: list[str] = []
    fail_first_cached_ffmpeg = [False]

    def runner(argv: list[str], _timeout: float) -> SubprocessOutcome:
        nonlocal ytdlp_calls
        if argv[0] == "yt-dlp":
            ytdlp_calls += 1
            url = SAMPLE_CDN_URL if ytdlp_calls == 1 else REFRESHED_CDN_URL
            return SubprocessOutcome(returncode=0, stdout=url, stderr="")
        stream_url = argv[argv.index("-i") + 1]
        ffmpeg_urls.append(stream_url)
        if fail_first_cached_ffmpeg[0] and stream_url == SAMPLE_CDN_URL:
            fail_first_cached_ffmpeg[0] = False
            return SubprocessOutcome(returncode=1, stdout="", stderr="HTTP 403 expired signature")
        write_pcm_wav(Path(argv[-1]), duration_sec=3.0)
        return SubprocessOutcome(returncode=0, stdout="", stderr="")

    extractor = SubprocessAudioExtractor(
        config=ExtractorConfig(temp_root=temp_root, stream_url_ttl_sec=300.0),
        runner=runner,
        clock=lambda: now[0],
    )

    with extractor.extract_window("2345678901", 0.0, 30.0) as first:
        assert first.stream_url_cached is False
    assert ytdlp_calls == 1

    # Second window within TTL reuses cached HLS URL without calling yt-dlp.
    now[0] += 60.0
    with extractor.extract_window("2345678901", 30.0, 60.0) as second:
        assert second.stream_url_cached is True
    assert ytdlp_calls == 1

    # If ffmpeg fails against cached URL, extractor refreshes once and succeeds.
    fail_first_cached_ffmpeg[0] = True
    with extractor.extract_window("2345678901", 60.0, 90.0) as third:
        assert third.stream_url_cached is False
    assert ytdlp_calls == 2
    assert ffmpeg_urls[-2:] == [SAMPLE_CDN_URL, REFRESHED_CDN_URL]

    # After TTL expires, yt-dlp is invoked again.
    now[0] += 301.0
    with extractor.extract_window("2345678901", 90.0, 120.0) as fourth:
        assert fourth.stream_url_cached is False
    assert ytdlp_calls == 3
    assert list(temp_root.iterdir()) == []


@pytest.mark.parametrize(
    ("stderr", "expected_exc"),
    [
        ("ERROR: [twitch:vod] 123: HTTP Error 404: Not Found", VodNotFoundError),
        ("ERROR: Video does not exist or has been deleted", VodNotFoundError),
        (
            "ERROR: This video is only available to subscribers. Please pass cookies",
            VodUnavailableError,
        ),
        ("ERROR: HTTP Error 403: Forbidden", VodUnavailableError),
        ("ERROR: Requested format is not available", AudioExtractionFailedError),
    ],
)
def test_ytdlp_error_classification(
    tmp_path: Path,
    stderr: str,
    expected_exc: type[Exception],
) -> None:
    temp_root = tmp_path / "ephemeral"

    def failing_ytdlp(_argv: list[str], _timeout: float) -> SubprocessOutcome:
        return SubprocessOutcome(returncode=1, stdout="", stderr=stderr)

    extractor = SubprocessAudioExtractor(
        config=ExtractorConfig(temp_root=temp_root),
        runner=failing_ytdlp,
    )
    with pytest.raises(expected_exc):
        with extractor.extract_window("2345678901", 0.0, 30.0):
            pass
    assert list(temp_root.iterdir()) == []


def test_missing_binaries_and_timeouts_raise_typed_errors_and_report_unavailability(
    tmp_path: Path,
) -> None:
    temp_root = tmp_path / "ephemeral"

    def missing_bin(_argv: list[str], _timeout: float) -> SubprocessOutcome:
        raise FileNotFoundError("yt-dlp not found")

    missing_extractor = SubprocessAudioExtractor(
        config=ExtractorConfig(temp_root=temp_root),
        runner=missing_bin,
        which=lambda name: None if name == "yt-dlp" else "/usr/bin/ffmpeg",
    )
    assert missing_extractor.is_available() is False
    with pytest.raises(ExtractorUnavailableError):
        with missing_extractor.extract_window("2345678901", 0.0, 30.0):
            pass

    def timed_out_runner(argv: list[str], timeout: float) -> SubprocessOutcome:
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=SAMPLE_CDN_URL, stderr="")
        raise subprocess.TimeoutExpired(cmd=argv, timeout=timeout)

    timeout_extractor = SubprocessAudioExtractor(
        config=ExtractorConfig(temp_root=temp_root),
        runner=timed_out_runner,
        which=lambda _name: "/usr/bin/tool",
    )
    assert timeout_extractor.is_available() is True
    with pytest.raises(AudioExtractionTimeoutError):
        with timeout_extractor.extract_window("2345678901", 0.0, 30.0):
            pass
    assert list(temp_root.iterdir()) == []


def test_default_subprocess_runner_always_enforces_shell_false() -> None:
    fake_completed = subprocess.CompletedProcess(
        args=["yt-dlp", "--version"],
        returncode=0,
        stdout="2026.12.06\n",
        stderr="",
    )
    with patch("subprocess.run", autospec=True, return_value=fake_completed) as mock_run:
        result = _default_subprocess_runner(["yt-dlp", "--version"], 5.0)

    assert result.returncode == 0
    assert result.stdout == "2026.12.06\n"
    _, kwargs = mock_run.call_args
    assert kwargs["shell"] is False
    assert kwargs["stdin"] == subprocess.DEVNULL
    assert kwargs["timeout"] == 5.0
    assert kwargs["close_fds"] is True


def test_extractor_config_from_env_parses_and_validates(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("VST_YTDLP_TIMEOUT_SEC", "20")
    monkeypatch.setenv("VST_FFMPEG_TIMEOUT_SEC", "60.5")
    monkeypatch.setenv("VST_STREAM_URL_TTL_SEC", "180")
    monkeypatch.setenv("VST_TEMP_DIR", str(tmp_path / "custom-tmp"))

    cfg = ExtractorConfig.from_env()
    assert cfg.ytdlp_timeout_sec == 20.0
    assert cfg.ffmpeg_timeout_sec == 60.5
    assert cfg.stream_url_ttl_sec == 180.0
    assert cfg.temp_root == tmp_path / "custom-tmp"

    monkeypatch.setenv("VST_YTDLP_TIMEOUT_SEC", "-5")
    with pytest.raises(ValueError, match="VST_YTDLP_TIMEOUT_SEC"):
        ExtractorConfig.from_env()


def test_extract_window_applies_bounded_symmetric_overlap_and_clamps_left_bound(
    tmp_path: Path,
) -> None:
    temp_root = tmp_path / "ephemeral"
    ffmpeg_calls: list[list[str]] = []

    def fake_runner(argv: list[str], _timeout_sec: float) -> SubprocessOutcome:
        if argv[0] == "yt-dlp":
            return SubprocessOutcome(returncode=0, stdout=f"{SAMPLE_CDN_URL}\n", stderr="")
        ffmpeg_calls.append(argv)
        duration = float(argv[argv.index("-t") + 1])
        write_pcm_wav(Path(argv[-1]), duration_sec=duration)
        return SubprocessOutcome(returncode=0, stdout="", stderr="")

    extractor = SubprocessAudioExtractor(
        config=ExtractorConfig(temp_root=temp_root),
        runner=fake_runner,
    )

    with extractor.extract_window("2345678901", 30.0, 60.0, overlap_sec=2.0) as win_mid:
        assert win_mid.window_start_sec == 30.0
        assert win_mid.window_end_sec == 60.0
        assert win_mid.extract_start_sec == 28.0
        assert win_mid.extract_end_sec == 62.0
        assert win_mid.audio_duration_sec == 34.0

    with extractor.extract_window("2345678901", 0.0, 30.0, overlap_sec=2.0) as win_start:
        assert win_start.extract_start_sec == 0.0
        assert win_start.extract_end_sec == 32.0
        assert win_start.audio_duration_sec == 32.0

    assert ffmpeg_calls[0][ffmpeg_calls[0].index("-ss") + 1] == "28.000"
    assert ffmpeg_calls[0][ffmpeg_calls[0].index("-t") + 1] == "34.000"
    assert ffmpeg_calls[1][ffmpeg_calls[1].index("-ss") + 1] == "0.000"
    assert ffmpeg_calls[1][ffmpeg_calls[1].index("-t") + 1] == "32.000"
    assert list(temp_root.iterdir()) == []

    for bad_overlap in (-0.5, 5.5, float("nan")):
        with pytest.raises(ValueError, match="overlap_sec|finite"):
            with extractor.extract_window("2345678901", 0.0, 30.0, overlap_sec=bad_overlap):
                pass
