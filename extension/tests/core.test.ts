import { describe, expect, it } from 'vitest';
import {
  CORRUPTED_PREFERENCES_NOTICE,
  DEFAULT_PREFERENCES,
  PREFERENCES_STORAGE_KEY,
  applyPreferencesPatch,
  isBuiltInTranslationPair,
  loadPreferences,
  normalizeLoopbackServiceUrl,
  parseStoredPreferences,
  savePreferences,
  toPublicPlaybackPreferences,
  type StorageAreaLike,
} from '../src/core/preferences';
import { extractTwitchVodId, isValidVodId } from '../src/core/twitch';
import {
  alignWindow,
  buildWindowCacheKey,
  findActiveCues,
  getLookAheadWindows,
} from '../src/core/windowing';

class MemoryStorage implements StorageAreaLike {
  readonly data: Record<string, unknown> = {};

  constructor(initial?: Record<string, unknown>) {
    if (initial) {
      Object.assign(this.data, initial);
    }
  }

  async get(keys: string): Promise<Record<string, unknown>> {
    return { [keys]: this.data[keys] };
  }

  async set(items: Record<string, unknown>): Promise<void> {
    Object.assign(this.data, items);
  }
}

describe('windowing', () => {
  it('aligns timestamps to fixed 30s boundaries and clamps negatives to 0', () => {
    expect(alignWindow(0)).toEqual({ windowIndex: 0, windowStartSec: 0, windowEndSec: 30 });
    expect(alignWindow(14.9)).toEqual({ windowIndex: 0, windowStartSec: 0, windowEndSec: 30 });
    expect(alignWindow(30)).toEqual({ windowIndex: 1, windowStartSec: 30, windowEndSec: 60 });
    expect(alignWindow(65.4, 30)).toEqual({ windowIndex: 2, windowStartSec: 60, windowEndSec: 90 });
    expect(alignWindow(-12)).toEqual({ windowIndex: 0, windowStartSec: 0, windowEndSec: 30 });
    expect(alignWindow(Number.NaN)).toEqual({ windowIndex: 0, windowStartSec: 0, windowEndSec: 30 });
  });

  it('rejects out-of-range window durations', () => {
    expect(() => alignWindow(10, 0)).toThrow(RangeError);
    expect(() => alignWindow(10, 121)).toThrow(RangeError);
  });

  it('computes active and look-ahead windows in order and clips beyond known VOD duration', () => {
    expect(getLookAheadWindows(32, 30, 2)).toEqual([
      { windowIndex: 1, windowStartSec: 30, windowEndSec: 60 },
      { windowIndex: 2, windowStartSec: 60, windowEndSec: 90 },
      { windowIndex: 3, windowStartSec: 90, windowEndSec: 120 },
    ]);

    expect(getLookAheadWindows(32, 30, 3, 85)).toEqual([
      { windowIndex: 1, windowStartSec: 30, windowEndSec: 60 },
      { windowIndex: 2, windowStartSec: 60, windowEndSec: 90 },
    ]);

    expect(getLookAheadWindows(95, 30, 2, 90)).toEqual([]);
  });

  it('builds deterministic window cache keys and selects active cues by currentTime', () => {
    const key = buildWindowCacheKey({
      vodId: '2345678901',
      windowStartSec: 30,
      windowEndSec: 60,
      sourceLang: 'en',
      targetLang: 'es',
      sourceOnly: true,
    });
    expect(key).toBe('2345678901:en->es:source-only:30-60');

    const cues = [
      { startSec: 10, endSec: 15, text: 'Second', detectedLang: 'en' },
      { startSec: 2, endSec: 6, text: 'First', detectedLang: 'en' },
      { startSec: 4, endSec: 7, text: 'Overlap', detectedLang: 'en' },
    ];
    expect(findActiveCues(cues, 1.99)).toEqual([]);
    expect(findActiveCues(cues, 4.5).map((c) => c.text)).toEqual(['First', 'Overlap']);
    expect(findActiveCues(cues, 6.0).map((c) => c.text)).toEqual(['Overlap']);
  });
});

describe('twitch VOD detection', () => {
  it('extracts numeric VOD IDs from valid Twitch URLs and paths', () => {
    expect(extractTwitchVodId('https://www.twitch.tv/videos/2345678901?t=01h02m03s')).toBe(
      '2345678901',
    );
    expect(extractTwitchVodId('https://twitch.tv/videos/987654/')).toBe('987654');
    expect(extractTwitchVodId('/videos/12345?filter=archives')).toBe('12345');
    expect(isValidVodId('2345678901')).toBe(true);
  });

  it('rejects non-Twitch hosts, insecure schemes, non-VOD routes, and non-numeric IDs', () => {
    expect(extractTwitchVodId('http://www.twitch.tv/videos/2345678901')).toBeNull();
    expect(extractTwitchVodId('https://evil.example/videos/2345678901')).toBeNull();
    expect(extractTwitchVodId('https://www.twitch.tv/streamer')).toBeNull();
    expect(extractTwitchVodId('https://www.twitch.tv/videos/abc123')).toBeNull();
    expect(extractTwitchVodId('/videos/12345/../etc')).toBeNull();
    expect(isValidVodId('12345;ls')).toBe(false);
  });
});

