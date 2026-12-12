"""Multilingual GPU/CPU speech transcription port and faster-whisper adapter."""

from __future__ import annotations

import ctypes
import importlib.util
import json
import logging
import threading
import wave
from collections.abc import Callable, Iterable, Sequence
from pathlib import Path
from typing import Any, Protocol

import numpy as np

from vod_sub_service.audio.extractor import ExtractedAudioWindow
from vod_sub_service.pipeline.config import PipelineConfig
from vod_sub_service.pipeline.filtering import UNDETERMINED_LANG, normalize_language_code
from vod_sub_service.pipeline.separation import AudioSeparator, build_audio_separator
from vod_sub_service.pipeline.types import (
    ComputeDevice,
    DevicePreference,
    PipelineError,
    PipelineExecutionError,
    PipelineUnavailableError,
    TranscribedSegment,
)

logger = logging.getLogger("vod_sub_service.pipeline.transcriber")

_CUDA_PRELOAD_LOCK = threading.Lock()
_CUDA_PRELOAD_DONE = False
_CUDA_LIB_PACKAGES = ("nvidia.cublas", "nvidia.cudnn", "torch")
_CUDA_LIB_PREFIXES = ("libcublas", "libcudnn")
_CUDA_ERROR_MARKERS = (
    "cuda",
    "cublas",
    "cudnn",
    "out of memory",
    "cuda_error",
    "cannot allocate memory",
    "device-side assert",
)


class SpeechTranscriber(Protocol):
    """Outbound port transcribing an extracted WAV window into multilingual segments."""

    @property
    def device(self) -> ComputeDevice: ...

    def is_available(self) -> bool: ...

    def transcribe_window(
        self,
        audio: ExtractedAudioWindow,
        *,
        source_lang: str,
        source_only: bool,
    ) -> list[TranscribedSegment]: ...


class _WhisperModelLike(Protocol):
    def transcribe(self, audio: Any, **kwargs: Any) -> tuple[Iterable[Any], Any]: ...

    def detect_language(self, audio: Any = None, **kwargs: Any) -> tuple[str, float, Any]: ...


WhisperModelFactory = Callable[[str, ComputeDevice, str, str], _WhisperModelLike]
VadDetector = Callable[[np.ndarray, Any, int], list[dict[str, int]]]


def _emit_warning(event: str, **fields: object) -> None:
    payload: dict[str, object] = {"event": event, **fields}
    logger.warning(json.dumps(payload, separators=(",", ":")))


def preload_cuda_libraries() -> list[str]:
    """Preload pip-packaged NVIDIA cuBLAS/cuDNN shared libs via RTLD_GLOBAL if installed."""
    global _CUDA_PRELOAD_DONE
    loaded: list[str] = []
    with _CUDA_PRELOAD_LOCK:
        if _CUDA_PRELOAD_DONE:
            return loaded
        _CUDA_PRELOAD_DONE = True

        rtld_global = getattr(ctypes, "RTLD_GLOBAL", 0)
        for package_name in _CUDA_LIB_PACKAGES:
            try:
                spec = importlib.util.find_spec(package_name)
            except (ImportError, ModuleNotFoundError, ValueError):
                continue
            if spec is None:
                continue
            search_roots: list[Path] = []
            if spec.submodule_search_locations:
                search_roots.extend(Path(loc) for loc in spec.submodule_search_locations)
            elif spec.origin:
                search_roots.append(Path(spec.origin).parent)

            for root in search_roots:
                lib_dir = root / "lib"
                if not lib_dir.is_dir():
                    continue
                for candidate in sorted(lib_dir.iterdir()):
                    if not candidate.is_file():
                        continue
                    name = candidate.name
                    if not name.startswith(_CUDA_LIB_PREFIXES) or ".so" not in name:
                        continue
                    try:
                        ctypes.CDLL(str(candidate), mode=rtld_global)
                        loaded.append(name)
                    except OSError:
                        continue
    return loaded


def probe_cuda_available() -> bool:
    """Return True only when CTranslate2 sees a CUDA GPU and libcublas.so.12 is loadable."""
    preload_cuda_libraries()
    try:
        import ctranslate2
    except ImportError:
        return False

    try:
        if ctranslate2.get_cuda_device_count() <= 0:
            return False
    except Exception:
        return False

    try:
        ctypes.CDLL("libcublas.so.12")
    except OSError:
        return False

    return True


