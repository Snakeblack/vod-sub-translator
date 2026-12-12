"""End-to-end multilingual window processor: transcribe, filter, translate, deduplicate."""

from __future__ import annotations

import math
import time

from vod_sub_service.api.schemas import SubtitleCue, WindowRequest
from vod_sub_service.audio.extractor import ExtractedAudioWindow
from vod_sub_service.pipeline.config import PipelineConfig
from vod_sub_service.pipeline.deduplication import (
    assign_and_clamp_segments_to_window,
    deduplicate_cues,
)
from vod_sub_service.pipeline.filtering import filter_transcribed_segments, normalize_cue_text
from vod_sub_service.pipeline.text_language import (
    LinguaTextLanguageDetector,
    TextLanguageDetector,
    candidate_languages,
)
from vod_sub_service.pipeline.transcriber import FasterWhisperTranscriber, SpeechTranscriber
from vod_sub_service.pipeline.translator import OpusMTTranslator, TextTranslator
from vod_sub_service.pipeline.types import (
    ComputeDevice,
    PipelineExecutionError,
    PipelineMetrics,
    PipelineWindowResult,
    TranscribedSegment,
    UnsupportedLanguagePairError,
)


def _select_window_owned_raw_segments(
    segments: list[TranscribedSegment],
    *,
    window_start_sec: float,
    window_end_sec: float,
) -> list[TranscribedSegment]:
    """Keep raw segments whose midpoint falls in [window_start_sec, window_end_sec)."""
    owned: list[TranscribedSegment] = []
    for seg in segments:
        if not math.isfinite(seg.start_sec) or not math.isfinite(seg.end_sec):
            owned.append(seg)
            continue
        if seg.end_sec <= seg.start_sec:
            owned.append(seg)
            continue
        midpoint = (seg.start_sec + seg.end_sec) / 2.0
        if window_start_sec <= midpoint < window_end_sec:
            owned.append(seg)
    return owned


