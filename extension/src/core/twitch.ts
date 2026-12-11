const VOD_ID_PATTERN = /^[0-9]{1,20}$/;
const TWITCH_VOD_PATH_PATTERN = /^\/videos\/([0-9]{1,20})(?:\/)?$/;
const ALLOWED_TWITCH_HOSTS = new Set(['twitch.tv', 'www.twitch.tv', 'm.twitch.tv']);

export function isValidVodId(value: unknown): value is string {
  return typeof value === 'string' && VOD_ID_PATTERN.test(value);
}

/**
 * Extracts a strictly numeric Twitch VOD ID from a Twitch VOD URL or path.
 */
export function extractTwitchVodId(urlOrPath: string): string | null {
  const trimmed = urlOrPath.trim();
  if (!trimmed) {
    return null;
  }

  let pathname: string;
  if (trimmed.startsWith('/')) {
    const queryIndex = trimmed.search(/[?#]/);
    pathname = queryIndex === -1 ? trimmed : trimmed.slice(0, queryIndex);
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' || !ALLOWED_TWITCH_HOSTS.has(parsed.hostname)) {
      return null;
    }
    pathname = parsed.pathname;
  }

  const match = TWITCH_VOD_PATH_PATTERN.exec(pathname);
  return match?.[1] ?? null;
}

export function findTwitchVideoElement(root: ParentNode = document): HTMLVideoElement | null {
  return (
    root.querySelector<HTMLVideoElement>('[data-a-target="video-player"] video') ??
    root.querySelector<HTMLVideoElement>('.video-player__container video') ??
    root.querySelector<HTMLVideoElement>('video')
  );
}

/**
 * Resolves the player container that should host the subtitle overlay,
 * honoring fullscreen mode when active.
 */
export function findOverlayHostContainer(
  video: HTMLVideoElement,
  doc: Document = document,
): HTMLElement | null {
  const fullscreenElement = doc.fullscreenElement;
  if (fullscreenElement instanceof HTMLElement && fullscreenElement.contains(video)) {
    return fullscreenElement;
  }

  const playerContainer =
    video.closest<HTMLElement>('[data-a-target="video-player"]') ??
    video.closest<HTMLElement>('.video-player__container') ??
    video.parentElement;

  return playerContainer instanceof HTMLElement ? playerContainer : null;
}
