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
import { BROWSER_ENGINE_UNAVAILABLE, EngineSelectingProvider } from '../core/provider-selector';
import { IndexedDbWindowCache } from '../core/window-cache';
import { OFFSCREEN_DOCUMENT_PATH } from '../offscreen/messages';
import { BrowserWebGPUProvider } from './browser-provider';
import { LocalServiceProvider } from './local-provider';
import { OffscreenEngineClient, type OffscreenHost } from './offscreen-engine';

export interface BackgroundSenderLike {
  id?: string;
  tab?: { id?: number };
}

export interface BackgroundDependencies {
  runtimeId: string;
  storage: StorageAreaLike;
  createProvider?: (preferences: UserPreferences) => SubtitleProvider;
  /** Fallback engine that runs in the browser; without it only the local service is used. */
  browserProvider?: SubtitleProvider;
  now?: () => string;
  onPlaybackPreferencesChanged?: (preferences: PublicPlaybackPreferences) => void;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_IN_FLIGHT_PER_TAB = 8;
const HEALTH_RECOVERABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'not_checked',
  'service_unreachable',
  'timeout',
  'health_failed',
  'service_degraded',
  'incompatible_api_version',
  'unauthorized_client',
  'unauthorized_token',
  'forbidden_origin',
  'forbidden_host',
  'invalid_response',
  'invalid_service_url',
  BROWSER_ENGINE_UNAVAILABLE,
]);

interface InFlightWindowEntry {
  controller: AbortController;
  tabId: number | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRuntimeRequestMessage(value: unknown): value is RuntimeRequestMessage {
  return isPlainRecord(value) && typeof value.type === 'string';
}

function isValidRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}

