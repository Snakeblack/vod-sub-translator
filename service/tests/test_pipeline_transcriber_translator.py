"""Offline unit tests for FasterWhisperTranscriber and OpusMTTranslator adapters."""

from __future__ import annotations

import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from vod_sub_service.audio.extractor import ExtractedAudioWindow
from vod_sub_service.pipeline.config import PipelineConfig
from vod_sub_service.pipeline.transcriber import (
    FasterWhisperTranscriber,
    resolve_compute_device,
    resolve_whisper_compute_type,
)
from vod_sub_service.pipeline.translator import (
    OpusMTTranslator,
    is_ctranslate2_model_dir,
)
from vod_sub_service.pipeline.types import (
    PipelineExecutionError,
    PipelineUnavailableError,
    UnsupportedLanguagePairError,
)


def _write_wav(path: Path, *, duration_sec: float = 10.0, sample_rate_hz: int = 16000) -> Path:
    frame_count = int(duration_sec * sample_rate_hz)
    with wave.open(str(path), "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate_hz)
        wav_file.writeframes(b"\x01\x00" * frame_count)
    return path


def _extracted_window(
    wav_path: Path,
    *,
    window_start_sec: float = 30.0,
    window_end_sec: float = 60.0,
    extract_start_sec: float = 28.0,
    extract_end_sec: float = 62.0,
) -> ExtractedAudioWindow:
    return ExtractedAudioWindow(
        audio_path=wav_path,
        vod_id="2345678901",
        window_start_sec=window_start_sec,
        window_end_sec=window_end_sec,
        audio_duration_sec=extract_end_sec - extract_start_sec,
        size_bytes=wav_path.stat().st_size,
        sample_rate_hz=16000,
        channels=1,
        resolve_url_ms=10.0,
        extract_audio_ms=20.0,
        stream_url_cached=False,
        extract_start_sec=extract_start_sec,
        extract_end_sec=extract_end_sec,
    )


@dataclass
class _FakeWhisperSeg:
    start: float
    end: float
    text: str
    no_speech_prob: float = 0.05
    avg_logprob: float = -0.2


@dataclass
class _FakeInfo:
    language: str
    language_probability: float


def test_device_and_compute_type_resolution() -> None:
    assert resolve_compute_device("auto", cuda_probe=lambda: True) == ("cuda", True)
    assert resolve_compute_device("auto", cuda_probe=lambda: False) == ("cpu", True)
    assert resolve_compute_device("cuda", cuda_probe=lambda: True) == ("cuda", True)
    assert resolve_compute_device("cuda", cuda_probe=lambda: False) == ("cuda", False)
    assert resolve_compute_device("cpu", cuda_probe=lambda: True) == ("cpu", True)

    assert resolve_whisper_compute_type("auto", "cuda") == "float16"
    assert resolve_whisper_compute_type("auto", "cpu") == "int8"
    assert resolve_whisper_compute_type("int8_float16", "cuda") == "int8_float16"


def test_faster_whisper_transcriber_runs_multilingual_vad_and_per_segment_lang_detect(
    tmp_path: Path,
) -> None:
    wav_path = _write_wav(tmp_path / "window.wav", duration_sec=16.0)
    transcribe_kwargs_log: list[dict[str, Any]] = []
    detect_lang_calls: list[int] = []
    factory_calls: list[tuple[str, str, str, str]] = []

    class FakeWhisperModel:
        def __init__(self) -> None:
            self._call_index = 0

        def transcribe(
            self,
            audio: np.ndarray,
            **kwargs: Any,
        ) -> tuple[list[_FakeWhisperSeg], _FakeInfo]:
            transcribe_kwargs_log.append(kwargs)
            self._call_index += 1
            if self._call_index == 1:
                # Chunk 1: single Spanish streamer utterance.
                return [_FakeWhisperSeg(0.1, 3.0, "Hola chat, mirad esto")], _FakeInfo("es", 0.97)
            # Chunk 2: continuous multi-segment speech switching English -> Spanish mid-chunk.
            return [
                _FakeWhisperSeg(0.0, 2.5, "Welcome back everyone"),
                _FakeWhisperSeg(2.6, 5.2, "Que locura de jugada"),
            ], _FakeInfo("es", 0.80)

        def detect_language(
            self,
            audio: np.ndarray | None = None,
            **kwargs: Any,
        ) -> tuple[str, float, list[tuple[str, float]]]:
            assert audio is not None
            detect_lang_calls.append(int(audio.shape[0]))
            if len(detect_lang_calls) == 1:
                # Single-segment chunk is re-checked too: its own detection wins.
                return "es", 0.97, [("es", 0.97)]
            if len(detect_lang_calls) == 2:
                return "en", 0.94, [("en", 0.94)]
            return "es", 0.96, [("es", 0.96)]

    def fake_factory(
        model_name: str,
        device: str,
        compute_type: str,
        download_root: str,
    ) -> FakeWhisperModel:
        factory_calls.append((model_name, device, compute_type, download_root))
        return FakeWhisperModel()

    vad_opts_seen: list[Any] = []

    def fake_vad(_audio: np.ndarray, opts: Any, sr: int) -> list[dict[str, int]]:
        vad_opts_seen.append(opts)
        return [
            {"start": int(1.0 * sr), "end": int(5.0 * sr)},
            {"start": int(6.0 * sr), "end": int(12.0 * sr)},
        ]

    cfg = PipelineConfig(
        device_preference="auto",
        whisper_model="large-v3-turbo",
        model_cache_dir=tmp_path / "models",
    )
    transcriber = FasterWhisperTranscriber(
        config=cfg,
        model_factory=fake_factory,
        vad_detector=fake_vad,
        cuda_probe=lambda: True,
        runtime_available_probe=lambda: True,
    )

    # Lazy loading: factory must not run on init or availability check.
    assert transcriber.device == "cuda"
    assert transcriber.is_available() is True
    assert factory_calls == []

    audio = _extracted_window(
        wav_path,
        window_start_sec=30.0,
        window_end_sec=60.0,
        extract_start_sec=28.0,
        extract_end_sec=44.0,
    )
    segments = transcriber.transcribe_window(audio, source_lang="en", source_only=True)

    assert factory_calls == [("large-v3-turbo", "cuda", "float16", str(tmp_path / "models"))]
    # ADR 0003: never force source_lang or task="translate".
    assert len(transcribe_kwargs_log) == 2
    for kwargs in transcribe_kwargs_log:
        assert kwargs["language"] is None
        assert kwargs["task"] == "transcribe"
        assert kwargs["multilingual"] is True
        assert kwargs["vad_filter"] is False
        assert kwargs["condition_on_previous_text"] is False

    # Every segment (single- and multi-segment chunks) gets its own detect_language.
    assert len(detect_lang_calls) == 3
    # Tuned Silero VAD defaults reach the detector.
    assert vad_opts_seen[0].threshold == pytest.approx(0.35)
    assert vad_opts_seen[0].max_speech_duration_s == pytest.approx(8.0)

    # VOD-absolute timestamps = extract_start_sec (28.0) + chunk_offset + seg_offset.
    observed = [
        (s.start_sec, s.end_sec, s.detected_lang, s.lang_probability, s.text)
        for s in segments
    ]
    assert observed == [
        (29.1, 32.0, "es", 0.97, "Hola chat, mirad esto"),
        (34.0, 36.5, "en", 0.94, "Welcome back everyone"),
        (36.6, 39.2, "es", 0.96, "Que locura de jugada"),
    ]


def test_faster_whisper_transcriber_skips_model_transcribe_on_vad_silence(tmp_path: Path) -> None:
    wav_path = _write_wav(tmp_path / "silent.wav", duration_sec=4.0)
    transcribe_called = False

    class NeverTranscribeModel:
        def transcribe(self, audio: np.ndarray, **kwargs: Any) -> tuple[list[Any], _FakeInfo]:
            nonlocal transcribe_called
            transcribe_called = True
            return [], _FakeInfo("en", 0.0)

        def detect_language(self, audio: Any = None, **kwargs: Any) -> tuple[str, float, list[Any]]:
            return "en", 0.0, []

    transcriber = FasterWhisperTranscriber(
        config=PipelineConfig(model_cache_dir=tmp_path / "models"),
        model_factory=lambda *_args: NeverTranscribeModel(),
        vad_detector=lambda _audio, _opts, _sr: [],
        cuda_probe=lambda: False,
        runtime_available_probe=lambda: True,
    )

    silent_out = transcriber.transcribe_window(
        _extracted_window(wav_path),
        source_lang="en",
        source_only=True,
    )
    assert silent_out == []
    assert transcribe_called is False


def test_faster_whisper_transcriber_falls_back_to_cpu_on_cuda_oom_in_auto_mode(
    tmp_path: Path,
) -> None:
    wav_path = _write_wav(tmp_path / "oom.wav", duration_sec=4.0)
    devices_tried: list[tuple[str, str]] = []

    class OomCudaModel:
        def transcribe(self, audio: np.ndarray, **kwargs: Any) -> tuple[list[Any], _FakeInfo]:
            raise RuntimeError("CUDA out of memory while allocating workspace")

        def detect_language(self, audio: Any = None, **kwargs: Any) -> tuple[str, float, list[Any]]:
            return "en", 0.9, []

    class CpuFallbackModel:
        def transcribe(
            self,
            audio: np.ndarray,
            **kwargs: Any,
        ) -> tuple[list[_FakeWhisperSeg], _FakeInfo]:
            return [_FakeWhisperSeg(0.5, 2.0, "Recovered on CPU")], _FakeInfo("en", 0.95)

        def detect_language(self, audio: Any = None, **kwargs: Any) -> tuple[str, float, list[Any]]:
            return "en", 0.95, []

    def factory(_model: str, device: str, compute_type: str, _root: str) -> Any:
        devices_tried.append((device, compute_type))
        return OomCudaModel() if device == "cuda" else CpuFallbackModel()

    transcriber = FasterWhisperTranscriber(
        config=PipelineConfig(
            device_preference="auto",
            allow_cpu_fallback=True,
            vad_filter=False,
            model_cache_dir=tmp_path / "models",
        ),
        model_factory=factory,
        cuda_probe=lambda: True,
        runtime_available_probe=lambda: True,
    )

    assert transcriber.device == "cuda"
    segments = transcriber.transcribe_window(
        _extracted_window(
            wav_path,
            window_start_sec=0.0,
            window_end_sec=30.0,
            extract_start_sec=0.0,
            extract_end_sec=4.0,
        ),
        source_lang="en",
        source_only=True,
    )

    assert devices_tried == [("cuda", "float16"), ("cpu", "int8")]
    assert transcriber.device == "cpu"
    assert len(segments) == 1
    assert segments[0].text == "Recovered on CPU"


def test_faster_whisper_forced_cuda_reports_unavailable_without_gpu(tmp_path: Path) -> None:
    wav_path = _write_wav(tmp_path / "no-gpu.wav", duration_sec=2.0)
    transcriber = FasterWhisperTranscriber(
        config=PipelineConfig(device_preference="cuda", allow_cpu_fallback=False),
        cuda_probe=lambda: False,
        runtime_available_probe=lambda: True,
    )

    assert transcriber.device == "cuda"
    assert transcriber.is_available() is False
    with pytest.raises(PipelineUnavailableError):
        transcriber.transcribe_window(
            _extracted_window(wav_path),
            source_lang="en",
            source_only=True,
        )


def test_opus_mt_translator_supports_identity_batching_lru_eviction_and_unsupported_pairs(
    tmp_path: Path,
) -> None:
    closed_pairs: list[str] = []
    batch_sizes_seen: list[int] = []
    loaded_specs: list[tuple[str, str, str]] = []

    class FakeBackend:
        def __init__(self, pair_key: str) -> None:
            self._pair = pair_key

        def translate_batch(self, texts: list[str] | tuple[str, ...]) -> list[str]:
            batch_sizes_seen.append(len(texts))
            return [f"[{self._pair}] {text}" for text in texts]

        def close(self) -> None:
            closed_pairs.append(self._pair)

    def loader(pair_key: str, model_spec: str, device: str) -> FakeBackend:
        loaded_specs.append((pair_key, model_spec, device))
        return FakeBackend(pair_key)

    cfg = PipelineConfig(
        device_preference="auto",
        translator_batch_size=2,
        max_loaded_translators=2,
        model_cache_dir=tmp_path / "models",
    )
    translator = OpusMTTranslator(
        config=cfg,
        backend_loader=loader,
        cuda_probe=lambda: True,
        availability_probe=lambda: True,
    )

    # Same-language pair uses identity pass-through without loading any model.
    assert translator.supports_pair("en", "en") is True
    assert translator.translate_batch(["Keep me"], source_lang="en", target_lang="en") == [
        "Keep me"
    ]
    assert loaded_specs == []

    # Unsupported pair raises typed 422 error.
    assert translator.supports_pair("ja", "es") is False
    with pytest.raises(UnsupportedLanguagePairError):
        translator.translate_batch(["こんにちは"], source_lang="ja", target_lang="es")

    # Batched translation splits 5 items into [2, 2, 1] preserving 1:1 order.
    out = translator.translate_batch(
        ["one", "two", "three", "four", "five"],
        source_lang="en",
        target_lang="es",
    )
    assert out == [
        "[en->es] one",
        "[en->es] two",
        "[en->es] three",
        "[en->es] four",
        "[en->es] five",
    ]
    assert batch_sizes_seen == [2, 2, 1]

    # LRU cache bounded to 2: load fr->es, touch en->es, then load de->es -> evicts fr->es.
    translator.translate_batch(["bonjour"], source_lang="fr", target_lang="es")
    translator.translate_batch(["hello again"], source_lang="en", target_lang="es")
    assert translator.loaded_pairs() == ["fr->es", "en->es"]

    translator.translate_batch(["hallo"], source_lang="de", target_lang="es")
    assert closed_pairs == ["fr->es"]
    assert translator.loaded_pairs() == ["en->es", "de->es"]


def test_opus_mt_translator_handles_mismatched_output_and_cuda_oom_fallback(tmp_path: Path) -> None:
    class BadCountBackend:
        def translate_batch(self, texts: list[str] | tuple[str, ...]) -> list[str]:
            return ["only-one"]

        def close(self) -> None:
            pass

    bad_translator = OpusMTTranslator(
        config=PipelineConfig(device_preference="cpu", model_cache_dir=tmp_path / "m1"),
        backend_loader=lambda *_args: BadCountBackend(),
        availability_probe=lambda: True,
    )
    with pytest.raises(PipelineExecutionError):
        bad_translator.translate_batch(["a", "b"], source_lang="en", target_lang="es")

    # CUDA OOM runtime fallback to CPU in auto mode.
    devices_used: list[str] = []

    class OomTranslatorBackend:
        def translate_batch(self, texts: list[str] | tuple[str, ...]) -> list[str]:
            raise RuntimeError("CUDA out of memory")

        def close(self) -> None:
            pass

    class CpuTranslatorBackend:
        def translate_batch(self, texts: list[str] | tuple[str, ...]) -> list[str]:
            return [f"es:{t}" for t in texts]

        def close(self) -> None:
            pass

    def fallback_loader(_pair: str, _spec: str, device: str) -> Any:
        devices_used.append(device)
        return OomTranslatorBackend() if device == "cuda" else CpuTranslatorBackend()

    fallback_translator = OpusMTTranslator(
        config=PipelineConfig(device_preference="auto", allow_cpu_fallback=True),
        backend_loader=fallback_loader,
        cuda_probe=lambda: True,
        availability_probe=lambda: True,
    )
    assert fallback_translator.translate_batch(["hello"], source_lang="en", target_lang="es") == [
        "es:hello"
    ]
    assert devices_used == ["cuda", "cpu"]
    assert fallback_translator.device == "cpu"


def test_is_ctranslate2_model_dir_detection(tmp_path: Path) -> None:
    ct2_dir = tmp_path / "opus-en-es-ct2"
    ct2_dir.mkdir()
    assert is_ctranslate2_model_dir(str(ct2_dir)) is False
    (ct2_dir / "model.bin").write_bytes(b"ct2")
    assert is_ctranslate2_model_dir(str(ct2_dir)) is True
    assert is_ctranslate2_model_dir("Helsinki-NLP/opus-mt-en-es") is False
