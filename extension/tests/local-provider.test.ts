import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createBackgroundController } from '../src/background/index';
import { LocalServiceProvider } from '../src/background/local-provider';
import {
  DEFAULT_PREFERENCES,
  PREFERENCES_STORAGE_KEY,
  type StorageAreaLike,
} from '../src/core/preferences';
import { ProviderError, type SubtitleProvider } from '../src/core/provider';
import {
  CLIENT_HEADER_NAME,
  TOKEN_HEADER_NAME,
  type ProviderHealth,
  type WindowRequest,
  type WindowResponse,
} from '../src/core/types';

class MemoryStorage implements StorageAreaLike {
  readonly data: Record<string, unknown> = {};

  async get(keys: string): Promise<Record<string, unknown>> {
    return { [keys]: this.data[keys] };
  }

  async set(items: Record<string, unknown>): Promise<void> {
    Object.assign(this.data, items);
  }
}

describe('LocalServiceProvider', () => {
  it('refuses non-loopback URLs at construction', () => {
    expect(() => new LocalServiceProvider({ serviceUrl: 'https://evil.example' })).toThrow(
      ProviderError,
    );
    expect(() => new LocalServiceProvider({ serviceUrl: 'http://0.0.0.0:8765' })).toThrow(
      ProviderError,
    );
  });

  it('sends protocol headers on GET /v1/health and validates api_version', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'ok',
          api_version: '1',
          service_version: '0.1.0',
          device: 'cpu',
          mode: 'stub',
          default_window_sec: 30,
          capabilities: {
            windowed_audio: false,
            source_lang_filter: true,
            cache: false,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const provider = new LocalServiceProvider({
      serviceUrl: 'http://127.0.0.1:8765',
      authToken: 'token-123',
      fetchImpl: fetchMock,
    });

    const health = await provider.checkHealth();
    expect(health.ok).toBe(true);
    expect(health.status).toBe('connected');
    expect(health.apiVersion).toBe('1');
    expect(health.device).toBe('cpu');

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('http://127.0.0.1:8765/v1/health');
    expect((init?.headers as Record<string, string>)[CLIENT_HEADER_NAME]).toBe('extension/0.1.0');
    expect((init?.headers as Record<string, string>)[TOKEN_HEADER_NAME]).toBe('token-123');
  });

  it('reports disconnected on network failure and error on api_version mismatch or HTTP errors', async () => {
    const unreachableProvider = new LocalServiceProvider({
      serviceUrl: 'http://127.0.0.1:8765',
      fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch')),
    });
    const offline = await unreachableProvider.checkHealth();
    expect(offline.ok).toBe(false);
    expect(offline.status).toBe('disconnected');
    expect(offline.errorCode).toBe('service_unreachable');

    const mismatchedProvider = new LocalServiceProvider({
      serviceUrl: 'http://127.0.0.1:8765',
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ status: 'ok', api_version: '2' }), { status: 200 }),
      ),
    });
    const mismatch = await mismatchedProvider.checkHealth();
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errorCode).toBe('incompatible_api_version');

    const forbiddenProvider = new LocalServiceProvider({
      serviceUrl: 'http://127.0.0.1:8765',
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: 'forbidden_origin', message: 'Origin is not permitted' },
          }),
          { status: 403 },
        ),
      ),
    });
    const forbidden = await forbiddenProvider.checkHealth();
    expect(forbidden.ok).toBe(false);
    expect(forbidden.status).toBe('error');
    expect(forbidden.errorCode).toBe('forbidden_origin');

    const degradedProvider = new LocalServiceProvider({
      serviceUrl: 'http://127.0.0.1:8765',
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: 'degraded',
            api_version: '1',
            service_version: '0.1.0',
            device: 'cpu',
            mode: 'local',
            default_window_sec: 30,
            capabilities: {
              windowed_audio: false,
              source_lang_filter: true,
              cache: true,
            },
          }),
          { status: 200 },
        ),
      ),
    });
    const degraded = await degradedProvider.checkHealth();
    expect(degraded.ok).toBe(false);
    expect(degraded.status).toBe('degraded');
    expect(degraded.errorCode).toBe('service_degraded');
    expect(degraded.capabilities?.windowedAudio).toBe(false);
  });

  it('validates vod_id locally and exchanges snake_case /v1/windows contract', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          api_version: '1',
          vod_id: '2345678901',
          window_start_sec: 0,
          window_end_sec: 30,
          source_lang: 'en',
          target_lang: 'es',
          source_only: true,
          cached: false,
          cues: [
            {
              start_sec: 1,
              end_sec: 5,
              text: 'Hola mundo',
              detected_lang: 'en',
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const provider = new LocalServiceProvider({
      serviceUrl: 'http://127.0.0.1:8765',
      fetchImpl: fetchMock,
    });

    await expect(
      provider.fetchWindow({
        vodId: 'https://twitch.tv/videos/123',
        windowStartSec: 0,
        windowEndSec: 30,
        sourceLang: 'en',
        targetLang: 'es',
        sourceOnly: true,
      }),
    ).rejects.toMatchObject({ code: 'invalid_vod_id' });
    expect(fetchMock).not.toHaveBeenCalled();

    const result = await provider.fetchWindow({
      vodId: '2345678901',
      windowStartSec: 0,
      windowEndSec: 30,
      sourceLang: 'en',
      targetLang: 'es',
      sourceOnly: true,
    });

    expect(result.cues).toEqual([
      { startSec: 1, endSec: 5, text: 'Hola mundo', detectedLang: 'en' },
    ]);
    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      vod_id: '2345678901',
      window_start_sec: 0,
      window_end_sec: 30,
      source_lang: 'en',
      target_lang: 'es',
      source_only: true,
    });
  });

  it('surfaces typed ProviderError on HTTP 500 and timeout', async () => {
    const serverErrorProvider = new LocalServiceProvider({
      serviceUrl: 'http://127.0.0.1:8765',
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: 'internal_error', message: 'Internal server error' } }),
          { status: 500 },
        ),
      ),
    });

    await expect(
      serverErrorProvider.fetchWindow({
        vodId: '2345678901',
        windowStartSec: 0,
        windowEndSec: 30,
        sourceLang: 'en',
        targetLang: 'es',
        sourceOnly: true,
      }),
    ).rejects.toMatchObject({ code: 'internal_error', statusCode: 500 });

    const timeoutProvider = new LocalServiceProvider({
      serviceUrl: 'http://127.0.0.1:8765',
      timeoutMs: 15,
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
        }),
    });

    await expect(
      timeoutProvider.fetchWindow({
        vodId: '2345678901',
        windowStartSec: 0,
        windowEndSec: 30,
        sourceLang: 'en',
        targetLang: 'es',
        sourceOnly: true,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });

  it('supports distinct healthTimeoutMs and windowTimeoutMs budgets', async () => {
    const provider = new LocalServiceProvider({
      serviceUrl: 'http://127.0.0.1:8765',
      healthTimeoutMs: 15,
      windowTimeoutMs: 200,
      fetchImpl: (url, init) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (String(url).endsWith('/v1/windows')) {
              resolve(
                new Response(
                  JSON.stringify({
                    api_version: '1',
                    vod_id: '2345678901',
                    window_start_sec: 0,
                    window_end_sec: 30,
                    source_lang: 'en',
                    target_lang: 'es',
                    source_only: true,
                    cached: false,
                    cues: [],
                  }),
                  { status: 200 },
                ),
              );
            }
          }, 40);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('Aborted'));
          });
        }),
    });

    const health = await provider.checkHealth();
    expect(health.ok).toBe(false);
    expect(health.errorCode).toBe('timeout');

    const windowRes = await provider.fetchWindow({
      vodId: '2345678901',
      windowStartSec: 0,
      windowEndSec: 30,
      sourceLang: 'en',
      targetLang: 'es',
      sourceOnly: true,
    });
    expect(windowRes.cues).toEqual([]);
  });
});

