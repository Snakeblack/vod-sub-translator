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
import { initializePopup } from '../src/popup/index';

class FakeSubtitleProvider implements SubtitleProvider {
  readonly id = 'fake-in-memory';
  readonly requests: WindowRequest[] = [];
  readonly cuesByWindow = new Map<string, SubtitleCue[]>();
  failNextError: Error | null = null;

  async checkHealth(): Promise<ProviderHealth> {
    return { ok: true, status: 'connected', apiVersion: '1', device: 'cuda', mode: 'stub' };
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

function createTwitchDom(): { container: HTMLDivElement; video: HTMLVideoElement } {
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
  container.appendChild(video);
  document.body.appendChild(container);
  return { container, video };
}

describe('OverlaySession with fake SubtitleProvider', () => {
  it('renders accessible high-contrast cues synced to video.currentTime and escapes HTML', async () => {
    const { container, video } = createTwitchDom();
    const provider = new FakeSubtitleProvider();
    provider.cuesByWindow.set('0-30', [
      { startSec: 1, endSec: 5, text: '<b>Hello</b> world', detectedLang: 'en' },
    ]);
    provider.cuesByWindow.set('30-60', [
      { startSec: 34, endSec: 39, text: 'After seek', detectedLang: 'en' },
    ]);

    const session = new OverlaySession({
      video,
      vodId: '2345678901',
      provider,
      preferences: toPublicPlaybackPreferences(DEFAULT_PREFERENCES),
    });

    video.currentTime = 2.5;
    session.start();
    await Promise.resolve();
    await Promise.resolve();

    const overlay = container.querySelector<HTMLDivElement>(`[${OVERLAY_ATTRIBUTE}="true"]`);
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute('aria-live')).toBe('polite');
    expect(overlay?.style.pointerEvents).toBe('none');
    expect(overlay?.style.display).toBe('block');
    expect(overlay?.textContent).toBe('<b>Hello</b> world');
    expect(overlay?.querySelector('b')).toBeNull();

    // Outside active cue timestamp -> hidden without refetching the same window.
    video.currentTime = 10;
    await session.syncToCurrentTime();
    expect(overlay?.style.display).toBe('none');
    expect(overlay?.textContent).toBe('');
    expect(provider.requests).toHaveLength(1);

    // Seeking to next aligned window fetches 30-60 and renders active cue.
    video.currentTime = 35;
    video.dispatchEvent(new Event('seeked'));
    await Promise.resolve();
    await Promise.resolve();
    expect(overlay?.style.display).toBe('block');
    expect(overlay?.textContent).toBe('After seek');
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.windowStartSec).toBe(30);
    expect(provider.requests[1]?.windowEndSec).toBe(60);

    // Seeking back to cached window does not re-call provider.
    video.currentTime = 2;
    await session.syncToCurrentTime();
    expect(overlay?.textContent).toBe('<b>Hello</b> world');
    expect(provider.requests).toHaveLength(2);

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
      preferences: toPublicPlaybackPreferences(DEFAULT_PREFERENCES),
      onError,
    });

    video.currentTime = 3;
    session.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(session.overlayElement.style.display).toBe('none');
    expect(session.overlayElement.textContent).toBe('');
    expect(onError).toHaveBeenCalledTimes(1);

    session.destroy();
  });
});

describe('Popup UI status and preferences controls', () => {
  it('renders English copy, corruption notice, service diagnostics, and persists changes', async () => {
    const html = readFileSync(resolve(__dirname, '../src/popup/index.html'), 'utf-8');
    document.documentElement.innerHTML = html;

    const savedPatches: unknown[] = [];
    const sendMessageMock = vi.fn(
      (message: RuntimeRequestMessage, callback: (response: RuntimeResponse<unknown>) => void) => {
        if (message.type === 'GET_PREFERENCES') {
          callback({
            ok: true,
            data: {
              preferences: DEFAULT_PREFERENCES,
              wasReset: true,
              notice: CORRUPTED_PREFERENCES_NOTICE,
            },
          });
          return;
        }
        if (message.type === 'GET_HEALTH') {
          callback({
            ok: true,
            data: {
              ok: false,
              status: 'disconnected',
              errorCode: 'service_unreachable',
              errorMessage: 'Local companion service is offline',
            } satisfies ProviderHealth,
          });
          return;
        }
        if (message.type === 'GET_DIAGNOSTICS') {
          callback({
            ok: true,
            data: {
              health: {
                ok: false,
                status: 'disconnected',
                errorCode: 'service_unreachable',
                errorMessage: 'Local companion service is offline',
              },
              lastError: {
                code: 'service_unreachable',
                message: 'Local companion service is offline',
                at: '2026-12-11T21:00:00.000Z',
              },
              preferencesNotice: CORRUPTED_PREFERENCES_NOTICE,
              updatedAt: '2026-12-11T21:00:00.000Z',
            } satisfies DiagnosticsSnapshot,
          });
          return;
        }
        if (message.type === 'SAVE_PREFERENCES') {
          savedPatches.push(message.payload);
          callback({
            ok: true,
            data: { ...DEFAULT_PREFERENCES, ...message.payload },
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
    expect(document.getElementById('preferences-notice')?.textContent).toBe(
      CORRUPTED_PREFERENCES_NOTICE,
    );
    expect(document.getElementById('status-text')?.textContent).toBe('Disconnected');
    expect(document.getElementById('last-error-text')?.textContent).toBe(
      'Local companion service is offline',
    );

    const sourceSelect = document.getElementById('source-lang-select') as HTMLSelectElement;
    sourceSelect.value = 'ja';
    sourceSelect.dispatchEvent(new Event('change'));
    await Promise.resolve();
    await Promise.resolve();

    expect(savedPatches).toContainEqual({
      enabled: true,
      sourceLang: 'ja',
      targetLang: 'es',
      sourceOnly: true,
    });
    expect(document.getElementById('save-feedback')?.textContent).toBe('Preferences saved.');

    vi.unstubAllGlobals();
  });
});
