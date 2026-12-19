import { describe, expect, it } from 'vitest';
import type { WindowRequest } from '../src/core/types';
import {
  processWindow,
  trimToWindow,
  type RecognizedSegment,
  type WindowEngineDeps,
} from '../src/offscreen/engine';

const RATE = 16000;
const REQUEST: WindowRequest = {
  vodId: '123456',
  windowStartSec: 60,
  windowEndSec: 90,
  sourceLang: 'en',
  targetLang: 'es',
  sourceOnly: true,
};

/** Loud stretches carry speech; the amplitude of a stretch tells the fake recognizer its language. */
const LANG_BY_AMPLITUDE: Array<[number, string]> = [
  [0.2, 'en'],
  [0.4, 'ko'],
  [0.6, 'es'],
];

function audio(stretches: Array<[number, number]>): Float32Array {
  const samples = new Float32Array(stretches.reduce((sum, [sec]) => sum + sec * RATE, 0));
  let offset = 0;
  for (const [sec, amplitude] of stretches) {
    samples.fill(amplitude, offset, offset + sec * RATE);
    offset += sec * RATE;
  }
  return samples;
}

function languageOf(samples: Float32Array): string {
  const peak = samples.reduce((max, sample) => Math.max(max, sample), 0);
  return LANG_BY_AMPLITUDE.find(([amplitude]) => Math.abs(amplitude - peak) < 0.05)?.[1] ?? 'xx';
}

interface Harness extends WindowEngineDeps {
  transcribed: string[];
  translatedBatches: Array<{ texts: string[]; pair: string }>;
}

function harness(
  samples: Float32Array,
  segmentsFor: (language: string) => RecognizedSegment[] = (language) => [
    { startSec: 0.2, endSec: 1.2, text: ` ${language} one ` },
    { startSec: 1.4, endSec: 2, text: `${language} two` },
  ],
): Harness {
  const transcribed: string[] = [];
  const translatedBatches: Harness['translatedBatches'] = [];
  return {
    transcribed,
    translatedBatches,
    loadAudio: async () => ({ samples, sampleRate: RATE }),
    recognizer: {
      detectLanguage: async (chunk) => languageOf(chunk),
      transcribe: async (chunk, language) => {
        transcribed.push(language);
        expect(languageOf(chunk)).toBe(language);
        return segmentsFor(language);
      },
    },
    translator: {
      translate: async (texts, sourceLang, targetLang) => {
        translatedBatches.push({ texts, pair: `${sourceLang}->${targetLang}` });
        return texts.map((text) => `[${targetLang}] ${text}`);
      },
    },
  };
}

// Source language at 2 s, another language at 8 s, silence, the target language at 16 s.
const MIXED = audio([[2, 0], [3, 0.2], [3, 0], [3, 0.4], [5, 0], [3, 0.6], [11, 0]]);

