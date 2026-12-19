// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { OVERLAY_ATTRIBUTE, OverlaySession } from '../src/content/overlay';
import {
  CORRUPTED_PREFERENCES_NOTICE,
  DEFAULT_PREFERENCES,
  toPublicPlaybackPreferences,
} from '../src/core/preferences';
import { ProviderError, type SubtitleProvider } from '../src/core/provider';
import type {
  DiagnosticsSnapshot,
  ProviderHealth,
  RuntimeRequestMessage,
  RuntimeResponse,
  SubtitleCue,
  WindowRequest,
  WindowResponse,
} from '../src/core/types';
import { getErrorRecoveryHint, initializePopup } from '../src/popup/index';

class FakeSubtitleProvider implements SubtitleProvider {
  readonly id = 'fake-in-memory';
  readonly requests: WindowRequest[] = [];
  readonly cuesByWindow = new Map<string, SubtitleCue[]>();
  failNextError: Error | null = null;

  async checkHealth(): Promise<ProviderHealth> {
    return { ok: true, status: 'connected', apiVersion: '1', device: 'cuda', mode: 'local' };
  }

  async fetchWindow(request: WindowRequest, signal?: AbortSignal): Promise<WindowResponse> {
    this.requests.push(request);
    if (signal?.aborted) {
      throw new ProviderError('aborted', 'Aborted');
    }
    if (this.failNextError) {
      const err = this.failNextError;
      this.failNextError = null;
      throw err;
    }
    const key = `${request.windowStartSec}-${request.windowEndSec}`;
    return {
      apiVersion: '1',
      ...request,
      cached: false,
      cues: this.cuesByWindow.get(key) ?? [],
    };
  }
}

