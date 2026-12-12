"""End-to-end offline tests for MultilingualPipelineProcessor orchestration."""

from __future__ import annotations

import wave
from collections.abc import Sequence
from pathlib import Path

import pytest

from vod_sub_service.api.schemas import WindowRequest
from vod_sub_service.audio.extractor import ExtractedAudioWindow
from vod_sub_service.pipeline.config import PipelineConfig
from vod_sub_service.pipeline.processor import MultilingualPipelineProcessor
from vod_sub_service.pipeline.types import (
    ComputeDevice,
    TranscribedSegment,
    UnsupportedLanguagePairError,
)


def _make_wav(path: Path, *, duration_sec: float = 34.0) -> Path:
    with wave.open(str(path), "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(16000)
        wav_file.writeframes(b"\x00\x00" * int(duration_sec * 16000))
    return path


def _make_audio(
    wav_path: Path,
    *,
    window_start_sec: float,
    window_end_sec: float,
    overlap_sec: float = 2.0,
) -> ExtractedAudioWindow:
    extract_start = max(0.0, window_start_sec - overlap_sec)
    extract_end = window_end_sec + overlap_sec
    return ExtractedAudioWindow(
        audio_path=wav_path,
        vod_id="2345678901",
        window_start_sec=window_start_sec,
        window_end_sec=window_end_sec,
        audio_duration_sec=extract_end - extract_start,
        size_bytes=wav_path.stat().st_size,
        sample_rate_hz=16000,
        channels=1,
        resolve_url_ms=5.0,
        extract_audio_ms=10.0,
        stream_url_cached=True,
        extract_start_sec=extract_start,
        extract_end_sec=extract_end,
    )


class FakeTranscriber:
    def __init__(
        self,
        segments: list[TranscribedSegment],
        *,
        device: ComputeDevice = "cuda",
        available: bool = True,
    ) -> None:
        self._segments = segments
        self._device: ComputeDevice = device
        self._available = available
        self.calls: list[tuple[str, bool]] = []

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
        _ = audio
        self.calls.append((source_lang, source_only))
        return list(self._segments)


class FakeTranslator:
    def __init__(
        self,
        translations: dict[tuple[str, str, str], str],
        *,
        supported_pairs: set[tuple[str, str]] | None = None,
        available: bool = True,
    ) -> None:
        self._translations = translations
        self._supported_pairs = supported_pairs or {("en", "es"), ("fr", "es")}
        self._available = available
        self.calls: list[tuple[str, str, list[str]]] = []

    def supports_pair(self, source_lang: str, target_lang: str) -> bool:
        return source_lang == target_lang or (source_lang, target_lang) in self._supported_pairs

    def is_available(self) -> bool:
        return self._available

    def translate_batch(
        self,
        texts: Sequence[str],
        *,
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        batch = list(texts)
        self.calls.append((source_lang, target_lang, batch))
        return [
            self._translations.get((source_lang, target_lang, t), f"{target_lang}:{t}")
            for t in batch
        ]


def test_processor_filters_mixed_watch_party_translates_preserving_timestamps_and_dedups(
    tmp_path: Path,
) -> None:
    wav_path = _make_wav(tmp_path / "window.wav")
    # Simulated 30..60 window extracted with 2s overlap (28..62):
    # - 28.0..29.6 belongs to previous window [0, 30) (midpoint 28.8) -> excluded from this window
    # - 29.2..31.4 crosses boundary with midpoint 30.3 -> owned by [30, 60], clamped to 30.0..31.4
    # - 33.0..36.0 is Spanish streamer commentary -> filtered out
    # - 37.0..40.0 is English video speech -> translated to Spanish
    # - 38.0..40.2 is near-duplicate repeat of the same English line -> deduplicated
    # - 42.0..44.0 is silence hallucination (no_speech_prob=0.9) -> filtered out
    # - 59.5..61.8 crosses right boundary with midpoint 60.65 -> owned by [60, 90), excluded here
    segments = [
        TranscribedSegment(28.0, 29.6, "Previous window ending", "en", 0.95, 0.05),
        TranscribedSegment(29.2, 31.4, "Watch this play", "en", 0.96, 0.04),
        TranscribedSegment(33.0, 36.0, "Ojo que viene el boss ahora", "es", 0.99, 0.03),
        TranscribedSegment(37.0, 40.0, "He just won the round!", "en", 0.92, 0.05),
        TranscribedSegment(38.0, 40.2, "He just won the round", "en", 0.91, 0.06),
        TranscribedSegment(42.0, 44.0, "Music playing", "en", 0.85, 0.90),
        TranscribedSegment(59.5, 61.8, "Next window sentence", "en", 0.95, 0.05),
    ]
    transcriber = FakeTranscriber(segments, device="cuda")
    translator = FakeTranslator(
        {
            ("en", "es", "Watch this play"): "Mira esta jugada",
            ("en", "es", "He just won the round!"): "¡Acaba de ganar la ronda!",
            ("en", "es", "He just won the round"): "Acaba de ganar la ronda",
        }
    )
    processor = MultilingualPipelineProcessor(
        config=PipelineConfig(window_overlap_sec=2.0),
        transcriber=transcriber,
        translator=translator,
    )

    request = WindowRequest(
        vod_id="2345678901",
        window_start_sec=30.0,
        window_end_sec=60.0,
        source_lang="en",
        target_lang="es",
        source_only=True,
    )
    result = processor.process_window_with_metrics(
        _make_audio(wav_path, window_start_sec=30.0, window_end_sec=60.0),
        request,
    )

    assert [(c.start_sec, c.end_sec, c.text, c.detected_lang) for c in result.cues] == [
        (30.0, 31.4, "Mira esta jugada", "en"),
        (37.0, 40.0, "¡Acaba de ganar la ronda!", "en"),
    ]
    assert result.metrics.device == "cuda"
    assert result.metrics.segments_total == 5
    assert result.metrics.segments_retained == 3
    assert result.metrics.segments_filtered == 2
    assert result.metrics.cues_deduplicated == 1
    assert translator.calls == [
        ("en", "es", ["Watch this play", "He just won the round!", "He just won the round"])
    ]


def test_processor_source_only_false_handles_target_passthrough_mapped_and_unmapped_langs(
    tmp_path: Path,
) -> None:
    wav_path = _make_wav(tmp_path / "all-langs.wav")
    segments = [
        TranscribedSegment(1.0, 3.0, "Hello everyone", "en", 0.95),
        TranscribedSegment(4.0, 6.0, "Hola a todos", "es", 0.98),
        TranscribedSegment(7.0, 9.0, "Bonjour le monde", "fr", 0.93),
        TranscribedSegment(10.0, 12.0, "Konnichiwa minna", "ja", 0.90),
    ]
    translator = FakeTranslator(
        {
            ("en", "es", "Hello everyone"): "Hola a todos (traducido)",
            ("fr", "es", "Bonjour le monde"): "Hola mundo",
        },
        supported_pairs={("en", "es"), ("fr", "es")},
    )
    processor = MultilingualPipelineProcessor(
        config=PipelineConfig(window_overlap_sec=0.0),
        transcriber=FakeTranscriber(segments, device="cpu"),
        translator=translator,
    )

    request = WindowRequest(
        vod_id="2345678901",
        window_start_sec=0.0,
        window_end_sec=30.0,
        source_lang="en",
        target_lang="es",
        source_only=False,
    )
    cues = processor.process_window(
        _make_audio(wav_path, window_start_sec=0.0, window_end_sec=30.0, overlap_sec=0.0),
        request,
    )

    assert [(c.start_sec, c.end_sec, c.text, c.detected_lang) for c in cues] == [
        (1.0, 3.0, "Hola a todos (traducido)", "en"),
        (4.0, 6.0, "Hola a todos", "es"),
        (7.0, 9.0, "Hola mundo", "fr"),
        (10.0, 12.0, "Konnichiwa minna", "ja"),
    ]
    # Only en->es and fr->es were sent; es passed through and ja stayed untranslated.
    assert translator.calls == [
        ("en", "es", ["Hello everyone"]),
        ("fr", "es", ["Bonjour le monde"]),
    ]


def test_processor_same_language_pair_skips_translator_and_adjacent_windows_are_order_independent(
    tmp_path: Path,
) -> None:
    wav_path = _make_wav(tmp_path / "boundary.wav")
    shared_segments = [
        TranscribedSegment(29.1, 31.3, "Sentence crossing thirty seconds", "en", 0.97),
    ]
    translator = FakeTranslator({})
    processor = MultilingualPipelineProcessor(
        config=PipelineConfig(window_overlap_sec=2.0),
        transcriber=FakeTranscriber(shared_segments, device="cuda"),
        translator=translator,
    )

    req_win1 = WindowRequest(
        vod_id="2345678901",
        window_start_sec=30.0,
        window_end_sec=60.0,
        source_lang="en",
        target_lang="en",
        source_only=True,
    )
    req_win0 = WindowRequest(
        vod_id="2345678901",
        window_start_sec=0.0,
        window_end_sec=30.0,
        source_lang="en",
        target_lang="en",
        source_only=True,
    )

    # Process window 1 before window 0 (simulating seek) -> same deterministic ownership.
    audio_1 = _make_audio(wav_path, window_start_sec=30.0, window_end_sec=60.0)
    audio_0 = _make_audio(wav_path, window_start_sec=0.0, window_end_sec=30.0)
    cues_1 = processor.process_window(audio_1, req_win1)
    cues_0 = processor.process_window(audio_0, req_win0)

    assert cues_0 == []
    assert [(c.start_sec, c.end_sec, c.text) for c in cues_1] == [
        (30.0, 31.3, "Sentence crossing thirty seconds"),
    ]
    assert translator.calls == []


def test_processor_validate_request_fails_fast_for_unsupported_language_pair() -> None:
    transcriber = FakeTranscriber([], device="cuda")
    translator = FakeTranslator({}, supported_pairs={("en", "es")})
    processor = MultilingualPipelineProcessor(transcriber=transcriber, translator=translator)

    bad_request = WindowRequest(
        vod_id="2345678901",
        window_start_sec=0.0,
        window_end_sec=30.0,
        source_lang="ja",
        target_lang="es",
        source_only=True,
    )
    with pytest.raises(UnsupportedLanguagePairError):
        processor.validate_request(bad_request)
    assert transcriber.calls == []


class FakeTextLanguageDetector:
    def __init__(self, mapping: dict[str, tuple[str, float]]) -> None:
        self._mapping = mapping
        self.candidates: list[frozenset[str]] = []

    def detect(self, text: str, candidates: frozenset[str]) -> tuple[str, float] | None:
        self.candidates.append(candidates)
        return self._mapping.get(text)


def test_processor_hybrid_text_filter_rescues_event_speech_and_vetoes_streamer(
    tmp_path: Path,
) -> None:
    wav_path = _make_wav(tmp_path / "window.wav")
    segments = [
        # Event host over loud music: acoustic ID unsure -> rescued by text.
        TranscribedSegment(31.0, 34.0, "And the winner is Team Liquid", "es", 0.45, 0.30),
        # Streamer mislabelled as English acoustically -> vetoed by text.
        TranscribedSegment(35.0, 38.0, "vale chavales mirad esta jugada", "en", 0.72, 0.05),
    ]
    detector = FakeTextLanguageDetector(
        {
            "And the winner is Team Liquid": ("en", 0.96),
            "vale chavales mirad esta jugada": ("es", 0.97),
        }
    )
    processor = MultilingualPipelineProcessor(
        config=PipelineConfig(window_overlap_sec=2.0),
        transcriber=FakeTranscriber(segments),
        translator=FakeTranslator({}),
        text_language_detector=detector,
    )
    request = WindowRequest(
        vod_id="2345678901",
        window_start_sec=30.0,
        window_end_sec=60.0,
        source_lang="en",
        target_lang="es",
        source_only=True,
    )

    result = processor.process_window_with_metrics(
        _make_audio(wav_path, window_start_sec=30.0, window_end_sec=60.0),
        request,
    )

    assert [(c.text, c.detected_lang) for c in result.cues] == [
        ("es:And the winner is Team Liquid", "en"),
    ]
    assert result.metrics.segments_filtered == 1
    assert detector.candidates and {"en", "es"} <= detector.candidates[0]
