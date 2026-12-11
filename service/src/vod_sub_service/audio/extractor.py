"""Bounded Audio_Only extractor using yt-dlp and ffmpeg with shell=False."""

from __future__ import annotations

import ipaddress
import math
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse
import wave
from collections import OrderedDict
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from vod_sub_service.api.schemas import MAX_WINDOW_DURATION_SEC, VOD_ID_PATTERN

DEFAULT_YTDLP_TIMEOUT_SEC = 15.0
DEFAULT_FFMPEG_TIMEOUT_SEC = 45.0
DEFAULT_STREAM_URL_TTL_SEC = 300.0
DEFAULT_STREAM_URL_CACHE_MAX_ENTRIES = 64
DEFAULT_AUDIO_SAMPLE_RATE_HZ = 16000
DEFAULT_AUDIO_CHANNELS = 1
MAX_WINDOW_OVERLAP_SEC = 5.0
AUDIO_FORMAT_SELECTOR = "Audio_Only/bestaudio[vcodec=none]"
FFMPEG_PROTOCOL_WHITELIST = "https,tls,tcp,crypto"
MAX_STREAM_URL_LENGTH = 4096

_FORBIDDEN_HOST_SUFFIXES = (".localhost", ".local", ".internal")
_VOD_UNAVAILABLE_PATTERNS = (
    "subscriber-only",
    "sub-only",
    "subscribers only",
    "only available to subscribers",
    "this video is only available to subscribers",
    "private",
    "login required",
    "authentication",
    "http error 403",
    "403 forbidden",
    "geo-restricted",
    "geo blocked",
    "not available in your country",
    "drm",
)
_VOD_NOT_FOUND_PATTERNS = (
    "http error 404",
    "404 not found",
    "video not found",
    "does not exist",
    "has been deleted",
    "video is unavailable",
    "vod does not exist",
)


class AudioExtractionError(Exception):
    """Base typed domain error raised when bounded Audio_Only extraction fails."""

    def __init__(self, code: str, message: str, http_status: int) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.http_status = http_status


class VodNotFoundError(AudioExtractionError):
    """Raised when a Twitch VOD does not exist or has been deleted."""

    def __init__(
        self,
        message: str = "Twitch VOD was not found or has been deleted",
    ) -> None:
        super().__init__(code="vod_not_found", message=message, http_status=404)


class VodUnavailableError(AudioExtractionError):
    """Raised when a Twitch VOD is private, subscriber-only, or restricted."""

    def __init__(
        self,
        message: str = "Twitch VOD is private, subscriber-only, or restricted",
    ) -> None:
        super().__init__(code="vod_unavailable", message=message, http_status=403)


class AudioExtractionFailedError(AudioExtractionError):
    """Raised when Audio_Only stream resolution or bounded extraction fails."""

    def __init__(
        self,
        message: str = "Failed to extract bounded Audio_Only window",
    ) -> None:
        super().__init__(code="audio_extraction_failed", message=message, http_status=502)


class ExtractorUnavailableError(AudioExtractionError):
    """Raised when yt-dlp or ffmpeg is missing or cannot be executed."""

    def __init__(
        self,
        message: str = "Required local audio extractor tools (yt-dlp/ffmpeg) are unavailable",
    ) -> None:
        super().__init__(code="extractor_unavailable", message=message, http_status=503)


class AudioExtractionTimeoutError(AudioExtractionError):
    """Raised when yt-dlp or ffmpeg exceeds its configured timeout."""

    def __init__(
        self,
        message: str = "Audio window extraction timed out",
    ) -> None:
        super().__init__(code="audio_extraction_timeout", message=message, http_status=504)


@dataclass(frozen=True)
class SubprocessOutcome:
    """Captured result of one shell=False subprocess invocation."""

    returncode: int
    stdout: str
    stderr: str


SubprocessRunner = Callable[[list[str], float], SubprocessOutcome]


def _default_subprocess_runner(argv: list[str], timeout_sec: float) -> SubprocessOutcome:
    completed = subprocess.run(  # noqa: S603 - fixed tool binary with validated argv and shell=False
        argv,
        shell=False,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        timeout=timeout_sec,
        close_fds=True,
    )
    return SubprocessOutcome(
        returncode=completed.returncode,
        stdout=completed.stdout,
        stderr=completed.stderr,
    )


