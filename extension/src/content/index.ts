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

class BackgroundRuntimeProvider implements SubtitleProvider {
  readonly id = 'chrome-runtime-bridge';

  checkHealth(): Promise<ProviderHealth> {
    return sendBackgroundMessage<ProviderHealth>({ type: 'GET_HEALTH' });
  }

  fetchWindow(request: WindowRequest): Promise<WindowResponse> {
    return sendBackgroundMessage<WindowResponse>({
      type: 'FETCH_WINDOW',
      payload: request,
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
    activeSession?.destroy();
    activeSession = null;
    activeVodId = null;
    activeVideo = null;
    disconnectConfigPort();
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

  const observer = new MutationObserver(() => {
    void reconcilePage();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  window.addEventListener('popstate', () => {
    void reconcilePage();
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