function createTwitchDom(durationSec = 3600): {
  container: HTMLDivElement;
  video: HTMLVideoElement;
} {
  document.body.innerHTML = '';
  const container = document.createElement('div');
  container.setAttribute('data-a-target', 'video-player');
  const video = document.createElement('video');
  let currentTime = 0;
  Object.defineProperty(video, 'currentTime', {
    get: () => currentTime,
    set: (value: number) => {
      currentTime = value;
    },
    configurable: true,
  });
  Object.defineProperty(video, 'duration', {
    get: () => durationSec,
    configurable: true,
  });
  container.appendChild(video);
  document.body.appendChild(container);
  return { container, video };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('OverlaySession with fake SubtitleProvider', () => {
  it('renders accessible high-contrast cues synced to video.currentTime, prefetches look-ahead windows, and escapes HTML', async () => {
    const { container, video } = createTwitchDom(300);
    const provider = new FakeSubtitleProvider();
    provider.cuesByWindow.set('0-30', [
      { startSec: 1, endSec: 5, text: '<b>Hello</b> world', detectedLang: 'en' },
    ]);
    provider.cuesByWindow.set('30-60', [
      { startSec: 34, endSec: 39, text: 'Look-ahead ready', detectedLang: 'en' },
    ]);
    provider.cuesByWindow.set('180-210', [
      { startSec: 185, endSec: 192, text: 'After jump', detectedLang: 'en' },
    ]);

    const session = new OverlaySession({
      video,
      vodId: '2345678901',
      provider,
      preferences: {
        ...toPublicPlaybackPreferences(DEFAULT_PREFERENCES),
        lookAheadWindows: 1,
      },
    });

    video.currentTime = 2.5;
    session.start();
    await flushMicrotasks();

    const overlay = container.querySelector<HTMLDivElement>(`[${OVERLAY_ATTRIBUTE}="true"]`);
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute('aria-live')).toBe('polite');
    expect(overlay?.style.pointerEvents).toBe('none');
    expect(overlay?.style.display).toBe('block');
    expect(overlay?.textContent).toBe('<b>Hello</b> world');
    expect(overlay?.querySelector('b')).toBeNull();

    // Active window (0-30) and +1 look-ahead window (30-60) were pre-fetched.
    expect(provider.requests.map((r) => `${r.windowStartSec}-${r.windowEndSec}`)).toEqual([
      '0-30',
      '30-60',
    ]);

    // Outside active cue timestamp -> hidden without refetching the same window.
    video.currentTime = 10;
    await session.syncToCurrentTime();
    expect(overlay?.style.display).toBe('none');
    expect(overlay?.textContent).toBe('');
    expect(provider.requests).toHaveLength(2);

    // Seeking into pre-fetched 30-60 renders immediately from cache and prefetches 60-90.
    video.currentTime = 35;
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();
    expect(overlay?.style.display).toBe('block');
    expect(overlay?.textContent).toBe('Look-ahead ready');
    expect(provider.requests.map((r) => `${r.windowStartSec}-${r.windowEndSec}`)).toEqual([
      '0-30',
      '30-60',
      '60-90',
    ]);

    // Seeking far ahead fetches 180-210 immediately (plus look-ahead 210-240).
    video.currentTime = 186;
    video.dispatchEvent(new Event('seeked'));
    await flushMicrotasks();
    expect(overlay?.textContent).toBe('After jump');

    // Seeking back to cached 0-30 does not re-call provider for 0-30.
    const countBeforeSeekBack = provider.requests.length;
    video.currentTime = 2;
    await session.syncToCurrentTime();
    expect(overlay?.textContent).toBe('<b>Hello</b> world');
    expect(provider.requests).toHaveLength(countBeforeSeekBack);

    session.destroy();
    expect(container.querySelector(`[${OVERLAY_ATTRIBUTE}="true"]`)).toBeNull();
  });

  it('re-parents overlay into fullscreen element on fullscreenchange', async () => {
    const { container, video } = createTwitchDom();
    const fullscreenHost = document.createElement('div');
    fullscreenHost.appendChild(container);
    document.body.appendChild(fullscreenHost);

    const provider = new FakeSubtitleProvider();
    const session = new OverlaySession({
      video,
      vodId: '2345678901',
      provider,
      preferences: toPublicPlaybackPreferences(DEFAULT_PREFERENCES),
    });
    session.start();

    Object.defineProperty(document, 'fullscreenElement', {
      value: fullscreenHost,
      configurable: true,
    });
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(session.overlayElement.parentElement).toBe(fullscreenHost);

    Object.defineProperty(document, 'fullscreenElement', {
      value: null,
      configurable: true,
    });
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(session.overlayElement.parentElement).toBe(container);

    session.destroy();
  });

  it('keeps overlay clean and never interrupts playback on provider failure', async () => {
    const { video } = createTwitchDom();
    const provider = new FakeSubtitleProvider();
    provider.failNextError = new ProviderError('service_unreachable', 'Offline');
    const onError = vi.fn();

    const session = new OverlaySession({
      video,
      vodId: '2345678901',
      provider,
      preferences: {
        ...toPublicPlaybackPreferences(DEFAULT_PREFERENCES),
        lookAheadWindows: 0,
      },
      onError,
    });

    video.currentTime = 3;
    session.start();
    await flushMicrotasks();

    expect(session.overlayElement.style.display).toBe('none');
    expect(session.overlayElement.textContent).toBe('');
    expect(onError).toHaveBeenCalledTimes(1);

    session.destroy();
  });
});

