import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserWebGPUProvider, type BrowserEngine } from '../src/background/browser-provider';
import { createBackgroundController } from '../src/background/index';
import { OffscreenEngineClient, type OffscreenHost } from '../src/background/offscreen-engine';
import { DEFAULT_PREFERENCES, PREFERENCES_STORAGE_KEY } from '../src/core/preferences';
import { ProviderError } from '../src/core/provider';
import { BROWSER_ENGINE_UNAVAILABLE } from '../src/core/provider-selector';
import type {
  ProviderHealth,
  ProviderMode,
  SubtitleCue,
  WindowRequest,
  WindowResponse,
} from '../src/core/types';
import { IndexedDbWindowCache, type WindowCache } from '../src/core/window-cache';
import { buildWindowCacheKey } from '../src/core/windowing';
import { ENGINE_MESSAGE_TARGET, type EngineRequestMessage } from '../src/offscreen/messages';

const REQUEST: WindowRequest = {
  vodId: '2345678901',
  windowStartSec: 0,
  windowEndSec: 30,
  sourceLang: 'en',
  targetLang: 'es',
  sourceOnly: true,
};
const BROWSER_CUES: SubtitleCue[] = [
  { startSec: 2, endSec: 4, text: 'desde el navegador', detectedLang: 'en' },
];

class FakeEngine implements BrowserEngine {
  windows = 0;
  available = true;
  failure: ProviderError | null = null;

  async checkAvailability() {
    return this.available
      ? { available: true }
      : { available: false, reason: 'No WebGPU adapter is available on this machine' };
  }

  async processWindow(): Promise<SubtitleCue[]> {
    this.windows += 1;
    if (!this.available) {
      throw new ProviderError(BROWSER_ENGINE_UNAVAILABLE, 'No WebGPU adapter');
    }
    if (this.failure) {
      throw this.failure;
    }
    return BROWSER_CUES;
  }
}

class MemoryCache implements WindowCache {
  readonly entries = new Map<string, SubtitleCue[]>();

  async get(request: WindowRequest) {
    return this.entries.get(buildWindowCacheKey(request)) ?? null;
  }

