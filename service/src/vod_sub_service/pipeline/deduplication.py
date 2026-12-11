"""Deterministic window ownership, timestamp clamping, and boundary cue deduplication."""

from __future__ import annotations

import unicodedata
from collections.abc import Sequence
from difflib import SequenceMatcher

from vod_sub_service.api.schemas import SubtitleCue
from vod_sub_service.pipeline.types import TranscribedSegment

_MIN_CONTAINMENT_CHARS = 12
_MIN_CONTAINMENT_RATIO = 0.70


def normalize_for_dedup(text: str) -> str:
    """Normalize text for case- and punctuation-insensitive duplicate comparison."""
    nfkc = unicodedata.normalize("NFKC", text).lower()
    tokens: list[str] = []
    current: list[str] = []
    for ch in nfkc:
        category = unicodedata.category(ch)
        if category[0] in {"L", "N"}:
            current.append(ch)
        elif current:
            tokens.append("".join(current))
            current = []
    if current:
        tokens.append("".join(current))
    return " ".join(tokens)


def text_similarity(left: str, right: str) -> float:
    """Compute normalized similarity in [0.0, 1.0] for near-duplicate cue detection."""
    norm_left = normalize_for_dedup(left)
    norm_right = normalize_for_dedup(right)
    if not norm_left or not norm_right:
        return 0.0
    if norm_left == norm_right:
        return 1.0

    shorter, longer = (
        (norm_left, norm_right) if len(norm_left) <= len(norm_right) else (norm_right, norm_left)
    )
    if (
        len(shorter) >= _MIN_CONTAINMENT_CHARS
        and (len(shorter) / len(longer)) >= _MIN_CONTAINMENT_RATIO
        and shorter in longer
    ):
        return 1.0

    return SequenceMatcher(None, norm_left, norm_right).ratio()


def assign_and_clamp_segments_to_window(
    segments: Sequence[TranscribedSegment],
    *,
    window_start_sec: float,
    window_end_sec: float,
) -> list[TranscribedSegment]:
    """Assign segments deterministically by midpoint into [window_start_sec, window_end_sec).

    Every segment whose VOD-absolute midpoint falls in the half-open interval
    [window_start_sec, window_end_sec) belongs exclusively to this window, guaranteeing
    seek-order-independent ownership and preventing duplicate sentences across adjacent
    overlap windows. Owned segment bounds are clamped into [window_start_sec, window_end_sec].
    """
    owned: list[TranscribedSegment] = []
    for seg in segments:
        midpoint = (seg.start_sec + seg.end_sec) / 2.0
        if midpoint < window_start_sec or midpoint >= window_end_sec:
            continue

        clamped_start = round(max(window_start_sec, seg.start_sec), 3)
        clamped_end = round(min(window_end_sec, seg.end_sec), 3)
        if clamped_end <= clamped_start:
            continue

        owned.append(
            TranscribedSegment(
                start_sec=clamped_start,
                end_sec=clamped_end,
                text=seg.text,
                detected_lang=seg.detected_lang,
                lang_probability=seg.lang_probability,
                no_speech_prob=seg.no_speech_prob,
                avg_logprob=seg.avg_logprob,
            )
        )

    owned.sort(key=lambda item: (item.start_sec, item.end_sec, item.text))
    return owned


def deduplicate_cues(
    cues: Sequence[SubtitleCue],
    *,
    time_tolerance_sec: float = 1.5,
    similarity_threshold: float = 0.85,
) -> tuple[list[SubtitleCue], int]:
    """Deduplicate overlapping or near-adjacent cues in deterministic chronological order."""
    ordered = sorted(cues, key=lambda cue: (cue.start_sec, cue.end_sec, cue.text))
    kept: list[SubtitleCue] = []
    dropped_count = 0

    for candidate in ordered:
        matched_index: int | None = None
        for idx in range(len(kept) - 1, -1, -1):
            existing = kept[idx]
            if candidate.start_sec - existing.end_sec > time_tolerance_sec:
                continue
            if text_similarity(existing.text, candidate.text) >= similarity_threshold:
                matched_index = idx
                break

        if matched_index is None:
            kept.append(candidate)
            continue

        dropped_count += 1
        existing = kept[matched_index]
        # Prefer the richer cue text when both refer to the same spoken utterance.
        if (
            abs(candidate.start_sec - existing.start_sec) <= time_tolerance_sec
            and len(normalize_for_dedup(candidate.text)) > len(normalize_for_dedup(existing.text))
        ):
            kept[matched_index] = SubtitleCue(
                start_sec=min(existing.start_sec, candidate.start_sec),
                end_sec=max(existing.end_sec, candidate.end_sec),
                text=candidate.text,
                detected_lang=existing.detected_lang,
            )

    kept.sort(key=lambda cue: (cue.start_sec, cue.end_sec, cue.text))
    return kept, dropped_count


def deduplicate_across_boundary(
    previous_cues: Sequence[SubtitleCue],
    current_cues: Sequence[SubtitleCue],
    *,
    boundary_sec: float,
    time_tolerance_sec: float = 1.5,
    similarity_threshold: float = 0.85,
) -> tuple[list[SubtitleCue], int]:
    """Drop leading cues in current_cues that duplicate trailing cues near boundary_sec."""
    trailing_prev = [
        cue for cue in previous_cues if cue.end_sec >= (boundary_sec - time_tolerance_sec)
    ]
    if not trailing_prev:
        return list(current_cues), 0

    filtered: list[SubtitleCue] = []
    dropped_count = 0
    for candidate in current_cues:
        near_boundary = candidate.start_sec <= (boundary_sec + time_tolerance_sec)
        is_duplicate = False
        if near_boundary:
            for prev in trailing_prev:
                if (candidate.start_sec - prev.end_sec) <= time_tolerance_sec and (
                    text_similarity(prev.text, candidate.text) >= similarity_threshold
                ):
                    is_duplicate = True
                    break
        if is_duplicate:
            dropped_count += 1
        else:
            filtered.append(candidate)

    return filtered, dropped_count
