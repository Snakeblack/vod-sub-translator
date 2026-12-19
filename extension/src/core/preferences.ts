import {
  DEFAULT_LOOK_AHEAD_WINDOWS,
  DEFAULT_SERVICE_URL,
  DEFAULT_WINDOW_DURATION_SEC,
  MAX_LOOK_AHEAD_WINDOWS,
  MAX_WINDOW_DURATION_SEC,
  type PreferencesLoadResult,
  type ProviderMode,
  type PublicPlaybackPreferences,
  type UserPreferences,
} from './types';

export const PREFERENCES_STORAGE_KEY = 'vst.preferences';
export const PREFERENCES_SCHEMA_VERSION = 1 as const;
export const CORRUPTED_PREFERENCES_NOTICE =
  'Stored preferences were corrupted and reset to defaults.';

export const BUILT_IN_TRANSLATION_PAIRS: ReadonlySet<string> = new Set([
  'de->en',
  'de->es',
  'en->de',
  'en->es',
  'en->fr',
  'en->it',
  'es->de',
  'es->en',
  'es->fr',
  'fr->en',
  'fr->es',
  'it->en',
]);

const PROVIDER_MODES: ReadonlySet<string> = new Set(['auto', 'local', 'browser']);
const LANG_CODE_PATTERN = /^[a-z]{2,3}$/;
const LOOPBACK_URL_PATTERN = /^http:\/\/127\.0\.0\.1(?::([0-9]{1,5}))?\/?$/;

export const DEFAULT_PREFERENCES: Readonly<UserPreferences> = Object.freeze({
  schemaVersion: PREFERENCES_SCHEMA_VERSION,
  enabled: true,
  sourceLang: 'en',
  targetLang: 'es',
  sourceOnly: true,
  serviceUrl: DEFAULT_SERVICE_URL,
  windowDurationSec: DEFAULT_WINDOW_DURATION_SEC,
  lookAheadWindows: DEFAULT_LOOK_AHEAD_WINDOWS,
  authToken: '',
  providerMode: 'auto',
});

export interface StorageAreaLike {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export function isValidLanguageCode(value: unknown): value is string {
  return typeof value === 'string' && LANG_CODE_PATTERN.test(value);
}

export function isBuiltInTranslationPair(sourceLang: string, targetLang: string): boolean {
  if (!isValidLanguageCode(sourceLang) || !isValidLanguageCode(targetLang)) {
    return false;
  }
  return sourceLang === targetLang || BUILT_IN_TRANSLATION_PAIRS.has(`${sourceLang}->${targetLang}`);
}

/**
 * Strictly validates that the configured local companion URL targets 127.0.0.1 over HTTP
 * with no credentials, path, query, or fragment.
 */
export function normalizeLoopbackServiceUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  const match = LOOPBACK_URL_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }
  const portText = match[1];
  if (portText !== undefined) {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    return `http://127.0.0.1:${port}`;
  }
  return 'http://127.0.0.1';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidWindowDuration(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 5 &&
    value <= MAX_WINDOW_DURATION_SEC
  );
}

function isValidProviderMode(value: unknown): value is ProviderMode {
  return typeof value === 'string' && PROVIDER_MODES.has(value);
}

function isValidLookAheadWindows(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_LOOK_AHEAD_WINDOWS
  );
}

/**
 * Validates and migrates raw data read from chrome.storage.local.
 * Missing storage silently uses defaults; corrupted or incompatible schema payloads
 * fall back to defaults and signal a non-blocking popup notice.
 */
