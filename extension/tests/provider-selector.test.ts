import { describe, expect, it } from 'vitest';
import { ProviderError, type SubtitleProvider } from '../src/core/provider';
import {
  BROWSER_ENGINE_UNAVAILABLE,
  EngineSelectingProvider,
} from '../src/core/provider-selector';
import type { ProviderHealth, WindowRequest, WindowResponse } from '../src/core/types';

const REQUEST: WindowRequest = {
  vodId: '123456',
  windowStartSec: 30,
  windowEndSec: 60,
  sourceLang: 'en',
  targetLang: 'es',
  sourceOnly: true,
};

function windowFrom(text: string): WindowResponse {
  return {
    apiVersion: '1',
    ...REQUEST,
    cached: false,
    cues: [{ startSec: 31, endSec: 33, text, detectedLang: 'en' }],
  };
}

class FakeProvider implements SubtitleProvider {
  healthCalls = 0;
  windowCalls = 0;

  constructor(
    readonly id: string,
    private readonly health: ProviderHealth,
    private readonly window: WindowResponse | ProviderError,
  ) {}

  async checkHealth(): Promise<ProviderHealth> {
    this.healthCalls += 1;
    return this.health;
  }

  async fetchWindow(): Promise<WindowResponse> {
    this.windowCalls += 1;
    if (this.window instanceof ProviderError) {
      throw this.window;
    }
    return this.window;
  }
}

const LOCAL_OK: ProviderHealth = { ok: true, status: 'connected', device: 'cuda', mode: 'local' };
const LOCAL_DOWN: ProviderHealth = {
  ok: false,
  status: 'disconnected',
  errorCode: 'service_unreachable',
  errorMessage: 'Failed to fetch',
};
const BROWSER_OK: ProviderHealth = { ok: true, status: 'connected', device: 'webgpu', mode: 'browser' };
const BROWSER_DOWN: ProviderHealth = {
  ok: false,
  status: 'error',
  errorCode: BROWSER_ENGINE_UNAVAILABLE,
  errorMessage: 'No WebGPU adapter',
};
const UNREACHABLE = new ProviderError('service_unreachable', 'Failed to fetch');

