import type { SubtitleProvider } from '../core/provider';
import { findOverlayHostContainer } from '../core/twitch';
import type { PublicPlaybackPreferences, SubtitleCue, WindowRequest } from '../core/types';
import { alignWindow, buildWindowCacheKey, findActiveCues } from '../core/windowing';

export const OVERLAY_ATTRIBUTE = 'data-vst-overlay';

export class SubtitleOverlay {
  private readonly doc: Document;
  private readonly container: HTMLDivElement;
  private readonly line: HTMLSpanElement;
  private host: HTMLElement | null = null;

  constructor(doc: Document = document) {
    this.doc = doc;
    this.container = doc.createElement('div');
    this.container.setAttribute(OVERLAY_ATTRIBUTE, 'true');
    this.container.setAttribute('role', 'region');
    this.container.setAttribute('aria-label', 'Translated subtitles');
    this.container.setAttribute('aria-live', 'polite');
    this.container.setAttribute('aria-atomic', 'true');
    Object.assign(this.container.style, {
      position: 'absolute',
      left: '50%',
      bottom: '10%',
      transform: 'translateX(-50%)',
      maxWidth: '82%',
      zIndex: '2147483640',
      pointerEvents: 'none',
      textAlign: 'center',
      display: 'none',
      padding: '0 12px',
    });

    this.line = doc.createElement('span');
    Object.assign(this.line.style, {
      display: 'inline-block',
      backgroundColor: 'rgba(10, 10, 14, 0.86)',
      color: '#ffffff',
      fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      fontSize: 'clamp(16px, 2.2vw, 28px)',
      fontWeight: '600',
      lineHeight: '1.35',
      padding: '6px 12px',
      borderRadius: '6px',
      textShadow: '0 1px 2px rgba(0, 0, 0, 0.9)',
      whiteSpace: 'pre-line',
    });

    this.container.appendChild(this.line);
  }

  get element(): HTMLDivElement {
    return this.container;
  }

  mountForVideo(video: HTMLVideoElement): boolean {
    const nextHost = findOverlayHostContainer(video, this.doc);
    if (!nextHost) {
      return false;
    }

    if (this.host !== nextHost) {
      const computedPosition = this.doc.defaultView?.getComputedStyle(nextHost).position;
      if (!computedPosition || computedPosition === 'static') {
        nextHost.style.position = 'relative';
      }
      nextHost.appendChild(this.container);
      this.host = nextHost;
    }
    return true;
  }

  renderCues(cues: readonly SubtitleCue[]): void {
    if (cues.length === 0) {
      this.clear();
      return;
    }
    this.line.textContent = cues.map((cue) => cue.text).join('\n');
    this.container.style.display = 'block';
  }

  clear(): void {
    this.line.textContent = '';
    this.container.style.display = 'none';
  }

  destroy(): void {
    this.clear();
    this.container.remove();
    this.host = null;
  }
}

export interface OverlaySessionOptions {
  video: HTMLVideoElement;
  vodId: string;
  provider: SubtitleProvider;
  preferences: PublicPlaybackPreferences;
  doc?: Document;
  onError?: (error: unknown) => void;
}

/**
 * Coordinates Twitch <video> timeline events with SubtitleProvider windows
 * and updates SubtitleOverlay without coupling to HTTP or Chrome APIs.
 */
export class OverlaySession {
  private readonly video: HTMLVideoElement;
  private readonly vodId: string;
  private readonly provider: SubtitleProvider;
  private readonly doc: Document;
  private readonly overlay: SubtitleOverlay;
  private readonly onError?: (error: unknown) => void;

  private preferences: PublicPlaybackPreferences;
  private readonly windowCache = new Map<string, SubtitleCue[]>();
  private inFlightKey: string | null = null;
  private inFlightController: AbortController | null = null;
  private destroyed = false;

  constructor(options: OverlaySessionOptions) {
    this.video = options.video;
    this.vodId = options.vodId;
    this.provider = options.provider;
    this.preferences = { ...options.preferences };
    this.doc = options.doc ?? options.video.ownerDocument;
    this.overlay = new SubtitleOverlay(this.doc);
    this.onError = options.onError;
  }

