import { ProviderError, type SubtitleProvider } from '../core/provider';
import { extractTwitchVodId, findTwitchVideoElement } from '../core/twitch';
import {
  PLAYBACK_CONFIG_PORT_NAME,
  type PlaybackConfigPortMessage,
  type ProviderHealth,
  type PublicPlaybackPreferences,
  type RuntimeRequestMessage,
  type RuntimeResponse,
  type WindowRequest,
  type WindowResponse,
} from '../core/types';
import { OverlaySession } from './overlay';

function sendBackgroundMessage<T>(message: RuntimeRequestMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response: RuntimeResponse<T> | undefined) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError) {
        reject(new ProviderError('runtime_error', runtimeError.message ?? 'Extension unavailable'));
        return;
      }
      if (!response) {
        reject(new ProviderError('empty_response', 'No response from extension background worker'));
        return;
      }
      if (!response.ok) {
        reject(new ProviderError(response.error.code, response.error.message));
        return;
      }
      resolve(response.data);
    });
  });
}

function isPlaybackConfigUpdate(message: unknown): message is PlaybackConfigPortMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'PLAYBACK_CONFIG_UPDATED' &&
    typeof (message as { payload?: unknown }).payload === 'object' &&
    (message as { payload?: unknown }).payload !== null
  );
}

const RECONCILE_THROTTLE_MS = 150;

class BackgroundRuntimeProvider implements SubtitleProvider {
  readonly id = 'chrome-runtime-bridge';
  private requestCounter = 0;

  checkHealth(): Promise<ProviderHealth> {
    return sendBackgroundMessage<ProviderHealth>({ type: 'GET_HEALTH' });
  }

  fetchWindow(request: WindowRequest, signal?: AbortSignal): Promise<WindowResponse> {
    if (signal?.aborted) {
      return Promise.reject(new ProviderError('aborted', 'Request was cancelled'));
    }

    this.requestCounter += 1;
    const requestId = `tab-${Date.now()}-${this.requestCounter}`;

    return new Promise<WindowResponse>((resolve, reject) => {
      let settled = false;

      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        void sendBackgroundMessage<{ cancelled: boolean }>({
          type: 'CANCEL_WINDOW',
          payload: { requestId },
        }).catch(() => {
          // Ignore best-effort cancellation failures if worker restarted.
        });
        reject(new ProviderError('aborted', 'Request was cancelled'));
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      void sendBackgroundMessage<WindowResponse>({
        type: 'FETCH_WINDOW',
        payload: request,
        requestId,
      })
        .then((response) => {
          signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            resolve(response);
          }
        })
        .catch((error: unknown) => {
          signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            reject(error);
          }
        });
    });
  }
}

function bootstrapContentScript(): void {
  if (typeof window === 'undefined' || typeof chrome === 'undefined' || !chrome.runtime) {
    return;
  }

  const provider = new BackgroundRuntimeProvider();
  let activeVodId: string | null = null;
  let activeVideo: HTMLVideoElement | null = null;
  let activeSession: OverlaySession | null = null;
  let configPort: chrome.runtime.Port | null = null;
  let syncing = false;

  const disconnectConfigPort = (): void => {
    if (configPort) {
      configPort.disconnect();
      configPort = null;
    }
  };

  const connectConfigPort = (): void => {
    if (configPort || typeof chrome.runtime.connect !== 'function') {
      return;
    }
    try {
      const port = chrome.runtime.connect({ name: PLAYBACK_CONFIG_PORT_NAME });
      port.onMessage.addListener((message: unknown) => {
        if (isPlaybackConfigUpdate(message)) {
          activeSession?.updatePreferences(message.payload);
        }
      });
      port.onDisconnect.addListener(() => {
        if (configPort === port) {
          configPort = null;
        }
      });
      configPort = port;
    } catch {
      configPort = null;
    }
  };

  const stopSession = (): void => {
    const hadSession = activeSession !== null;
    activeSession?.destroy();
    activeSession = null;
    activeVodId = null;
    activeVideo = null;
    disconnectConfigPort();
    if (hadSession) {
      void sendBackgroundMessage<{ cancelledCount: number }>({
        type: 'CANCEL_TAB_WINDOWS',
      }).catch(() => {
        // Ignore best-effort cleanup errors.
      });
    }
  };

  const reconcilePage = async (): Promise<void> => {
    if (syncing) {
      return;
    }
    syncing = true;
    try {
      const vodId = extractTwitchVodId(window.location.href);
      if (!vodId) {
        stopSession();
        return;
      }

      const video = findTwitchVideoElement(document);
      if (!video) {
        stopSession();
        return;
      }

      if (activeSession && activeVodId === vodId && activeVideo === video) {
        connectConfigPort();
        return;
      }

      stopSession();
      const preferences = await sendBackgroundMessage<PublicPlaybackPreferences>({
        type: 'GET_PLAYBACK_CONFIG',
      });
      if (extractTwitchVodId(window.location.href) !== vodId) {
        return;
      }

      activeVodId = vodId;
      activeVideo = video;
      activeSession = new OverlaySession({
        video,
        vodId,
        provider,
        preferences,
      });
      activeSession.start();
      connectConfigPort();
    } catch {
      // Keep Twitch playback completely uninterrupted if background worker is unavailable.
      stopSession();
    } finally {
      syncing = false;
    }
  };

  let reconcileTimer: number | null = null;
  const scheduleReconcile = (): void => {
    if (reconcileTimer !== null) {
      return;
    }
    reconcileTimer = window.setTimeout(() => {
      reconcileTimer = null;
      void reconcilePage();
    }, RECONCILE_THROTTLE_MS);
  };

  const observer = new MutationObserver(() => {
    scheduleReconcile();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  window.addEventListener('popstate', () => {
    void reconcilePage();
  });

  window.addEventListener('pagehide', () => {
    stopSession();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && activeSession) {
      connectConfigPort();
      void sendBackgroundMessage<PublicPlaybackPreferences>({
        type: 'GET_PLAYBACK_CONFIG',
      })
        .then((nextPreferences) => {
          activeSession?.updatePreferences(nextPreferences);
        })
        .catch(() => {
          // Ignore transient worker restart errors.
        });
    }
  });

  void reconcilePage();
}

bootstrapContentScript();
