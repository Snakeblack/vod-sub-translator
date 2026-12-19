import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { SubtitleCue, WindowRequest } from '../src/core/types';
import {
  IndexedDbWindowCache,
  WINDOW_CACHE_DB_NAME,
  WINDOW_CACHE_MAX_ENTRIES,
  WINDOW_CACHE_STORE_NAME,
  WINDOW_CACHE_TTL_MS,
} from '../src/core/window-cache';
import { buildWindowCacheKey } from '../src/core/windowing';

const REQUEST: WindowRequest = {
  vodId: '123456',
  windowStartSec: 30,
  windowEndSec: 60,
  sourceLang: 'en',
  targetLang: 'es',
  sourceOnly: true,
};
const CUES: SubtitleCue[] = [
  { startSec: 31, endSec: 33.5, text: 'hola', detectedLang: 'en' },
  { startSec: 40, endSec: 42, text: 'adiós', detectedLang: 'en' },
];

function windowAt(index: number): WindowRequest {
  return { ...REQUEST, windowStartSec: index * 30, windowEndSec: (index + 1) * 30 };
}

function putRaw(factory: IDBFactory, record: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = factory.open(WINDOW_CACHE_DB_NAME);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const transaction = open.result.transaction(WINDOW_CACHE_STORE_NAME, 'readwrite');
      transaction.objectStore(WINDOW_CACHE_STORE_NAME).put(record);
      transaction.oncomplete = () => {
        open.result.close();
        resolve();
      };
      transaction.onerror = () => reject(transaction.error);
    };
  });
}

describe('IndexedDbWindowCache', () => {
  it('mirrors the policy of the local service cache by default', () => {
    expect(WINDOW_CACHE_TTL_MS).toBe(7 * 24 * 3600 * 1000);
    expect(WINDOW_CACHE_MAX_ENTRIES).toBe(5000);
  });

  it('misses an unknown window and returns the stored cues of a known one, empty windows included', async () => {
    const cache = new IndexedDbWindowCache({ indexedDB: new IDBFactory() });

    expect(await cache.get(REQUEST)).toBeNull();
    await cache.put(REQUEST, CUES);
    await cache.put(windowAt(5), []);

    expect(await cache.get(REQUEST)).toEqual(CUES);
    expect(await cache.get(windowAt(5))).toEqual([]);
  });

  it('keeps one entry per VOD, language pair, filter mode and window', async () => {
    const cache = new IndexedDbWindowCache({ indexedDB: new IDBFactory() });
    await cache.put(REQUEST, CUES);

    expect(await cache.get({ ...REQUEST, vodId: '999' })).toBeNull();
    expect(await cache.get({ ...REQUEST, targetLang: 'fr' })).toBeNull();
    expect(await cache.get({ ...REQUEST, sourceLang: 'de' })).toBeNull();
    expect(await cache.get({ ...REQUEST, sourceOnly: false })).toBeNull();
    expect(await cache.get(windowAt(2))).toBeNull();
  });

  it('survives a restart of the worker that owns it', async () => {
    const factory = new IDBFactory();
    await new IndexedDbWindowCache({ indexedDB: factory }).put(REQUEST, CUES);

    expect(await new IndexedDbWindowCache({ indexedDB: factory }).get(REQUEST)).toEqual(CUES);
  });

  it('treats an entry older than the TTL as a miss and deletes it', async () => {
    let now = 1_000_000;
    const cache = new IndexedDbWindowCache({ indexedDB: new IDBFactory(), now: () => now });
    await cache.put(REQUEST, CUES);

    now += WINDOW_CACHE_TTL_MS;
    expect(await cache.get(REQUEST)).toEqual(CUES);

    now += 1;
    expect(await cache.get(REQUEST)).toBeNull();

    now = 1_000_000;
    expect(await cache.get(REQUEST)).toBeNull();
  });

  it('evicts the least recently used entries past the entry cap', async () => {
    let now = 0;
    const cache = new IndexedDbWindowCache({
      indexedDB: new IDBFactory(),
      now: () => (now += 1),
      maxEntries: 3,
    });
    await cache.put(windowAt(0), CUES);
    await cache.put(windowAt(1), CUES);
    await cache.put(windowAt(2), CUES);
    expect(await cache.get(windowAt(0))).toEqual(CUES);

    await cache.put(windowAt(3), CUES);

    expect(await cache.get(windowAt(1))).toBeNull();
    expect(await cache.get(windowAt(0))).toEqual(CUES);
    expect(await cache.get(windowAt(2))).toEqual(CUES);
    expect(await cache.get(windowAt(3))).toEqual(CUES);
  });

  it('treats a corrupted entry as a miss and deletes it', async () => {
    const factory = new IDBFactory();
    const cache = new IndexedDbWindowCache({ indexedDB: factory });
    await cache.put(REQUEST, CUES);
    const key = buildWindowCacheKey(REQUEST);

    for (const corrupted of [
      { key, schemaVersion: 1, storedAt: Date.now(), lastAccessAt: 1, cues: 'not-an-array' },
      { key, schemaVersion: 1, storedAt: Date.now(), lastAccessAt: 1, cues: [{ startSec: 5 }] },
      { key, schemaVersion: 99, storedAt: Date.now(), lastAccessAt: 1, cues: [] },
      { key, cues: [] },
    ]) {
      await putRaw(factory, corrupted);
      expect(await cache.get(REQUEST)).toBeNull();
    }

    await cache.put(REQUEST, CUES);
    await putRaw(factory, { key, schemaVersion: 1, storedAt: 'yesterday', cues: [] });
    expect(await cache.get(REQUEST)).toBeNull();
    await cache.put(windowAt(7), CUES);
    expect(await cache.get(REQUEST)).toBeNull();
  });
});
