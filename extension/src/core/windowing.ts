import {
  DEFAULT_WINDOW_DURATION_SEC,
  MAX_WINDOW_DURATION_SEC,
  type SubtitleCue,
  type WindowRequest,
} from './types';

export interface AlignedWindow {
  windowIndex: number;
  windowStartSec: number;
  windowEndSec: number;
}

/**
 * Aligns a playback timestamp to a fixed-duration VOD window boundary.
 */
export function alignWindow(
  timeSec: number,
  windowDurationSec: number = DEFAULT_WINDOW_DURATION_SEC,
): AlignedWindow {
  if (
    !Number.isFinite(windowDurationSec) ||
    windowDurationSec <= 0 ||
    windowDurationSec > MAX_WINDOW_DURATION_SEC
  ) {
    throw new RangeError(
      `windowDurationSec must be between 1 and ${MAX_WINDOW_DURATION_SEC} seconds`,
    );
  }

  const safeTime = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  const windowIndex = Math.floor(safeTime / windowDurationSec);
  const windowStartSec = windowIndex * windowDurationSec;
  const windowEndSec = windowStartSec + windowDurationSec;

  return {
    windowIndex,
    windowStartSec,
    windowEndSec,
  };
}

/**
 * Returns the active window followed by look-ahead windows, optionally clipped
 * so windows starting at or beyond a known VOD duration are omitted.
 */
export function getLookAheadWindows(
  timeSec: number,
  windowDurationSec: number = DEFAULT_WINDOW_DURATION_SEC,
  lookAheadCount: number = 1,
  durationSec?: number,
): AlignedWindow[] {
  const safeAhead = Number.isInteger(lookAheadCount) && lookAheadCount >= 0 ? lookAheadCount : 0;
  const hasKnownDuration =
    durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0;

  const current = alignWindow(timeSec, windowDurationSec);
  if (hasKnownDuration && current.windowStartSec >= durationSec) {
    return [];
  }

  const windows: AlignedWindow[] = [current];

  for (let offset = 1; offset <= safeAhead; offset += 1) {
    const windowIndex = current.windowIndex + offset;
    const windowStartSec = windowIndex * windowDurationSec;
    if (hasKnownDuration && windowStartSec >= durationSec) {
      break;
    }
    windows.push({
      windowIndex,
      windowStartSec,
      windowEndSec: windowStartSec + windowDurationSec,
    });
  }

  return windows;
}

export function buildWindowCacheKey(request: WindowRequest): string {
  const mode = request.sourceOnly ? 'source-only' : 'all';
  return `${request.vodId}:${request.sourceLang}->${request.targetLang}:${mode}:${request.windowStartSec}-${request.windowEndSec}`;
}

/**
 * Selects cues active at currentTimeSec in deterministic chronological order.
 */
export function findActiveCues(
  cues: readonly SubtitleCue[],
  currentTimeSec: number,
): SubtitleCue[] {
  if (!Number.isFinite(currentTimeSec) || currentTimeSec < 0) {
    return [];
  }

  return cues
    .filter((cue) => cue.startSec <= currentTimeSec && currentTimeSec < cue.endSec)
    .sort((left, right) => left.startSec - right.startSec || left.endSec - right.endSec);
}
