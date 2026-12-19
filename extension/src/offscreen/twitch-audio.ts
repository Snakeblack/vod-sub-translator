import { ProviderError } from '../core/provider';
import { isValidVodId } from '../core/twitch';

export const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
/** Client id of the public Twitch web player: the playback token of a public VOD needs no login. */
export const TWITCH_WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const USHER_VOD_URL = 'https://usher.ttvnw.net/vod/';
const MEDIA_HOST_SUFFIX = '.cloudfront.net';
const MAX_SEGMENT_BYTES = 8 * 1024 * 1024;
const PLAYLIST_TTL_MS = 5 * 60 * 1000;

export interface MediaSegment {
  url: string;
  startSec: number;
  durationSec: number;
}

/** MPEG-TS segments that cover a window, and the VOD time at which the first one starts. */
export interface WindowSegments {
  segments: Uint8Array[];
  startSec: number;
}

export interface TwitchAudioSourceOptions {
  fetch?: typeof fetch;
  now?: () => number;
}

/** Media may only come over HTTPS from the CDN host the extension is allowed to reach. */
export function isAllowedMediaUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    url.hostname.endsWith(MEDIA_HOST_SUFFIX) &&
    url.hostname.length > MEDIA_HOST_SUFFIX.length
  );
}

/** Returns the URL of the Audio_Only rendition of a master playlist, or null without one. */
export function parseAudioOnlyVariantUrl(masterPlaylist: string): string | null {
  const lines = masterPlaylist.split(/\r?\n/).map((line) => line.trim());
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.startsWith('#EXT-X-STREAM-INF:') && line.includes('VIDEO="audio_only"')) {
      const uri = lines.slice(index + 1).find((next) => next !== '' && !next.startsWith('#'));
      return uri ?? null;
    }
  }
  return null;
}

export function parseMediaPlaylist(playlist: string, playlistUrl: string): MediaSegment[] {
  const segments: MediaSegment[] = [];
  let startSec = 0;
  let durationSec: number | null = null;
  for (const rawLine of playlist.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('#EXTINF:')) {
      const parsed = Number.parseFloat(line.slice('#EXTINF:'.length));
      durationSec = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    } else if (line !== '' && !line.startsWith('#') && durationSec !== null) {
      const url = new URL(line, playlistUrl).href;
      if (!isAllowedMediaUrl(url)) {
        throw new ProviderError(
          'audio_extraction_failed',
          'VOD playlist points outside the Twitch CDN',
        );
      }
      segments.push({ url, startSec, durationSec });
      startSec += durationSec;
      durationSec = null;
    }
  }
  return segments;
}

/** Segments that overlap the half-open window [startSec, endSec). */
export function selectSegments(
  segments: readonly MediaSegment[],
  startSec: number,
  endSec: number,
): MediaSegment[] {
  return segments.filter(
    (segment) => segment.startSec < endSec && segment.startSec + segment.durationSec > startSec,
  );
}

/**
 * Reads the public Audio_Only rendition of a Twitch VOD: only the segments of the requested
 * window, never the video, and always without cookies or credentials.
 */
export class TwitchAudioSource {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly playlists = new Map<string, { segments: MediaSegment[]; fetchedAt: number }>();

