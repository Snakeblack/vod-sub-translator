import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PREFERENCES, toPublicPlaybackPreferences } from '../src/core/preferences';
import { ProviderError, type SubtitleProvider } from '../src/core/provider';
import {
  LookAheadWindowScheduler,
  type SchedulerTimerApi,
} from '../src/core/scheduler';
import type {
  ProviderHealth,
  PublicPlaybackPreferences,
  SubtitleCue,
  WindowRequest,
  WindowResponse,
} from '../src/core/types';

interface DeferredCall {
  request: WindowRequest;
  signal: AbortSignal | undefined;
  aborted: boolean;
  resolve: (cues: SubtitleCue[]) => void;
  reject: (error: unknown) => void;
}

class ControlledFakeProvider implements SubtitleProvider {
  readonly id = 'controlled-fake';
  readonly calls: DeferredCall[] = [];
  readonly autoResponses = new Map<string, SubtitleCue[]>();

  async checkHealth(): Promise<ProviderHealth> {
    return { ok: true, status: 'connected', apiVersion: '1', device: 'cuda', mode: 'local' };
  }

  fetchWindow(request: WindowRequest, signal?: AbortSignal): Promise<WindowResponse> {
    const autoKey = `${request.windowStartSec}-${request.windowEndSec}`;
    if (this.autoResponses.has(autoKey)) {
      const cues = this.autoResponses.get(autoKey) ?? [];
      return new Promise<WindowResponse>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new ProviderError('aborted', 'Request was cancelled'));
          return;
        }
        const entry: DeferredCall = {
          request,
          signal,
          aborted: false,
          resolve: () => {},
          reject: () => {},
        };
        this.calls.push(entry);
        resolve({
          apiVersion: '1',
          ...request,
          cached: false,
          cues,
        });
      });
    }

    return new Promise<WindowResponse>((resolve, reject) => {
      const entry: DeferredCall = {
        request,
        signal,
        aborted: false,
        resolve: (cues) => {
          resolve({
            apiVersion: '1',
            ...request,
            cached: false,
            cues,
          });
        },
        reject,
      };
      this.calls.push(entry);

      if (signal?.aborted) {
        entry.aborted = true;
        reject(new ProviderError('aborted', 'Request was cancelled'));
        return;
      }

      signal?.addEventListener(
        'abort',
        () => {
          entry.aborted = true;
          reject(new ProviderError('aborted', 'Request was cancelled'));
        },
        { once: true },
      );
    });
  }
}

class ManualTimerClock {
  private currentTimeMs = 1_000;
  private nextId = 1;
  private readonly timers = new Map<number, { runAtMs: number; callback: () => void }>();