describe('preferences persistence and schema compatibility', () => {
  it('returns defaults without reset notice when storage is empty', async () => {
    const storage = new MemoryStorage();
    const result = await loadPreferences(storage);

    expect(result.wasReset).toBe(false);
    expect(result.notice).toBeUndefined();
    expect(result.preferences).toEqual(DEFAULT_PREFERENCES);
    expect(storage.data[PREFERENCES_STORAGE_KEY]).toBeUndefined();
  });

  it('keeps backward compatibility for pre-Phase-4 v1 preference records without lookAheadWindows', () => {
    const parsed = parseStoredPreferences({
      schemaVersion: 1,
      enabled: false,
      sourceLang: 'ja',
      targetLang: 'en',
      sourceOnly: true,
      serviceUrl: 'http://127.0.0.1:8765',
      windowDurationSec: 30,
      authToken: '',
    });

    expect(parsed.wasReset).toBe(false);
    expect(parsed.preferences).toEqual({
      ...DEFAULT_PREFERENCES,
      enabled: false,
      sourceLang: 'ja',
      targetLang: 'en',
      lookAheadWindows: 2,
    });
  });

  it('validates lookAheadWindows bounds and built-in OPUS-MT pair checks', () => {
    expect(parseStoredPreferences({ schemaVersion: 1, lookAheadWindows: 0 }).wasReset).toBe(false);
    expect(parseStoredPreferences({ schemaVersion: 1, lookAheadWindows: 4 }).wasReset).toBe(false);
    expect(parseStoredPreferences({ schemaVersion: 1, lookAheadWindows: -1 }).wasReset).toBe(true);
    expect(parseStoredPreferences({ schemaVersion: 1, lookAheadWindows: 5 }).wasReset).toBe(true);
    expect(parseStoredPreferences({ schemaVersion: 1, lookAheadWindows: 1.5 }).wasReset).toBe(true);

    expect(isBuiltInTranslationPair('en', 'es')).toBe(true);
    expect(isBuiltInTranslationPair('es', 'es')).toBe(true);
    expect(isBuiltInTranslationPair('ja', 'es')).toBe(false);
  });

  it('resets corrupted, future-version, or unsafe serviceUrl records to defaults with notice', async () => {
    const corruptedCases: unknown[] = [
      'not-an-object',
      ['array'],
      { schemaVersion: 99, enabled: true },
      { schemaVersion: 1, enabled: 'yes' },
      { schemaVersion: 1, sourceLang: 'ENGLISH' },
      { schemaVersion: 1, serviceUrl: 'https://evil.example:8765' },
      { schemaVersion: 1, serviceUrl: 'http://0.0.0.0:8765' },
      { schemaVersion: 1, serviceUrl: 'http://127.0.0.1:8765/api' },
      { schemaVersion: 1, windowDurationSec: 999 },
      { schemaVersion: 1, lookAheadWindows: 99 },
      { schemaVersion: 1, lookAheadWindows: '2' },
    ];

    for (const badPayload of corruptedCases) {
      const storage = new MemoryStorage({ [PREFERENCES_STORAGE_KEY]: badPayload });
      const loaded = await loadPreferences(storage);

      expect(loaded.wasReset).toBe(true);
      expect(loaded.notice).toBe(CORRUPTED_PREFERENCES_NOTICE);
      expect(loaded.preferences).toEqual(DEFAULT_PREFERENCES);
      expect(storage.data[PREFERENCES_STORAGE_KEY]).toEqual(DEFAULT_PREFERENCES);
    }
  });

  it('normalizes loopback URLs, saves valid patches, and strips secrets for content scripts', async () => {
    expect(normalizeLoopbackServiceUrl('http://127.0.0.1:8765/')).toBe('http://127.0.0.1:8765');
    expect(normalizeLoopbackServiceUrl('http://127.0.0.1:99999')).toBeNull();

    const storage = new MemoryStorage();
    const saved = await savePreferences(storage, {
      sourceLang: 'fr',
      targetLang: 'es',
      sourceOnly: false,
      lookAheadWindows: 3,
      authToken: 'secret-local-token',
    });
    expect(saved.sourceLang).toBe('fr');
    expect(saved.lookAheadWindows).toBe(3);
    expect(saved.authToken).toBe('secret-local-token');

    const publicConfig = toPublicPlaybackPreferences(saved);
    expect(publicConfig.lookAheadWindows).toBe(3);
    expect('authToken' in publicConfig).toBe(false);
    expect('serviceUrl' in publicConfig).toBe(false);

    expect(() =>
      applyPreferencesPatch(saved, { serviceUrl: 'https://remote.example' }),
    ).toThrow();
  });
});

describe('providerMode preference', () => {
  it('defaults to auto and keeps v1 records stored before the preference existed', () => {
    const legacy = {
      schemaVersion: 1,
      enabled: false,
      sourceLang: 'fr',
      targetLang: 'en',
      sourceOnly: false,
      serviceUrl: 'http://127.0.0.1:9000',
      windowDurationSec: 45,
      lookAheadWindows: 3,
      authToken: 'secret',
    };

    const parsed = parseStoredPreferences(legacy);

    expect(DEFAULT_PREFERENCES.providerMode).toBe('auto');
    expect(parsed.wasReset).toBe(false);
    expect(parsed.preferences).toEqual({ ...legacy, providerMode: 'auto' });
  });

  it('accepts auto, local and browser and rejects any other value', () => {
    for (const mode of ['auto', 'local', 'browser'] as const) {
      expect(applyPreferencesPatch(DEFAULT_PREFERENCES, { providerMode: mode }).providerMode).toBe(
        mode,
      );
    }
    for (const invalid of ['cloud', '', 'AUTO', 1, null]) {
      const parsed = parseStoredPreferences({ ...DEFAULT_PREFERENCES, providerMode: invalid });
      expect(parsed.wasReset).toBe(true);
      expect(parsed.notice).toBe(CORRUPTED_PREFERENCES_NOTICE);
    }
  });

  it('is not exposed to content scripts', () => {
    const publicPrefs = toPublicPlaybackPreferences(
      applyPreferencesPatch(DEFAULT_PREFERENCES, { providerMode: 'browser' }),
    );
    expect(publicPrefs).not.toHaveProperty('providerMode');
  });
});
