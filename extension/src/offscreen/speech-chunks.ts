export interface SpeechChunk {
  startSample: number;
  endSample: number;
}

export interface SpeechChunkOptions {
  frameMs?: number;
  /** Frames quieter than this RMS are silence whatever the loudness of the window. */
  minRms?: number;
  /** A frame is speech when its RMS reaches this share of the loud frames of the window. */
  relativeThreshold?: number;
  minSpeechMs?: number;
  minSilenceMs?: number;
  padMs?: number;
  /** Whisper reads at most 30 s at once. */
  maxChunkSec?: number;
}

const DEFAULTS: Required<SpeechChunkOptions> = {
  frameMs: 30,
  minRms: 0.004,
  relativeThreshold: 0.1,
  minSpeechMs: 250,
  minSilenceMs: 400,
  padMs: 150,
  maxChunkSec: 28,
};

/**
 * Splits mono PCM into the stretches that carry sound, by frame energy, so each one gets
 * its own language detection and never exceeds what the recognizer reads in one pass.
 */
export function splitSpeechChunks(
  samples: Float32Array,
  sampleRate: number,
  options: SpeechChunkOptions = {},
): SpeechChunk[] {
  const config = { ...DEFAULTS, ...options };
  const frameSize = Math.max(1, Math.round((sampleRate * config.frameMs) / 1000));
  const frameCount = Math.floor(samples.length / frameSize);
  if (frameCount === 0) {
    return [];
  }

  const rms = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let sum = 0;
    const frameStart = frame * frameSize;
    for (let index = frameStart; index < frameStart + frameSize; index += 1) {
      const sample = samples[index] ?? 0;
      sum += sample * sample;
    }
    rms[frame] = Math.sqrt(sum / frameSize);
  }
  const loud = Float32Array.from(rms).sort()[Math.floor((frameCount - 1) * 0.95)] ?? 0;
  const threshold = Math.max(config.minRms, config.relativeThreshold * loud);
  const toFrames = (ms: number): number => Math.max(1, Math.round(ms / config.frameMs));

  let runs: Array<[number, number]> = [];
  let runStart = -1;
  for (let frame = 0; frame <= frameCount; frame += 1) {
    const isSpeech = frame < frameCount && (rms[frame] ?? 0) >= threshold;
    if (isSpeech && runStart < 0) {
      runStart = frame;
    } else if (!isSpeech && runStart >= 0) {
      runs.push([runStart, frame]);
      runStart = -1;
    }
  }

  runs = mergeCloseRuns(runs, toFrames(config.minSilenceMs));
  const minSpeechFrames = toFrames(config.minSpeechMs);
  const padFrames = toFrames(config.padMs);
  runs = runs
    .filter(([start, end]) => end - start >= minSpeechFrames)
    .map(([start, end]): [number, number] => [
      Math.max(0, start - padFrames),
      Math.min(frameCount, end + padFrames),
    ]);
  runs = mergeCloseRuns(runs, 1);

  const maxFrames = Math.max(1, Math.floor((config.maxChunkSec * 1000) / config.frameMs));
  const chunks: SpeechChunk[] = [];
  for (const [runStartFrame, runEndFrame] of runs) {
    let start = runStartFrame;
    while (runEndFrame - start > maxFrames) {
      const cut = quietestFrame(rms, start + Math.floor(maxFrames * 0.6), start + maxFrames);
      chunks.push({ startSample: start * frameSize, endSample: cut * frameSize });
      start = cut;
    }
    chunks.push({
      startSample: start * frameSize,
      endSample: runEndFrame === frameCount ? samples.length : runEndFrame * frameSize,
    });
  }
  return chunks;
}

function mergeCloseRuns(runs: Array<[number, number]>, minGap: number): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const run of runs) {
    const previous = merged[merged.length - 1];
    if (previous && run[0] - previous[1] < minGap) {
      previous[1] = Math.max(previous[1], run[1]);
    } else {
      merged.push([run[0], run[1]]);
    }
  }
  return merged;
}

function quietestFrame(rms: Float32Array, from: number, to: number): number {
  let quietest = from;
  for (let frame = from; frame < to; frame += 1) {
    if ((rms[frame] ?? 0) < (rms[quietest] ?? 0)) {
      quietest = frame;
    }
  }
  return Math.max(from, quietest);
}