  readonly api: SchedulerTimerApi = {
    now: () => this.currentTimeMs,
    setTimeout: (callback, delayMs) => {
      const id = this.nextId;
      this.nextId += 1;
      this.timers.set(id, { runAtMs: this.currentTimeMs + Math.max(0, delayMs), callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle) => {
      this.timers.delete(handle as unknown as number);
    },
  };

  advance(ms: number): void {
    const targetMs = this.currentTimeMs + ms;
    while (true) {
      let nextEntry: [number, { runAtMs: number; callback: () => void }] | null = null;
      for (const candidate of this.timers.entries()) {
        if (candidate[1].runAtMs <= targetMs) {
          if (!nextEntry || candidate[1].runAtMs < nextEntry[1].runAtMs) {
            nextEntry = candidate;
          }
        }
      }
      if (!nextEntry) {
        break;
      }
      const [id, item] = nextEntry;
      this.timers.delete(id);
      this.currentTimeMs = item.runAtMs;
      item.callback();
    }
    this.currentTimeMs = targetMs;
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function makePrefs(overrides: Partial<PublicPlaybackPreferences> = {}): PublicPlaybackPreferences {
  return {
    ...toPublicPlaybackPreferences(DEFAULT_PREFERENCES),
    ...overrides,
  };
}

describe('LookAheadWindowScheduler', () => {
  it('prefetches active window first, then look-ahead windows sequentially with maxConcurrent=1', async () => {
    const provider = new ControlledFakeProvider();
    const emitted: SubtitleCue[][] = [];
    const scheduler = new LookAheadWindowScheduler({
      vodId: '2345678901',
      provider,
      preferences: makePrefs({ lookAheadWindows: 2, windowDurationSec: 30 }),
      onActiveCuesChange: (cues) => emitted.push(cues),
    });

    const syncPromise = scheduler.sync(5);
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.request).toMatchObject({ windowStartSec: 0, windowEndSec: 30 });
    expect(scheduler.inFlightCount).toBe(1);

    provider.calls[0]?.resolve([{ startSec: 2, endSec: 8, text: 'Window 0', detectedLang: 'en' }]);
    await syncPromise;
    await flushMicrotasks();

    expect(emitted.at(-1)?.map((c) => c.text)).toEqual(['Window 0']);
    // Look-ahead window +1 starts automatically after active completes.
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]?.request).toMatchObject({ windowStartSec: 30, windowEndSec: 60 });

    provider.calls[1]?.resolve([{ startSec: 31, endSec: 35, text: 'Window 1', detectedLang: 'en' }]);
    await flushMicrotasks();

    // Look-ahead window +2 starts automatically after +1 completes.
    expect(provider.calls).toHaveLength(3);
    expect(provider.calls[2]?.request).toMatchObject({ windowStartSec: 60, windowEndSec: 90 });

    provider.calls[2]?.resolve([{ startSec: 62, endSec: 66, text: 'Window 2', detectedLang: 'en' }]);
    await flushMicrotasks();

    expect(scheduler.inFlightCount).toBe(0);
    expect(scheduler.cachedWindowCount).toBe(3);

    // Advancing into pre-fetched window 1 renders instantaneously with 0 new fetches.
    await scheduler.sync(32);
    expect(emitted.at(-1)?.map((c) => c.text)).toEqual(['Window 1']);
    // Window +2 (60-90) is cached, so look-ahead +3 (90-120) now starts.
    expect(provider.calls).toHaveLength(4);
    expect(provider.calls[3]?.request).toMatchObject({ windowStartSec: 90, windowEndSec: 120 });

    scheduler.destroy();
  });

  it('preserves an already in-flight next window when playback crosses into it naturally', async () => {
    const provider = new ControlledFakeProvider();
    const emitted: SubtitleCue[][] = [];
    const scheduler = new LookAheadWindowScheduler({
      vodId: '2345678901',
      provider,
      preferences: makePrefs({ lookAheadWindows: 1, windowDurationSec: 30 }),
      onActiveCuesChange: (cues) => emitted.push(cues),
    });

    void scheduler.sync(25);
    provider.calls[0]?.resolve([{ startSec: 20, endSec: 29, text: 'Zero', detectedLang: 'en' }]);
    await flushMicrotasks();

    // Window 30-60 is now in-flight as look-ahead.
    expect(provider.calls).toHaveLength(2);
    const nextWindowCall = provider.calls[1];
    expect(nextWindowCall?.request).toMatchObject({ windowStartSec: 30, windowEndSec: 60 });

    // Playback naturally crosses into 30-60 while it is still in-flight.
    const transitionPromise = scheduler.sync(31);
    expect(nextWindowCall?.aborted).toBe(false);
    expect(provider.calls).toHaveLength(2);

    nextWindowCall?.resolve([{ startSec: 30.5, endSec: 34, text: 'One', detectedLang: 'en' }]);
    await transitionPromise;
    await flushMicrotasks();

    expect(emitted.at(-1)?.map((c) => c.text)).toEqual(['One']);
    scheduler.destroy();
  });

  it('cancels obsolete in-flight requests on seek and prioritizes the new active window immediately', async () => {
    const provider = new ControlledFakeProvider();
    const onError = vi.fn();
    const emitted: SubtitleCue[][] = [];
    const scheduler = new LookAheadWindowScheduler({
      vodId: '2345678901',
      provider,
      preferences: makePrefs({ lookAheadWindows: 2, windowDurationSec: 30 }),
      onActiveCuesChange: (cues) => emitted.push(cues),
      onError,
    });

    void scheduler.sync(5);
    const initialCall = provider.calls[0];
    expect(initialCall?.request).toMatchObject({ windowStartSec: 0, windowEndSec: 30 });

    // Jump to 2 hours into a long VOD.
    const seekPromise = scheduler.seek(7205, { immediate: true });
    expect(initialCall?.aborted).toBe(true);
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]?.request).toMatchObject({ windowStartSec: 7200, windowEndSec: 7230 });

    provider.calls[1]?.resolve([
      { startSec: 7202, endSec: 7210, text: 'Two hours in', detectedLang: 'en' },
    ]);
    await seekPromise;
    await flushMicrotasks();

    expect(emitted.at(-1)?.map((c) => c.text)).toEqual(['Two hours in']);
    // Seek aborts are normal cancellation and must never trigger onError.
    expect(onError).not.toHaveBeenCalled();

    scheduler.destroy();
  });

