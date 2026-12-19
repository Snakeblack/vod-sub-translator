export const API_VERSION = '1';
export const CLIENT_HEADER_NAME = 'X-VST-Client';
export const TOKEN_HEADER_NAME = 'X-VST-Token';
export const CLIENT_HEADER_VALUE = 'extension/0.1.0';
export const DEFAULT_SERVICE_URL = 'http://127.0.0.1:8765';
export const DEFAULT_WINDOW_DURATION_SEC = 30;
export const MAX_WINDOW_DURATION_SEC = 120;
export const DEFAULT_LOOK_AHEAD_WINDOWS = 2;
export const MAX_LOOK_AHEAD_WINDOWS = 4;
export const PLAYBACK_CONFIG_PORT_NAME = 'vst-playback-config';

/** Which subtitle engine the user allows: local service first with browser fallback, or only one. */
export type ProviderMode = 'auto' | 'local' | 'browser';
export type SubtitleEngine = 'local' | 'browser';

export interface SubtitleCue {
  startSec: number;
  endSec: number;
  text: string;
  detectedLang: string;
}

export interface WindowRequest {
  vodId: string;
  windowStartSec: number;
  windowEndSec: number;
  sourceLang: string;
  targetLang: string;
  sourceOnly: boolean;
}

export interface WindowResponse {
  apiVersion: string;
  vodId: string;
  windowStartSec: number;
  windowEndSec: number;
  sourceLang: string;
  targetLang: string;
  sourceOnly: boolean;
  cached: boolean;
  cues: SubtitleCue[];
}

export interface HealthCapabilities {
  windowedAudio: boolean;
  sourceLangFilter: boolean;
  cache: boolean;
}

export interface ProviderHealth {
  ok: boolean;
  status: 'connected' | 'degraded' | 'disconnected' | 'error';
  /** Engine that answered; set by the engine selector. */
  engine?: SubtitleEngine;
  apiVersion?: string;
  serviceVersion?: string;
  device?: 'cuda' | 'cpu' | 'webgpu' | 'unknown';
  mode?: 'stub' | 'local' | 'browser';
  defaultWindowSec?: number;
  capabilities?: HealthCapabilities;
  errorCode?: string;
  errorMessage?: string;
}

export interface UserPreferences {
  schemaVersion: 1;
  enabled: boolean;
  sourceLang: string;
  targetLang: string;
  sourceOnly: boolean;
  serviceUrl: string;
  windowDurationSec: number;
  lookAheadWindows: number;
  authToken: string;
  providerMode: ProviderMode;
}

export type PublicPlaybackPreferences = Omit<
  UserPreferences,
  'authToken' | 'serviceUrl' | 'providerMode'
>;

export interface PreferencesLoadResult {
  preferences: UserPreferences;
  wasReset: boolean;
  notice?: string;
}

export interface DiagnosticsSnapshot {
  health: ProviderHealth;
  lastError: { code: string; message: string; at: string } | null;
  preferencesNotice: string | null;
  updatedAt: string | null;
}

export type RuntimeRequestMessage =
  | { type: 'GET_HEALTH' }
  | { type: 'FETCH_WINDOW'; payload: WindowRequest; requestId?: string }
  | { type: 'CANCEL_WINDOW'; payload: { requestId: string } }
  | { type: 'CANCEL_TAB_WINDOWS' }
  | { type: 'GET_PREFERENCES' }
  | { type: 'GET_PLAYBACK_CONFIG' }
  | { type: 'SAVE_PREFERENCES'; payload: Partial<UserPreferences> }
  | { type: 'GET_DIAGNOSTICS' }
  | { type: 'CLEAR_LAST_ERROR' };

export type RuntimeResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

export interface PlaybackConfigPortMessage {
  type: 'PLAYBACK_CONFIG_UPDATED';
  payload: PublicPlaybackPreferences;
}