  get overlayElement(): HTMLDivElement {
    return this.overlay.element;
  }

  start(): void {
    if (this.destroyed) {
      return;
    }
    this.overlay.mountForVideo(this.video);
    this.video.addEventListener('timeupdate', this.handleTimeUpdate);
    this.video.addEventListener('seeking', this.handleSeek);
    this.video.addEventListener('seeked', this.handleSeek);
    this.doc.addEventListener('fullscreenchange', this.handleFullscreenChange);
    void this.syncToCurrentTime();
  }

  updatePreferences(next: PublicPlaybackPreferences): void {
    const queryChanged =
      next.sourceLang !== this.preferences.sourceLang ||
      next.targetLang !== this.preferences.targetLang ||
      next.sourceOnly !== this.preferences.sourceOnly ||
      next.windowDurationSec !== this.preferences.windowDurationSec;

    this.preferences = { ...next };

    if (!this.preferences.enabled) {
      this.abortInFlight();
      this.overlay.clear();
      return;
    }

    if (queryChanged) {
      this.abortInFlight();
      this.windowCache.clear();
      this.overlay.clear();
    }

    void this.syncToCurrentTime();
  }

  async syncToCurrentTime(): Promise<void> {
    if (this.destroyed || !this.preferences.enabled) {
      this.overlay.clear();
      return;
    }

    this.overlay.mountForVideo(this.video);

    const currentTime = this.video.currentTime;
    const aligned = alignWindow(currentTime, this.preferences.windowDurationSec);
    const request: WindowRequest = {
      vodId: this.vodId,
      windowStartSec: aligned.windowStartSec,
      windowEndSec: aligned.windowEndSec,
      sourceLang: this.preferences.sourceLang,
      targetLang: this.preferences.targetLang,
      sourceOnly: this.preferences.sourceOnly,
    };
    const cacheKey = buildWindowCacheKey(request);

    const cachedCues = this.windowCache.get(cacheKey);
    if (cachedCues !== undefined) {
      this.overlay.renderCues(findActiveCues(cachedCues, currentTime));
      return;
    }

    if (this.inFlightKey === cacheKey) {
      return;
    }

    this.abortInFlight();
    const controller = new AbortController();
    this.inFlightKey = cacheKey;
    this.inFlightController = controller;

    try {
      const response = await this.provider.fetchWindow(request, controller.signal);
      if (this.destroyed || controller.signal.aborted) {
        return;
      }
      this.windowCache.set(cacheKey, response.cues);
      if (this.inFlightController === controller) {
        this.inFlightController = null;
        this.inFlightKey = null;
      }
      this.overlay.renderCues(findActiveCues(response.cues, this.video.currentTime));
    } catch (error) {
      if (this.inFlightController === controller) {
        this.inFlightController = null;
        this.inFlightKey = null;
      }
      if (this.destroyed || controller.signal.aborted) {
        return;
      }
      // Keep the Twitch video overlay completely clean on provider errors; diagnostics stay in popup.
      this.overlay.clear();
      this.onError?.(error);
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.abortInFlight();
    this.video.removeEventListener('timeupdate', this.handleTimeUpdate);
    this.video.removeEventListener('seeking', this.handleSeek);
    this.video.removeEventListener('seeked', this.handleSeek);
    this.doc.removeEventListener('fullscreenchange', this.handleFullscreenChange);
    this.overlay.destroy();
    this.windowCache.clear();
  }

  private abortInFlight(): void {
    if (this.inFlightController) {
      this.inFlightController.abort();
      this.inFlightController = null;
      this.inFlightKey = null;
    }
  }

  private readonly handleTimeUpdate = (): void => {
    void this.syncToCurrentTime();
  };

  private readonly handleSeek = (): void => {
    this.overlay.clear();
    void this.syncToCurrentTime();
  };

  private readonly handleFullscreenChange = (): void => {
    if (!this.destroyed) {
      this.overlay.mountForVideo(this.video);
    }
  };
}
