import { describe, expect, it } from 'vitest';
import {
  TWITCH_GQL_URL,
  TWITCH_WEB_CLIENT_ID,
  TwitchAudioSource,
  isAllowedMediaUrl,
  parseAudioOnlyVariantUrl,
  parseMediaPlaylist,
  selectSegments,
} from '../src/offscreen/twitch-audio';

const CDN = 'https://d2nvs31859zcd8.cloudfront.net/abc_stream_1';
const MEDIA_URL = `${CDN}/audio_only/index-dvr.m3u8`;
const MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60",AUTOSELECT=YES,DEFAULT=YES',
  '#EXT-X-STREAM-INF:BANDWIDTH=8534030,CODECS="avc1.64002A,mp4a.40.2",RESOLUTION=1920x1080,VIDEO="chunked"',
  `${CDN}/chunked/index-dvr.m3u8`,
  '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="audio_only",NAME="Audio Only",AUTOSELECT=NO,DEFAULT=NO',
  '#EXT-X-STREAM-INF:BANDWIDTH=145156,CODECS="mp4a.40.2",VIDEO="audio_only"',
  MEDIA_URL,
].join('\n');
const MEDIA = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:12',
  '#EXT-X-PLAYLIST-TYPE:EVENT',
  '#EXT-X-PROGRAM-DATE-TIME:2026-11-14T15:30:10.598Z',
  '#EXTINF:10.000,',
  '0.ts',
  '#EXTINF:10.000,',
  '1.ts',
  '#EXTINF:10.000,',
  '2-muted.ts',
  '#EXTINF:10.000,',
  '3.ts',
  '#EXTINF:4.500,',
  '4.ts',
  '#EXT-X-ENDLIST',
].join('\r\n');

interface Call {
  url: string;
  init: RequestInit;
}