export function parseStoredPreferences(raw: unknown): PreferencesLoadResult {
  if (raw === undefined || raw === null) {
    return {
      preferences: { ...DEFAULT_PREFERENCES },
      wasReset: false,
    };
  }

  if (!isPlainRecord(raw)) {
    return {
      preferences: { ...DEFAULT_PREFERENCES },
      wasReset: true,
      notice: CORRUPTED_PREFERENCES_NOTICE,
    };
  }

  if (raw.schemaVersion !== PREFERENCES_SCHEMA_VERSION) {
    return {
      preferences: { ...DEFAULT_PREFERENCES },
      wasReset: true,
      notice: CORRUPTED_PREFERENCES_NOTICE,
    };
  }

  const enabled = raw.enabled === undefined ? DEFAULT_PREFERENCES.enabled : raw.enabled;
  const sourceLang = raw.sourceLang === undefined ? DEFAULT_PREFERENCES.sourceLang : raw.sourceLang;
  const targetLang = raw.targetLang === undefined ? DEFAULT_PREFERENCES.targetLang : raw.targetLang;
  const sourceOnly = raw.sourceOnly === undefined ? DEFAULT_PREFERENCES.sourceOnly : raw.sourceOnly;
  const rawServiceUrl =
    raw.serviceUrl === undefined ? DEFAULT_PREFERENCES.serviceUrl : raw.serviceUrl;
  const windowDurationSec =
    raw.windowDurationSec === undefined
      ? DEFAULT_PREFERENCES.windowDurationSec
      : raw.windowDurationSec;
  const lookAheadWindows =
    raw.lookAheadWindows === undefined
      ? DEFAULT_PREFERENCES.lookAheadWindows
      : raw.lookAheadWindows;
  const authToken = raw.authToken === undefined ? DEFAULT_PREFERENCES.authToken : raw.authToken;
  const providerMode =
    raw.providerMode === undefined ? DEFAULT_PREFERENCES.providerMode : raw.providerMode;

  const normalizedUrl = normalizeLoopbackServiceUrl(rawServiceUrl);

  if (
    typeof enabled !== 'boolean' ||
    !isValidLanguageCode(sourceLang) ||
    !isValidLanguageCode(targetLang) ||
    typeof sourceOnly !== 'boolean' ||
    normalizedUrl === null ||
    !isValidWindowDuration(windowDurationSec) ||
    !isValidLookAheadWindows(lookAheadWindows) ||
    typeof authToken !== 'string' ||
    authToken.length > 256 ||
    !isValidProviderMode(providerMode)
  ) {
    return {
      preferences: { ...DEFAULT_PREFERENCES },
      wasReset: true,
      notice: CORRUPTED_PREFERENCES_NOTICE,
    };
  }

  return {
    preferences: {
      schemaVersion: PREFERENCES_SCHEMA_VERSION,
      enabled,
      sourceLang,
      targetLang,
      sourceOnly,
      serviceUrl: normalizedUrl,
      windowDurationSec,
      lookAheadWindows,
      authToken: authToken.trim(),
      providerMode,
    },
    wasReset: false,
  };
}

export function applyPreferencesPatch(
  current: UserPreferences,
  patch: Partial<UserPreferences>,
): UserPreferences {
  const candidate: Record<string, unknown> = {
    ...current,
    ...patch,
    schemaVersion: PREFERENCES_SCHEMA_VERSION,
  };

  const parsed = parseStoredPreferences(candidate);
  if (parsed.wasReset) {
    throw new Error('Invalid preferences update payload');
  }
  return parsed.preferences;
}

export function toPublicPlaybackPreferences(
  preferences: UserPreferences,
): PublicPlaybackPreferences {
  return {
    schemaVersion: preferences.schemaVersion,
    enabled: preferences.enabled,
    sourceLang: preferences.sourceLang,
    targetLang: preferences.targetLang,
    sourceOnly: preferences.sourceOnly,
    windowDurationSec: preferences.windowDurationSec,
    lookAheadWindows: preferences.lookAheadWindows,
  };
}

export async function loadPreferences(storage: StorageAreaLike): Promise<PreferencesLoadResult> {
  const items = await storage.get(PREFERENCES_STORAGE_KEY);
  const result = parseStoredPreferences(items[PREFERENCES_STORAGE_KEY]);
  if (result.wasReset) {
    await storage.set({ [PREFERENCES_STORAGE_KEY]: result.preferences });
  }
  return result;
}

export async function savePreferences(
  storage: StorageAreaLike,
  patch: Partial<UserPreferences>,
): Promise<UserPreferences> {
  const loaded = await loadPreferences(storage);
  const updated = applyPreferencesPatch(loaded.preferences, patch);
  await storage.set({ [PREFERENCES_STORAGE_KEY]: updated });
  return updated;
}