def _parse_positive_float_env(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw.strip())
    except ValueError as exc:
        raise ValueError(f"{name} must be a finite positive number") from exc
    if not math.isfinite(value) or value <= 0:
        raise ValueError(f"{name} must be a finite positive number")
    return value


@dataclass(frozen=True)
class ExtractorConfig:
    """Validated runtime settings for bounded Audio_Only window extraction."""

    ytdlp_bin: str = "yt-dlp"
    ffmpeg_bin: str = "ffmpeg"
    ytdlp_timeout_sec: float = DEFAULT_YTDLP_TIMEOUT_SEC
    ffmpeg_timeout_sec: float = DEFAULT_FFMPEG_TIMEOUT_SEC
    stream_url_ttl_sec: float = DEFAULT_STREAM_URL_TTL_SEC
    stream_url_cache_max_entries: int = DEFAULT_STREAM_URL_CACHE_MAX_ENTRIES
    temp_root: Path | None = None
    sample_rate_hz: int = DEFAULT_AUDIO_SAMPLE_RATE_HZ
    channels: int = DEFAULT_AUDIO_CHANNELS

    def __post_init__(self) -> None:
        for field_name, binary in (("ytdlp_bin", self.ytdlp_bin), ("ffmpeg_bin", self.ffmpeg_bin)):
            if not binary or any(ch.isspace() or ord(ch) < 32 for ch in binary):
                raise ValueError(f"{field_name} must be a valid executable name or path")
        for field_name, value in (
            ("ytdlp_timeout_sec", self.ytdlp_timeout_sec),
            ("ffmpeg_timeout_sec", self.ffmpeg_timeout_sec),
            ("stream_url_ttl_sec", self.stream_url_ttl_sec),
        ):
            if not math.isfinite(value) or value <= 0:
                raise ValueError(f"{field_name} must be a finite positive number")
        if self.stream_url_cache_max_entries < 1:
            raise ValueError("stream_url_cache_max_entries must be >= 1")
        if self.sample_rate_hz < 8000 or self.sample_rate_hz > 48000:
            raise ValueError("sample_rate_hz must be between 8000 and 48000")
        if self.channels not in (1, 2):
            raise ValueError("channels must be 1 or 2")

    @classmethod
    def from_env(cls) -> ExtractorConfig:
        raw_temp_dir = os.environ.get("VST_TEMP_DIR")
        temp_root = (
            Path(raw_temp_dir.strip()).expanduser()
            if raw_temp_dir and raw_temp_dir.strip()
            else None
        )
        return cls(
            ytdlp_timeout_sec=_parse_positive_float_env(
                "VST_YTDLP_TIMEOUT_SEC",
                DEFAULT_YTDLP_TIMEOUT_SEC,
            ),
            ffmpeg_timeout_sec=_parse_positive_float_env(
                "VST_FFMPEG_TIMEOUT_SEC",
                DEFAULT_FFMPEG_TIMEOUT_SEC,
            ),
            stream_url_ttl_sec=_parse_positive_float_env(
                "VST_STREAM_URL_TTL_SEC",
                DEFAULT_STREAM_URL_TTL_SEC,
            ),
            temp_root=temp_root,
        )


@dataclass(frozen=True)
class ExtractedAudioWindow:
    """Metadata and ephemeral path for one extracted Audio_Only VOD window."""

    audio_path: Path
    vod_id: str
    window_start_sec: float
    window_end_sec: float
    audio_duration_sec: float
    size_bytes: int
    sample_rate_hz: int
    channels: int
    resolve_url_ms: float
    extract_audio_ms: float
    stream_url_cached: bool
    extract_start_sec: float | None = None
    extract_end_sec: float | None = None

    def __post_init__(self) -> None:
        if self.extract_start_sec is None:
            object.__setattr__(self, "extract_start_sec", self.window_start_sec)
        if self.extract_end_sec is None:
            object.__setattr__(self, "extract_end_sec", self.window_end_sec)


class AudioExtractor(Protocol):
    """Outbound port for bounded Audio_Only window extraction with ephemeral cleanup."""

    def is_available(self) -> bool: ...

    def extract_window(
        self,
        vod_id: str,
        window_start_sec: float,
        window_end_sec: float,
        *,
        overlap_sec: float = 0.0,
    ) -> AbstractContextManager[ExtractedAudioWindow]: ...


