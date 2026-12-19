import { ProviderError } from '../core/provider';
import { BROWSER_ENGINE_UNAVAILABLE } from '../core/provider-selector';
import type { SubtitleCue, WindowRequest } from '../core/types';
import { processWindow, trimToWindow, type WindowAudio } from './engine';
import {
  ENGINE_MESSAGE_TARGET,
  type EngineAvailability,
  type EngineRequestMessage,
  type EngineResponse,
} from './messages';
import {
  OpusMtTranslator,
  RECOGNIZER_SAMPLE_RATE,
  WhisperRecognizer,
  configureRuntime,
} from './models';
import { extractAdtsFromTs } from './ts-demux';
import { TwitchAudioSource } from './twitch-audio';

configureRuntime(chrome.runtime.getURL('ort/'));

const audioSource = new TwitchAudioSource();
const recognizer = new WhisperRecognizer();
const translator = new OpusMtTranslator();
const inFlight = new Map<string, AbortController>();
/** One window at a time: the models share one GPU. */
let queue: Promise<unknown> = Promise.resolve();

async function checkAvailability(): Promise<EngineAvailability> {
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (!gpu) {
    return { available: false, reason: 'This browser does not expose WebGPU' };
  }
  try {
    return (await gpu.requestAdapter())
      ? { available: true }
      : { available: false, reason: 'No WebGPU adapter is available on this machine' };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : 'WebGPU adapter request failed',
    };
  }
}

async function loadAudio(request: WindowRequest, signal?: AbortSignal): Promise<WindowAudio> {
  const { segments, startSec } = await audioSource.fetchWindowSegments(
    request.vodId,
    request.windowStartSec,
    request.windowEndSec,
    signal,
  );
  if (segments.length === 0) {
    return { samples: new Float32Array(0), sampleRate: RECOGNIZER_SAMPLE_RATE };
  }
  let decoded: AudioBuffer;
  try {
    const streams = segments.map(extractAdtsFromTs);
    const adts = new Uint8Array(streams.reduce((sum, stream) => sum + stream.length, 0));
    let offset = 0;
    for (const stream of streams) {
      adts.set(stream, offset);
      offset += stream.length;
    }
    // Decoding in a 16 kHz context resamples to the rate the recognizer reads.
    decoded = await new OfflineAudioContext(1, 1, RECOGNIZER_SAMPLE_RATE).decodeAudioData(
      adts.buffer,
    );
  } catch (error) {
    throw new ProviderError(
      'audio_extraction_failed',
      `Audio of the window could not be decoded: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }
  const mono = new Float32Array(decoded.length);
  for (let channel = 0; channel < decoded.numberOfChannels; channel += 1) {
    const data = decoded.getChannelData(channel);
    for (let index = 0; index < mono.length; index += 1) {
      mono[index] = (mono[index] ?? 0) + (data[index] ?? 0) / decoded.numberOfChannels;
    }
  }
  return {
    samples: trimToWindow(mono, decoded.sampleRate, startSec, request),
    sampleRate: decoded.sampleRate,
  };
}

async function runWindow(request: WindowRequest, signal: AbortSignal): Promise<SubtitleCue[]> {
  const availability = await checkAvailability();
  if (!availability.available) {
    throw new ProviderError(
      BROWSER_ENGINE_UNAVAILABLE,
      availability.reason ?? 'Browser engine is unavailable',
    );
  }
  return processWindow(request, { loadAudio, recognizer, translator }, signal);
}

function toErrorResponse(error: unknown): EngineResponse<never> {
  if (error instanceof ProviderError) {
    return { ok: false, error: { code: error.code, message: error.message } };
  }
  return {
    ok: false,
    error: {
      code: 'pipeline_execution_failed',
      message: error instanceof Error ? error.message : 'Browser engine failed',
    },
  };
}

function isEngineRequest(message: unknown): message is EngineRequestMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { target?: unknown }).target === ENGINE_MESSAGE_TARGET
  );
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  // Only extension pages may drive the engine: a content script always carries its tab.
  if (!isEngineRequest(message) || sender.id !== chrome.runtime.id || sender.tab !== undefined) {
    return false;
  }
  const respond = sendResponse as (response: EngineResponse) => void;
  if (message.type === 'ENGINE_CANCEL_WINDOW') {
    inFlight.get(message.requestId)?.abort();
    respond({ ok: true, data: null });
    return false;
  }
  if (message.type === 'ENGINE_AVAILABILITY') {
    void checkAvailability().then((data) => respond({ ok: true, data }));
    return true;
  }
  if (message.type === 'ENGINE_PROCESS_WINDOW') {
    const controller = new AbortController();
    inFlight.set(message.requestId, controller);
    const run = queue.then(() => runWindow(message.payload, controller.signal));
    queue = run.catch(() => undefined);
    void run
      .then(
        (data) => respond({ ok: true, data }),
        (error: unknown) => respond(toErrorResponse(error)),
      )
      .finally(() => inFlight.delete(message.requestId));
    return true;
  }
  return false;
});
