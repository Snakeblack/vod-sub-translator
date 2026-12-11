import {
  loadPreferences,
  savePreferences,
  toPublicPlaybackPreferences,
  type StorageAreaLike,
} from '../core/preferences';
import { ProviderError, type SubtitleProvider } from '../core/provider';
import {
  PLAYBACK_CONFIG_PORT_NAME,
  type DiagnosticsSnapshot,
  type PlaybackConfigPortMessage,
  type PublicPlaybackPreferences,
  type RuntimeRequestMessage,
  type RuntimeResponse,
  type UserPreferences,
} from '../core/types';
import { LocalServiceProvider } from './local-provider';

export interface BackgroundSenderLike {
  id?: string;
  tab?: { id?: number };
}

export interface BackgroundDependencies {
  runtimeId: string;
  storage: StorageAreaLike;
  createProvider?: (preferences: UserPreferences) => SubtitleProvider;
  now?: () => string;
  onPlaybackPreferencesChanged?: (preferences: PublicPlaybackPreferences) => void;
}

function isRuntimeRequestMessage(value: unknown): value is RuntimeRequestMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
  );
}

export function createBackgroundController(deps: BackgroundDependencies): {
  handleMessage: (
    message: unknown,
    sender: BackgroundSenderLike,
  ) => Promise<RuntimeResponse<unknown>>;
} {
  const createProvider =
    deps.createProvider ??
    ((preferences: UserPreferences) =>
      new LocalServiceProvider({
        serviceUrl: preferences.serviceUrl,
        authToken: preferences.authToken,
      }));
  const now = deps.now ?? (() => new Date().toISOString());

  let diagnostics: DiagnosticsSnapshot = {
    health: {
      ok: false,
      status: 'disconnected',
      errorCode: 'not_checked',
      errorMessage: 'Service status has not been checked yet',
    },
    lastError: null,
    preferencesNotice: null,
    updatedAt: null,
  };

  async function loadValidatedPreferences(): Promise<UserPreferences> {
    const loaded = await loadPreferences(deps.storage);
    if (loaded.wasReset && loaded.notice) {
      diagnostics = {
        ...diagnostics,
        preferencesNotice: loaded.notice,
      };
    }
    return loaded.preferences;
  }

  async function handleMessage(
    message: unknown,
    sender: BackgroundSenderLike,
  ): Promise<RuntimeResponse<unknown>> {
    if (sender.id !== deps.runtimeId) {
      return {
        ok: false,
        error: {
          code: 'unauthorized_sender',
          message: 'Message sender is not this extension',
        },
      };
    }

    if (!isRuntimeRequestMessage(message)) {
      return {
        ok: false,
        error: {
          code: 'invalid_message',
          message: 'Unsupported runtime message payload',
        },
      };
    }

    const isFromTab = sender.tab !== undefined;

    try {
      switch (message.type) {
        case 'GET_PLAYBACK_CONFIG': {
          const prefs = await loadValidatedPreferences();
          return {
            ok: true,
            data: toPublicPlaybackPreferences(prefs),
          };
        }

        case 'GET_PREFERENCES': {
          if (isFromTab) {
            return {
              ok: false,
              error: {
                code: 'forbidden_context',
                message: 'Full preferences are only accessible from extension pages',
              },
            };
          }
          const loaded = await loadPreferences(deps.storage);
          if (loaded.wasReset && loaded.notice) {
            diagnostics = {
              ...diagnostics,
              preferencesNotice: loaded.notice,
            };
          }
          return {
            ok: true,
            data: loaded,
          };
        }

        case 'SAVE_PREFERENCES': {
          if (isFromTab) {
            return {
              ok: false,
              error: {
                code: 'forbidden_context',
                message: 'Preferences cannot be modified from content scripts',
              },
            };
          }
          const updated = await savePreferences(deps.storage, message.payload);
          diagnostics = {
            ...diagnostics,
            preferencesNotice: null,
          };
          deps.onPlaybackPreferencesChanged?.(toPublicPlaybackPreferences(updated));
          return {
            ok: true,
            data: updated,
          };
        }

        case 'GET_HEALTH': {
          const prefs = await loadValidatedPreferences();
          const provider = createProvider(prefs);
          const health = await provider.checkHealth();
          const timestamp = now();
          diagnostics = {
            ...diagnostics,
            health,
            lastError: health.ok
              ? diagnostics.lastError
              : {
                  code: health.errorCode ?? 'health_failed',
                  message: health.errorMessage ?? 'Local service unavailable',
                  at: timestamp,
                },
            updatedAt: timestamp,
          };
          return {
            ok: true,
            data: health,
          };
        }

        case 'FETCH_WINDOW': {
          const prefs = await loadValidatedPreferences();
          const provider = createProvider(prefs);
          const windowResponse = await provider.fetchWindow(message.payload);
          return {
            ok: true,
            data: windowResponse,
          };
        }

        case 'GET_DIAGNOSTICS': {
          if (isFromTab) {
            return {
              ok: false,
              error: {
                code: 'forbidden_context',
                message: 'Diagnostics are only accessible from extension pages',
              },
            };
          }
          await loadValidatedPreferences();
          return {
            ok: true,
            data: diagnostics,
          };
        }

        default:
          return {
            ok: false,
            error: {
              code: 'unknown_message_type',
              message: 'Unknown runtime message type',
            },
          };
      }
    } catch (error) {
      const code = error instanceof ProviderError ? error.code : 'background_error';
      const errorMessage = error instanceof Error ? error.message : 'Unexpected background error';
      diagnostics = {
        ...diagnostics,
        lastError: {
          code,
          message: errorMessage,
          at: now(),
        },
        updatedAt: now(),
      };
      return {
        ok: false,
        error: {
          code,
          message: errorMessage,
        },
      };
    }
  }

  return { handleMessage };
}

function registerChromeBackground(): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage || !chrome.storage?.local) {
    return;
  }

  // Restrict chrome.storage.local to trusted extension contexts so Twitch tabs
  // cannot read or overwrite authToken or serviceUrl directly.
  if (typeof chrome.storage.local.setAccessLevel === 'function') {
    void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  }

  const playbackPorts = new Set<chrome.runtime.Port>();

  const broadcastPlaybackConfig = (preferences: PublicPlaybackPreferences): void => {
    const update: PlaybackConfigPortMessage = {
      type: 'PLAYBACK_CONFIG_UPDATED',
      payload: preferences,
    };
    for (const port of playbackPorts) {
      try {
        port.postMessage(update);
      } catch {
        playbackPorts.delete(port);
      }
    }
  };

  if (chrome.runtime.onConnect) {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== PLAYBACK_CONFIG_PORT_NAME || port.sender?.id !== chrome.runtime.id) {
        port.disconnect();
        return;
      }
      playbackPorts.add(port);
      port.onDisconnect.addListener(() => {
        playbackPorts.delete(port);
      });
    });
  }

  const controller = createBackgroundController({
    runtimeId: chrome.runtime.id,
    storage: {
      get: (keys) => chrome.storage.local.get(keys),
      set: (items) => chrome.storage.local.set(items),
    },
    onPlaybackPreferencesChanged: broadcastPlaybackConfig,
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    void controller.handleMessage(message, sender).then(sendResponse);
    return true;
  });
}

registerChromeBackground();