def build_twitch_vod_url(vod_id: str) -> str:
    """Validate strictly numeric vod_id and construct the canonical public Twitch URL."""
    if not isinstance(vod_id, str) or not VOD_ID_PATTERN.fullmatch(vod_id):
        raise ValueError("vod_id must contain 1 to 20 ASCII digits")
    return f"https://www.twitch.tv/videos/{vod_id}"


def validate_resolved_stream_url(raw_output: str) -> str:
    """Validate that yt-dlp returned a single safe HTTPS stream URL."""
    lines = [line.strip() for line in raw_output.splitlines() if line.strip()]
    if len(lines) != 1:
        raise AudioExtractionFailedError(
            "Unable to resolve a single Audio_Only stream for this VOD",
        )
    url = lines[0]
    if len(url) > MAX_STREAM_URL_LENGTH or any(ch.isspace() or ord(ch) < 32 for ch in url):
        raise AudioExtractionFailedError("Resolved audio stream URL had invalid format")

    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme.lower() != "https":
        raise AudioExtractionFailedError("Resolved audio stream URL must use HTTPS")
    if parsed.username is not None or parsed.password is not None:
        raise AudioExtractionFailedError("Resolved audio stream URL must not contain credentials")

    hostname = (parsed.hostname or "").strip().lower().rstrip(".")
    if not hostname:
        raise AudioExtractionFailedError("Resolved audio stream URL is missing a hostname")
    if hostname == "localhost" or any(
        hostname.endswith(suffix) for suffix in _FORBIDDEN_HOST_SUFFIXES
    ):
        raise AudioExtractionFailedError("Resolved audio stream URL targets a disallowed host")

    try:
        ip = ipaddress.ip_address(hostname)
    except ValueError:
        pass
    else:
        mapped_v4 = getattr(ip, "ipv4_mapped", None)
        if (
            not ip.is_global
            or ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
            or (mapped_v4 is not None and not mapped_v4.is_global)
        ):
            raise AudioExtractionFailedError(
                "Resolved audio stream URL targets a non-public IP address",
            )

    return url


def _validate_window_bounds(
    window_start_sec: float,
    window_end_sec: float,
    overlap_sec: float = 0.0,
) -> tuple[float, float, float]:
    if (
        isinstance(window_start_sec, bool)
        or isinstance(window_end_sec, bool)
        or isinstance(overlap_sec, bool)
    ):
        raise ValueError("Window bounds must be finite numbers")
    start = float(window_start_sec)
    end = float(window_end_sec)
    overlap = float(overlap_sec)
    if not math.isfinite(start) or not math.isfinite(end) or not math.isfinite(overlap):
        raise ValueError("Window bounds must be finite numbers")
    if start < 0 or end <= start:
        raise ValueError("window_end_sec must be greater than window_start_sec >= 0")
    duration = end - start
    if duration > MAX_WINDOW_DURATION_SEC:
        raise ValueError(f"Window duration must not exceed {int(MAX_WINDOW_DURATION_SEC)} seconds")
    if overlap < 0.0 or overlap > MAX_WINDOW_OVERLAP_SEC:
        raise ValueError(f"overlap_sec must be between 0.0 and {MAX_WINDOW_OVERLAP_SEC}")
    extract_start = round(max(0.0, start - overlap), 3)
    extract_end = round(end + overlap, 3)
    extract_duration = round(extract_end - extract_start, 3)
    return extract_start, extract_end, extract_duration


def _classify_ytdlp_error(stderr: str) -> AudioExtractionError:
    lowered = stderr.lower()
    if any(pattern in lowered for pattern in _VOD_UNAVAILABLE_PATTERNS):
        return VodUnavailableError()
    if any(pattern in lowered for pattern in _VOD_NOT_FOUND_PATTERNS):
        return VodNotFoundError()
    return AudioExtractionFailedError("Unable to resolve Audio_Only stream for this VOD")