  it('debounces rapid seeking scrubs and dispatches immediately on seeked', async () => {
    const provider = new ControlledFakeProvider();
    const clock = new ManualTimerClock();
    const scheduler = new LookAheadWindowScheduler({
      vodId: '2345678901',
      provider,
      preferences: makePrefs({ lookAheadWindows: 1, windowDurationSec: 30 }),
      seekDebounceMs: 200,
      timers: clock.api,
    });

    void scheduler.sync(5);
    expect(provider.calls).toHaveLength(1);

    // Rapid scrubbing fires multiple seeking events before settling.
    void scheduler.seek(300, { immediate: false });
    expect(provider.calls[0]?.aborted).toBe(true);
    expect(provider.calls).toHaveLength(1);

    clock.advance(100);
    void scheduler.seek(900, { immediate: false });
    // Even if timeupdate fires mid-scrub, it must not bypass the debounce.
    void scheduler.sync(901);
    expect(provider.calls).toHaveLength(1);

    // Settled seeked event dispatches target immediately without waiting the full debounce.
    void scheduler.seek(1805, { immediate: true });
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]?.request).toMatchObject({ windowStartSec: 1800, windowEndSec: 1830 });

    // Trailing debounce also fires if a scrub stops without an explicit seeked event.
    void scheduler.seek(2405, { immediate: false });
    expect(provider.calls[1]?.aborted).toBe(true);
    expect(provider.calls).toHaveLength(2);
    clock.advance(200);
    expect(provider.calls).toHaveLength(3);
    expect(provider.calls[2]?.request).toMatchObject({ windowStartSec: 2400, windowEndSec: 2430 });

