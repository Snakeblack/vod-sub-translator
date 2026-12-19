import { isBuiltInTranslationPair } from '../core/preferences';
import { ProviderError } from '../core/provider';
import type { SubtitleCue, WindowRequest } from '../core/types';
import { splitSpeechChunks } from './speech-chunks';

/** Mono PCM that covers exactly one window. */
export interface WindowAudio {
  samples: Float32Array;
  sampleRate: number;
}

/** A recognized phrase, timed from the start of the audio it was read from. */
export interface RecognizedSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface SpeechRecognizer {
  detectLanguage(samples: Float32Array): Promise<string>;
  transcribe(samples: Float32Array, language: string): Promise<RecognizedSegment[]>;
}

export interface TextTranslator {
  translate(texts: string[], sourceLang: string, targetLang: string): Promise<string[]>;
}

export interface WindowEngineDeps {
  loadAudio(request: WindowRequest, signal?: AbortSignal): Promise<WindowAudio>;
  recognizer: SpeechRecognizer;
  translator: TextTranslator;
}

const HAS_WORD = /[\p{L}\p{N}]/u;
const MIN_CUE_DURATION_SEC = 0.05;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ProviderError('aborted', 'Request was cancelled');
  }
}

/** Cuts decoded audio down to the window, given the VOD time at which the audio starts. */
export function trimToWindow(
  samples: Float32Array,
  sampleRate: number,
  audioStartSec: number,
  request: Pick<WindowRequest, 'windowStartSec' | 'windowEndSec'>,
): Float32Array {
  const from = Math.max(0, Math.round((request.windowStartSec - audioStartSec) * sampleRate));
  const to = Math.min(
    samples.length,
    Math.round((request.windowEndSec - audioStartSec) * sampleRate),
  );
  return to > from ? samples.subarray(from, to) : new Float32Array(0);
}

/**
 * Produces the cues of one window in three steps: recognition with the language detected
 * per speech chunk, the source-language filter, and translation that keeps cue times.
 */
export async function processWindow(
  request: WindowRequest,
  deps: WindowEngineDeps,
  signal?: AbortSignal,
): Promise<SubtitleCue[]> {
  const { sourceLang, targetLang, sourceOnly, windowStartSec, windowEndSec } = request;
  if (!isBuiltInTranslationPair(sourceLang, targetLang)) {
    throw new ProviderError(
      'unsupported_language_pair',
      `No translation model is available for language pair ${sourceLang}->${targetLang}`,
    );
  }

  throwIfAborted(signal);
  const audio = await deps.loadAudio(request, signal);
  const cues: SubtitleCue[] = [];
  for (const chunk of splitSpeechChunks(audio.samples, audio.sampleRate)) {
    throwIfAborted(signal);
    const samples = audio.samples.subarray(chunk.startSample, chunk.endSample);
    const detectedLang = await deps.recognizer.detectLanguage(samples);
    if (sourceOnly && detectedLang !== sourceLang) {
      continue;
    }
    throwIfAborted(signal);
    const chunkStartSec = windowStartSec + chunk.startSample / audio.sampleRate;
    for (const segment of await deps.recognizer.transcribe(samples, detectedLang)) {
      const text = segment.text.trim();
      const startSec = Math.max(windowStartSec, chunkStartSec + segment.startSec);
      const endSec = Math.min(windowEndSec, chunkStartSec + segment.endSec);
      if (
        HAS_WORD.test(text) &&
        Number.isFinite(startSec) &&
        Number.isFinite(endSec) &&
        endSec - startSec >= MIN_CUE_DURATION_SEC
      ) {
        cues.push({ startSec, endSec, text, detectedLang });
      }
    }
  }

  // Speech already in the target language, or in a language the loaded pair cannot read,
  // stays as recognized; only the source language goes through the translator.
  const translatable = cues.filter(
    (cue) => cue.detectedLang === sourceLang && sourceLang !== targetLang,
  );
  if (translatable.length > 0) {
    throwIfAborted(signal);
    const translated = await deps.translator.translate(
      translatable.map((cue) => cue.text),
      sourceLang,
      targetLang,
    );
    translatable.forEach((cue, index) => {
      const text = translated[index]?.trim();
      if (text) {
        cue.text = text;
      }
    });
  }
  return cues.sort((a, b) => a.startSec - b.startSec);
}
