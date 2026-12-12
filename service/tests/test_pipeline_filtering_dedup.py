"""Unit tests for pipeline config, language normalization, filtering, and boundary dedup."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from vod_sub_service.api.schemas import SubtitleCue
from vod_sub_service.cache.subtitle_cache import PIPELINE_ID_PATTERN
from vod_sub_service.pipeline.config import (
    DEFAULT_WHISPER_MODEL,
    PipelineConfig,
    default_model_cache_dir,
    parse_translation_models_json,
    validate_model_spec,
)
from vod_sub_service.pipeline.deduplication import (
    assign_and_clamp_segments_to_window,
    deduplicate_across_boundary,
    deduplicate_cues,
    normalize_for_dedup,
    text_similarity,
)
from vod_sub_service.pipeline.filtering import (
    UNDETERMINED_LANG,
    filter_transcribed_segments,
    normalize_cue_text,
    normalize_language_code,
)
from vod_sub_service.pipeline.types import TranscribedSegment


def test_pipeline_config_from_env_parses_defaults_overrides_and_isolates_pipeline_id(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.delenv("VST_MODEL_CACHE_DIR", raising=False)
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "xdg"))
    assert default_model_cache_dir() == tmp_path / "xdg" / "vod-sub-translator" / "models"

    monkeypatch.setenv("VST_DEVICE", "auto")
    monkeypatch.setenv("VST_ALLOW_CPU_FALLBACK", "true")
    monkeypatch.setenv("VST_WHISPER_MODEL", "large-v3")
    monkeypatch.setenv("VST_WHISPER_COMPUTE_TYPE", "float16")
    monkeypatch.setenv("VST_WHISPER_BEAM_SIZE", "4")
    monkeypatch.setenv("VST_VAD_FILTER", "true")
    monkeypatch.setenv("VST_VAD_MIN_SILENCE_MS", "350")
    monkeypatch.setenv("VST_VAD_MAX_SPEECH_SEC", "12.5")
    monkeypatch.setenv("VST_MIN_LANG_PROB", "0.70")
    monkeypatch.setenv("VST_MAX_NO_SPEECH_PROB", "0.65")
    monkeypatch.setenv("VST_MIN_SEGMENT_DURATION_SEC", "0.30")
    monkeypatch.setenv("VST_WINDOW_OVERLAP_SEC", "2.5")
    monkeypatch.setenv("VST_DEDUP_TIME_TOLERANCE_SEC", "1.2")
    monkeypatch.setenv("VST_DEDUP_SIMILARITY_THRESHOLD", "0.90")
    monkeypatch.setenv("VST_TRANSLATOR_BACKEND", "ctranslate2")
    monkeypatch.setenv("VST_MAX_LOADED_TRANSLATORS", "3")
    monkeypatch.setenv("VST_MODEL_CACHE_DIR", str(tmp_path / "models"))
    custom_dir = str(tmp_path / "ct2-ja-es")
    monkeypatch.setenv(
        "VST_TRANSLATION_MODELS",
        json.dumps({"ja->es": custom_dir, "en->es": "Helsinki-NLP/opus-mt-tc-big-en-es"}),
    )

    cfg = PipelineConfig.from_env()
    assert cfg.device_preference == "auto"
    assert cfg.allow_cpu_fallback is True
    assert cfg.whisper_model == "large-v3"
    assert cfg.whisper_compute_type == "float16"
    assert cfg.whisper_beam_size == 4
    assert cfg.vad_min_silence_ms == 350
    assert cfg.vad_max_speech_sec == 12.5
    assert cfg.min_lang_probability == 0.70
    assert cfg.max_no_speech_prob == 0.65
    assert cfg.min_segment_duration_sec == 0.30
    assert cfg.window_overlap_sec == 2.5
    assert cfg.dedup_time_tolerance_sec == 1.2
    assert cfg.dedup_similarity_threshold == 0.90
    assert cfg.translator_backend == "ctranslate2"
    assert cfg.max_loaded_translators == 3
    assert cfg.model_cache_dir == tmp_path / "models"
    assert cfg.resolve_translation_model("ja", "es") == custom_dir
    assert cfg.resolve_translation_model("en", "es") == "Helsinki-NLP/opus-mt-tc-big-en-es"
    # Built-in defaults remain available alongside overrides.
    assert cfg.resolve_translation_model("fr", "es") == "Helsinki-NLP/opus-mt-fr-es"

    default_cfg = PipelineConfig()
    assert default_cfg.whisper_model == DEFAULT_WHISPER_MODEL
    pid_default = default_cfg.build_pipeline_id()
    pid_custom = cfg.build_pipeline_id()
    assert PIPELINE_ID_PATTERN.fullmatch(pid_default)
    assert PIPELINE_ID_PATTERN.fullmatch(pid_custom)
    assert pid_default != "audio-probe-v1"
    assert pid_default != pid_custom

    # Explicit VST_DEVICE=cuda disables CPU fallback even if VST_ALLOW_CPU_FALLBACK=true.
    monkeypatch.setenv("VST_DEVICE", "cuda")
    forced_cuda = PipelineConfig.from_env()
    assert forced_cuda.device_preference == "cuda"
    assert forced_cuda.allow_cpu_fallback is False


@pytest.mark.parametrize(
    "bad_spec",
    [
        "",
        "   ",
        "https://evil.example/model.bin",
        "../outside/model",
        "/models/../../etc/passwd",
        "org/repo/extra",
        "model\nwith-newline",
        "org/repo;rm -rf /",
    ],
)
def test_validate_model_spec_rejects_urls_traversal_and_unsafe_characters(bad_spec: str) -> None:
    with pytest.raises(ValueError):
        validate_model_spec(bad_spec, field_name="whisper_model")


@pytest.mark.parametrize(
    "bad_json",
    [
        "not-json",
        "[]",
        json.dumps({"en": "Helsinki-NLP/opus-mt-en-es"}),
        json.dumps({"en->en": "Helsinki-NLP/opus-mt-en-en"}),
        json.dumps({"ENGLISH->es": "Helsinki-NLP/opus-mt-en-es"}),
        json.dumps({"en->es": "https://evil.example/model"}),
        json.dumps({"en->es": 123}),
    ],
)
def test_parse_translation_models_json_rejects_malformed_entries(bad_json: str) -> None:
    with pytest.raises(ValueError):
        parse_translation_models_json(bad_json)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("en", "en"),
        (" EN ", "en"),
        ("en-US", "en"),
        ("pt_BR", "pt"),
        ("zh-Hans", "zh"),
        ("yue", "yue"),
        ("ENGLISH", None),
        ("e", None),
        ("12", None),
        ("", None),
        (None, None),
    ],
)
def test_normalize_language_code(raw: str | None, expected: str | None) -> None:
    assert normalize_language_code(raw) == expected


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("  Hello,\n   world!\t ", "Hello, world!"),
        ("...", ""),
        ("♪ ♫", ""),
        ("   ?! - ", ""),
        ("", ""),
        ("42", "42"),
    ],
)
def test_normalize_cue_text_collapses_whitespace_and_drops_hallucination_punctuation(
    raw: str,
    expected: str,
) -> None:
    assert normalize_cue_text(raw) == expected


def test_filter_transcribed_segments_keeps_only_confident_source_lang_when_source_only() -> None:
    segments = [
        TranscribedSegment(1.0, 4.0, "  Welcome to the tournament! ", "en-US", 0.94, 0.05),
        TranscribedSegment(4.2, 7.5, "Bueno chicos mirad esta jugada", "es", 0.98, 0.04),
        TranscribedSegment(7.8, 10.2, "Low confidence whisper", "en", 0.42, 0.10),
        TranscribedSegment(10.5, 13.0, "Mostly silence background", "en", 0.92, 0.85),
        TranscribedSegment(13.2, 13.3, "Hi", "en", 0.99, 0.01),  # Too short (< 0.25s)
        TranscribedSegment(14.0, 16.0, "♪ ... ♪", "en", 0.95, 0.10),  # Punctuation-only
        TranscribedSegment(16.5, 19.5, "Next round starts\nnow.", "EN", 0.88, 0.08),
        TranscribedSegment(20.0, 22.0, "C'est incroyable", "fr", 0.91, 0.03),
    ]

    retained, filtered_count = filter_transcribed_segments(
        segments,
        source_lang="en",
        source_only=True,
        min_lang_probability=0.60,
        max_no_speech_prob=0.75,
        min_segment_duration_sec=0.25,
    )

    assert filtered_count == 6
    assert [(s.start_sec, s.end_sec, s.text, s.detected_lang) for s in retained] == [
        (1.0, 4.0, "Welcome to the tournament!", "en"),
        (16.5, 19.5, "Next round starts now.", "en"),
    ]


def test_filter_transcribed_segments_retains_all_valid_languages_when_source_only_false() -> None:
    segments = [
        TranscribedSegment(1.0, 4.0, "Welcome", "en", 0.94, 0.05),
        TranscribedSegment(4.2, 7.5, "Mirad esto", "es", 0.98, 0.04),
        TranscribedSegment(8.0, 10.0, "Unknown speech", "???", 0.30, 0.10),
        TranscribedSegment(10.5, 13.0, "Silence hallucination", "en", 0.95, 0.90),
    ]

    retained, filtered_count = filter_transcribed_segments(
        segments,
        source_lang="en",
        source_only=False,
        min_lang_probability=0.60,
        max_no_speech_prob=0.75,
        min_segment_duration_sec=0.25,
    )

    assert filtered_count == 1
    assert [(s.text, s.detected_lang) for s in retained] == [
        ("Welcome", "en"),
        ("Mirad esto", "es"),
        ("Unknown speech", UNDETERMINED_LANG),
    ]


def test_midpoint_window_ownership_partitions_boundary_sentences_without_duplicates() -> None:
    # Sentence A straddles 30.0 with midpoint 29.4 -> owned ONLY by [0, 30)
    # Sentence B has exact midpoint 30.0 -> owned ONLY by [30, 60)
    # Sentence C straddles 30.0 with midpoint 30.6 -> owned ONLY by [30, 60)
    raw_overlap_segments = [
        TranscribedSegment(28.4, 30.4, "Ends just after boundary", "en", 0.95),
        TranscribedSegment(29.0, 31.0, "Exact midpoint boundary", "en", 0.95),
        TranscribedSegment(29.6, 31.6, "Starts just before boundary", "en", 0.95),
    ]

    win_0 = assign_and_clamp_segments_to_window(
        raw_overlap_segments,
        window_start_sec=0.0,
        window_end_sec=30.0,
    )
    win_1 = assign_and_clamp_segments_to_window(
        raw_overlap_segments,
        window_start_sec=30.0,
        window_end_sec=60.0,
    )

    assert [(s.start_sec, s.end_sec, s.text) for s in win_0] == [
        (28.4, 30.0, "Ends just after boundary"),
    ]
    assert [(s.start_sec, s.end_sec, s.text) for s in win_1] == [
        (30.0, 31.0, "Exact midpoint boundary"),
        (30.0, 31.6, "Starts just before boundary"),
    ]
    # Disjoint ownership: no text appears in both windows.
    assert {s.text for s in win_0}.isdisjoint({s.text for s in win_1})


def test_deduplicate_cues_removes_overlapping_near_duplicates_including_nested_spans() -> None:
    assert normalize_for_dedup("Hello, World!!") == "hello world"
    assert text_similarity("Hello, world!", "hello world") == 1.0

    cues = [
        SubtitleCue(
            start_sec=9.0,
            end_sec=15.0,
            text="Bienvenidos al torneo principal",
            detected_lang="en",
        ),
        SubtitleCue(start_sec=10.0, end_sec=10.5, text="Exacto", detected_lang="en"),
        SubtitleCue(
            start_sec=13.0,
            end_sec=15.2,
            text="Bienvenidos al torneo principal!",
            detected_lang="en",
        ),
        SubtitleCue(start_sec=18.0, end_sec=20.0, text="Empieza la partida", detected_lang="en"),
        SubtitleCue(
            start_sec=18.3,
            end_sec=20.4,
            text="Empieza la partida hoy",
            detected_lang="en",
        ),
        SubtitleCue(start_sec=25.0, end_sec=27.0, text="Empieza la partida", detected_lang="en"),
    ]

    deduped, dropped = deduplicate_cues(cues, time_tolerance_sec=1.5, similarity_threshold=0.85)

    assert dropped == 2
    assert [(c.start_sec, c.end_sec, c.text) for c in deduped] == [
        (9.0, 15.0, "Bienvenidos al torneo principal"),
        (10.0, 10.5, "Exacto"),
        (18.0, 20.4, "Empieza la partida hoy"),
        (25.0, 27.0, "Empieza la partida"),
    ]


def test_deduplicate_across_boundary_drops_only_near_boundary_duplicates() -> None:
    prev_cues = [
        SubtitleCue(
            start_sec=27.5,
            end_sec=29.8,
            text="Gran jugada del equipo azul",
            detected_lang="en",
        ),
    ]
    curr_cues = [
        SubtitleCue(
            start_sec=30.0,
            end_sec=31.5,
            text="Gran jugada del equipo azul!",
            detected_lang="en",
        ),
        SubtitleCue(
            start_sec=30.5,
            end_sec=33.0,
            text="Ahora pasan a la siguiente ronda",
            detected_lang="en",
        ),
    ]

    cleaned, dropped = deduplicate_across_boundary(
        prev_cues,
        curr_cues,
        boundary_sec=30.0,
        time_tolerance_sec=1.5,
        similarity_threshold=0.85,
    )

    assert dropped == 1
    assert [c.text for c in cleaned] == ["Ahora pasan a la siguiente ronda"]