class MultilingualPipelineProcessor:
    """Phase 3 processor: faster-whisper STT -> source_lang filter -> OPUS-MT -> dedup."""

    supports_source_lang_filter: bool = True

    def __init__(
        self,
        config: PipelineConfig | None = None,
        *,
        transcriber: SpeechTranscriber | None = None,
        translator: TextTranslator | None = None,
        text_language_detector: TextLanguageDetector | None = None,
    ) -> None:
        self._config = config or PipelineConfig()
        self._transcriber: SpeechTranscriber = transcriber or FasterWhisperTranscriber(
            config=self._config,
        )
        self._translator: TextTranslator = translator or OpusMTTranslator(
            config=self._config,
        )
        self._text_language_detector: TextLanguageDetector | None = (
            (text_language_detector or LinguaTextLanguageDetector())
            if self._config.text_lang_filter
            else None
        )
        self._pipeline_id = self._config.build_pipeline_id()

    @property
    def config(self) -> PipelineConfig:
        return self._config

    @property
    def pipeline_id(self) -> str:
        return self._pipeline_id

    @property
    def window_overlap_sec(self) -> float:
        return self._config.window_overlap_sec

    @property
    def device(self) -> ComputeDevice:
        return self._transcriber.device

    def is_available(self) -> bool:
        """Return True when both speech transcription and translation runtimes are ready."""
        return self._transcriber.is_available() and self._translator.is_available()

    def validate_request(self, request: WindowRequest) -> None:
        """Fail fast before audio extraction if the requested language pair has no model."""
        if not self._translator.supports_pair(request.source_lang, request.target_lang):
            raise UnsupportedLanguagePairError(
                f"No translation model is configured for language pair "
                f"{request.source_lang}->{request.target_lang}"
            )

    def _translate_segments(
        self,
        segments: list[TranscribedSegment],
        *,
        target_lang: str,
        source_only: bool,
    ) -> list[SubtitleCue]:
        if not segments:
            return []

        translated_texts: list[str] = [""] * len(segments)
        grouped_indices: dict[str, list[int]] = {}
        for idx, seg in enumerate(segments):
            if seg.detected_lang == target_lang:
                translated_texts[idx] = seg.text
            elif self._translator.supports_pair(seg.detected_lang, target_lang):
                grouped_indices.setdefault(seg.detected_lang, []).append(idx)
            elif source_only:
                raise UnsupportedLanguagePairError(
                    f"No translation model is configured for language pair "
                    f"{seg.detected_lang}->{target_lang}"
                )
            else:
                # In all-languages mode, retain unmapped secondary languages untranslated.
                translated_texts[idx] = seg.text

        for seg_lang, indices in grouped_indices.items():
            batch_inputs = [segments[idx].text for idx in indices]
            batch_outputs = self._translator.translate_batch(
                batch_inputs,
                source_lang=seg_lang,
                target_lang=target_lang,
            )
            if len(batch_outputs) != len(indices):
                raise PipelineExecutionError(
                    "Local translator returned mismatched cue count for segment batch"
                )
            for idx, translated in zip(indices, batch_outputs, strict=True):
                translated_texts[idx] = translated

        cues: list[SubtitleCue] = []
        for seg, raw_translated in zip(segments, translated_texts, strict=True):
            clean_text = normalize_cue_text(raw_translated)
            if not clean_text:
                continue
            cues.append(
                SubtitleCue(
                    start_sec=seg.start_sec,
                    end_sec=seg.end_sec,
                    text=clean_text,
                    detected_lang=seg.detected_lang,
                )
            )
        return cues

    def process_window_with_metrics(
        self,
        audio: ExtractedAudioWindow,
        request: WindowRequest,
    ) -> PipelineWindowResult:
        """Run multilingual STT, language filter, OPUS-MT translation, and boundary dedup."""
        self.validate_request(request)
        if not audio.audio_path.is_file():
            raise PipelineExecutionError("Extracted audio file missing during window processing")

        transcribe_started = time.perf_counter()
        raw_segments = self._transcriber.transcribe_window(
            audio,
            source_lang=request.source_lang,
            source_only=request.source_only,
        )
        transcribe_ms = (time.perf_counter() - transcribe_started) * 1000.0

        filter_started = time.perf_counter()
        window_owned_raw = _select_window_owned_raw_segments(
            raw_segments,
            window_start_sec=float(request.window_start_sec),
            window_end_sec=float(request.window_end_sec),
        )
        text_lang_detect = None
        if self._text_language_detector is not None and request.source_only:
            detector = self._text_language_detector
            candidates = candidate_languages(
                self._config.translation_models,
                extra=(request.source_lang, request.target_lang),
            )

            def text_lang_detect(text: str) -> tuple[str, float] | None:
                return detector.detect(text, candidates)

        filtered_segments, filtered_count = filter_transcribed_segments(
            window_owned_raw,
            source_lang=request.source_lang,
            source_only=request.source_only,
            min_lang_probability=self._config.min_lang_probability,
            max_no_speech_prob=self._config.max_no_speech_prob,
            min_segment_duration_sec=self._config.min_segment_duration_sec,
            text_lang_detect=text_lang_detect,
            text_min_confidence=self._config.text_lang_min_confidence,
            text_min_words=self._config.text_lang_min_words,
            text_veto_confidence=self._config.text_lang_veto_confidence,
            text_veto_min_words=self._config.text_lang_veto_min_words,
        )
        clamped_segments = assign_and_clamp_segments_to_window(
            filtered_segments,
            window_start_sec=float(request.window_start_sec),
            window_end_sec=float(request.window_end_sec),
        )
        filter_ms = (time.perf_counter() - filter_started) * 1000.0

        translate_started = time.perf_counter()
        translated_cues = self._translate_segments(
            clamped_segments,
            target_lang=request.target_lang,
            source_only=request.source_only,
        )
        translate_ms = (time.perf_counter() - translate_started) * 1000.0

        dedup_started = time.perf_counter()
        deduped_cues, cues_deduplicated = deduplicate_cues(
            translated_cues,
            time_tolerance_sec=self._config.dedup_time_tolerance_sec,
            similarity_threshold=self._config.dedup_similarity_threshold,
        )
        deduplicate_ms = (time.perf_counter() - dedup_started) * 1000.0

        metrics = PipelineMetrics(
            device=self.device,
            transcribe_ms=round(transcribe_ms, 2),
            filter_ms=round(filter_ms, 2),
            translate_ms=round(translate_ms, 2),
            deduplicate_ms=round(deduplicate_ms, 2),
            segments_total=len(window_owned_raw),
            segments_retained=len(clamped_segments),
            segments_filtered=filtered_count + (len(filtered_segments) - len(clamped_segments)),
            cues_deduplicated=cues_deduplicated,
        )
        return PipelineWindowResult(cues=deduped_cues, metrics=metrics)

    def process_window(
        self,
        audio: ExtractedAudioWindow,
        request: WindowRequest,
    ) -> list[SubtitleCue]:
        """Process one audio window and return translated, deduplicated subtitle cues."""
        return self.process_window_with_metrics(audio, request).cues