describe('processWindow', () => {
  it('keeps only the source language with the filter on and translates it with its times intact', async () => {
    const deps = harness(MIXED);

    const cues = await processWindow(REQUEST, deps);

    expect(deps.transcribed).toEqual(['en']);
    expect(deps.translatedBatches).toEqual([{ texts: ['en one', 'en two'], pair: 'en->es' }]);
    expect(cues.map((cue) => cue.text)).toEqual(['[es] en one', '[es] en two']);
    expect(cues.every((cue) => cue.detectedLang === 'en')).toBe(true);
    const [first, second] = cues as [(typeof cues)[0], (typeof cues)[0]];
    // The chunk starts just before 62 s (window start 60 s + 2 s of silence, minus padding).
    expect(first.startSec).toBeGreaterThan(61.9);
    expect(first.startSec).toBeLessThan(62.25);
    expect(first.endSec - first.startSec).toBeCloseTo(1, 5);
    expect(second.startSec - first.startSec).toBeCloseTo(1.2, 5);
    expect(second.endSec - second.startSec).toBeCloseTo(0.6, 5);
  });

  it('keeps every language with the filter off and translates only the source language', async () => {
    const deps = harness(MIXED);

    const cues = await processWindow({ ...REQUEST, sourceOnly: false }, deps);

    expect(deps.transcribed).toEqual(['en', 'ko', 'es']);
    expect(deps.translatedBatches).toEqual([{ texts: ['en one', 'en two'], pair: 'en->es' }]);
    expect(cues.map((cue) => [cue.detectedLang, cue.text])).toEqual([
      ['en', '[es] en one'],
      ['en', '[es] en two'],
      ['ko', 'ko one'],
      ['ko', 'ko two'],
      ['es', 'es one'],
      ['es', 'es two'],
    ]);
    for (let index = 1; index < cues.length; index += 1) {
      expect(cues[index]?.startSec).toBeGreaterThan(cues[index - 1]?.startSec ?? Infinity);
    }
  });

  it('returns no cues and loads no translator for a silent window', async () => {
    const deps = harness(audio([[30, 0]]));

    expect(await processWindow(REQUEST, deps)).toEqual([]);
    expect(deps.transcribed).toEqual([]);
    expect(deps.translatedBatches).toEqual([]);
  });

  it('does not translate when source and target language are the same', async () => {
    const deps = harness(MIXED);

    const cues = await processWindow({ ...REQUEST, targetLang: 'en' }, deps);

    expect(deps.translatedBatches).toEqual([]);
    expect(cues.map((cue) => cue.text)).toEqual(['en one', 'en two']);
  });

  it('drops punctuation-only text, clamps cues to the window and drops what falls outside', async () => {
    const deps = harness(audio([[27, 0], [3, 0.2]]), () => [
      { startSec: 0.1, endSec: 0.9, text: '...' },
      { startSec: 1, endSec: 9, text: 'runs past the window' },
      { startSec: 12, endSec: 14, text: 'after the window' },
      { startSec: Number.NaN, endSec: 2, text: 'broken' },
    ]);

    const cues = await processWindow(REQUEST, deps);

    expect(cues.map((cue) => cue.text)).toEqual(['[es] runs past the window']);
    expect(cues[0]?.endSec).toBe(90);
  });

  it('refuses a pair without a translation model before fetching any audio', async () => {
    const deps = harness(MIXED);
    let loaded = false;
    deps.loadAudio = async () => {
      loaded = true;
      return { samples: MIXED, sampleRate: RATE };
    };

    await expect(
      processWindow({ ...REQUEST, sourceLang: 'ja', targetLang: 'es' }, deps),
    ).rejects.toMatchObject({ code: 'unsupported_language_pair' });
    expect(loaded).toBe(false);
  });

  it('stops between chunks once the window is cancelled', async () => {
    const controller = new AbortController();
    const deps = harness(MIXED);
    const detect = deps.recognizer.detectLanguage;
    deps.recognizer.detectLanguage = async (chunk) => {
      controller.abort();
      return detect(chunk);
    };

    await expect(
      processWindow({ ...REQUEST, sourceOnly: false }, deps, controller.signal),
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(deps.transcribed).toEqual([]);
  });
});

describe('trimToWindow', () => {
  it('cuts audio that starts before the window and ends after it down to the window', () => {
    const samples = Float32Array.from({ length: 50 * RATE }, (_, index) => index);

    const trimmed = trimToWindow(samples, RATE, 50, REQUEST);

    expect(trimmed.length).toBe(30 * RATE);
    expect(trimmed[0]).toBe(10 * RATE);
  });

  it('returns what exists when the audio is shorter than the window, and nothing when it misses it', () => {
    const samples = new Float32Array(15 * RATE);

    expect(trimToWindow(samples, RATE, 60, REQUEST).length).toBe(15 * RATE);
    expect(trimToWindow(samples, RATE, 0, REQUEST).length).toBe(0);
  });
});
