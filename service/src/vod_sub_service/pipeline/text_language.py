"""Text-based language identification port and lingua adapter for hybrid segment filtering."""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Iterable
from typing import Any, Protocol

from vod_sub_service.pipeline.filtering import normalize_language_code

logger = logging.getLogger("vod_sub_service.pipeline.text_language")


class TextLanguageDetector(Protocol):
    """Outbound port guessing the language of a transcribed text among candidate codes."""

    def detect(self, text: str, candidates: frozenset[str]) -> tuple[str, float] | None:
        """Return (iso_code, confidence in [0, 1]) of the best candidate, or None if unknown."""
        ...


class LinguaTextLanguageDetector:
    """Lazy lingua-language-detector adapter restricted to the given candidate languages.

    Falls back to returning None (acoustic-only filtering) with a single structured warning
    when lingua is not installed or fails to build a detector.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._detectors: dict[frozenset[str], Any] = {}
        self._unavailable = False

    def _build_locked(self, candidates: frozenset[str]) -> Any | None:
        if self._unavailable:
            return None
        if candidates in self._detectors:
            return self._detectors[candidates]
        try:
            from lingua import IsoCode639_1, LanguageDetectorBuilder

            iso_codes = []
            for code in sorted(candidates):
                try:
                    iso_codes.append(IsoCode639_1.from_str(code))
                except ValueError:
                    continue
            detector = (
                LanguageDetectorBuilder.from_iso_codes_639_1(*iso_codes).build()
                if len(iso_codes) >= 2
                else None
            )
        except Exception as exc:  # ImportError or native build failure
            self._unavailable = True
            logger.warning(
                json.dumps(
                    {
                        "event": "text_lang_detector_unavailable",
                        "error_type": type(exc).__name__,
                    },
                    separators=(",", ":"),
                )
            )
            return None
        self._detectors[candidates] = detector
        return detector

    def detect(self, text: str, candidates: frozenset[str]) -> tuple[str, float] | None:
        with self._lock:
            detector = self._build_locked(candidates)
        if detector is None:
            return None
        try:
            values = detector.compute_language_confidence_values(text)
        except Exception:
            return None
        if not values:
            return None
        best = values[0]
        code = normalize_language_code(best.language.iso_code_639_1.name)
        if code is None:
            return None
        return code, float(best.value)


def candidate_languages(
    translation_models: Iterable[tuple[str, str]],
    extra: Iterable[str] = (),
) -> frozenset[str]:
    """Collect normalized language codes from 'src->tgt' pair keys plus extra codes."""
    codes: set[str] = set()
    for pair_key, _model in translation_models:
        for part in pair_key.split("->"):
            normalized = normalize_language_code(part)
            if normalized:
                codes.add(normalized)
    for raw in extra:
        normalized = normalize_language_code(raw)
        if normalized:
            codes.add(normalized)
    return frozenset(codes)
