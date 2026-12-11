"""Domain data structures and typed errors for the multilingual GPU pipeline."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from vod_sub_service.api.schemas import SubtitleCue

ComputeDevice = Literal["cuda", "cpu"]
DevicePreference = Literal["auto", "cuda", "cpu"]
TranslatorBackend = Literal["auto", "ctranslate2", "transformers"]


class PipelineError(Exception):
    """Base typed domain error raised by the multilingual STT/translation pipeline."""

    def __init__(self, code: str, message: str, http_status: int) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.http_status = http_status


class UnsupportedLanguagePairError(PipelineError):
    """Raised when no local translation model is configured for source_lang -> target_lang."""

    def __init__(
        self,
        message: str = "No translation model is configured for the requested language pair",
    ) -> None:
        super().__init__(code="unsupported_language_pair", message=message, http_status=422)


class PipelineUnavailableError(PipelineError):
    """Raised when ML runtime, forced CUDA device, or model loading is unavailable."""

    def __init__(
        self,
        message: str = "Multilingual transcription or translation pipeline is unavailable",
    ) -> None:
        super().__init__(code="pipeline_unavailable", message=message, http_status=503)


class PipelineExecutionError(PipelineError):
    """Raised when runtime STT or translation inference fails unexpectedly."""

    def __init__(
        self,
        message: str = "Multilingual pipeline failed while processing audio window",
    ) -> None:
        super().__init__(code="pipeline_execution_failed", message=message, http_status=500)


@dataclass(frozen=True)
class TranscribedSegment:
    """One transcribed speech segment with VOD-absolute timestamps and language metadata."""

    start_sec: float
    end_sec: float
    text: str
    detected_lang: str
    lang_probability: float
    no_speech_prob: float = 0.0
    avg_logprob: float = 0.0


@dataclass(frozen=True)
class PipelineMetrics:
    """Per-stage timings and segment counters emitted to structured logs."""

    device: ComputeDevice
    transcribe_ms: float
    filter_ms: float
    translate_ms: float
    deduplicate_ms: float
    segments_total: int
    segments_retained: int
    segments_filtered: int
    cues_deduplicated: int


@dataclass(frozen=True)
class PipelineWindowResult:
    """Structured pipeline output carrying final cues and per-stage observability metrics."""

    cues: list[SubtitleCue]
    metrics: PipelineMetrics
