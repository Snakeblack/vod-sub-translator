"""Optional pre-transcription audio separation: stage chaining, fallback, and wiring."""

from __future__ import annotations

import logging
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from vod_sub_service.audio.extractor import ExtractedAudioWindow
from vod_sub_service.pipeline.config import PipelineConfig
from vod_sub_service.pipeline.separation import (
    AudioSeparator,
    DemucsVocalStage,
    MossFormer2SpeakerStage,
    build_audio_separator,
)
from vod_sub_service.pipeline.transcriber import FasterWhisperTranscriber

SR = 16000


class _ScaleStage:
    """Fake vocal stage: one output track scaled, so the chain is observable."""

    name = "vocals"

    def __init__(self, factor: float) -> None:
        self.factor = factor
        self.calls = 0

    def separate(self, samples: np.ndarray, sample_rate_hz: int) -> list[np.ndarray]:
        assert sample_rate_hz == SR
        self.calls += 1
        return [samples * self.factor]


class _SplitStage:
    """Fake speaker stage: two tracks (first and second half energy)."""

    name = "speakers"

    def separate(self, samples: np.ndarray, sample_rate_hz: int) -> list[np.ndarray]:
        half = samples.shape[0] // 2
        a = samples.copy()
        a[half:] = 0.0
        b = samples.copy()
        b[:half] = 0.0
        return [a, b]


class _FailingStage:
    name = "speakers"

    def __init__(self) -> None:
        self.calls = 0

    def separate(self, samples: np.ndarray, sample_rate_hz: int) -> list[np.ndarray]:
        self.calls += 1
        raise RuntimeError("CUDA out of memory")


def test_separator_chains_vocals_then_speakers() -> None:
    vocals = _ScaleStage(0.5)
    separator = AudioSeparator([lambda: vocals, _SplitStage])
    samples = np.ones(10, dtype=np.float32)

    tracks = separator.separate(samples, SR)

    assert separator.enabled is True
    assert len(tracks) == 2
    np.testing.assert_allclose(tracks[0], [0.5] * 5 + [0.0] * 5)
    np.testing.assert_allclose(tracks[1], [0.0] * 5 + [0.5] * 5)
    assert vocals.calls == 1


def test_separator_falls_back_to_input_with_one_warning_per_stage(
    caplog: pytest.LogCaptureFixture,
) -> None:
    failing = _FailingStage()
    separator = AudioSeparator([lambda: failing])
    samples = np.arange(8, dtype=np.float32)

    with caplog.at_level(logging.WARNING, logger="vod_sub_service.pipeline.separation"):
        first = separator.separate(samples, SR)
        second = separator.separate(samples, SR)

    assert len(first) == 1 and np.array_equal(first[0], samples)
    assert len(second) == 1 and np.array_equal(second[0], samples)
    assert failing.calls == 2
    warnings = [r for r in caplog.records if "audio_separation_failed_fallback" in r.getMessage()]
    assert len(warnings) == 1


def test_separator_disables_stage_whose_factory_fails(caplog: pytest.LogCaptureFixture) -> None:
    attempts = 0

    def broken_factory() -> Any:
        nonlocal attempts
        attempts += 1
        raise ImportError("demucs not installed")

    separator = AudioSeparator([broken_factory, _SplitStage])
    samples = np.ones(4, dtype=np.float32)
    with caplog.at_level(logging.WARNING, logger="vod_sub_service.pipeline.separation"):
        tracks = separator.separate(samples, SR)
        separator.separate(samples, SR)

    assert attempts == 1
    assert len(tracks) == 2  # remaining stage still runs
    assert sum("audio_separation_unavailable" in r.getMessage() for r in caplog.records) == 1


def test_build_audio_separator_maps_modes_to_stages(tmp_path: Path) -> None:
    assert build_audio_separator("off", device="cpu", checkpoint_root=tmp_path).enabled is False

    def stage_types(mode: str) -> list[type]:
        separator = build_audio_separator(mode, device="cpu", checkpoint_root=tmp_path)
        return [type(factory()) for factory in separator._stage_factories]

    assert stage_types("vocals") == [DemucsVocalStage]
    assert stage_types("speakers") == [MossFormer2SpeakerStage]
    assert stage_types("vocals+speakers") == [DemucsVocalStage, MossFormer2SpeakerStage]
    with pytest.raises(ValueError):
        build_audio_separator("music", device="cpu", checkpoint_root=tmp_path)