def resolve_compute_device(
    device_preference: DevicePreference,
    *,
    cuda_probe: Callable[[], bool] = probe_cuda_available,
) -> tuple[ComputeDevice, bool]:
    """Resolve effective compute device and whether device requirements are satisfied."""
    if device_preference == "cpu":
        return "cpu", True
    cuda_ready = bool(cuda_probe())
    if device_preference == "cuda":
        return "cuda", cuda_ready
    return ("cuda", True) if cuda_ready else ("cpu", True)


def resolve_whisper_compute_type(requested: str, device: ComputeDevice) -> str:
    """Resolve 'auto' compute precision to float16 on CUDA and int8 on CPU."""
    if requested == "auto":
        return "float16" if device == "cuda" else "int8"
    return requested


def _is_cuda_runtime_error(exc: Exception) -> bool:
    message = str(exc).lower()
    return any(marker in message for marker in _CUDA_ERROR_MARKERS)


def load_pcm16_mono_wav(audio_path: Path) -> tuple[np.ndarray, int]:
    """Load an extracted 16-bit PCM WAV file into a 1D float32 array in [-1.0, 1.0]."""
    if not audio_path.is_file():
        raise PipelineExecutionError("Extracted audio file was missing during transcription")

    try:
        with wave.open(str(audio_path), "rb") as wav_file:
            channels = wav_file.getnchannels()
            sample_width = wav_file.getsampwidth()
            sample_rate = wav_file.getframerate()
            frame_count = wav_file.getnframes()
            raw_frames = wav_file.readframes(frame_count)
    except (wave.Error, OSError, EOFError) as exc:
        raise PipelineExecutionError("Unable to read extracted WAV audio window") from exc

    if sample_width != 2 or channels not in (1, 2) or sample_rate <= 0:
        raise PipelineExecutionError("Extracted audio window had unsupported PCM layout")

    samples = np.frombuffer(raw_frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels == 2:
        samples = samples.reshape(-1, 2).mean(axis=1)
    return samples, sample_rate


def _default_runtime_available() -> bool:
    return (
        importlib.util.find_spec("faster_whisper") is not None
        and importlib.util.find_spec("ctranslate2") is not None
    )


def _default_whisper_model_factory(
    model_name: str,
    device: ComputeDevice,
    compute_type: str,
    download_root: str,
) -> _WhisperModelLike:
    from faster_whisper import WhisperModel

    return WhisperModel(
        model_name,
        device=device,
        compute_type=compute_type,
        download_root=download_root,
    )


def _default_vad_detector(
    audio: np.ndarray,
    vad_options: Any,
    sampling_rate: int,
) -> list[dict[str, int]]:
    from faster_whisper.vad import get_speech_timestamps

    return list(get_speech_timestamps(audio, vad_options=vad_options, sampling_rate=sampling_rate))


class FasterWhisperTranscriber:
    """Lazy-loaded multilingual faster-whisper transcriber with VAD and per-segment lang ID."""

    def __init__(
        self,
        config: PipelineConfig | None = None,
        *,
        model_factory: WhisperModelFactory | None = None,
        vad_detector: VadDetector | None = None,
        cuda_probe: Callable[[], bool] | None = None,
        runtime_available_probe: Callable[[], bool] | None = None,
        separator: AudioSeparator | None = None,
    ) -> None:
        self._config = config or PipelineConfig()
        self._model_factory = model_factory or _default_whisper_model_factory
        self._vad_detector = vad_detector or _default_vad_detector
        self._cuda_probe = cuda_probe or probe_cuda_available
        self._runtime_available_probe = runtime_available_probe or _default_runtime_available

        self._lock = threading.Lock()
        self._model: _WhisperModelLike | None = None
        self._forced_cpu_fallback = False
        self._separator = separator

    @property
    def config(self) -> PipelineConfig:
        return self._config

    @property
    def device(self) -> ComputeDevice:
        """Report live effective compute device (reflecting any CUDA->CPU fallback)."""
        if self._forced_cpu_fallback:
            return "cpu"
        resolved, _ready = resolve_compute_device(
            self._config.device_preference,
            cuda_probe=self._cuda_probe,
        )
        return resolved

    def is_available(self) -> bool:
        """Return True when faster-whisper runtime and configured device constraints are ready."""
        if not self._runtime_available_probe():
            return False
        if self._forced_cpu_fallback:
            return True
        _resolved, ready = resolve_compute_device(
            self._config.device_preference,
            cuda_probe=self._cuda_probe,
        )
        return ready

    def _can_fallback_to_cpu(self, active_device: ComputeDevice) -> bool:
        return (
            active_device == "cuda"
            and self._config.device_preference == "auto"
            and self._config.allow_cpu_fallback
            and not self._forced_cpu_fallback
        )

    def _ensure_model_locked(self) -> tuple[_WhisperModelLike, ComputeDevice]:
        active_device = self.device
        if not self._runtime_available_probe():
            raise PipelineUnavailableError("faster-whisper runtime is not installed")

        if self._config.device_preference == "cuda" and not self._cuda_probe():
            raise PipelineUnavailableError(
                "CUDA device was explicitly requested but no usable NVIDIA CUDA runtime was found"
            )

        if self._model is not None:
            return self._model, active_device

        cache_dir = self._config.model_cache_dir
        try:
            cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        except OSError as exc:
            raise PipelineUnavailableError("Unable to prepare local model cache directory") from exc

        compute_type = resolve_whisper_compute_type(
            self._config.whisper_compute_type,
            active_device,
        )
        try:
            self._model = self._model_factory(
                self._config.whisper_model,
                active_device,
                compute_type,
                str(cache_dir),
            )
            return self._model, active_device
        except Exception as exc:
            if self._can_fallback_to_cpu(active_device) and _is_cuda_runtime_error(exc):
                _emit_warning("whisper_cuda_fallback_to_cpu", stage="model_load")
                self._forced_cpu_fallback = True
                self._model = None
                cpu_compute = resolve_whisper_compute_type(
                    self._config.whisper_compute_type,
                    "cpu",
                )
                try:
                    self._model = self._model_factory(
                        self._config.whisper_model,
                        "cpu",
                        cpu_compute,
                        str(cache_dir),
                    )
                    return self._model, "cpu"
                except Exception as cpu_exc:
                    raise PipelineUnavailableError(
                        "Failed to load faster-whisper model on CUDA or CPU fallback"
                    ) from cpu_exc
            raise PipelineUnavailableError("Failed to initialize faster-whisper model") from exc

    def _detect_speech_chunks(
        self,
        samples: np.ndarray,
        sample_rate_hz: int,
    ) -> list[tuple[int, int]]:
        total_samples = int(samples.shape[0])
        if total_samples == 0:
            return []
        if not self._config.vad_filter:
            return [(0, total_samples)]

        vad_options: Any
        try:
            from faster_whisper.vad import VadOptions

            vad_options = VadOptions(
                min_silence_duration_ms=self._config.vad_min_silence_ms,
                max_speech_duration_s=self._config.vad_max_speech_sec,
                speech_pad_ms=self._config.vad_speech_pad_ms,
                threshold=self._config.vad_threshold,
            )
        except ImportError:
            vad_options = {
                "min_silence_duration_ms": self._config.vad_min_silence_ms,
                "max_speech_duration_s": self._config.vad_max_speech_sec,
                "speech_pad_ms": self._config.vad_speech_pad_ms,
                "threshold": self._config.vad_threshold,
            }

        raw_chunks = self._vad_detector(samples, vad_options, sample_rate_hz)
        chunks: list[tuple[int, int]] = []
        for item in raw_chunks:
            start_idx = max(0, int(item["start"]))
            end_idx = min(total_samples, int(item["end"]))
            if end_idx > start_idx:
                chunks.append((start_idx, end_idx))
        return chunks

    def _transcribe_chunks(
        self,
        model: _WhisperModelLike,
        samples: np.ndarray,
        sample_rate_hz: int,
        extract_start_sec: float,
        speech_chunks: Sequence[tuple[int, int]],
    ) -> list[TranscribedSegment]:
        results: list[TranscribedSegment] = []
        detect_lang_fn = getattr(model, "detect_language", None)

        for chunk_start_idx, chunk_end_idx in speech_chunks:
            chunk_audio = samples[chunk_start_idx:chunk_end_idx]
            if chunk_audio.size == 0:
                continue
            chunk_offset_sec = chunk_start_idx / float(sample_rate_hz)

            # ADR 0003: never force source_lang or task="translate"; always multilingual transcribe.
            segments_iter, info = model.transcribe(
                chunk_audio,
                language=None,
                task="transcribe",
                multilingual=True,
                vad_filter=False,
                condition_on_previous_text=False,
                beam_size=self._config.whisper_beam_size,
            )
            chunk_segments = list(segments_iter)
            chunk_lang = normalize_language_code(getattr(info, "language", None))
            chunk_prob = float(getattr(info, "language_probability", 0.0) or 0.0)

            recheck_per_segment = callable(detect_lang_fn)
            for seg in chunk_segments:
                seg_start = max(0.0, float(getattr(seg, "start", 0.0)))
                seg_end = max(seg_start, float(getattr(seg, "end", seg_start)))
                seg_duration = seg_end - seg_start
                seg_lang = chunk_lang
                seg_prob = chunk_prob

                if recheck_per_segment and seg_duration >= self._config.segment_lang_detect_min_sec:
                    slice_start = max(0, int(round(seg_start * sample_rate_hz)))
                    slice_end = min(int(chunk_audio.shape[0]), int(round(seg_end * sample_rate_hz)))
                    if slice_end > slice_start:
                        detected_code, detected_prob, _all_probs = detect_lang_fn(
                            audio=chunk_audio[slice_start:slice_end]
                        )
                        normalized_seg_lang = normalize_language_code(detected_code)
                        if normalized_seg_lang is not None:
                            seg_lang = normalized_seg_lang
                            seg_prob = float(detected_prob)

                abs_start = round(extract_start_sec + chunk_offset_sec + seg_start, 3)
                abs_end = round(extract_start_sec + chunk_offset_sec + seg_end, 3)
                results.append(
                    TranscribedSegment(
                        start_sec=abs_start,
                        end_sec=abs_end,
                        text=str(getattr(seg, "text", "")),
                        detected_lang=seg_lang or UNDETERMINED_LANG,
                        lang_probability=seg_prob,
                        no_speech_prob=float(getattr(seg, "no_speech_prob", 0.0) or 0.0),
                        avg_logprob=float(getattr(seg, "avg_logprob", 0.0) or 0.0),
                    )
                )

        return results

    def _get_separator(self) -> AudioSeparator:
        if self._separator is None:
            self._separator = build_audio_separator(
                self._config.separation_mode,
                device=self.device,
                checkpoint_root=self._config.model_cache_dir,
            )
        return self._separator

    def _transcribe_tracks(
        self,
        model: _WhisperModelLike,
        tracks: Sequence[np.ndarray],
        sample_rate_hz: int,
        extract_start_sec: float,
    ) -> list[TranscribedSegment]:
        results: list[TranscribedSegment] = []
        for track in tracks:
            speech_chunks = self._detect_speech_chunks(track, sample_rate_hz)
            if not speech_chunks:
                continue
            results.extend(
                self._transcribe_chunks(
                    model=model,
                    samples=track,
                    sample_rate_hz=sample_rate_hz,
                    extract_start_sec=extract_start_sec,
                    speech_chunks=speech_chunks,
                )
            )
        if len(tracks) > 1:
            # Speaker tracks interleave in time; cross-track duplicates are dropped by cue dedup.
            results.sort(key=lambda seg: (seg.start_sec, seg.end_sec))
        return results

    def transcribe_window(
        self,
        audio: ExtractedAudioWindow,
        *,
        source_lang: str,
        source_only: bool,
    ) -> list[TranscribedSegment]:
        """Transcribe one ephemeral Audio_Only WAV window in multilingual mode."""
        _ = (source_lang, source_only)
        samples, sample_rate_hz = load_pcm16_mono_wav(audio.audio_path)
        if samples.size == 0:
            return []

        separator = self._get_separator()
        tracks = separator.separate(samples, sample_rate_hz) if separator.enabled else [samples]

        extract_start_sec = (
            audio.extract_start_sec
            if audio.extract_start_sec is not None
            else audio.window_start_sec
        )

        with self._lock:
            model, active_device = self._ensure_model_locked()
            try:
                return self._transcribe_tracks(model, tracks, sample_rate_hz, extract_start_sec)
            except PipelineError:
                raise
            except Exception as exc:
                if self._can_fallback_to_cpu(active_device) and _is_cuda_runtime_error(exc):
                    _emit_warning("whisper_cuda_fallback_to_cpu", stage="transcribe")
                    self._forced_cpu_fallback = True
                    self._model = None
                    cpu_model, _cpu_device = self._ensure_model_locked()
                    try:
                        return self._transcribe_tracks(
                            cpu_model, tracks, sample_rate_hz, extract_start_sec
                        )
                    except PipelineError:
                        raise
                    except Exception as cpu_exc:
                        raise PipelineExecutionError(
                            "Multilingual transcription failed on CPU fallback"
                        ) from cpu_exc
                raise PipelineExecutionError("Multilingual transcription failed") from exc