    scheduler.destroy();
  });

  it('bounds in-memory window cache via LRU eviction and clips look-ahead against VOD duration', async () => {
    const provider = new ControlledFakeProvider();
    provider.autoResponses.set('0-30', [{ startSec: 1, endSec: 5, text: 'W0', detectedLang: 'en' }]);
    provider.autoResponses.set('30-60', [{ startSec: 31, endSec: 35, text: 'W1', detectedLang: 'en' }]);
    provider.autoResponses.set('60-90', [{ startSec: 61, endSec: 65, text: 'W2', detectedLang: 'en' }]);

    const scheduler = new LookAheadWindowScheduler({
      vodId: '2345678901',
      provider,
      preferences: makePrefs({ lookAheadWindows: 1, windowDurationSec: 30 }),
      maxCachedWindows: 2,
    });

    // At t=2 with lookAhead=1, fetches 0-30 and 30-60 (fills 2-slot cache).
    await scheduler.sync(2, 80);
    await flushMicrotasks();
    expect(provider.calls.map((c) => `${c.request.windowStartSec}-${c.request.windowEndSec}`)).toEqual([
      '0-30',
      '30-60',
    ]);
    expect(scheduler.cachedWindowCount).toBe(2);

    // VOD ends at 80s -> advancing to t=62 fetches 60-90 and clips 90-120 past VOD duration.
    await scheduler.seek(62, { immediate: true, durationSec: 80 });
    await flushMicrotasks();

    expect(provider.calls.map((c) => `${c.request.windowStartSec}-${c.request.windowEndSec}`)).toEqual([
      '0-30',
      '30-60',
      '60-90',
    ]);
    // Cache is capped at 2 entries (0-30 evicted as oldest, 30-60 and 60-90 retained).
    expect(scheduler.cachedWindowCount).toBe(2);

    // Seeking back to 32 hits cache for 30-60 and 60-90 (0 new fetches).
    const callsBeforeSeekBack = provider.calls.length;
    await scheduler.seek(32, { immediate: true, durationSec: 80 });
    await flushMicrotasks();
    expect(provider.calls).toHaveLength(callsBeforeSeekBack);

    // Seeking back to evicted 0-30 re-fetches 0-30.
    await scheduler.seek(2, { immediate: true, durationSec: 80 });
    await flushMicrotasks();
    expect(provider.calls).toHaveLength(callsBeforeSeekBack + 1);
    expect(provider.calls.at(-1)?.request).toMatchObject({ windowStartSec: 0, windowEndSec: 30 });

    scheduler.destroy();
  });

  it('applies exponential backoff on transient errors and halts retries on non-retryable errors until config changes', async () => {
    const provider = new ControlledFakeProvider();
    const clock = new ManualTimerClock();
    const onError = vi.fn();
    const scheduler = new LookAheadWindowScheduler({
      vodId: '2345678901',
      provider,
      preferences: makePrefs({
        sourceLang: 'ja',
        targetLang: 'es',
        lookAheadWindows: 0,
        windowDurationSec: 30,
      }),
      initialBackoffMs: 2_000,
      maxBackoffMs: 6_000,
      timers: clock.api,
      onError,
    });

    void scheduler.sync(5);
    expect(provider.calls).toHaveLength(1);
    provider.calls[0]?.reject(new ProviderError('service_unreachable', 'Offline'));
    await flushMicrotasks();

    expect(onError).toHaveBeenCalledTimes(1);
    // Repeated timeupdate calls during backoff must NOT hammer the provider.
    await scheduler.sync(5.25);
    await scheduler.sync(5.5);
    expect(provider.calls).toHaveLength(1);

    // First backoff expires at 2000ms.
    clock.advance(1_999);
    expect(provider.calls).toHaveLength(1);
    clock.advance(1);
    expect(provider.calls).toHaveLength(2);

    // Second failure backs off 4000ms.
    provider.calls[1]?.reject(new ProviderError('timeout', 'Timed out'));
    await flushMicrotasks();
    clock.advance(3_999);
    expect(provider.calls).toHaveLength(2);
    clock.advance(1);
    expect(provider.calls).toHaveLength(3);

    // Non-retryable error halts automatic retries completely until preferences change or retry().
    provider.calls[2]?.reject(
      new ProviderError('unsupported_language_pair', 'No OPUS-MT model for ja->es', 422),
    );
    await flushMicrotasks();
    expect(scheduler.haltedReason).toBe('unsupported_language_pair');

    clock.advance(30_000);
    await scheduler.sync(10);
    await scheduler.seek(90, { immediate: true });
    expect(provider.calls).toHaveLength(3);

    // Updating language pair clears halt state and resumes immediately.
    scheduler.updatePreferences(makePrefs({ sourceLang: 'en', targetLang: 'es', lookAheadWindows: 0 }));
    expect(scheduler.haltedReason).toBeNull();
    expect(provider.calls).toHaveLength(4);
    expect(provider.calls[3]?.request).toMatchObject({
      sourceLang: 'en',
      targetLang: 'es',
      windowStartSec: 90,
      windowEndSec: 120,
    });

    scheduler.destroy();
  });

  it('enforces ADR 0001 isolation: scheduler depends only on SubtitleProvider with zero HTTP, Chrome, or DOM coupling', () => {
    const source = readFileSync(resolve(__dirname, '../src/core/scheduler.ts'), 'utf-8');
    expect(source).not.toMatch(/127\.0\.0\.1/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/chrome\./);
    expect(source).not.toMatch(/\bdocument\b/);
  });
});