  constructor(options: TwitchAudioSourceOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => Date.now());
  }

  async fetchWindowSegments(
    vodId: string,
    startSec: number,
    endSec: number,
    signal?: AbortSignal,
  ): Promise<WindowSegments> {
    if (!isValidVodId(vodId)) {
      throw new ProviderError('invalid_vod_id', 'vodId must contain 1 to 20 ASCII digits');
    }
    const cached = this.playlists.get(vodId);
    const isFresh = cached !== undefined && this.now() - cached.fetchedAt < PLAYLIST_TTL_MS;
    let playlist = isFresh ? cached.segments : await this.loadPlaylist(vodId, signal);
    let selected = selectSegments(playlist, startSec, endSec);
    if (selected.length === 0 && isFresh) {
      // The VOD of a stream still on air grows: look again before reporting an empty window.
      playlist = await this.loadPlaylist(vodId, signal);
      selected = selectSegments(playlist, startSec, endSec);
    }
    const segments = await Promise.all(
      selected.map((segment) => this.fetchSegment(segment.url, signal)),
    );
    return { segments, startSec: selected[0]?.startSec ?? startSec };
  }

  private async loadPlaylist(vodId: string, signal?: AbortSignal): Promise<MediaSegment[]> {
    const tokenResponse = await this.request(
      TWITCH_GQL_URL,
      {
        method: 'POST',
        headers: { 'Client-ID': TWITCH_WEB_CLIENT_ID, 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({
          query: `query{videoPlaybackAccessToken(id:"${vodId}",params:{platform:"web",playerBackend:"mediaplayer",playerType:"site"}){value signature}}`,
        }),
      },
      signal,
    );
    if (!tokenResponse.ok) {
      throw new ProviderError(
        'audio_extraction_failed',
        `Twitch playback token request failed with HTTP ${tokenResponse.status}`,
      );
    }
    const token = readAccessToken(await tokenResponse.json().catch(() => null));
    if (token === null) {
      throw new ProviderError('vod_not_found', 'Twitch has no public VOD with this id');
    }

    const usherUrl = `${USHER_VOD_URL}${vodId}.m3u8?${new URLSearchParams({
      sig: token.signature,
      token: token.value,
      allow_source: 'true',
      allow_audio_only: 'true',
      player: 'twitchweb',
    }).toString()}`;
    const masterResponse = await this.request(usherUrl, {}, signal);
    if (masterResponse.status === 404) {
      throw new ProviderError('vod_not_found', 'Twitch has no public VOD with this id');
    }
    if (masterResponse.status === 403) {
      throw new ProviderError('vod_unavailable', 'This VOD is not public');
    }
    if (!masterResponse.ok) {
      throw new ProviderError(
        'audio_extraction_failed',
        `Twitch VOD manifest request failed with HTTP ${masterResponse.status}`,
      );
    }
    const variantUrl = parseAudioOnlyVariantUrl(await masterResponse.text());
    if (variantUrl === null || !isAllowedMediaUrl(variantUrl)) {
      throw new ProviderError(
        'audio_extraction_failed',
        'VOD manifest has no Audio_Only rendition on the Twitch CDN',
      );
    }
    const mediaResponse = await this.request(variantUrl, {}, signal);
    if (!mediaResponse.ok) {
      throw new ProviderError(
        'audio_extraction_failed',
        `Audio_Only playlist request failed with HTTP ${mediaResponse.status}`,
      );
    }
    const segments = parseMediaPlaylist(await mediaResponse.text(), variantUrl);
    this.playlists.set(vodId, { segments, fetchedAt: this.now() });
    return segments;
  }

  private async fetchSegment(url: string, signal?: AbortSignal): Promise<Uint8Array> {
    const response = await this.request(url, {}, signal);
    if (!response.ok) {
      throw new ProviderError(
        'audio_extraction_failed',
        `Audio segment request failed with HTTP ${response.status}`,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_SEGMENT_BYTES) {
      throw new ProviderError('audio_extraction_failed', 'Audio segment is unexpectedly large');
    }
    return bytes;
  }

  private async request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
    } catch (error) {
      if (signal?.aborted) {
        throw new ProviderError('aborted', 'Request was cancelled');
      }
      const reason = error instanceof Error ? error.message : 'network error';
      throw new ProviderError('audio_extraction_failed', `Twitch request failed: ${reason}`);
    }
  }
}

function readAccessToken(body: unknown): { value: string; signature: string } | null {
  if (typeof body !== 'object' || body === null) {
    return null;
  }
  const data = (body as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null) {
    return null;
  }
  const token = (data as { videoPlaybackAccessToken?: unknown }).videoPlaybackAccessToken;
  if (typeof token !== 'object' || token === null) {
    return null;
  }
  const { value, signature } = token as { value?: unknown; signature?: unknown };
  return typeof value === 'string' && typeof signature === 'string' ? { value, signature } : null;
}
