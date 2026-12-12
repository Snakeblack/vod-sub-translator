"""Hybrid acoustic + text language filtering, lingua adapter, and tuned VAD config."""

from __future__ import annotations

import builtins
import logging
from typing import Any

import pytest

from vod_sub_service.pipeline.config import PipelineConfig
from vod_sub_service.pipeline.filtering import filter_transcribed_segments
from vod_sub_service.pipeline.text_language import (
    LinguaTextLanguageDetector,
    candidate_languages,
)
from vod_sub_service.pipeline.types import TranscribedSegment


def _fake_detect(mapping: dict[str, tuple[str, float]]):
    calls: list[str] = []

    def detect(text: str) -> tuple[str, float] | None:
        calls.append(text)
        return mapping.get(text)

    return detect, calls


def _filter(segments: list[TranscribedSegment], detect: Any) -> list[str]:
    retained, _count = filter_transcribed_segments(
        segments,
        source_lang="en",
        source_only=True,
        min_lang_probability=0.60,
        max_no_speech_prob=0.85,
        min_segment_duration_sec=0.25,
        text_lang_detect=detect,
        text_min_confidence=0.80,
        text_min_words=3,
        text_veto_confidence=0.90,
        text_veto_min_words=4,
    )
    return [s.text for s in retained]


def test_text_rescues_acoustically_rejected_english_with_enough_words() -> None:
    detect, _ = _fake_detect(
        {
            "And the winner is Team Liquid": ("en", 0.97),
            "Thank you so much": ("en", 0.79),  # below rescue confidence
            "Go go": ("en", 0.99),  # below 3 words
        }
    )
    segments = [
        # Music bed fooled the acoustic model into "es" / low prob.
        TranscribedSegment(1.0, 4.0, "And the winner is Team Liquid", "es", 0.55, 0.40),
        TranscribedSegment(5.0, 7.0, "Thank you so much", "en", 0.30, 0.20),
        TranscribedSegment(8.0, 9.0, "Go go", "en", 0.20, 0.20),
    ]

    retained, filtered = filter_transcribed_segments(
        segments,
        source_lang="en",
        source_only=True,
        min_lang_probability=0.60,
        max_no_speech_prob=0.85,
        min_segment_duration_sec=0.25,
        text_lang_detect=detect,
        text_min_confidence=0.80,
        text_min_words=3,
        text_veto_confidence=0.90,
        text_veto_min_words=4,
    )

    assert filtered == 2
    assert [(s.text, s.detected_lang, s.lang_probability) for s in retained] == [
        ("And the winner is Team Liquid", "en", 0.97),
    ]


def test_text_vetoes_acoustically_accepted_spanish_commentary() -> None:
    detect, _ = _fake_detect(
        {
            "vale chavales mirad esta jugada": ("es", 0.95),
            "que locura tio": ("es", 0.99),  # only 3 words: below veto minimum
            "Let's go into round two": ("en", 0.99),
            "pues no se la verdad": ("es", 0.85),  # below veto confidence
        }
    )
    segments = [
        TranscribedSegment(1.0, 4.0, "vale chavales mirad esta jugada", "en", 0.70, 0.10),
        TranscribedSegment(5.0, 6.0, "que locura tio", "en", 0.65, 0.10),
        TranscribedSegment(7.0, 9.0, "Let's go into round two", "en", 0.93, 0.05),
        TranscribedSegment(10.0, 12.0, "pues no se la verdad", "en", 0.66, 0.05),
    ]

    assert _filter(segments, detect) == [
        "que locura tio",
        "Let's go into round two",
        "pues no se la verdad",
    ]


def test_without_text_detector_filtering_is_acoustic_only() -> None:
    segments = [TranscribedSegment(1.0, 4.0, "And the winner is Team Liquid", "es", 0.55, 0.40)]
    assert _filter(segments, None) == []


def test_short_text_is_never_sent_to_detector() -> None:
    detect, calls = _fake_detect({})
    _filter([TranscribedSegment(1.0, 2.0, "Hi there", "es", 0.9, 0.1)], detect)
    assert calls == []


def test_lingua_detector_distinguishes_english_and_spanish_among_candidates() -> None:
    detector = LinguaTextLanguageDetector()
    candidates = frozenset({"en", "es", "fr"})

    en = detector.detect("And the winner of tonight's grand final is", candidates)
    es = detector.detect("vale chavales vamos a ver esta jugada", candidates)

    assert en is not None and en[0] == "en" and en[1] >= 0.80
    assert es is not None and es[0] == "es" and es[1] >= 0.80


def test_lingua_detector_falls_back_to_none_with_one_warning_when_unavailable(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    real_import = builtins.__import__

    def failing_import(name: str, *args: Any, **kwargs: Any) -> Any:
        if name == "lingua":
            raise ImportError("lingua missing")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", failing_import)
    detector = LinguaTextLanguageDetector()
    with caplog.at_level(logging.WARNING, logger="vod_sub_service.pipeline.text_language"):
        assert detector.detect("hello there my friends", frozenset({"en", "es"})) is None
        assert detector.detect("hola amigos que tal", frozenset({"en", "es"})) is None

    warnings = [r for r in caplog.records if "text_lang_detector_unavailable" in r.getMessage()]
    assert len(warnings) == 1


def test_candidate_languages_collects_pair_sides_and_extras() -> None:
    assert candidate_languages(
        (("en->es", "m1"), ("fr->en", "m2")),
        extra=("JA", "bad code"),
    ) == frozenset({"en", "es", "fr", "ja"})


def test_tuned_defaults_and_env_overrides_change_pipeline_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    default_cfg = PipelineConfig()
    assert default_cfg.vad_threshold == 0.35
    assert default_cfg.vad_max_speech_sec == 8.0
    assert default_cfg.max_no_speech_prob == 0.85
    assert default_cfg.min_lang_probability == 0.60
    assert default_cfg.text_lang_filter is True
    assert default_cfg.text_lang_min_confidence == 0.80
    assert default_cfg.text_lang_min_words == 3
    assert default_cfg.text_lang_veto_confidence == 0.90
    assert default_cfg.text_lang_veto_min_words == 4

    monkeypatch.setenv("VST_VAD_THRESHOLD", "0.4")
    monkeypatch.setenv("VST_TEXT_LANG_FILTER", "false")
    monkeypatch.setenv("VST_TEXT_LANG_MIN_CONF", "0.7")
    monkeypatch.setenv("VST_TEXT_LANG_MIN_WORDS", "2")
    monkeypatch.setenv("VST_TEXT_LANG_VETO_CONF", "0.95")
    monkeypatch.setenv("VST_TEXT_LANG_VETO_MIN_WORDS", "5")
    cfg = PipelineConfig.from_env()
    assert cfg.vad_threshold == 0.4
    assert cfg.text_lang_filter is False
    assert cfg.text_lang_min_confidence == 0.7
    assert cfg.text_lang_min_words == 2
    assert cfg.text_lang_veto_confidence == 0.95
    assert cfg.text_lang_veto_min_words == 5
    assert cfg.build_pipeline_id() != default_cfg.build_pipeline_id()


@pytest.mark.parametrize(
    "kwargs",
    [
        {"vad_threshold": 0.0},
        {"vad_threshold": 1.0},
        {"text_lang_min_confidence": 1.5},
        {"text_lang_veto_confidence": -0.1},
        {"text_lang_min_words": 0},
        {"text_lang_veto_min_words": 51},
    ],
)
def test_invalid_hybrid_settings_are_rejected(kwargs: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        PipelineConfig(**kwargs)
