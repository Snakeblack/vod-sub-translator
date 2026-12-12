"""Validated runtime configuration for GPU transcription, filtering, and OPUS-MT translation."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import cast

from vod_sub_service.pipeline.types import DevicePreference, TranslatorBackend

DEFAULT_WHISPER_MODEL = "large-v3-turbo"
DEFAULT_DEVICE_PREFERENCE: DevicePreference = "auto"
DEFAULT_ALLOW_CPU_FALLBACK = True
DEFAULT_WHISPER_COMPUTE_TYPE = "auto"
DEFAULT_WHISPER_BEAM_SIZE = 5
DEFAULT_VAD_FILTER = True
DEFAULT_VAD_MIN_SILENCE_MS = 400
DEFAULT_VAD_MAX_SPEECH_SEC = 8.0
DEFAULT_VAD_THRESHOLD = 0.35
DEFAULT_VAD_SPEECH_PAD_MS = 200
DEFAULT_SEGMENT_LANG_DETECT_MIN_SEC = 0.5
DEFAULT_MIN_LANG_PROBABILITY = 0.60
DEFAULT_MAX_NO_SPEECH_PROB = 0.85
DEFAULT_TEXT_LANG_FILTER = True
DEFAULT_SEPARATION_MODE = "off"
ALLOWED_SEPARATION_MODES: frozenset[str] = frozenset(
    {"off", "vocals", "speakers", "vocals+speakers"}
)
DEFAULT_TEXT_LANG_MIN_CONFIDENCE = 0.80
DEFAULT_TEXT_LANG_MIN_WORDS = 3
DEFAULT_TEXT_LANG_VETO_CONFIDENCE = 0.90
DEFAULT_TEXT_LANG_VETO_MIN_WORDS = 4
DEFAULT_MIN_SEGMENT_DURATION_SEC = 0.25
DEFAULT_WINDOW_OVERLAP_SEC = 2.0
MAX_WINDOW_OVERLAP_SEC = 5.0
DEFAULT_DEDUP_TIME_TOLERANCE_SEC = 1.5
DEFAULT_DEDUP_SIMILARITY_THRESHOLD = 0.85
DEFAULT_TRANSLATOR_BACKEND: TranslatorBackend = "auto"
DEFAULT_TRANSLATOR_BATCH_SIZE = 16
DEFAULT_TRANSLATOR_BEAM_SIZE = 4
DEFAULT_TRANSLATOR_MAX_NEW_TOKENS = 256
DEFAULT_MAX_LOADED_TRANSLATORS = 2

ALLOWED_DEVICE_PREFERENCES: frozenset[str] = frozenset({"auto", "cuda", "cpu"})
ALLOWED_TRANSLATOR_BACKENDS: frozenset[str] = frozenset({"auto", "ctranslate2", "transformers"})
ALLOWED_COMPUTE_TYPES: frozenset[str] = frozenset(
    {
        "auto",
        "default",
        "float16",
        "float32",
        "bfloat16",
        "int8",
        "int8_float16",
        "int8_float32",
        "int8_bfloat16",
    }
)

PAIR_KEY_PATTERN = re.compile(r"^[a-z]{2,3}->[a-z]{2,3}$")
HF_MODEL_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)?$")

# Permissive CC-BY-4.0 Helsinki-NLP OPUS-MT checkpoints (no CC-BY-NC-4.0 models by default).
DEFAULT_TRANSLATION_MODELS: tuple[tuple[str, str], ...] = (
    ("de->en", "Helsinki-NLP/opus-mt-de-en"),
    ("de->es", "Helsinki-NLP/opus-mt-de-es"),
    ("en->de", "Helsinki-NLP/opus-mt-en-de"),
    ("en->es", "Helsinki-NLP/opus-mt-en-es"),
    ("en->fr", "Helsinki-NLP/opus-mt-en-fr"),
    ("en->it", "Helsinki-NLP/opus-mt-en-it"),
    ("es->de", "Helsinki-NLP/opus-mt-es-de"),
    ("es->en", "Helsinki-NLP/opus-mt-es-en"),
    ("es->fr", "Helsinki-NLP/opus-mt-es-fr"),
    ("fr->en", "Helsinki-NLP/opus-mt-fr-en"),
    ("fr->es", "Helsinki-NLP/opus-mt-fr-es"),
    ("it->en", "Helsinki-NLP/opus-mt-it-en"),
)


def default_model_cache_dir() -> Path:
    """Resolve user-local model weight cache directory honoring XDG_CACHE_HOME."""
    xdg_cache_home = os.environ.get("XDG_CACHE_HOME", "").strip()
    base = Path(xdg_cache_home).expanduser() if xdg_cache_home else Path.home() / ".cache"
    return base / "vod-sub-translator" / "models"


def validate_model_spec(raw: str, *, field_name: str) -> str:
    """Validate a Hugging Face model ID, Whisper alias, or absolute local directory path."""
    if not isinstance(raw, str):
        raise ValueError(f"{field_name} must be a non-empty string")
    value = raw.strip()
    if not value or len(value) > 256:
        raise ValueError(f"{field_name} must be 1 to 256 characters")
    if any(ord(ch) < 32 or ch in "\r\n\t" for ch in value):
        raise ValueError(f"{field_name} contains disallowed control characters")
    if "://" in value:
        raise ValueError(f"{field_name} must not be a URL")

    if value.startswith(("/", "~")):
        expanded = str(Path(value).expanduser())
        parts = Path(expanded).parts
        if ".." in parts:
            raise ValueError(f"{field_name} must not contain path traversal segments")
        return expanded

    if not HF_MODEL_ID_PATTERN.fullmatch(value):
        raise ValueError(
            f"{field_name} must be a valid Hugging Face model ID, alias, or absolute local path"
        )
    if any(segment in {".", ".."} for segment in value.split("/")):
        raise ValueError(f"{field_name} must not contain relative path segments")
    return value


def parse_translation_models_json(raw: str) -> tuple[tuple[str, str], ...]:
    """Parse and validate VST_TRANSLATION_MODELS JSON overrides merged over defaults."""
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError("VST_TRANSLATION_MODELS must be valid JSON") from exc

    if not isinstance(parsed, dict):
        raise ValueError("VST_TRANSLATION_MODELS must be a JSON object mapping 'src->tgt' to model")

    merged = dict(DEFAULT_TRANSLATION_MODELS)
    for raw_pair, raw_model in parsed.items():
        if not isinstance(raw_pair, str):
            raise ValueError("VST_TRANSLATION_MODELS keys must be strings")
        pair_key = raw_pair.strip().lower()
        if not PAIR_KEY_PATTERN.fullmatch(pair_key):
            raise ValueError(
                f"VST_TRANSLATION_MODELS key {raw_pair!r} must match '<src>-><tgt>' ISO codes"
            )
        src_lang, tgt_lang = pair_key.split("->", 1)
        if src_lang == tgt_lang:
            raise ValueError("VST_TRANSLATION_MODELS must not map identical language pairs")
        if not isinstance(raw_model, str):
            raise ValueError(f"Model specification for {pair_key!r} must be a string")
        merged[pair_key] = validate_model_spec(
            raw_model,
            field_name=f"translation_models[{pair_key}]",
        )

    return tuple(sorted(merged.items()))


def _parse_separation_mode_env() -> str:
    raw = os.environ.get("VST_SEPARATION", DEFAULT_SEPARATION_MODE).strip().lower()
    if raw not in ALLOWED_SEPARATION_MODES:
        raise ValueError("VST_SEPARATION must be one of: off, vocals, speakers, vocals+speakers")
    return raw


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    lowered = raw.strip().lower()
    if lowered in {"1", "true", "yes", "on"}:
        return True
    if lowered in {"0", "false", "no", "off"}:
        return False
    raise ValueError(f"{name} must be a boolean value (true/false)")


def _parse_int_env(name: str, default: int, *, minimum: int, maximum: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw.strip())
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer between {minimum} and {maximum}") from exc
    if value < minimum or value > maximum:
        raise ValueError(f"{name} must be an integer between {minimum} and {maximum}")
    return value


def _parse_float_env(name: str, default: float, *, minimum: float, maximum: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw.strip())
    except ValueError as exc:
        raise ValueError(f"{name} must be a finite number between {minimum} and {maximum}") from exc
    if not math.isfinite(value) or value < minimum or value > maximum:
        raise ValueError(f"{name} must be a finite number between {minimum} and {maximum}")
    return value


@dataclass(frozen=True)
class PipelineConfig:
    """Validated settings for multilingual STT, language filtering, translation, and dedup."""

    device_preference: DevicePreference = DEFAULT_DEVICE_PREFERENCE
    allow_cpu_fallback: bool = DEFAULT_ALLOW_CPU_FALLBACK
    whisper_model: str = DEFAULT_WHISPER_MODEL
    whisper_compute_type: str = DEFAULT_WHISPER_COMPUTE_TYPE
    whisper_beam_size: int = DEFAULT_WHISPER_BEAM_SIZE
    vad_filter: bool = DEFAULT_VAD_FILTER
    vad_min_silence_ms: int = DEFAULT_VAD_MIN_SILENCE_MS
    vad_max_speech_sec: float = DEFAULT_VAD_MAX_SPEECH_SEC
    vad_speech_pad_ms: int = DEFAULT_VAD_SPEECH_PAD_MS
    vad_threshold: float = DEFAULT_VAD_THRESHOLD
    segment_lang_detect_min_sec: float = DEFAULT_SEGMENT_LANG_DETECT_MIN_SEC
    min_lang_probability: float = DEFAULT_MIN_LANG_PROBABILITY
    max_no_speech_prob: float = DEFAULT_MAX_NO_SPEECH_PROB
    text_lang_filter: bool = DEFAULT_TEXT_LANG_FILTER
    separation_mode: str = DEFAULT_SEPARATION_MODE
    text_lang_min_confidence: float = DEFAULT_TEXT_LANG_MIN_CONFIDENCE
    text_lang_min_words: int = DEFAULT_TEXT_LANG_MIN_WORDS
    text_lang_veto_confidence: float = DEFAULT_TEXT_LANG_VETO_CONFIDENCE
    text_lang_veto_min_words: int = DEFAULT_TEXT_LANG_VETO_MIN_WORDS
    min_segment_duration_sec: float = DEFAULT_MIN_SEGMENT_DURATION_SEC
    window_overlap_sec: float = DEFAULT_WINDOW_OVERLAP_SEC
    dedup_time_tolerance_sec: float = DEFAULT_DEDUP_TIME_TOLERANCE_SEC
    dedup_similarity_threshold: float = DEFAULT_DEDUP_SIMILARITY_THRESHOLD
    translator_backend: TranslatorBackend = DEFAULT_TRANSLATOR_BACKEND
    translator_batch_size: int = DEFAULT_TRANSLATOR_BATCH_SIZE
    translator_beam_size: int = DEFAULT_TRANSLATOR_BEAM_SIZE
    translator_max_new_tokens: int = DEFAULT_TRANSLATOR_MAX_NEW_TOKENS
    max_loaded_translators: int = DEFAULT_MAX_LOADED_TRANSLATORS
    model_cache_dir: Path = field(default_factory=default_model_cache_dir)
    translation_models: tuple[tuple[str, str], ...] = DEFAULT_TRANSLATION_MODELS

    def __post_init__(self) -> None:
        if self.device_preference not in ALLOWED_DEVICE_PREFERENCES:
            raise ValueError("device_preference must be one of: auto, cuda, cpu")
        if self.whisper_compute_type not in ALLOWED_COMPUTE_TYPES:
            raise ValueError(f"Unsupported whisper_compute_type: {self.whisper_compute_type!r}")
        validated_whisper = validate_model_spec(self.whisper_model, field_name="whisper_model")
        object.__setattr__(self, "whisper_model", validated_whisper)

        if self.whisper_beam_size < 1 or self.whisper_beam_size > 10:
            raise ValueError("whisper_beam_size must be between 1 and 10")
        if self.vad_min_silence_ms < 50 or self.vad_min_silence_ms > 5000:
            raise ValueError("vad_min_silence_ms must be between 50 and 5000")
        if not math.isfinite(self.vad_max_speech_sec) or not (
            1.0 <= self.vad_max_speech_sec <= 60.0
        ):
            raise ValueError("vad_max_speech_sec must be between 1.0 and 60.0")
        if self.vad_speech_pad_ms < 0 or self.vad_speech_pad_ms > 1000:
            raise ValueError("vad_speech_pad_ms must be between 0 and 1000")
        if self.separation_mode not in ALLOWED_SEPARATION_MODES:
            raise ValueError(
                "separation_mode must be one of: off, vocals, speakers, vocals+speakers"
            )
        if not math.isfinite(self.vad_threshold) or not (0.05 <= self.vad_threshold <= 0.95):
            raise ValueError("vad_threshold must be between 0.05 and 0.95")
        for name in ("text_lang_min_confidence", "text_lang_veto_confidence"):
            value = getattr(self, name)
            if not math.isfinite(value) or not (0.0 <= value <= 1.0):
                raise ValueError(f"{name} must be between 0.0 and 1.0")
        for name in ("text_lang_min_words", "text_lang_veto_min_words"):
            value = getattr(self, name)
            if value < 1 or value > 50:
                raise ValueError(f"{name} must be between 1 and 50")
        if not math.isfinite(self.segment_lang_detect_min_sec) or not (
            0.1 <= self.segment_lang_detect_min_sec <= 5.0
        ):
            raise ValueError("segment_lang_detect_min_sec must be between 0.1 and 5.0")
        if not math.isfinite(self.min_lang_probability) or not (
            0.0 <= self.min_lang_probability <= 1.0
        ):
            raise ValueError("min_lang_probability must be between 0.0 and 1.0")
        if not math.isfinite(self.max_no_speech_prob) or not (
            0.0 <= self.max_no_speech_prob <= 1.0
        ):
            raise ValueError("max_no_speech_prob must be between 0.0 and 1.0")
        if not math.isfinite(self.min_segment_duration_sec) or not (
            0.0 <= self.min_segment_duration_sec <= 5.0
        ):
            raise ValueError("min_segment_duration_sec must be between 0.0 and 5.0")
        if not math.isfinite(self.window_overlap_sec) or not (
            0.0 <= self.window_overlap_sec <= MAX_WINDOW_OVERLAP_SEC
        ):
            raise ValueError(f"window_overlap_sec must be between 0.0 and {MAX_WINDOW_OVERLAP_SEC}")
        if not math.isfinite(self.dedup_time_tolerance_sec) or not (
            0.0 <= self.dedup_time_tolerance_sec <= 10.0
        ):
            raise ValueError("dedup_time_tolerance_sec must be between 0.0 and 10.0")
        if not math.isfinite(self.dedup_similarity_threshold) or not (
            0.5 <= self.dedup_similarity_threshold <= 1.0
        ):
            raise ValueError("dedup_similarity_threshold must be between 0.5 and 1.0")
        if self.translator_backend not in ALLOWED_TRANSLATOR_BACKENDS:
            raise ValueError("translator_backend must be one of: auto, ctranslate2, transformers")
        if self.translator_batch_size < 1 or self.translator_batch_size > 64:
            raise ValueError("translator_batch_size must be between 1 and 64")
        if self.translator_beam_size < 1 or self.translator_beam_size > 10:
            raise ValueError("translator_beam_size must be between 1 and 10")
        if self.translator_max_new_tokens < 16 or self.translator_max_new_tokens > 1024:
            raise ValueError("translator_max_new_tokens must be between 16 and 1024")
        if self.max_loaded_translators < 1 or self.max_loaded_translators > 16:
            raise ValueError("max_loaded_translators must be between 1 and 16")

        normalized_pairs: dict[str, str] = {}
        for pair_key, model_spec in self.translation_models:
            clean_key = pair_key.strip().lower()
            if not PAIR_KEY_PATTERN.fullmatch(clean_key):
                raise ValueError(f"Invalid translation pair key: {pair_key!r}")
            src_lang, tgt_lang = clean_key.split("->", 1)
            if src_lang == tgt_lang:
                raise ValueError("translation_models must not map identical language pairs")
            normalized_pairs[clean_key] = validate_model_spec(
                model_spec,
                field_name=f"translation_models[{clean_key}]",
            )
        object.__setattr__(self, "translation_models", tuple(sorted(normalized_pairs.items())))

    def translation_model_map(self) -> dict[str, str]:
        """Return a mutable copy of configured 'src->tgt' to model spec mappings."""
        return dict(self.translation_models)

    def resolve_translation_model(self, source_lang: str, target_lang: str) -> str | None:
        """Look up the configured OPUS-MT model spec for source_lang -> target_lang."""
        pair_key = f"{source_lang.strip().lower()}->{target_lang.strip().lower()}"
        for configured_pair, model_spec in self.translation_models:
            if configured_pair == pair_key:
                return model_spec
        return None

    def build_pipeline_id(self) -> str:
        """Build a stable, cache-isolating pipeline_id matching ^[A-Za-z0-9._-]{1,64}$."""
        fingerprint_payload = {
            "whisper_model": self.whisper_model,
            "whisper_beam_size": self.whisper_beam_size,
            "vad_filter": self.vad_filter,
            "vad_min_silence_ms": self.vad_min_silence_ms,
            "vad_max_speech_sec": self.vad_max_speech_sec,
            "vad_threshold": round(self.vad_threshold, 4),
            "text_lang_filter": self.text_lang_filter,
            "text_lang_min_confidence": round(self.text_lang_min_confidence, 4),
            "text_lang_min_words": self.text_lang_min_words,
            "text_lang_veto_confidence": round(self.text_lang_veto_confidence, 4),
            "text_lang_veto_min_words": self.text_lang_veto_min_words,
            "segment_lang_recheck": "all",
            "min_lang_probability": round(self.min_lang_probability, 4),
            "max_no_speech_prob": round(self.max_no_speech_prob, 4),
            "min_segment_duration_sec": round(self.min_segment_duration_sec, 4),
            "window_overlap_sec": round(self.window_overlap_sec, 3),
            "dedup_time_tolerance_sec": round(self.dedup_time_tolerance_sec, 3),
            "dedup_similarity_threshold": round(self.dedup_similarity_threshold, 4),
            "translation_models": list(self.translation_models),
        }
        if self.separation_mode != DEFAULT_SEPARATION_MODE:
            # Only non-default modes join the fingerprint, so "off" keeps existing cache ids.
            fingerprint_payload["separation_mode"] = self.separation_mode
        canonical = json.dumps(fingerprint_payload, sort_keys=True, separators=(",", ":"))
        short_hash = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:12]
        return f"ml-v1-{short_hash}"

    @classmethod
    def from_env(cls) -> PipelineConfig:
        """Load and validate pipeline settings from VST_* environment variables."""
        raw_device = os.environ.get("VST_DEVICE", DEFAULT_DEVICE_PREFERENCE).strip().lower()
        if raw_device not in ALLOWED_DEVICE_PREFERENCES:
            raise ValueError("VST_DEVICE must be one of: auto, cuda, cpu")
        device_preference = cast(DevicePreference, raw_device)

        default_fallback = device_preference == "auto"
        allow_cpu_fallback = _parse_bool_env("VST_ALLOW_CPU_FALLBACK", default_fallback)
        if device_preference == "cuda":
            allow_cpu_fallback = False

        raw_backend = (
            os.environ.get("VST_TRANSLATOR_BACKEND", DEFAULT_TRANSLATOR_BACKEND).strip().lower()
        )
        if raw_backend not in ALLOWED_TRANSLATOR_BACKENDS:
            raise ValueError(
                "VST_TRANSLATOR_BACKEND must be one of: auto, ctranslate2, transformers"
            )
        translator_backend = cast(TranslatorBackend, raw_backend)

        raw_models_json = os.environ.get("VST_TRANSLATION_MODELS", "").strip()
        translation_models = (
            parse_translation_models_json(raw_models_json)
            if raw_models_json
            else DEFAULT_TRANSLATION_MODELS
        )

        raw_model_cache_dir = os.environ.get("VST_MODEL_CACHE_DIR", "").strip()
        model_cache_dir = (
            Path(raw_model_cache_dir).expanduser()
            if raw_model_cache_dir
            else default_model_cache_dir()
        )

        raw_whisper_model = os.environ.get("VST_WHISPER_MODEL", DEFAULT_WHISPER_MODEL).strip()
        raw_compute_type = (
            os.environ.get("VST_WHISPER_COMPUTE_TYPE", DEFAULT_WHISPER_COMPUTE_TYPE).strip().lower()
        )

        return cls(
            device_preference=device_preference,
            allow_cpu_fallback=allow_cpu_fallback,
            whisper_model=raw_whisper_model or DEFAULT_WHISPER_MODEL,
            whisper_compute_type=raw_compute_type or DEFAULT_WHISPER_COMPUTE_TYPE,
            whisper_beam_size=_parse_int_env(
                "VST_WHISPER_BEAM_SIZE",
                DEFAULT_WHISPER_BEAM_SIZE,
                minimum=1,
                maximum=10,
            ),
            vad_filter=_parse_bool_env("VST_VAD_FILTER", DEFAULT_VAD_FILTER),
            vad_min_silence_ms=_parse_int_env(
                "VST_VAD_MIN_SILENCE_MS",
                DEFAULT_VAD_MIN_SILENCE_MS,
                minimum=50,
                maximum=5000,
            ),
            vad_max_speech_sec=_parse_float_env(
                "VST_VAD_MAX_SPEECH_SEC",
                DEFAULT_VAD_MAX_SPEECH_SEC,
                minimum=1.0,
                maximum=60.0,
            ),
            vad_threshold=_parse_float_env(
                "VST_VAD_THRESHOLD",
                DEFAULT_VAD_THRESHOLD,
                minimum=0.05,
                maximum=0.95,
            ),
            text_lang_filter=_parse_bool_env("VST_TEXT_LANG_FILTER", DEFAULT_TEXT_LANG_FILTER),
            separation_mode=_parse_separation_mode_env(),
            text_lang_min_confidence=_parse_float_env(
                "VST_TEXT_LANG_MIN_CONF",
                DEFAULT_TEXT_LANG_MIN_CONFIDENCE,
                minimum=0.0,
                maximum=1.0,
            ),
            text_lang_min_words=_parse_int_env(
                "VST_TEXT_LANG_MIN_WORDS",
                DEFAULT_TEXT_LANG_MIN_WORDS,
                minimum=1,
                maximum=50,
            ),
            text_lang_veto_confidence=_parse_float_env(
                "VST_TEXT_LANG_VETO_CONF",
                DEFAULT_TEXT_LANG_VETO_CONFIDENCE,
                minimum=0.0,
                maximum=1.0,
            ),
            text_lang_veto_min_words=_parse_int_env(
                "VST_TEXT_LANG_VETO_MIN_WORDS",
                DEFAULT_TEXT_LANG_VETO_MIN_WORDS,
                minimum=1,
                maximum=50,
            ),
            min_lang_probability=_parse_float_env(
                "VST_MIN_LANG_PROB",
                DEFAULT_MIN_LANG_PROBABILITY,
                minimum=0.0,
                maximum=1.0,
            ),
            max_no_speech_prob=_parse_float_env(
                "VST_MAX_NO_SPEECH_PROB",
                DEFAULT_MAX_NO_SPEECH_PROB,
                minimum=0.0,
                maximum=1.0,
            ),
            min_segment_duration_sec=_parse_float_env(
                "VST_MIN_SEGMENT_DURATION_SEC",
                DEFAULT_MIN_SEGMENT_DURATION_SEC,
                minimum=0.0,
                maximum=5.0,
            ),
            window_overlap_sec=_parse_float_env(
                "VST_WINDOW_OVERLAP_SEC",
                DEFAULT_WINDOW_OVERLAP_SEC,
                minimum=0.0,
                maximum=MAX_WINDOW_OVERLAP_SEC,
            ),
            dedup_time_tolerance_sec=_parse_float_env(
                "VST_DEDUP_TIME_TOLERANCE_SEC",
                DEFAULT_DEDUP_TIME_TOLERANCE_SEC,
                minimum=0.0,
                maximum=10.0,
            ),
            dedup_similarity_threshold=_parse_float_env(
                "VST_DEDUP_SIMILARITY_THRESHOLD",
                DEFAULT_DEDUP_SIMILARITY_THRESHOLD,
                minimum=0.5,
                maximum=1.0,
            ),
            translator_backend=translator_backend,
            max_loaded_translators=_parse_int_env(
                "VST_MAX_LOADED_TRANSLATORS",
                DEFAULT_MAX_LOADED_TRANSLATORS,
                minimum=1,
                maximum=16,
            ),
            model_cache_dir=model_cache_dir,
            translation_models=translation_models,
        )
