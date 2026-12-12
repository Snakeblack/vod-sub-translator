"""Multilingual GPU transcription, language filtering, OPUS-MT translation, and deduplication."""

from vod_sub_service.pipeline.config import (
    DEFAULT_TRANSLATION_MODELS,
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
from vod_sub_service.pipeline.processor import MultilingualPipelineProcessor
from vod_sub_service.pipeline.transcriber import (
    FasterWhisperTranscriber,
    SpeechTranscriber,
    load_pcm16_mono_wav,
    preload_cuda_libraries,
    probe_cuda_available,
    resolve_compute_device,
    resolve_whisper_compute_type,
)
from vod_sub_service.pipeline.translator import (
    OpusMTTranslator,
    PairTranslatorBackend,
    TextTranslator,
    is_ctranslate2_model_dir,
)
from vod_sub_service.pipeline.types import (
    ComputeDevice,
    DevicePreference,
    PipelineError,
    PipelineExecutionError,
    PipelineMetrics,
    PipelineUnavailableError,
    PipelineWindowResult,
    TranscribedSegment,
    TranslatorBackend,
    UnsupportedLanguagePairError,
)

__all__ = [
    "ComputeDevice",
    "DEFAULT_TRANSLATION_MODELS",
    "DevicePreference",
    "FasterWhisperTranscriber",
    "MultilingualPipelineProcessor",
    "OpusMTTranslator",
    "PairTranslatorBackend",
    "PipelineConfig",
    "PipelineError",
    "PipelineExecutionError",
    "PipelineMetrics",
    "PipelineUnavailableError",
    "PipelineWindowResult",
    "SpeechTranscriber",
    "TextTranslator",
    "TranscribedSegment",
    "TranslatorBackend",
    "UNDETERMINED_LANG",
    "UnsupportedLanguagePairError",
    "assign_and_clamp_segments_to_window",
    "deduplicate_across_boundary",
    "deduplicate_cues",
    "default_model_cache_dir",
    "filter_transcribed_segments",
    "is_ctranslate2_model_dir",
    "load_pcm16_mono_wav",
    "normalize_cue_text",
    "normalize_for_dedup",
    "normalize_language_code",
    "parse_translation_models_json",
    "preload_cuda_libraries",
    "probe_cuda_available",
    "resolve_compute_device",
    "resolve_whisper_compute_type",
    "text_similarity",
    "validate_model_spec",
]