export function createBackgroundController(deps: BackgroundDependencies): {
  handleMessage: (
    message: unknown,
    sender: BackgroundSenderLike,
  ) => Promise<RuntimeResponse<unknown>>;
  cancelTabRequests: (tabId: number) => number;
} {
  const createProvider =
    deps.createProvider ??
    ((preferences: UserPreferences) => {
      const local = new LocalServiceProvider({
        serviceUrl: preferences.serviceUrl,
        authToken: preferences.authToken,
      });
      return deps.browserProvider
        ? new EngineSelectingProvider({
            mode: preferences.providerMode,
            local,
            browser: deps.browserProvider,
          })
        : local;
    });
  const now = deps.now ?? (() => new Date().toISOString());

  const inFlightWindows = new Map<string, InFlightWindowEntry>();
  let fallbackRequestCounter = 0;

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

  function cancelTabRequests(tabId: number): number {
    let cancelledCount = 0;
    for (const [requestId, entry] of inFlightWindows) {
      if (entry.tabId === tabId) {
        inFlightWindows.delete(requestId);
        entry.controller.abort();
        cancelledCount += 1;
      }
    }
    return cancelledCount;
  }

  function countInFlightForTab(tabId: number): number {
    let count = 0;
    for (const entry of inFlightWindows.values()) {
      if (entry.tabId === tabId) {
        count += 1;
      }
    }
    return count;
  }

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
          if (!isPlainRecord(message.payload)) {
            return {
              ok: false,
              error: {
                code: 'invalid_message',
                message: 'SAVE_PREFERENCES requires a preferences object payload',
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
          const nextLastError = health.ok
            ? diagnostics.lastError &&
              HEALTH_RECOVERABLE_ERROR_CODES.has(diagnostics.lastError.code)
              ? null
              : diagnostics.lastError
            : {
                code: health.errorCode ?? 'health_failed',
                message: health.errorMessage ?? 'Local service unavailable',
                at: timestamp,
              };
          diagnostics = {
            ...diagnostics,
            health,
            lastError: nextLastError,
            updatedAt: timestamp,
          };
          return {
            ok: true,
            data: health,
          };
        }

        case 'FETCH_WINDOW': {
          if (!isPlainRecord(message.payload)) {
            return {
              ok: false,
              error: {
                code: 'invalid_message',
                message: 'FETCH_WINDOW requires a window request payload',
              },
            };
          }
          const senderTabId = sender.tab?.id;
          let requestKey: string;
          if (message.requestId !== undefined) {
            if (!isValidRequestId(message.requestId)) {
              return {
                ok: false,
                error: {
                  code: 'invalid_message',
                  message: 'Invalid requestId format',
                },
              };
            }
            requestKey = message.requestId;
          } else {
            fallbackRequestCounter += 1;
            requestKey = `bg-${fallbackRequestCounter}`;
          }

          if (inFlightWindows.has(requestKey)) {
            return {
              ok: false,
              error: {
                code: 'duplicate_request_id',
                message: 'Window request ID is already in flight',
              },
            };
          }

          if (senderTabId !== undefined && countInFlightForTab(senderTabId) >= MAX_IN_FLIGHT_PER_TAB) {
            return {
              ok: false,
              error: {
                code: 'too_many_requests',
                message: 'Too many concurrent window requests for this tab',
              },
            };
          }

          const controller = new AbortController();
          inFlightWindows.set(requestKey, {
            controller,
            tabId: senderTabId,
          });

          try {
            const prefs = await loadValidatedPreferences();
            if (controller.signal.aborted) {
              throw new ProviderError('aborted', 'Request was cancelled');
            }
            const provider = createProvider(prefs);
            const windowResponse = await provider.fetchWindow(message.payload, controller.signal);
            return {
              ok: true,
              data: windowResponse,
            };
          } finally {
            const tracked = inFlightWindows.get(requestKey);
            if (tracked?.controller === controller) {
              inFlightWindows.delete(requestKey);
            }
          }
        }

        case 'CANCEL_WINDOW': {
          const rawRequestId =
            typeof message.payload === 'object' && message.payload !== null
              ? (message.payload as { requestId?: unknown }).requestId
              : undefined;
          if (!isValidRequestId(rawRequestId)) {
            return {
              ok: false,
              error: {
                code: 'invalid_message',
                message: 'CANCEL_WINDOW requires a valid requestId',
              },
            };
          }

          const entry = inFlightWindows.get(rawRequestId);
          if (!entry) {
            return {
              ok: true,
              data: { cancelled: false },
            };
          }

          if (isFromTab && (sender.tab?.id === undefined || entry.tabId !== sender.tab.id)) {
            return {
              ok: false,
              error: {
                code: 'forbidden_context',
                message: 'Cannot cancel requests owned by another tab',
              },
            };
          }

          inFlightWindows.delete(rawRequestId);
          entry.controller.abort();
          return {
            ok: true,
            data: { cancelled: true },
          };
        }

        case 'CANCEL_TAB_WINDOWS': {
          const senderTabId = sender.tab?.id;
          const cancelledCount =
            senderTabId !== undefined ? cancelTabRequests(senderTabId) : 0;
          return {
            ok: true,
            data: { cancelledCount },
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

        case 'CLEAR_LAST_ERROR': {
          if (isFromTab) {
            return {
              ok: false,
              error: {
                code: 'forbidden_context',
                message: 'Diagnostics can only be cleared from extension pages',
              },
            };
          }
          diagnostics = {
            ...diagnostics,
            lastError: null,
            updatedAt: now(),
          };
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
      if (error instanceof ProviderError && error.code === 'aborted') {
        return {
          ok: false,
          error: {
            code: 'aborted',
            message: error.message,
          },
        };
      }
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

  return { handleMessage, cancelTabRequests };
}

function createChromeOffscreenHost(): OffscreenHost {
  return {
    hasDocument: async () =>
      (
        await chrome.runtime.getContexts({
          contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
        })
      ).length > 0,
    createDocument: () =>
      chrome.offscreen.createDocument({
        url: OFFSCREEN_DOCUMENT_PATH,
        reasons: [chrome.offscreen.Reason.WORKERS],
        justification: 'Runs the speech recognition and translation models of the browser engine',
      }),
    sendMessage: (message) => chrome.runtime.sendMessage(message),
  };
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

  const controller = createBackgroundController({
    runtimeId: chrome.runtime.id,
    storage: {
      get: (keys) => chrome.storage.local.get(keys),
      set: (items) => chrome.storage.local.set(items),
    },
    onPlaybackPreferencesChanged: broadcastPlaybackConfig,
    browserProvider: new BrowserWebGPUProvider({
      engine: new OffscreenEngineClient(createChromeOffscreenHost()),
      cache: new IndexedDbWindowCache(),
    }),
  });

  if (chrome.runtime.onConnect) {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== PLAYBACK_CONFIG_PORT_NAME || port.sender?.id !== chrome.runtime.id) {
        port.disconnect();
        return;
      }
      const tabId = port.sender?.tab?.id;
      playbackPorts.add(port);
      port.onDisconnect.addListener(() => {
        playbackPorts.delete(port);
        if (tabId !== undefined) {
          controller.cancelTabRequests(tabId);
        }
      });
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    void controller.handleMessage(message, sender).then(sendResponse);
    return true;
  });
}

registerChromeBackground();