function fakeTwitch(overrides: Record<string, () => Response> = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (init?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    for (const [prefix, respond] of Object.entries(overrides)) {
      if (url.startsWith(prefix)) {
        return respond();
      }
    }
    if (url === TWITCH_GQL_URL) {
      return Response.json({
        data: { videoPlaybackAccessToken: { value: '{"vod_id":"123"}', signature: 'sig&1' } },
      });
    }
    if (url.startsWith('https://usher.ttvnw.net/vod/')) {
      return new Response(MASTER);
    }
    if (url === MEDIA_URL) {
      return new Response(MEDIA);
    }
    if (url.startsWith(`${CDN}/audio_only/`)) {
      return new Response(new TextEncoder().encode(url.slice(url.lastIndexOf('/') + 1)));
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('Twitch playlist parsing', () => {
  it('finds the Audio_Only rendition of a master playlist', () => {
    expect(parseAudioOnlyVariantUrl(MASTER)).toBe(MEDIA_URL);
    expect(parseAudioOnlyVariantUrl(MASTER.split('\n').slice(0, 4).join('\n'))).toBeNull();
  });

  it('only accepts HTTPS media on the Twitch CDN host', () => {
    expect(isAllowedMediaUrl(MEDIA_URL)).toBe(true);
    for (const url of [
      'http://d2nvs31859zcd8.cloudfront.net/a.ts',
      'https://cloudfront.net.evil.example/a.ts',
      'https://evil.example/x.cloudfront.net/a.ts',
      'https://user:pw@d2.cloudfront.net/a.ts',
      'https://d2.cloudfront.net:8443/a.ts',
      'https://.cloudfront.net/a.ts',
      'https://127.0.0.1/a.ts',
      'not a url',
    ]) {
      expect(isAllowedMediaUrl(url)).toBe(false);
    }
  });

  it('accumulates segment start times and resolves segment URLs against the playlist', () => {
    const segments = parseMediaPlaylist(MEDIA, MEDIA_URL);

    expect(segments.map((segment) => segment.startSec)).toEqual([0, 10, 20, 30, 40]);
    expect(segments[2]).toEqual({
      url: `${CDN}/audio_only/2-muted.ts`,
      startSec: 20,
      durationSec: 10,
    });
    expect(segments[4]?.durationSec).toBe(4.5);
  });

  it('rejects a playlist whose segments leave the Twitch CDN', () => {
    const hostile = MEDIA.replace('1.ts', 'https://evil.example/1.ts');
    expect(() => parseMediaPlaylist(hostile, MEDIA_URL)).toThrowError(
      expect.objectContaining({ code: 'audio_extraction_failed' }),
    );
  });

  it('selects the segments that overlap a half-open window', () => {
    const segments = parseMediaPlaylist(MEDIA, MEDIA_URL);
    const starts = (from: number, to: number) =>
      selectSegments(segments, from, to).map((segment) => segment.startSec);

    expect(starts(10, 30)).toEqual([10, 20]);
    expect(starts(15, 31)).toEqual([10, 20, 30]);
    expect(starts(30, 60)).toEqual([30, 40]);
    expect(starts(44.5, 60)).toEqual([]);
  });
});

describe('TwitchAudioSource', () => {
  it('downloads only the segments of the window, without credentials', async () => {
    const { calls, fetchImpl } = fakeTwitch();
    const source = new TwitchAudioSource({ fetch: fetchImpl });

    const audio = await source.fetchWindowSegments('123', 15, 31);

    expect(audio.startSec).toBe(10);
    expect(audio.segments.map((bytes) => new TextDecoder().decode(bytes))).toEqual([
      '1.ts',
      '2-muted.ts',
      '3.ts',
    ]);
    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.init.credentials).toBe('omit');
      expect(call.init.referrerPolicy).toBe('no-referrer');
    }
    const [tokenCall, usherCall] = calls as [Call, Call];
    expect(tokenCall.init.method).toBe('POST');
    expect(new Headers(tokenCall.init.headers).get('Client-ID')).toBe(TWITCH_WEB_CLIENT_ID);
    expect(String(tokenCall.init.body)).toContain('videoPlaybackAccessToken(id:\\"123\\"');
    const usher = new URL(usherCall.url);
    expect(usher.pathname).toBe('/vod/123.m3u8');
    expect(usher.searchParams.get('sig')).toBe('sig&1');
    expect(usher.searchParams.get('token')).toBe('{"vod_id":"123"}');
    expect(usher.searchParams.get('allow_audio_only')).toBe('true');
    expect(calls.some((call) => call.url.includes('/chunked/'))).toBe(false);
  });

  it('reuses the playlist of a VOD for later windows and reloads it once it is stale', async () => {
    let now = 0;
    const { calls, fetchImpl } = fakeTwitch();
    const source = new TwitchAudioSource({ fetch: fetchImpl, now: () => now });
    const tokenCalls = () => calls.filter((call) => call.url === TWITCH_GQL_URL).length;

    await source.fetchWindowSegments('123', 0, 10);
    await source.fetchWindowSegments('123', 10, 20);
    expect(tokenCalls()).toBe(1);

    now = 5 * 60 * 1000;
    await source.fetchWindowSegments('123', 20, 30);
    expect(tokenCalls()).toBe(2);
  });

  it('returns no audio for a window past the end of the VOD after looking again', async () => {
    const { calls, fetchImpl } = fakeTwitch();
    const source = new TwitchAudioSource({ fetch: fetchImpl });
    await source.fetchWindowSegments('123', 0, 10);

    const audio = await source.fetchWindowSegments('123', 600, 630);

    expect(audio).toEqual({ segments: [], startSec: 600 });
    expect(calls.filter((call) => call.url === TWITCH_GQL_URL)).toHaveLength(2);
  });

  it('maps missing, private and broken VODs to the error codes of the local service', async () => {
    const cases: Array<[Record<string, () => Response>, string]> = [
      [{ [TWITCH_GQL_URL]: () => Response.json({ data: { videoPlaybackAccessToken: null } }) }, 'vod_not_found'],
      [{ 'https://usher.ttvnw.net/': () => new Response('', { status: 404 }) }, 'vod_not_found'],
      [{ 'https://usher.ttvnw.net/': () => new Response('', { status: 403 }) }, 'vod_unavailable'],
      [{ 'https://usher.ttvnw.net/': () => new Response('#EXTM3U\n') }, 'audio_extraction_failed'],
      [{ [TWITCH_GQL_URL]: () => new Response('', { status: 500 }) }, 'audio_extraction_failed'],
      [{ [`${CDN}/audio_only/1.ts`]: () => new Response('', { status: 500 }) }, 'audio_extraction_failed'],
    ];
    for (const [overrides, code] of cases) {
      const source = new TwitchAudioSource({ fetch: fakeTwitch(overrides).fetchImpl });
      await expect(source.fetchWindowSegments('123', 10, 20)).rejects.toMatchObject({ code });
    }
  });

  it('refuses a VOD id that is not numeric before any request', async () => {
    const { calls, fetchImpl } = fakeTwitch();
    const source = new TwitchAudioSource({ fetch: fetchImpl });

    await expect(
      source.fetchWindowSegments('123"){evil}', 0, 10),
    ).rejects.toMatchObject({ code: 'invalid_vod_id' });
    expect(calls).toHaveLength(0);
  });

  it('reports a cancelled window as aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const source = new TwitchAudioSource({ fetch: fakeTwitch().fetchImpl });

    await expect(
      source.fetchWindowSegments('123', 0, 10, controller.signal),
    ).rejects.toMatchObject({ code: 'aborted' });
  });
});