  async put(request: WindowRequest, cues: readonly SubtitleCue[]) {
    this.entries.set(buildWindowCacheKey(request), [...cues]);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('BrowserWebGPUProvider', () => {
  it('runs the engine once per window and serves repeats from its cache', async () => {
    const engine = new FakeEngine();
    const provider = new BrowserWebGPUProvider({ engine, cache: new MemoryCache() });

    const first = await provider.fetchWindow(REQUEST);
    const second = await provider.fetchWindow(REQUEST);
    const other = await provider.fetchWindow({ ...REQUEST, sourceOnly: false });

    expect(first).toEqual({ apiVersion: '1', ...REQUEST, cached: false, cues: BROWSER_CUES });
    expect(second).toEqual({ ...first, cached: true });
    expect(other.cached).toBe(false);
    expect(engine.windows).toBe(2);
  });

  it('still answers when its cache cannot be read or written', async () => {
    const engine = new FakeEngine();
    const broken: WindowCache = {
      get: async () => Promise.reject(new Error('IndexedDB is not available')),
      put: async () => Promise.reject(new Error('QuotaExceededError')),
    };
    const provider = new BrowserWebGPUProvider({ engine, cache: broken });

    expect((await provider.fetchWindow(REQUEST)).cues).toEqual(BROWSER_CUES);
  });

  it('rejects an invalid window before touching the cache or the engine', async () => {
    const engine = new FakeEngine();
    const cache = new MemoryCache();
    const provider = new BrowserWebGPUProvider({ engine, cache });

    await expect(provider.fetchWindow({ ...REQUEST, vodId: '../etc' })).rejects.toMatchObject({
      code: 'invalid_vod_id',
    });
    await expect(
      provider.fetchWindow({ ...REQUEST, windowEndSec: REQUEST.windowStartSec }),
    ).rejects.toMatchObject({ code: 'invalid_window' });
    expect(engine.windows).toBe(0);
    expect(cache.entries.size).toBe(0);
  });

  it('caches nothing when the engine fails', async () => {
    const engine = new FakeEngine();
    engine.failure = new ProviderError('vod_not_found', 'Twitch has no public VOD with this id');
    const cache = new MemoryCache();
    const provider = new BrowserWebGPUProvider({ engine, cache });

    await expect(provider.fetchWindow(REQUEST)).rejects.toMatchObject({ code: 'vod_not_found' });
    expect(cache.entries.size).toBe(0);
  });

  it('reports WebGPU with the language filter when available and a typed error otherwise', async () => {
    const engine = new FakeEngine();
    const provider = new BrowserWebGPUProvider({ engine, cache: new MemoryCache() });

    expect(await provider.checkHealth()).toEqual({
      ok: true,
      status: 'connected',
      apiVersion: '1',
      device: 'webgpu',
      mode: 'browser',
      capabilities: { windowedAudio: true, sourceLangFilter: true, cache: true },
    });

    engine.available = false;
    expect(await provider.checkHealth()).toMatchObject({
      ok: false,
      status: 'error',
      errorCode: BROWSER_ENGINE_UNAVAILABLE,
      errorMessage: 'No WebGPU adapter is available on this machine',
    });

    engine.checkAvailability = async () => Promise.reject(new Error('offscreen API missing'));
    expect(await provider.checkHealth()).toMatchObject({
      ok: false,
      errorCode: BROWSER_ENGINE_UNAVAILABLE,
      errorMessage: 'offscreen API missing',
    });
  });
});

function fakeHost(respond: (message: EngineRequestMessage) => Promise<unknown>) {
  const sent: EngineRequestMessage[] = [];
  let documents = 0;
  const host: OffscreenHost = {
    hasDocument: async () => documents > 0,
    createDocument: async () => {
      await Promise.resolve();
      documents += 1;
    },
    sendMessage: async (message) => {
      sent.push(message);
      return respond(message);
    },
  };
  return { host, sent, documentCount: () => documents };
}

describe('OffscreenEngineClient', () => {
  it('creates the offscreen document once and returns the cues of the engine', async () => {
    const { host, sent, documentCount } = fakeHost(async () => ({ ok: true, data: BROWSER_CUES }));
    const client = new OffscreenEngineClient(host);

    const [first, second] = await Promise.all([
      client.processWindow(REQUEST),
      client.processWindow({ ...REQUEST, windowStartSec: 30, windowEndSec: 60 }),
    ]);

    expect(first).toEqual(BROWSER_CUES);
    expect(second).toEqual(BROWSER_CUES);
    expect(documentCount()).toBe(1);
    expect(sent.every((message) => message.target === ENGINE_MESSAGE_TARGET)).toBe(true);
    const ids = sent.map((message) => (message.type === 'ENGINE_PROCESS_WINDOW' ? message.requestId : ''));
    expect(new Set(ids).size).toBe(2);
  });

  it('turns the error of the engine into the same typed provider error', async () => {
    const { host } = fakeHost(async () => ({
      ok: false,
      error: { code: 'vod_unavailable', message: 'This VOD is not public' },
    }));

    await expect(new OffscreenEngineClient(host).processWindow(REQUEST)).rejects.toMatchObject({
      code: 'vod_unavailable',
      message: 'This VOD is not public',
    });
  });

  it('reports the engine as unavailable when the document cannot start or does not answer', async () => {
    const silent = fakeHost(async () => undefined);
    await expect(
      new OffscreenEngineClient(silent.host).processWindow(REQUEST),
    ).rejects.toMatchObject({ code: BROWSER_ENGINE_UNAVAILABLE });
    await expect(
      new OffscreenEngineClient(silent.host).checkAvailability(),
    ).rejects.toMatchObject({ code: BROWSER_ENGINE_UNAVAILABLE });

    const noOffscreenApi: OffscreenHost = {
      hasDocument: async () => false,
      createDocument: async () => Promise.reject(new Error('chrome.offscreen is undefined')),
      sendMessage: async () => undefined,
    };
    await expect(
      new OffscreenEngineClient(noOffscreenApi).processWindow(REQUEST),
    ).rejects.toMatchObject({
      code: BROWSER_ENGINE_UNAVAILABLE,
      message: 'chrome.offscreen is undefined',
    });
  });

  it('cancels the window in the engine when the request is aborted', async () => {
    const { host, sent } = fakeHost((message) =>
      message.type === 'ENGINE_PROCESS_WINDOW' ? new Promise(() => undefined) : Promise.resolve({ ok: true, data: null }),
    );
    const controller = new AbortController();
    const pending = new OffscreenEngineClient(host).processWindow(REQUEST, controller.signal);
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    const [started, cancelled] = sent as [EngineRequestMessage, EngineRequestMessage];
    expect(cancelled).toEqual({
      target: ENGINE_MESSAGE_TARGET,
      type: 'ENGINE_CANCEL_WINDOW',
      requestId: started.type === 'ENGINE_PROCESS_WINDOW' ? started.requestId : '',
    });
  });

  it('gives up with a timeout and cancels the window when the engine takes too long', async () => {
    vi.useFakeTimers();
    const { host, sent } = fakeHost((message) =>
      message.type === 'ENGINE_PROCESS_WINDOW' ? new Promise(() => undefined) : Promise.resolve({ ok: true, data: null }),
    );
    const pending = new OffscreenEngineClient(host, { windowTimeoutMs: 1000 }).processWindow(REQUEST);
    const outcome = expect(pending).rejects.toMatchObject({ code: 'timeout' });

    await vi.advanceTimersByTimeAsync(1000);

    await outcome;
    expect(sent.at(-1)?.type).toBe('ENGINE_CANCEL_WINDOW');
  });
});

const RUNTIME_ID = 'extension-id';
const LOCAL_WINDOW = {
  api_version: '1',
  vod_id: REQUEST.vodId,
  window_start_sec: 0,
  window_end_sec: 30,
  source_lang: 'en',
  target_lang: 'es',
  source_only: true,
  cached: false,
  cues: [{ start_sec: 1, end_sec: 5, text: 'desde el servicio local', detected_lang: 'en' }],
};
const LOCAL_HEALTH = {
  status: 'ok',
  api_version: '1',
  service_version: '0.1.0',
  device: 'cuda',
  mode: 'local',
  default_window_sec: 30,
  capabilities: { windowed_audio: true, source_lang_filter: true, cache: true },
};

function stubLocalService(reachable: boolean): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (!reachable) {
        throw new TypeError('Failed to fetch');
      }
      const body = String(input).endsWith('/v1/health') ? LOCAL_HEALTH : LOCAL_WINDOW;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
}

function background(options: { factory?: IDBFactory; engine?: FakeEngine; mode?: ProviderMode }) {
  const engine = options.engine ?? new FakeEngine();
  const cache = new IndexedDbWindowCache({ indexedDB: options.factory ?? new IDBFactory() });
  const controller = createBackgroundController({
    runtimeId: RUNTIME_ID,
    storage: {
      get: async () => ({
        [PREFERENCES_STORAGE_KEY]: { ...DEFAULT_PREFERENCES, providerMode: options.mode ?? 'auto' },
      }),
      set: async () => undefined,
    },
    browserProvider: new BrowserWebGPUProvider({ engine, cache }),
  });
  return {
    engine,
    cache,
    health: async () =>
      (await controller.handleMessage({ type: 'GET_HEALTH' }, { id: RUNTIME_ID })) as {
        ok: true;
        data: ProviderHealth;
      },
    window: () =>
      controller.handleMessage(
        { type: 'FETCH_WINDOW', payload: REQUEST },
        { id: RUNTIME_ID, tab: { id: 7 } },
      ) as Promise<{ ok: boolean; data?: WindowResponse; error?: { code: string } }>,
  };
}

describe('background engine selection', () => {
  it('serves windows from the browser engine and its IndexedDB cache while the local service is unreachable', async () => {
    stubLocalService(false);
    const factory = new IDBFactory();
    const worker = background({ factory });

    expect((await worker.health()).data).toMatchObject({
      ok: true,
      engine: 'browser',
      device: 'webgpu',
    });
    const first = await worker.window();
    const second = await worker.window();

    expect(first.data).toMatchObject({ cached: false, cues: BROWSER_CUES });
    expect(second.data).toMatchObject({ cached: true, cues: BROWSER_CUES });
    expect(worker.engine.windows).toBe(1);

    const restarted = background({ factory });
    expect((await restarted.window()).data).toMatchObject({ cached: true, cues: BROWSER_CUES });
    expect(restarted.engine.windows).toBe(0);
  });

  it('sends every window to the local service while it is healthy', async () => {
    stubLocalService(true);
    const worker = background({});

    expect((await worker.health()).data).toMatchObject({ ok: true, engine: 'local', device: 'cuda' });
    const response = await worker.window();

    expect(response.data?.cues).toEqual([
      { startSec: 1, endSec: 5, text: 'desde el servicio local', detectedLang: 'en' },
    ]);
    expect(worker.engine.windows).toBe(0);
    expect(await worker.cache.get(REQUEST)).toBeNull();
  });

  it('never starts the browser engine when the user chose the local service only', async () => {
    stubLocalService(false);
    const worker = background({ mode: 'local' });

    expect((await worker.health()).data).toMatchObject({
      ok: false,
      engine: 'local',
      status: 'disconnected',
      errorCode: 'service_unreachable',
    });
    expect(await worker.window()).toMatchObject({ ok: false, error: { code: 'service_unreachable' } });
    expect(worker.engine.windows).toBe(0);
  });

  it('never calls the local service when the user chose the browser engine only', async () => {
    stubLocalService(true);
    const worker = background({ mode: 'browser' });

    expect((await worker.health()).data).toMatchObject({ ok: true, engine: 'browser' });
    expect((await worker.window()).data).toMatchObject({ cues: BROWSER_CUES });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the disconnected state of the local service on a machine without WebGPU', async () => {
    stubLocalService(false);
    const engine = new FakeEngine();
    engine.available = false;
    const worker = background({ engine });

    const health = (await worker.health()).data;
    expect(health).toMatchObject({
      ok: false,
      engine: 'local',
      status: 'disconnected',
      errorCode: 'service_unreachable',
    });
    expect(health.errorMessage).toContain('No WebGPU adapter is available on this machine');
    expect(await worker.window()).toMatchObject({ ok: false, error: { code: 'service_unreachable' } });
  });
});
