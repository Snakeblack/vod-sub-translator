"""Deterministic language normalization, text cleanup, and source_lang segment filtering."""

from __future__ import annotations

import math
import re
import unicodedata
from collections.abc import Callable, Sequence

from vod_sub_service.api.schemas import LANG_CODE_PATTERN
from vod_sub_service.pipeline.types import TranscribedSegment

_WHITESPACE_RUN = re.compile(r"\s+")
UNDETERMINED_LANG = "und"

TextLangDetect = Callable[[str], "tuple[str, float] | None"]


def normalize_language_code(raw: str | None) -> str | None:
    """Normalize Whisper or BCP-47 language tags to 2-3 lowercase ASCII ISO codes."""
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().lower()
    if not cleaned:
        return None
    primary = re.split(r"[-_]", cleaned, maxsplit=1)[0]
    if not LANG_CODE_PATTERN.fullmatch(primary):
        return None
    return primary


def normalize_cue_text(text: str) -> str:
    """Normalize whitespace and drop empty or punctuation-only hallucination text."""
    if not isinstance(text, str):
        return ""
    normalized = unicodedata.normalize("NFKC", text)
    collapsed = _WHITESPACE_RUN.sub(" ", normalized).strip()
    if not collapsed:
        return ""
    if not any(unicodedata.category(ch)[0] in {"L", "N"} for ch in collapsed):
        return ""
    return collapsed


def filter_transcribed_segments(
    segments: Sequence[TranscribedSegment],
    *,
    source_lang: str,
    source_only: bool,
    min_lang_probability: float,
    max_no_speech_prob: float,
    min_segment_duration_sec: float,
    text_lang_detect: TextLangDetect | None = None,
    text_min_confidence: float = 0.80,
    text_min_words: int = 3,
    text_veto_confidence: float = 0.90,
    text_veto_min_words: int = 4,
) -> tuple[list[TranscribedSegment], int]:
    """Deterministically retain valid speech segments matching language/confidence rules.

    When source_only is True, a segment is kept when its acoustic language matches
    source_lang with confidence >= min_lang_probability. With text_lang_detect, the
    transcribed text refines that decision: an acoustically rejected segment is rescued
    when its text is source_lang with confidence >= text_min_confidence and at least
    text_min_words words, and an acoustically accepted one is vetoed when its text is
    another language with confidence >= text_veto_confidence and at least
    text_veto_min_words words. Silences, invalid timestamps and punctuation-only
    hallucinations are always discarded.
    """
    target_source_lang = normalize_language_code(source_lang)
    if target_source_lang is None:
        raise ValueError("source_lang must be a valid 2 or 3 letter lowercase language code")

    retained: list[TranscribedSegment] = []
    filtered_count = 0

    for segment in segments:
        if (
            not math.isfinite(segment.start_sec)
            or not math.isfinite(segment.end_sec)
            or segment.start_sec < 0.0
            or segment.end_sec <= segment.start_sec
            or (segment.end_sec - segment.start_sec) < min_segment_duration_sec
        ):
            filtered_count += 1
            continue

        if not math.isfinite(segment.no_speech_prob) or segment.no_speech_prob > max_no_speech_prob:
            filtered_count += 1
            continue

        clean_text = normalize_cue_text(segment.text)
        if not clean_text:
            filtered_count += 1
            continue

        normalized_lang = normalize_language_code(segment.detected_lang)
        lang_prob = segment.lang_probability
        has_valid_prob = math.isfinite(lang_prob) and 0.0 <= lang_prob <= 1.0

        if source_only:
            acoustic_ok = (
                normalized_lang == target_source_lang
                and has_valid_prob
                and lang_prob >= min_lang_probability
            )
            word_count = len(clean_text.split())
            text_guess = None
            if text_lang_detect is not None and word_count >= min(
                text_min_words, text_veto_min_words
            ):
                text_guess = text_lang_detect(clean_text)

            if acoustic_ok:
                if (
                    text_guess is not None
                    and text_guess[0] != target_source_lang
                    and text_guess[1] >= text_veto_confidence
                    and word_count >= text_veto_min_words
                ):
                    filtered_count += 1
                    continue
            elif (
                text_guess is not None
                and text_guess[0] == target_source_lang
                and text_guess[1] >= text_min_confidence
                and word_count >= text_min_words
            ):
                lang_prob = text_guess[1]
                has_valid_prob = True
            else:
                filtered_count += 1
                continue
            resolved_lang = target_source_lang
        else:
            resolved_lang = normalized_lang or UNDETERMINED_LANG

        retained.append(
            TranscribedSegment(
                start_sec=round(float(segment.start_sec), 3),
                end_sec=round(float(segment.end_sec), 3),
                text=clean_text,
                detected_lang=resolved_lang,
                lang_probability=float(lang_prob) if has_valid_prob else 0.0,
                no_speech_prob=float(segment.no_speech_prob),
                avg_logprob=float(segment.avg_logprob)
                if math.isfinite(segment.avg_logprob)
                else 0.0,
            )
        )

    return retained, filtered_count