def _inspect_wav_file(
    wav_path: Path,
    expected_sample_rate_hz: int,
    expected_channels: int,
) -> tuple[float, int]:
    if not wav_path.is_file():
        raise AudioExtractionFailedError("Extracted audio window file was not created")
    size_bytes = wav_path.stat().st_size
    if size_bytes <= 44:
        raise AudioExtractionFailedError("Extracted audio window was empty")

    try:
        with wave.open(str(wav_path), "rb") as wav_file:
            channels = wav_file.getnchannels()
            sample_width = wav_file.getsampwidth()
            sample_rate = wav_file.getframerate()
            frame_count = wav_file.getnframes()
    except (wave.Error, OSError, EOFError) as exc:
        raise AudioExtractionFailedError("Extracted audio window was not a valid WAV file") from exc

    if (
        frame_count <= 0
        or sample_rate != expected_sample_rate_hz
        or channels != expected_channels
        or sample_width != 2
    ):
        raise AudioExtractionFailedError("Extracted audio window had unexpected PCM format")

    audio_duration_sec = round(frame_count / float(sample_rate), 3)
    return audio_duration_sec, size_bytes


class SubprocessAudioExtractor:
    """Two-step yt-dlp + ffmpeg Audio_Only extractor with guaranteed temp cleanup."""

    def __init__(
        self,
        config: ExtractorConfig | None = None,
        runner: SubprocessRunner | None = None,
        clock: Callable[[], float] = time.monotonic,
        which: Callable[[str], str | None] = shutil.which,
    ) -> None:
        self._config = config or ExtractorConfig()
        self._runner = runner or _default_subprocess_runner
        self._clock = clock
        self._which = which
        self._url_cache_lock = threading.Lock()
        self._url_cache: OrderedDict[str, tuple[str, float]] = OrderedDict()

    @property
    def config(self) -> ExtractorConfig:
        return self._config

    def is_available(self) -> bool:
        """Return True when both yt-dlp and ffmpeg binaries can be resolved."""
        return (
            self._which(self._config.ytdlp_bin) is not None
            and self._which(self._config.ffmpeg_bin) is not None
        )

    def _get_cached_stream_url(self, vod_id: str) -> str | None:
        now = self._clock()
        with self._url_cache_lock:
            entry = self._url_cache.get(vod_id)
            if entry is None:
                return None
            url, expires_at = entry
            if now >= expires_at:
                self._url_cache.pop(vod_id, None)
                return None
            self._url_cache.move_to_end(vod_id)
            return url

    def _store_cached_stream_url(self, vod_id: str, url: str) -> None:
        expires_at = self._clock() + self._config.stream_url_ttl_sec
        with self._url_cache_lock:
            self._url_cache[vod_id] = (url, expires_at)
            self._url_cache.move_to_end(vod_id)
            while len(self._url_cache) > self._config.stream_url_cache_max_entries:
                self._url_cache.popitem(last=False)

    def _invalidate_cached_stream_url(self, vod_id: str) -> None:
        with self._url_cache_lock:
            self._url_cache.pop(vod_id, None)

    def _resolve_stream_url(
        self,
        vod_id: str,
        *,
        force_refresh: bool = False,
    ) -> tuple[str, bool, float]:
        if not force_refresh:
            cached = self._get_cached_stream_url(vod_id)
            if cached is not None:
                return cached, True, 0.0

        vod_url = build_twitch_vod_url(vod_id)
        argv = [
            self._config.ytdlp_bin,
            "--ignore-config",
            "--no-playlist",
            "--quiet",
            "--no-warnings",
            "--no-progress",
            "-f",
            AUDIO_FORMAT_SELECTOR,
            "--get-url",
            "--",
            vod_url,
        ]
        started = time.perf_counter()
        try:
            outcome = self._runner(argv, self._config.ytdlp_timeout_sec)
        except (FileNotFoundError, PermissionError) as exc:
            raise ExtractorUnavailableError() from exc
        except subprocess.TimeoutExpired as exc:
            raise AudioExtractionTimeoutError("Audio stream resolution timed out") from exc
        elapsed_ms = (time.perf_counter() - started) * 1000.0

        if outcome.returncode != 0:
            raise _classify_ytdlp_error(outcome.stderr)

        stream_url = validate_resolved_stream_url(outcome.stdout)
        self._store_cached_stream_url(vod_id, stream_url)
        return stream_url, False, elapsed_ms

    def _run_ffmpeg_extract(
        self,
        stream_url: str,
        window_start_sec: float,
        duration_sec: float,
        output_wav_path: Path,
    ) -> float:
        max_output_bytes = (
            int(duration_sec * self._config.sample_rate_hz * self._config.channels * 2 * 1.25)
            + 65536
        )
        argv = [
            self._config.ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-protocol_whitelist",
            FFMPEG_PROTOCOL_WHITELIST,
            "-ss",
            f"{window_start_sec:.3f}",
            "-t",
            f"{duration_sec:.3f}",
            "-i",
            stream_url,
            "-vn",
            "-sn",
            "-dn",
            "-ac",
            str(self._config.channels),
            "-ar",
            str(self._config.sample_rate_hz),
            "-c:a",
            "pcm_s16le",
            "-fs",
            str(max_output_bytes),
            "-f",
            "wav",
            str(output_wav_path),
        ]
        started = time.perf_counter()
        try:
            outcome = self._runner(argv, self._config.ffmpeg_timeout_sec)
        except (FileNotFoundError, PermissionError) as exc:
            raise ExtractorUnavailableError() from exc
        except subprocess.TimeoutExpired as exc:
            raise AudioExtractionTimeoutError("Audio window extraction timed out") from exc
        elapsed_ms = (time.perf_counter() - started) * 1000.0

        if outcome.returncode != 0:
            raise AudioExtractionFailedError("Failed to extract bounded Audio_Only window")
        return elapsed_ms

    def _prepare_temp_root(self) -> str | None:
        if self._config.temp_root is None:
            return None
        resolved = self._config.temp_root.resolve()
        resolved.mkdir(parents=True, exist_ok=True, mode=0o700)
        return str(resolved)

    @contextmanager
    def extract_window(
        self,
        vod_id: str,
        window_start_sec: float,
        window_end_sec: float,
        *,
        overlap_sec: float = 0.0,
    ) -> Iterator[ExtractedAudioWindow]:
        """Extract one bounded Audio_Only WAV window and unconditionally delete temp files."""
        build_twitch_vod_url(vod_id)
        extract_start_sec, extract_end_sec, extract_duration_sec = _validate_window_bounds(
            window_start_sec,
            window_end_sec,
            overlap_sec=overlap_sec,
        )
        temp_root_str = self._prepare_temp_root()
        window_dir = Path(tempfile.mkdtemp(prefix="vst-audio-", dir=temp_root_str)).resolve()
        output_wav_path = window_dir / "window.wav"

        try:
            stream_url, stream_url_cached, resolve_url_ms = self._resolve_stream_url(vod_id)
            try:
                extract_audio_ms = self._run_ffmpeg_extract(
                    stream_url=stream_url,
                    window_start_sec=extract_start_sec,
                    duration_sec=extract_duration_sec,
                    output_wav_path=output_wav_path,
                )
            except AudioExtractionFailedError:
                if not stream_url_cached:
                    raise
                self._invalidate_cached_stream_url(vod_id)
                if output_wav_path.exists():
                    output_wav_path.unlink(missing_ok=True)
                stream_url, stream_url_cached, refresh_ms = self._resolve_stream_url(
                    vod_id,
                    force_refresh=True,
                )
                resolve_url_ms += refresh_ms
                extract_audio_ms = self._run_ffmpeg_extract(
                    stream_url=stream_url,
                    window_start_sec=extract_start_sec,
                    duration_sec=extract_duration_sec,
                    output_wav_path=output_wav_path,
                )

            audio_duration_sec, size_bytes = _inspect_wav_file(
                output_wav_path,
                expected_sample_rate_hz=self._config.sample_rate_hz,
                expected_channels=self._config.channels,
            )

            yield ExtractedAudioWindow(
                audio_path=output_wav_path,
                vod_id=vod_id,
                window_start_sec=float(window_start_sec),
                window_end_sec=float(window_end_sec),
                audio_duration_sec=audio_duration_sec,
                size_bytes=size_bytes,
                sample_rate_hz=self._config.sample_rate_hz,
                channels=self._config.channels,
                resolve_url_ms=round(resolve_url_ms, 2),
                extract_audio_ms=round(extract_audio_ms, 2),
                stream_url_cached=stream_url_cached,
                extract_start_sec=extract_start_sec,
                extract_end_sec=extract_end_sec,
            )
        finally:
            shutil.rmtree(window_dir, ignore_errors=True)
