import type { SubtitleProvider } from '../core/provider';
import {
  LookAheadWindowScheduler,
  type SchedulerTimerApi,
} from '../core/scheduler';
import { findOverlayHostContainer } from '../core/twitch';
import type { PublicPlaybackPreferences, SubtitleCue } from '../core/types';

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
  seekDebounceMs?: number;
  maxCachedWindows?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  timers?: SchedulerTimerApi;
}

/**
 * Coordinates Twitch <video> timeline events with LookAheadWindowScheduler
 * and updates SubtitleOverlay without coupling to HTTP or Chrome APIs.
 */
export class OverlaySession {
  private readonly video: HTMLVideoElement;
  private readonly doc: Document;
  private readonly overlay: SubtitleOverlay;
  private readonly scheduler: LookAheadWindowScheduler;
  private destroyed = false;

  constructor(options: OverlaySessionOptions) {
    this.video = options.video;
    this.doc = options.doc ?? options.video.ownerDocument;
    this.overlay = new SubtitleOverlay(this.doc);
    this.scheduler = new LookAheadWindowScheduler({
      vodId: options.vodId,
      provider: options.provider,
      preferences: options.preferences,
      seekDebounceMs: options.seekDebounceMs,
      maxCachedWindows: options.maxCachedWindows,
      initialBackoffMs: options.initialBackoffMs,
      maxBackoffMs: options.maxBackoffMs,
      timers: options.timers,
      onActiveCuesChange: (cues) => {
        if (!this.destroyed) {
          this.overlay.renderCues(cues);
        }
      },
      onError: options.onError,
    });
  }

  get overlayElement(): HTMLDivElement {
    return this.overlay.element;
  }

  start(): void {
    if (this.destroyed) {
      return;
    }
    this.overlay.mountForVideo(this.video);
    this.scheduler.setDuration(this.video.duration);
    this.video.addEventListener('timeupdate', this.handleTimeUpdate);
    this.video.addEventListener('seeking', this.handleSeeking);
    this.video.addEventListener('seeked', this.handleSeeked);
    this.video.addEventListener('loadedmetadata', this.handleDurationChange);
    this.video.addEventListener('durationchange', this.handleDurationChange);
    this.doc.addEventListener('fullscreenchange', this.handleFullscreenChange);
    void this.syncToCurrentTime();
  }

  updatePreferences(next: PublicPlaybackPreferences): void {
    if (this.destroyed) {
      return;
    }
    this.overlay.mountForVideo(this.video);
    this.scheduler.updatePreferences(next);
  }

  async syncToCurrentTime(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.overlay.mountForVideo(this.video);
    await this.scheduler.sync(this.video.currentTime, this.video.duration);
  }

  retry(): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    this.overlay.mountForVideo(this.video);
    return this.scheduler.retry();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.scheduler.destroy();
    this.video.removeEventListener('timeupdate', this.handleTimeUpdate);
    this.video.removeEventListener('seeking', this.handleSeeking);
    this.video.removeEventListener('seeked', this.handleSeeked);
    this.video.removeEventListener('loadedmetadata', this.handleDurationChange);
    this.video.removeEventListener('durationchange', this.handleDurationChange);
    this.doc.removeEventListener('fullscreenchange', this.handleFullscreenChange);
    this.overlay.destroy();
  }

  private readonly handleTimeUpdate = (): void => {
    void this.syncToCurrentTime();
  };

  private readonly handleSeeking = (): void => {
    if (this.destroyed) {
      return;
    }
    this.overlay.mountForVideo(this.video);
    void this.scheduler.seek(this.video.currentTime, {
      immediate: false,
      durationSec: this.video.duration,
    });
  };

  private readonly handleSeeked = (): void => {
    if (this.destroyed) {
      return;
    }
    this.overlay.mountForVideo(this.video);
    void this.scheduler.seek(this.video.currentTime, {
      immediate: true,
      durationSec: this.video.duration,
    });
  };

  private readonly handleDurationChange = (): void => {
    if (!this.destroyed) {
      this.scheduler.setDuration(this.video.duration);
    }
  };

  private readonly handleFullscreenChange = (): void => {
    if (!this.destroyed) {
      this.overlay.mountForVideo(this.video);
    }
  };
}
