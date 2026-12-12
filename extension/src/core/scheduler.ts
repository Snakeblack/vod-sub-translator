import { ProviderError, type SubtitleProvider } from './provider';
import type { PublicPlaybackPreferences, SubtitleCue, WindowRequest } from './types';
import { buildWindowCacheKey, findActiveCues, getLookAheadWindows } from './windowing';

export const DEFAULT_MAX_CONCURRENT_WINDOWS = 1;
export const DEFAULT_MAX_CACHED_WINDOWS = 120;
export const DEFAULT_SEEK_DEBOUNCE_MS = 200;
export const DEFAULT_INITIAL_BACKOFF_MS = 2_000;
export const DEFAULT_MAX_BACKOFF_MS = 15_000;

const NON_RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'vod_not_found',
  'vod_unavailable',
  'unsupported_language_pair',
  'invalid_vod_id',
  'invalid_language',
  'invalid_window',
  'invalid_service_url',
  'unauthorized_client',
  'unauthorized_token',
  'forbidden_origin',
  'forbidden_host',
  'incompatible_api_version',
]);

export interface SchedulerTimerApi {
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface LookAheadSchedulerOptions {
  vodId: string;
  provider: SubtitleProvider;
  preferences: PublicPlaybackPreferences;
  maxConcurrent?: number;
  maxCachedWindows?: number;
  seekDebounceMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  timers?: SchedulerTimerApi;
  onActiveCuesChange?: (cues: SubtitleCue[]) => void;
  onError?: (error: unknown) => void;
}

export interface SeekOptions {
  immediate?: boolean;
  durationSec?: number;
}

interface PlannedWindow {
  key: string;
  request: WindowRequest;
}

interface InFlightWindow {
  key: string;
  request: WindowRequest;
  controller: AbortController;
  generation: number;
  settled: Promise<void>;
}

const DEFAULT_TIMERS: SchedulerTimerApi = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

export function isAbortError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.code === 'aborted';
  }
  if (error instanceof Error) {
    return error.name === 'AbortError';
  }
  return false;
}

export function isNonRetryableProviderError(error: unknown): boolean {
  return error instanceof ProviderError && NON_RETRYABLE_ERROR_CODES.has(error.code);
}

/**
 * Coordinates active and look-ahead subtitle windows strictly behind SubtitleProvider.
 * Keeps GPU demand bounded, cancels stale work on seeks, caches recent windows in a
 * bounded LRU map, and degrades cleanly under offline or fatal provider errors.
 */
export class LookAheadWindowScheduler {
  private readonly vodId: string;
  private readonly provider: SubtitleProvider;
  private readonly maxConcurrent: number;
  private readonly maxCachedWindows: number;
  private readonly seekDebounceMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly timers: SchedulerTimerApi;
  private readonly onActiveCuesChange?: (cues: SubtitleCue[]) => void;
  private readonly onError?: (error: unknown) => void;

  private preferences: PublicPlaybackPreferences;
  private currentTimeSec = 0;
  private durationSec: number | undefined;

  private readonly windowCache = new Map<string, SubtitleCue[]>();
  private readonly inFlight = new Map<string, InFlightWindow>();
  private generation = 0;
  private lastActiveWindowKey: string | null = null;

  private seekDebounceHandle: ReturnType<typeof setTimeout> | null = null;
  private backoffTimerHandle: ReturnType<typeof setTimeout> | null = null;
  private consecutiveFailures = 0;
  private backoffUntilMs = 0;
  private haltedErrorCode: string | null = null;
  private destroyed = false;

  constructor(options: LookAheadSchedulerOptions) {
    this.vodId = options.vodId;
    this.provider = options.provider;
    this.preferences = { ...options.preferences };
    this.maxConcurrent = Math.max(
      1,
      Math.floor(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_WINDOWS),
    );
    this.maxCachedWindows = Math.max(
      1,
      Math.floor(options.maxCachedWindows ?? DEFAULT_MAX_CACHED_WINDOWS),
    );
    this.seekDebounceMs = Math.max(
      0,
      Math.floor(options.seekDebounceMs ?? DEFAULT_SEEK_DEBOUNCE_MS),
    );
    this.initialBackoffMs = Math.max(
      1,
      Math.floor(options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS),
    );
    this.maxBackoffMs = Math.max(
      this.initialBackoffMs,
      Math.floor(options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS),
    );
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.onActiveCuesChange = options.onActiveCuesChange;
    this.onError = options.onError;
  }