describe('background controller security boundaries', () => {
  const fakeProvider: SubtitleProvider = {
    id: 'fake-in-memory',
    async checkHealth(): Promise<ProviderHealth> {
      return { ok: true, status: 'connected', apiVersion: '1', device: 'cpu', mode: 'stub' };
    },
    async fetchWindow(request: WindowRequest): Promise<WindowResponse> {
      return {
        apiVersion: '1',
        ...request,
        cached: false,
        cues: [{ startSec: 1, endSec: 4, text: 'Translated', detectedLang: request.sourceLang }],
      };
    },
  };

  it('rejects foreign senders and isolates secrets from tab content scripts', async () => {
    const storage = new MemoryStorage();
    storage.data[PREFERENCES_STORAGE_KEY] = {
      ...DEFAULT_PREFERENCES,
      authToken: 'secret-token',
    };

    const broadcasted: unknown[] = [];
    const controller = createBackgroundController({
      runtimeId: 'ext-id-1',
      storage,
      createProvider: () => fakeProvider,
      now: () => '2026-12-11T21:00:00.000Z',
      onPlaybackPreferencesChanged: (prefs) => broadcasted.push(prefs),
    });

    const foreign = await controller.handleMessage({ type: 'GET_HEALTH' }, { id: 'other-ext' });
    expect(foreign).toMatchObject({ ok: false, error: { code: 'unauthorized_sender' } });

    const tabFullPrefs = await controller.handleMessage(
      { type: 'GET_PREFERENCES' },
      { id: 'ext-id-1', tab: { id: 7 } },
    );
    expect(tabFullPrefs).toMatchObject({ ok: false, error: { code: 'forbidden_context' } });

    const tabSavePrefs = await controller.handleMessage(
      { type: 'SAVE_PREFERENCES', payload: { enabled: false } },
      { id: 'ext-id-1', tab: { id: 7 } },
    );
    expect(tabSavePrefs).toMatchObject({ ok: false, error: { code: 'forbidden_context' } });

    const popupSavePrefs = await controller.handleMessage(
      { type: 'SAVE_PREFERENCES', payload: { sourceLang: 'fr' } },
      { id: 'ext-id-1' },
    );
    expect(popupSavePrefs.ok).toBe(true);
    expect(broadcasted).toHaveLength(1);
    const updatePayload = broadcasted[0] as Record<string, unknown>;
    expect(updatePayload.sourceLang).toBe('fr');
    expect('authToken' in updatePayload).toBe(false);
    expect('serviceUrl' in updatePayload).toBe(false);

    const tabPlayback = await controller.handleMessage(
      { type: 'GET_PLAYBACK_CONFIG' },
      { id: 'ext-id-1', tab: { id: 7 } },
    );
    expect(tabPlayback.ok).toBe(true);
    if (tabPlayback.ok) {
      expect('authToken' in (tabPlayback.data as Record<string, unknown>)).toBe(false);
    }

    const popupHealth = await controller.handleMessage({ type: 'GET_HEALTH' }, { id: 'ext-id-1' });
    expect(popupHealth).toMatchObject({ ok: true, data: { ok: true, status: 'connected' } });
  });

  it('propagates end-to-end window cancellation with tab isolation and keeps aborts out of diagnostics', async () => {
    const storage = new MemoryStorage();
    let capturedSignal: AbortSignal | undefined;
    let healthOk = false;

    const cancellableProvider: SubtitleProvider = {
      id: 'cancellable-fake',
      async checkHealth(): Promise<ProviderHealth> {
        return healthOk
          ? { ok: true, status: 'connected', apiVersion: '1', device: 'cuda', mode: 'local' }
          : {
              ok: false,
              status: 'disconnected',
              errorCode: 'service_unreachable',
              errorMessage: 'Offline',
            };
      },
      fetchWindow(_request: WindowRequest, signal?: AbortSignal): Promise<WindowResponse> {
        capturedSignal = signal;
        return new Promise<WindowResponse>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new ProviderError('aborted', 'Request was cancelled'));
            return;
          }
          signal?.addEventListener('abort', () => {
            reject(new ProviderError('aborted', 'Request was cancelled'));
          });
        });
      },
    };

    const controller = createBackgroundController({
      runtimeId: 'ext-id-1',
      storage,
      createProvider: () => cancellableProvider,
      now: () => '2026-12-11T21:10:00.000Z',
    });

    const fetchPromise = controller.handleMessage(
      {
        type: 'FETCH_WINDOW',
        requestId: 'tab-req-1',
        payload: {
          vodId: '2345678901',
          windowStartSec: 0,
          windowEndSec: 30,
          sourceLang: 'en',
          targetLang: 'es',
          sourceOnly: true,
        },
      },
      { id: 'ext-id-1', tab: { id: 10 } },
    );
    await Promise.resolve();
    await Promise.resolve();

    // Another tab cannot cancel tab 10's request.
    const crossTabCancel = await controller.handleMessage(
      { type: 'CANCEL_WINDOW', payload: { requestId: 'tab-req-1' } },
      { id: 'ext-id-1', tab: { id: 99 } },
    );
    expect(crossTabCancel).toMatchObject({ ok: false, error: { code: 'forbidden_context' } });
    expect(capturedSignal?.aborted).toBe(false);

    // Owning tab cancels its request cleanly.
    const ownCancel = await controller.handleMessage(
      { type: 'CANCEL_WINDOW', payload: { requestId: 'tab-req-1' } },
      { id: 'ext-id-1', tab: { id: 10 } },
    );
    expect(ownCancel).toEqual({ ok: true, data: { cancelled: true } });
    expect(capturedSignal?.aborted).toBe(true);

    const fetchResult = await fetchPromise;
    expect(fetchResult).toMatchObject({ ok: false, error: { code: 'aborted' } });

    // User-initiated aborts must not pollute diagnostics.lastError.
    const diagAfterAbort = await controller.handleMessage(
      { type: 'GET_DIAGNOSTICS' },
      { id: 'ext-id-1' },
    );
    expect(diagAfterAbort).toMatchObject({ ok: true, data: { lastError: null } });

    // Tab disconnect / cancelTabRequests aborts all in-flight fetches for that tab.
    const tabFetch2 = controller.handleMessage(
      {
        type: 'FETCH_WINDOW',
        requestId: 'tab-req-2',
        payload: {
          vodId: '2345678901',
          windowStartSec: 30,
          windowEndSec: 60,
          sourceLang: 'en',
          targetLang: 'es',
          sourceOnly: true,
        },
      },
      { id: 'ext-id-1', tab: { id: 10 } },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.cancelTabRequests(10)).toBe(1);
    expect(await tabFetch2).toMatchObject({ ok: false, error: { code: 'aborted' } });

    // Offline health records lastError, CLEAR_LAST_ERROR is blocked from tabs, allowed from popup,
    // and healthy GET_HEALTH clears stale recoverable connection errors.
    await controller.handleMessage({ type: 'GET_HEALTH' }, { id: 'ext-id-1' });
    const tabClear = await controller.handleMessage(
      { type: 'CLEAR_LAST_ERROR' },
      { id: 'ext-id-1', tab: { id: 10 } },
    );
    expect(tabClear).toMatchObject({ ok: false, error: { code: 'forbidden_context' } });

    const popupClear = await controller.handleMessage(
      { type: 'CLEAR_LAST_ERROR' },
      { id: 'ext-id-1' },
    );
    expect(popupClear).toMatchObject({ ok: true, data: { lastError: null } });

    await controller.handleMessage({ type: 'GET_HEALTH' }, { id: 'ext-id-1' });
    healthOk = true;
    await controller.handleMessage({ type: 'GET_HEALTH' }, { id: 'ext-id-1' });
    const recoveredDiag = await controller.handleMessage(
      { type: 'GET_DIAGNOSTICS' },
      { id: 'ext-id-1' },
    );
    expect(recoveredDiag).toMatchObject({ ok: true, data: { lastError: null } });
  });

  it('enforces ADR 0004 and storage isolation: content scripts never call 127.0.0.1, fetch, or chrome.storage', () => {
    const contentFiles = [
      resolve(__dirname, '../src/content/index.ts'),
      resolve(__dirname, '../src/content/overlay.ts'),
    ];
    for (const filePath of contentFiles) {
      const source = readFileSync(filePath, 'utf-8');
      expect(source).not.toMatch(/127\.0\.0\.1/);
      expect(source).not.toMatch(/\bfetch\s*\(/);
      expect(source).not.toMatch(/chrome\.storage/);
    }
  });
});