describe('EngineSelectingProvider in auto mode', () => {
  it('uses the local service and never touches the browser engine while the service is healthy', async () => {
    const local = new FakeProvider('local', LOCAL_OK, windowFrom('local'));
    const browser = new FakeProvider('browser', BROWSER_OK, windowFrom('browser'));
    const selector = new EngineSelectingProvider({ mode: 'auto', local, browser });

    expect(await selector.checkHealth()).toMatchObject({ ok: true, engine: 'local', device: 'cuda' });
    expect((await selector.fetchWindow(REQUEST)).cues[0]?.text).toBe('local');
    expect(browser.healthCalls).toBe(0);
    expect(browser.windowCalls).toBe(0);
  });

  it('falls back to the browser engine when the local service is unreachable', async () => {
    const local = new FakeProvider('local', LOCAL_DOWN, UNREACHABLE);
    const browser = new FakeProvider('browser', BROWSER_OK, windowFrom('browser'));
    const selector = new EngineSelectingProvider({ mode: 'auto', local, browser });

    expect(await selector.checkHealth()).toMatchObject({
      ok: true,
      engine: 'browser',
      device: 'webgpu',
    });
    expect((await selector.fetchWindow(REQUEST)).cues[0]?.text).toBe('browser');
  });

  it('treats a health timeout of the local service as unreachable', async () => {
    const local = new FakeProvider(
      'local',
      { ok: false, status: 'error', errorCode: 'timeout', errorMessage: 'timed out' },
      UNREACHABLE,
    );
    const browser = new FakeProvider('browser', BROWSER_OK, windowFrom('browser'));
    const selector = new EngineSelectingProvider({ mode: 'auto', local, browser });

    expect(await selector.checkHealth()).toMatchObject({ ok: true, engine: 'browser' });
  });

  it('surfaces typed errors of a reachable local service without falling back', async () => {
    const incompatible: ProviderHealth = {
      ok: false,
      status: 'error',
      errorCode: 'incompatible_api_version',
      errorMessage: 'Service speaks v2',
    };
    for (const code of ['vod_not_found', 'unauthorized_token', 'timeout', 'aborted']) {
      const local = new FakeProvider('local', incompatible, new ProviderError(code, code, 404));
      const browser = new FakeProvider('browser', BROWSER_OK, windowFrom('browser'));
      const selector = new EngineSelectingProvider({ mode: 'auto', local, browser });

      await expect(selector.fetchWindow(REQUEST)).rejects.toMatchObject({ code });
      expect(await selector.checkHealth()).toMatchObject({
        ok: false,
        engine: 'local',
        errorCode: 'incompatible_api_version',
      });
      expect(browser.windowCalls).toBe(0);
      expect(browser.healthCalls).toBe(0);
    }
  });

  it('keeps the disconnected state of the local service when the browser engine is unavailable too', async () => {
    const local = new FakeProvider('local', LOCAL_DOWN, UNREACHABLE);
    const browser = new FakeProvider(
      'browser',
      BROWSER_DOWN,
      new ProviderError(BROWSER_ENGINE_UNAVAILABLE, 'No WebGPU adapter'),
    );
    const selector = new EngineSelectingProvider({ mode: 'auto', local, browser });

    const health = await selector.checkHealth();
    expect(health).toMatchObject({
      ok: false,
      status: 'disconnected',
      engine: 'local',
      errorCode: 'service_unreachable',
    });
    expect(health.errorMessage).toContain('Failed to fetch');
    expect(health.errorMessage).toContain('No WebGPU adapter');
    await expect(selector.fetchWindow(REQUEST)).rejects.toBe(UNREACHABLE);
  });

  it('reports the error of the browser engine when it fails for a reason of its own', async () => {
    const local = new FakeProvider('local', LOCAL_DOWN, UNREACHABLE);
    const browser = new FakeProvider(
      'browser',
      BROWSER_OK,
      new ProviderError('vod_not_found', 'VOD is not public'),
    );
    const selector = new EngineSelectingProvider({ mode: 'auto', local, browser });

    await expect(selector.fetchWindow(REQUEST)).rejects.toMatchObject({ code: 'vod_not_found' });
  });

  it('does not start the browser engine for a window cancelled while the local service failed', async () => {
    const controller = new AbortController();
    const local: SubtitleProvider = {
      id: 'local',
      checkHealth: async () => LOCAL_DOWN,
      fetchWindow: async () => {
        controller.abort();
        throw UNREACHABLE;
      },
    };
    const browser = new FakeProvider('browser', BROWSER_OK, windowFrom('browser'));
    const selector = new EngineSelectingProvider({ mode: 'auto', local, browser });

    await expect(selector.fetchWindow(REQUEST, controller.signal)).rejects.toMatchObject({
      code: 'aborted',
    });
    expect(browser.windowCalls).toBe(0);
  });
});

describe('EngineSelectingProvider with a forced engine', () => {
  it('never falls back in local mode', async () => {
    const local = new FakeProvider('local', LOCAL_DOWN, UNREACHABLE);
    const browser = new FakeProvider('browser', BROWSER_OK, windowFrom('browser'));
    const selector = new EngineSelectingProvider({ mode: 'local', local, browser });

    expect(await selector.checkHealth()).toMatchObject({ ok: false, engine: 'local' });
    await expect(selector.fetchWindow(REQUEST)).rejects.toBe(UNREACHABLE);
    expect(browser.healthCalls).toBe(0);
    expect(browser.windowCalls).toBe(0);
  });

  it('never calls the local service in browser mode', async () => {
    const local = new FakeProvider('local', LOCAL_OK, windowFrom('local'));
    const browser = new FakeProvider('browser', BROWSER_OK, windowFrom('browser'));
    const selector = new EngineSelectingProvider({ mode: 'browser', local, browser });

    expect(await selector.checkHealth()).toMatchObject({ ok: true, engine: 'browser' });
    expect((await selector.fetchWindow(REQUEST)).cues[0]?.text).toBe('browser');
    expect(local.healthCalls).toBe(0);
    expect(local.windowCalls).toBe(0);
  });
});
