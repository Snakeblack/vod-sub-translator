import type { SubtitleCue, WindowRequest } from './types';
import { buildWindowCacheKey } from './windowing';

export const WINDOW_CACHE_DB_NAME = 'vst-browser-window-cache';
export const WINDOW_CACHE_STORE_NAME = 'windows';
export const WINDOW_CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
export const WINDOW_CACHE_MAX_ENTRIES = 5000;

const DB_VERSION = 1;
const RECORD_SCHEMA_VERSION = 1;
const LAST_ACCESS_INDEX = 'lastAccessAt';

/** Cache of the windows the browser engine has already produced, keyed like the local service cache. */
export interface WindowCache {
  get(request: WindowRequest): Promise<SubtitleCue[] | null>;
  put(request: WindowRequest, cues: readonly SubtitleCue[]): Promise<void>;
}

export interface IndexedDbWindowCacheOptions {
  indexedDB?: IDBFactory;
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}

interface StoredWindow {
  key: string;
  schemaVersion: typeof RECORD_SCHEMA_VERSION;
  storedAt: number;
  lastAccessAt: number;
  cues: SubtitleCue[];
}

function isValidCue(value: unknown): value is SubtitleCue {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const cue = value as Record<string, unknown>;
  return (
    typeof cue.startSec === 'number' &&
    Number.isFinite(cue.startSec) &&
    typeof cue.endSec === 'number' &&
    Number.isFinite(cue.endSec) &&
    cue.endSec > cue.startSec &&
    typeof cue.text === 'string' &&
    typeof cue.detectedLang === 'string'
  );
}

function parseStoredWindow(raw: unknown, key: string): StoredWindow | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    record.key !== key ||
    record.schemaVersion !== RECORD_SCHEMA_VERSION ||
    typeof record.storedAt !== 'number' ||
    !Number.isFinite(record.storedAt) ||
    !Array.isArray(record.cues) ||
    !record.cues.every(isValidCue)
  ) {
    return null;
  }
  return {
    key,
    schemaVersion: RECORD_SCHEMA_VERSION,
    storedAt: record.storedAt,
    lastAccessAt: typeof record.lastAccessAt === 'number' ? record.lastAccessAt : record.storedAt,
    cues: record.cues,
  };
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction failed'));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/**
 * IndexedDB window cache with the policy of the local service cache: entries expire after
 * the TTL, the least recently used ones are evicted past the entry cap, and a corrupted or
 * stale entry is a miss that deletes itself.
 */
export class IndexedDbWindowCache implements WindowCache {
  private readonly factory: IDBFactory | undefined;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private database: Promise<IDBDatabase> | null = null;

  constructor(options: IndexedDbWindowCacheOptions = {}) {
    this.factory = options.indexedDB ?? globalThis.indexedDB;
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? WINDOW_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? WINDOW_CACHE_MAX_ENTRIES;
  }

  async get(request: WindowRequest): Promise<SubtitleCue[] | null> {
    const key = buildWindowCacheKey(request);
    const database = await this.open();
    const transaction = database.transaction(WINDOW_CACHE_STORE_NAME, 'readwrite');
    const done = transactionDone(transaction);
    const store = transaction.objectStore(WINDOW_CACHE_STORE_NAME);
    const raw: unknown = await requestToPromise(store.get(key));

    let cues: SubtitleCue[] | null = null;
    if (raw !== undefined) {
      const now = this.now();
      const entry = parseStoredWindow(raw, key);
      if (entry === null || now - entry.storedAt > this.ttlMs) {
        store.delete(key);
      } else {
        store.put({ ...entry, lastAccessAt: now });
        cues = entry.cues;
      }
    }
    await done;
    return cues;
  }

  async put(request: WindowRequest, cues: readonly SubtitleCue[]): Promise<void> {
    const now = this.now();
    const record: StoredWindow = {
      key: buildWindowCacheKey(request),
      schemaVersion: RECORD_SCHEMA_VERSION,
      storedAt: now,
      lastAccessAt: now,
      cues: cues.map((cue) => ({ ...cue })),
    };
    const database = await this.open();
    const transaction = database.transaction(WINDOW_CACHE_STORE_NAME, 'readwrite');
    const done = transactionDone(transaction);
    const store = transaction.objectStore(WINDOW_CACHE_STORE_NAME);
    store.put(record);

    let excess = (await requestToPromise(store.count())) - this.maxEntries;
    if (excess > 0) {
      await new Promise<void>((resolve, reject) => {
        const cursorRequest = store.index(LAST_ACCESS_INDEX).openCursor();
        cursorRequest.onerror = () =>
          reject(cursorRequest.error ?? new Error('IndexedDB cursor failed'));
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor || excess <= 0) {
            resolve();
            return;
          }
          cursor.delete();
          excess -= 1;
          cursor.continue();
        };
      });
    }
    await done;
  }

  private open(): Promise<IDBDatabase> {
    if (this.database === null) {
      const factory = this.factory;
      const opening = new Promise<IDBDatabase>((resolve, reject) => {
        if (!factory) {
          reject(new Error('IndexedDB is not available in this context'));
          return;
        }
        const request = factory.open(WINDOW_CACHE_DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore(WINDOW_CACHE_STORE_NAME, {
            keyPath: 'key',
          });
          store.createIndex(LAST_ACCESS_INDEX, LAST_ACCESS_INDEX);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
      });
      opening.catch(() => {
        this.database = null;
      });
      this.database = opening;
    }
    return this.database;
  }
}
