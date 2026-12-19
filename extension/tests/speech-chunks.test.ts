import { describe, expect, it } from 'vitest';
import { splitSpeechChunks } from '../src/offscreen/speech-chunks';

const RATE = 16000;

/** Builds mono PCM from [seconds, amplitude] stretches of a 220 Hz tone. */
function audio(stretches: Array<[number, number]>): Float32Array {
  const total = stretches.reduce((sum, [seconds]) => sum + Math.round(seconds * RATE), 0);
  const samples = new Float32Array(total);
  let offset = 0;
  for (const [seconds, amplitude] of stretches) {
    const length = Math.round(seconds * RATE);
    for (let index = 0; index < length; index += 1) {
      samples[offset + index] = amplitude * Math.sin((2 * Math.PI * 220 * index) / RATE);
    }
    offset += length;
  }
  return samples;
}

function seconds(chunks: ReturnType<typeof splitSpeechChunks>): Array<[number, number]> {
  return chunks.map((chunk) => [chunk.startSample / RATE, chunk.endSample / RATE]);
}

describe('splitSpeechChunks', () => {
  it('returns one padded chunk per stretch of sound separated by silence', () => {
    const chunks = seconds(
      splitSpeechChunks(audio([[1, 0], [2, 0.3], [1.5, 0], [3, 0.2], [1, 0]]), RATE),
    );

    expect(chunks).toHaveLength(2);
    const [first, second] = chunks as [[number, number], [number, number]];
    expect(first[0]).toBeGreaterThanOrEqual(0.8);
    expect(first[0]).toBeLessThanOrEqual(1);
    expect(first[1]).toBeGreaterThanOrEqual(3);
    expect(first[1]).toBeLessThanOrEqual(3.2);
    expect(second[0]).toBeGreaterThanOrEqual(4.3);
    expect(second[0]).toBeLessThanOrEqual(4.5);
    expect(second[1]).toBeGreaterThanOrEqual(7.5);
    expect(second[1]).toBeLessThanOrEqual(7.7);
  });

  it('returns nothing for silence, for near-silent noise and for an empty buffer', () => {
    expect(splitSpeechChunks(audio([[5, 0]]), RATE)).toEqual([]);
    expect(splitSpeechChunks(audio([[5, 0.001]]), RATE)).toEqual([]);
    expect(splitSpeechChunks(new Float32Array(0), RATE)).toEqual([]);
  });

  it('bridges short pauses and drops clicks shorter than the minimum speech length', () => {
    const chunks = seconds(
      splitSpeechChunks(
        audio([[0.5, 0], [1, 0.3], [0.2, 0], [1, 0.3], [2, 0], [0.09, 0.3], [2, 0]]),
        RATE,
      ),
    );

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.[0]).toBeLessThanOrEqual(0.5);
    expect(chunks[0]?.[1]).toBeGreaterThanOrEqual(2.7);
    expect(chunks[0]?.[1]).toBeLessThanOrEqual(2.9);
  });

  it('cuts continuous sound into chunks no longer than the limit, at its quietest frame', () => {
    const samples = audio([[20, 0.3], [0.3, 0.05], [39.7, 0.3]]);
    const chunks = splitSpeechChunks(samples, RATE);

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect((chunk.endSample - chunk.startSample) / RATE).toBeLessThanOrEqual(28);
    }
    expect(chunks[0]?.startSample).toBe(0);
    expect(chunks.at(-1)?.endSample).toBe(samples.length);
    for (let index = 1; index < chunks.length; index += 1) {
      expect(chunks[index]?.startSample).toBe(chunks[index - 1]?.endSample);
    }
    const firstCut = (chunks[0]?.endSample ?? 0) / RATE;
    expect(firstCut).toBeGreaterThanOrEqual(20);
    expect(firstCut).toBeLessThanOrEqual(20.3);
  });
});