  get cachedWindowCount(): number {
    return this.windowCache.size;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  get haltedReason(): string | null {
    return this.haltedErrorCode;
  }

  setDuration(durationSec: number | undefined): void {
    if (durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0) {
      this.durationSec = durationSec;
    } else {
      this.durationSec = undefined;
    }
  }

  updatePreferences(next: PublicPlaybackPreferences): void {
    if (this.destroyed) {
      return;
    }

    const queryChanged =
      next.sourceLang !== this.preferences.sourceLang ||
      next.targetLang !== this.preferences.targetLang ||
      next.sourceOnly !== this.preferences.sourceOnly ||
      next.windowDurationSec !== this.preferences.windowDurationSec;

    this.preferences = { ...next };

    if (!this.preferences.enabled) {
      this.generation += 1;
      this.clearTimers();
      this.abortAllInFlight();
      this.resetFailureState(true);
      this.emitActiveCues([]);
      return;
    }

    if (queryChanged) {
      this.generation += 1;
      this.clearTimers();
      this.abortAllInFlight();
      this.windowCache.clear();
      this.lastActiveWindowKey = null;
      this.emitActiveCues([]);
    }

    // Any explicit preference update (including connection/token changes in popup)
    // clears halt and backoff states so playback recovers immediately.
    this.resetFailureState(true);
    this.reconcileAndPump();
  }

  /**
   * Synchronizes the active overlay cues and look-ahead queue to playback time.
   * Resolves once the active window (if newly started or already in flight) settles.
   */
  sync(timeSec: number, durationSec?: number): Promise<void> {
    if (this.destroyed || !this.preferences.enabled) {
      this.emitActiveCues([]);
      return Promise.resolve();
    }

    this.currentTimeSec = this.sanitizeTime(timeSec);
    if (durationSec !== undefined) {
      this.setDuration(durationSec);
    }

    // While a scrub debounce is pending, render immediately from cache if available
    // without bypassing the debounce for uncached windows.
    if (this.seekDebounceHandle !== null) {
      const active = this.planHorizon()[0];
      if (active) {
        const cached = this.getCached(active.key);
        this.emitActiveCues(cached ? findActiveCues(cached, this.currentTimeSec) : []);
      } else {
        this.emitActiveCues([]);
      }
      return Promise.resolve();
    }

    return this.reconcileAndPump();
  }

  /**
   * Handles timeline jumps. Obsolete in-flight requests are aborted immediately;
   * rapid `seeking` scrubs are debounced while `seeked` (immediate: true) dispatches at once.
   */
  seek(timeSec: number, options: SeekOptions = {}): Promise<void> {
    if (this.destroyed || !this.preferences.enabled) {
      this.emitActiveCues([]);
      return Promise.resolve();
    }

    this.currentTimeSec = this.sanitizeTime(timeSec);
    if (options.durationSec !== undefined) {
      this.setDuration(options.durationSec);
    }

    this.clearSeekDebounce();

    const horizon = this.planHorizon();
    const active = horizon[0];
    if (!active) {
      this.abortAllInFlight();
      this.emitActiveCues([]);
      return Promise.resolve();
    }

    if (this.lastActiveWindowKey !== null && this.lastActiveWindowKey !== active.key) {
      this.resetFailureState(false);
    }
    this.lastActiveWindowKey = active.key;

    const cached = this.getCached(active.key);
    this.emitActiveCues(cached ? findActiveCues(cached, this.currentTimeSec) : []);

    this.abortObsoleteInFlight(horizon, cached !== undefined);

    const immediate = options.immediate ?? true;
    if (immediate || this.seekDebounceMs === 0) {
      return this.pumpHorizon(horizon);
    }

    const hasUncachedInHorizon = horizon.some((item) => !this.windowCache.has(item.key));
    if (!hasUncachedInHorizon || this.haltedErrorCode !== null) {
      return Promise.resolve();
    }

    this.seekDebounceHandle = this.timers.setTimeout(() => {
      this.seekDebounceHandle = null;
      void this.reconcileAndPump();
    }, this.seekDebounceMs);
    return Promise.resolve();
  }

  /**
   * Clears transient backoff and non-retryable halt state and retries the current horizon.
   */
  retry(): Promise<void> {
    if (this.destroyed || !this.preferences.enabled) {
      return Promise.resolve();
    }
    this.clearTimers();
    this.resetFailureState(true);
    return this.reconcileAndPump();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.generation += 1;
    this.clearTimers();
    this.abortAllInFlight();
    this.windowCache.clear();
    this.resetFailureState(true);
  }

  private sanitizeTime(timeSec: number): number {
    return Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  }

  private planHorizon(): PlannedWindow[] {
    const alignedWindows = getLookAheadWindows(
      this.currentTimeSec,
      this.preferences.windowDurationSec,
      this.preferences.lookAheadWindows,
      this.durationSec,
    );

    const seen = new Set<string>();
    const planned: PlannedWindow[] = [];

    for (const aligned of alignedWindows) {
      const request: WindowRequest = {
        vodId: this.vodId,
        windowStartSec: aligned.windowStartSec,
        windowEndSec: aligned.windowEndSec,
        sourceLang: this.preferences.sourceLang,
        targetLang: this.preferences.targetLang,
        sourceOnly: this.preferences.sourceOnly,
      };
      const key = buildWindowCacheKey(request);
      if (!seen.has(key)) {
        seen.add(key);
        planned.push({ key, request });
      }
    }

    return planned;
  }

  private reconcileAndPump(): Promise<void> {
    if (this.destroyed || !this.preferences.enabled) {
      this.emitActiveCues([]);
      return Promise.resolve();
    }

    const horizon = this.planHorizon();
    const active = horizon[0];
    if (!active) {
      this.abortAllInFlight();
      this.emitActiveCues([]);
      return Promise.resolve();
    }

    if (this.lastActiveWindowKey !== null && this.lastActiveWindowKey !== active.key) {
      this.resetFailureState(false);
    }
    this.lastActiveWindowKey = active.key;

    const cached = this.getCached(active.key);
    this.emitActiveCues(cached ? findActiveCues(cached, this.currentTimeSec) : []);

    this.abortObsoleteInFlight(horizon, cached !== undefined);
    return this.pumpHorizon(horizon);
  }

  private abortObsoleteInFlight(horizon: readonly PlannedWindow[], activeIsCached: boolean): void {
    const horizonKeys = new Set(horizon.map((item) => item.key));
    const activeKey = horizon[0]?.key ?? null;

    for (const [key, entry] of this.inFlight) {
      if (!horizonKeys.has(key)) {
        this.inFlight.delete(key);
        entry.controller.abort();
      }
    }

    // If the active window is neither cached nor in-flight and all concurrency slots are busy
    // with speculative look-ahead windows, preempt one look-ahead request immediately.
    if (
      activeKey !== null &&
      !activeIsCached &&
      !this.inFlight.has(activeKey) &&
      this.inFlight.size >= this.maxConcurrent
    ) {
      for (const [key, entry] of this.inFlight) {
        if (key !== activeKey) {
          this.inFlight.delete(key);
          entry.controller.abort();
          if (this.inFlight.size < this.maxConcurrent) {
            break;
          }
        }
      }
    }
  }

  private pumpHorizon(horizon: readonly PlannedWindow[]): Promise<void> {
    if (
      this.destroyed ||
      !this.preferences.enabled ||
      this.haltedErrorCode !== null ||
      this.seekDebounceHandle !== null
    ) {
      return Promise.resolve();
    }

    const activeKey = horizon[0]?.key ?? null;
    const remainingBackoffMs = this.backoffUntilMs - this.timers.now();
    if (remainingBackoffMs > 0) {
      this.scheduleBackoffRetry(remainingBackoffMs);
      return activeKey ? (this.inFlight.get(activeKey)?.settled ?? Promise.resolve()) : Promise.resolve();
    }

    for (const candidate of horizon) {
      if (this.inFlight.size >= this.maxConcurrent) {
        break;
      }
      if (this.windowCache.has(candidate.key) || this.inFlight.has(candidate.key)) {
        continue;
      }
      this.dispatchWindow(candidate);
    }

    return activeKey ? (this.inFlight.get(activeKey)?.settled ?? Promise.resolve()) : Promise.resolve();
  }

  private dispatchWindow(planned: PlannedWindow): void {
    const controller = new AbortController();
    const requestGeneration = this.generation;

    const settled = (async (): Promise<void> => {
      try {
        const response = await this.provider.fetchWindow(planned.request, controller.signal);
        this.removeInFlight(planned.key, controller);

        if (this.destroyed || controller.signal.aborted || requestGeneration !== this.generation) {
          return;
        }

        this.resetFailureState(false);
        this.setCached(planned.key, response.cues);

        const currentActive = this.planHorizon()[0];
        if (currentActive && currentActive.key === planned.key) {
          this.emitActiveCues(findActiveCues(response.cues, this.currentTimeSec));
        }

        if (this.seekDebounceHandle === null) {
          void this.pumpHorizon(this.planHorizon());
        }
      } catch (error) {
        this.removeInFlight(planned.key, controller);

        if (
          this.destroyed ||
          controller.signal.aborted ||
          requestGeneration !== this.generation ||
          isAbortError(error)
        ) {
          return;
        }

        const currentActive = this.planHorizon()[0];
        if (currentActive && currentActive.key === planned.key) {
          this.emitActiveCues([]);
        }

        this.onError?.(error);

        if (isNonRetryableProviderError(error)) {
          this.haltedErrorCode = error instanceof ProviderError ? error.code : 'fatal_error';
          this.clearBackoffTimer();
          return;
        }

        this.consecutiveFailures += 1;
        const backoffMs = Math.min(
          this.maxBackoffMs,
          this.initialBackoffMs * 2 ** (this.consecutiveFailures - 1),
        );
        this.backoffUntilMs = this.timers.now() + backoffMs;
        this.scheduleBackoffRetry(backoffMs);
      }
    })();

    this.inFlight.set(planned.key, {
      key: planned.key,
      request: planned.request,
      controller,
      generation: requestGeneration,
      settled,
    });
  }

  private removeInFlight(key: string, controller: AbortController): void {
    const current = this.inFlight.get(key);
    if (current && current.controller === controller) {
      this.inFlight.delete(key);
    }
  }

  private abortAllInFlight(): void {
    const entries = [...this.inFlight.values()];
    this.inFlight.clear();
    for (const entry of entries) {
      entry.controller.abort();
    }
  }

  private getCached(key: string): SubtitleCue[] | undefined {
    const cues = this.windowCache.get(key);
    if (cues === undefined) {
      return undefined;
    }
    // Refresh recency for LRU eviction.
    this.windowCache.delete(key);
    this.windowCache.set(key, cues);
    return cues;
  }

  private setCached(key: string, cues: SubtitleCue[]): void {
    this.windowCache.delete(key);
    this.windowCache.set(key, cues);
    const minHorizonCapacity = this.preferences.lookAheadWindows + 1;
    const effectiveLimit = Math.max(this.maxCachedWindows, minHorizonCapacity);
    while (this.windowCache.size > effectiveLimit) {
      const oldestKey = this.windowCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.windowCache.delete(oldestKey);
    }
  }

  private scheduleBackoffRetry(delayMs: number): void {
    if (this.backoffTimerHandle !== null || this.destroyed) {
      return;
    }
    this.backoffTimerHandle = this.timers.setTimeout(() => {
      this.backoffTimerHandle = null;
      void this.reconcileAndPump();
    }, Math.max(0, delayMs));
  }

  private clearSeekDebounce(): void {
    if (this.seekDebounceHandle !== null) {
      this.timers.clearTimeout(this.seekDebounceHandle);
      this.seekDebounceHandle = null;
    }
  }

  private clearBackoffTimer(): void {
    if (this.backoffTimerHandle !== null) {
      this.timers.clearTimeout(this.backoffTimerHandle);
      this.backoffTimerHandle = null;
    }
  }

  private clearTimers(): void {
    this.clearSeekDebounce();
    this.clearBackoffTimer();
  }

  private resetFailureState(clearHalted: boolean): void {
    this.consecutiveFailures = 0;
    this.backoffUntilMs = 0;
    this.clearBackoffTimer();
    if (clearHalted) {
      this.haltedErrorCode = null;
    }
  }

  private emitActiveCues(cues: SubtitleCue[]): void {
    this.onActiveCuesChange?.(cues);
  }
}