def test_separation_config_env_and_pipeline_id(monkeypatch: pytest.MonkeyPatch) -> None:
    default_cfg = PipelineConfig()
    assert default_cfg.separation_mode == "off"

    monkeypatch.setenv("VST_SEPARATION", "Vocals+Speakers")
    cfg = PipelineConfig.from_env()
    assert cfg.separation_mode == "vocals+speakers"

    ids = {
        mode: PipelineConfig(separation_mode=mode).build_pipeline_id()
        for mode in ("off", "vocals", "speakers", "vocals+speakers")
    }
    assert len(set(ids.values())) == 4

    monkeypatch.setenv("VST_SEPARATION", "karaoke")
    with pytest.raises(ValueError):
        PipelineConfig.from_env()
    with pytest.raises(ValueError):
        PipelineConfig(separation_mode="karaoke")


def test_default_off_pipeline_id_is_unchanged_by_separation_support() -> None:
    # Fingerprint of the defaults released with the hybrid language filter (611fe56):
    # "off" must not invalidate windows already cached by that release.
    assert PipelineConfig(separation_mode="off").build_pipeline_id() == "ml-v1-373dac871d64"


@dataclass
class _Seg:
    start: float
    end: float
    text: str
    no_speech_prob: float = 0.05
    avg_logprob: float = -0.2


@dataclass
class _Info:
    language: str
    language_probability: float


def _wav(path: Path, seconds: float) -> Path:
    with wave.open(str(path), "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(SR)
        wav_file.writeframes(b"\x01\x00" * int(seconds * SR))
    return path


def test_transcriber_transcribes_each_separated_track_and_merges_by_time(tmp_path: Path) -> None:
    wav_path = _wav(tmp_path / "w.wav", 10.0)
    seen_tracks: list[float] = []

    class FakeModel:
        def transcribe(self, audio: np.ndarray, **kwargs: Any) -> tuple[list[_Seg], _Info]:
            seen_tracks.append(float(audio.max()))
            if audio.max() > 0.5:  # speaker track A (streamer, es) speaks later
                return [_Seg(4.0, 6.0, "vale chavales mirad")], _Info("es", 0.95)
            return [_Seg(1.0, 3.0, "And the winner is")], _Info("en", 0.9)

        def detect_language(self, audio: Any = None, **kwargs: Any) -> tuple[str, float, Any]:
            return ("es", 0.95, None) if audio.max() > 0.5 else ("en", 0.9, None)

    class TwoTrackSeparator(AudioSeparator):
        def __init__(self) -> None:
            super().__init__([lambda: _ScaleStage(1.0)])

        def separate(self, samples: np.ndarray, sample_rate_hz: int) -> list[np.ndarray]:
            return [np.full_like(samples, 0.9), np.full_like(samples, 0.1)]

    transcriber = FasterWhisperTranscriber(
        config=PipelineConfig(vad_filter=False, model_cache_dir=tmp_path / "models"),
        model_factory=lambda *_args: FakeModel(),
        cuda_probe=lambda: False,
        runtime_available_probe=lambda: True,
        separator=TwoTrackSeparator(),
    )
    audio = ExtractedAudioWindow(
        audio_path=wav_path,
        vod_id="2345678901",
        window_start_sec=30.0,
        window_end_sec=40.0,
        audio_duration_sec=10.0,
        size_bytes=wav_path.stat().st_size,
        sample_rate_hz=SR,
        channels=1,
        resolve_url_ms=1.0,
        extract_audio_ms=1.0,
        stream_url_cached=True,
        extract_start_sec=30.0,
        extract_end_sec=40.0,
    )

    segments = transcriber.transcribe_window(audio, source_lang="en", source_only=True)

    assert seen_tracks == pytest.approx([0.9, 0.1])
    assert [(s.start_sec, s.text, s.detected_lang) for s in segments] == [
        (31.0, "And the winner is", "en"),
        (34.0, "vale chavales mirad", "es"),
    ]


def test_transcriber_builds_no_separation_stage_when_off(tmp_path: Path) -> None:
    transcriber = FasterWhisperTranscriber(
        config=PipelineConfig(model_cache_dir=tmp_path / "models"),
        cuda_probe=lambda: False,
        runtime_available_probe=lambda: True,
    )
    assert transcriber._get_separator().enabled is False