describe('Popup UI status, full MVP controls, and diagnostics', () => {
  it('renders degraded/offline diagnostics with recovery hints, clears error, swaps languages, and validates loopback connection settings', async () => {
    const html = readFileSync(resolve(__dirname, '../src/popup/index.html'), 'utf-8');
    document.documentElement.innerHTML = html;

    let currentPrefs = { ...DEFAULT_PREFERENCES };
    let currentDiagnostics: DiagnosticsSnapshot = {
      health: {
        ok: false,
        status: 'degraded',
        apiVersion: '1',
        device: 'cuda',
        mode: 'local',
        capabilities: {
          windowedAudio: false,
          sourceLangFilter: true,
          cache: true,
        },
        errorCode: 'service_degraded',
        errorMessage: 'Local service is degraded: yt-dlp or ffmpeg audio extractor is unavailable',
      },
      lastError: {
        code: 'service_degraded',
        message: 'Local service is degraded: yt-dlp or ffmpeg audio extractor is unavailable',
        at: '2026-12-11T21:00:00.000Z',
      },
      preferencesNotice: CORRUPTED_PREFERENCES_NOTICE,
      updatedAt: '2026-12-11T21:00:00.000Z',
    };

    const savedPatches: Array<Record<string, unknown>> = [];
    const sendMessageMock = vi.fn(
      (message: RuntimeRequestMessage, callback: (response: RuntimeResponse<unknown>) => void) => {
        if (message.type === 'GET_PREFERENCES') {
          callback({
            ok: true,
            data: {
              preferences: currentPrefs,
              wasReset: true,
              notice: CORRUPTED_PREFERENCES_NOTICE,
            },
          });
          return;
        }
        if (message.type === 'GET_HEALTH') {
          callback({
            ok: true,
            data: currentDiagnostics.health,
          });
          return;
        }
        if (message.type === 'GET_DIAGNOSTICS') {
          callback({
            ok: true,
            data: currentDiagnostics,
          });
          return;
        }
        if (message.type === 'CLEAR_LAST_ERROR') {
          currentDiagnostics = { ...currentDiagnostics, lastError: null };
          callback({
            ok: true,
            data: currentDiagnostics,
          });
          return;
        }
        if (message.type === 'SAVE_PREFERENCES') {
          savedPatches.push(message.payload as Record<string, unknown>);
          currentPrefs = { ...currentPrefs, ...message.payload };
          callback({
            ok: true,
            data: currentPrefs,
          });
        }
      },
    );

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: sendMessageMock,
        lastError: undefined,
      },
    });

    await initializePopup(document);

    expect(document.getElementById('preferences-notice')?.hidden).toBe(false);
    expect(document.getElementById('status-text')?.textContent).toBe('Degraded');
    expect(document.getElementById('device-text')?.textContent).toBe('CUDA GPU');
    expect(document.getElementById('api-version-text')?.textContent).toBe('v1 (local)');
    expect(document.getElementById('capabilities-row')?.hidden).toBe(false);
    expect(document.getElementById('capabilities-list')?.textContent).toContain('Off: Audio_Only');
    expect(document.getElementById('capabilities-list')?.textContent).toContain('OK: Lang filter');
    expect(document.getElementById('last-error-code')?.textContent).toBe('service_degraded');
    expect(document.getElementById('last-error-hint')?.textContent).toBe(
      getErrorRecoveryHint('service_degraded'),
    );

    // Clear error button dismisses the error panel.
    const clearBtn = document.getElementById('clear-error-btn') as HTMLButtonElement;
    clearBtn.click();
    await flushMicrotasks();
    expect(document.getElementById('last-error-row')?.hidden).toBe(true);

    // Swap languages button swaps en <-> es and persists playback settings.
    const swapBtn = document.getElementById('swap-langs-btn') as HTMLButtonElement;
    swapBtn.click();
    await flushMicrotasks();
    expect((document.getElementById('source-lang-select') as HTMLSelectElement).value).toBe('es');
    expect((document.getElementById('target-lang-select') as HTMLSelectElement).value).toBe('en');

    // Selecting a custom non-default pair shows a non-blocking hint and saves.
    const sourceSelect = document.getElementById('source-lang-select') as HTMLSelectElement;
    sourceSelect.value = 'ja';
    sourceSelect.dispatchEvent(new Event('change'));
    await flushMicrotasks();
    expect(document.getElementById('language-pair-hint')?.hidden).toBe(false);
    expect(savedPatches).toContainEqual({
      enabled: true,
      sourceLang: 'ja',
      targetLang: 'en',
      sourceOnly: true,
      windowDurationSec: 30,
      lookAheadWindows: 2,
      providerMode: 'auto',
    });

    // Updating look-ahead buffer persists the new integer value.
    const lookAheadSelect = document.getElementById('look-ahead-select') as HTMLSelectElement;
    lookAheadSelect.value = '3';
    lookAheadSelect.dispatchEvent(new Event('change'));
    await flushMicrotasks();
    expect(savedPatches.at(-1)).toMatchObject({ lookAheadWindows: 3 });

    // Rejects non-loopback serviceUrl inline without sending SAVE_PREFERENCES.
    const countBeforeInvalidSubmit = savedPatches.length;
    const urlInput = document.getElementById('service-url-input') as HTMLInputElement;
    const tokenInput = document.getElementById('auth-token-input') as HTMLInputElement;
    const form = document.getElementById('preferences-form') as HTMLFormElement;
    urlInput.value = 'https://evil.example:8765';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushMicrotasks();
    expect(urlInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById('service-url-error')?.hidden).toBe(false);
    expect(savedPatches).toHaveLength(countBeforeInvalidSubmit);

    // Accepts valid loopback serviceUrl and optional authToken on submit.
    urlInput.value = 'http://127.0.0.1:9000/';
    tokenInput.value = 'local-secret';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushMicrotasks();
    expect(urlInput.getAttribute('aria-invalid')).toBeNull();
    expect(savedPatches.at(-1)).toEqual({
      serviceUrl: 'http://127.0.0.1:9000',
      authToken: 'local-secret',
    });

    vi.unstubAllGlobals();
  });

  it('shows the engine that answered and saves the engine chosen in the selector', async () => {
    const html = readFileSync(resolve(__dirname, '../src/popup/index.html'), 'utf-8');
    document.documentElement.innerHTML = html;

    let currentPrefs = { ...DEFAULT_PREFERENCES };
    let healthChecks = 0;
    const savedPatches: Array<Record<string, unknown>> = [];
    vi.stubGlobal('chrome', {
      runtime: {
        lastError: undefined,
        sendMessage: (
          message: RuntimeRequestMessage,
          callback: (response: RuntimeResponse<unknown>) => void,
        ) => {
          if (message.type === 'GET_PREFERENCES') {
            callback({ ok: true, data: { preferences: currentPrefs, wasReset: false } });
          } else if (message.type === 'GET_HEALTH') {
            healthChecks += 1;
            callback({
              ok: true,
              data: {
                ok: true,
                status: 'connected',
                engine: 'browser',
                device: 'webgpu',
                apiVersion: '1',
                mode: 'browser',
              },
            });
          } else if (message.type === 'GET_DIAGNOSTICS') {
            callback({
              ok: true,
              data: { health: {}, lastError: null, preferencesNotice: null, updatedAt: null },
            });
          } else if (message.type === 'SAVE_PREFERENCES') {
            savedPatches.push(message.payload as Record<string, unknown>);
            currentPrefs = { ...currentPrefs, ...message.payload };
            callback({ ok: true, data: currentPrefs });
          }
        },
      },
    });

    await initializePopup(document);

    const select = document.getElementById('provider-mode-select') as HTMLSelectElement;
    expect(select.value).toBe('auto');
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      'Auto (local service, browser fallback)',
      'Local service only',
      'Browser only (WebGPU)',
    ]);
    expect(select.labels?.[0]?.textContent).toBe('Subtitle engine');
    expect(document.getElementById('engine-text')?.textContent).toBe('Browser (WebGPU)');
    expect(document.getElementById('device-text')?.textContent).toBe('WebGPU');

    const checksBeforeChange = healthChecks;
    select.value = 'local';
    select.dispatchEvent(new Event('change'));
    await flushMicrotasks();
    await flushMicrotasks();

    expect(savedPatches.at(-1)).toMatchObject({ providerMode: 'local' });
    expect(select.value).toBe('local');
    expect(healthChecks).toBeGreaterThan(checksBeforeChange);

    vi.unstubAllGlobals();
  });
});
