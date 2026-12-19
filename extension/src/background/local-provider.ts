import {
  isValidLanguageCode,
  normalizeLoopbackServiceUrl,
} from '../core/preferences';
import { ProviderError, type SubtitleProvider } from '../core/provider';
import { isValidVodId } from '../core/twitch';
import {
  API_VERSION,
  CLIENT_HEADER_NAME,
  CLIENT_HEADER_VALUE,
  MAX_WINDOW_DURATION_SEC,
  TOKEN_HEADER_NAME,
  type ProviderHealth,
  type SubtitleCue,
  type WindowRequest,
  type WindowResponse,
} from '../core/types';

export interface LocalServiceProviderOptions {
  serviceUrl: string;
  authToken?: string;
  clientHeader?: string;
  timeoutMs?: number;
  healthTimeoutMs?: number;
  windowTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface RawErrorBody {
  error?: {
    code?: unknown;
    message?: unknown;
  };
}

interface RawHealthBody {
  status?: unknown;
  api_version?: unknown;
  service_version?: unknown;
  device?: unknown;
  mode?: unknown;
  default_window_sec?: unknown;
  capabilities?: {
    windowed_audio?: unknown;
    source_lang_filter?: unknown;
    cache?: unknown;
  };
}

interface RawCue {
  start_sec?: unknown;
  end_sec?: unknown;
  text?: unknown;
  detected_lang?: unknown;
}

interface RawWindowBody {
  api_version?: unknown;
  vod_id?: unknown;
  window_start_sec?: unknown;
  window_end_sec?: unknown;
  source_lang?: unknown;
  target_lang?: unknown;
  source_only?: unknown;
  cached?: unknown;
  cues?: unknown;
}

export const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
export const DEFAULT_WINDOW_TIMEOUT_MS = 90_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseErrorEnvelope(body: unknown, statusCode: number): { code: string; message: string } {
  if (isRecord(body)) {
    const envelope = body as RawErrorBody;
    if (
      isRecord(envelope.error) &&
      typeof envelope.error.code === 'string' &&
      typeof envelope.error.message === 'string'
    ) {
      return {
        code: envelope.error.code,
        message: envelope.error.message,
      };
    }
  }
  return {
    code: `http_${statusCode}`,
    message: `Local service responded with HTTP ${statusCode}`,
  };
}

export function validateWindowRequest(request: WindowRequest): void {
  if (!isValidVodId(request.vodId)) {
    throw new ProviderError('invalid_vod_id', 'vodId must contain 1 to 20 ASCII digits');
  }
  if (!isValidLanguageCode(request.sourceLang) || !isValidLanguageCode(request.targetLang)) {
    throw new ProviderError('invalid_language', 'Language codes must be 2-3 lowercase letters');
  }
  if (
    !Number.isFinite(request.windowStartSec) ||
    !Number.isFinite(request.windowEndSec) ||
    request.windowStartSec < 0 ||
    request.windowEndSec <= request.windowStartSec ||
    request.windowEndSec - request.windowStartSec > MAX_WINDOW_DURATION_SEC
  ) {
    throw new ProviderError('invalid_window', 'Window bounds are out of range');
  }
}

function parseCue(raw: unknown): SubtitleCue | null {
  if (!isRecord(raw)) {
    return null;
  }
  const cue = raw as RawCue;
  if (
    typeof cue.start_sec !== 'number' ||
    !Number.isFinite(cue.start_sec) ||
    typeof cue.end_sec !== 'number' ||
    !Number.isFinite(cue.end_sec) ||
    cue.end_sec <= cue.start_sec ||
    typeof cue.text !== 'string' ||
    !isValidLanguageCode(cue.detected_lang)
  ) {
    return null;
  }
  return {
    startSec: cue.start_sec,
    endSec: cue.end_sec,
    text: cue.text,
    detectedLang: cue.detected_lang,
  };
}

export class LocalServiceProvider implements SubtitleProvider {
  readonly id = 'local-http-v1';

  private readonly baseUrl: string;
  private readonly authToken: string;
  private readonly clientHeader: string;
  private readonly healthTimeoutMs: number;
  private readonly windowTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: LocalServiceProviderOptions) {
    const normalizedUrl = normalizeLoopbackServiceUrl(options.serviceUrl);
    if (normalizedUrl === null) {
      throw new ProviderError(
        'invalid_service_url',
        'Local service URL must target http://127.0.0.1[:port]',
      );
    }

    this.baseUrl = normalizedUrl;
    this.authToken = (options.authToken ?? '').trim();
    this.clientHeader = options.clientHeader ?? CLIENT_HEADER_VALUE;
    this.healthTimeoutMs = options.healthTimeoutMs ?? options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.windowTimeoutMs = options.windowTimeoutMs ?? options.timeoutMs ?? DEFAULT_WINDOW_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private buildHeaders(includeJsonContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      [CLIENT_HEADER_NAME]: this.clientHeader,
    };
    if (includeJsonContentType) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.authToken.length > 0) {
      headers[TOKEN_HEADER_NAME] = this.authToken;
    }
    return headers;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = (): void => {
      controller.abort();
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new ProviderError('timeout', 'Local service request timed out');
      }
      if (externalSignal?.aborted) {
        throw new ProviderError('aborted', 'Request was cancelled');
      }
      const message = error instanceof Error ? error.message : 'Unable to reach local service';
      throw new ProviderError('service_unreachable', message);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    let response: Response;
    try {
      response = await this.fetchWithTimeout(
        `${this.baseUrl}/v1/health`,
        {
          method: 'GET',
          headers: this.buildHeaders(false),
        },
        this.healthTimeoutMs,
        signal,
      );
    } catch (error) {
      if (error instanceof ProviderError) {
        return {
          ok: false,
          status: error.code === 'service_unreachable' ? 'disconnected' : 'error',
          errorCode: error.code,
          errorMessage: error.message,
        };
      }
      return {
        ok: false,
        status: 'disconnected',
        errorCode: 'service_unreachable',
        errorMessage: 'Local companion service is not reachable',
      };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {
        ok: false,
        status: 'error',
        errorCode: 'invalid_response',
        errorMessage: 'Local service returned non-JSON health response',
      };
    }

    if (!response.ok) {
      const err = parseErrorEnvelope(body, response.status);
      return {
        ok: false,
        status: 'error',
        errorCode: err.code,
        errorMessage: err.message,
      };
    }

    if (!isRecord(body)) {
      return {
        ok: false,
        status: 'error',
        errorCode: 'invalid_response',
        errorMessage: 'Unexpected health payload shape',
      };
    }

    const health = body as RawHealthBody;
    if (health.api_version !== API_VERSION) {
      return {
        ok: false,
        status: 'error',
        apiVersion: typeof health.api_version === 'string' ? health.api_version : undefined,
        errorCode: 'incompatible_api_version',
        errorMessage: `Expected local API v${API_VERSION}, got ${String(health.api_version ?? 'unknown')}`,
      };
    }

    const device =
      health.device === 'cuda' || health.device === 'cpu' ? health.device : 'unknown';
    const mode = health.mode === 'local' || health.mode === 'stub' ? health.mode : undefined;
    const capabilities = isRecord(health.capabilities)
      ? {
          windowedAudio: Boolean(health.capabilities.windowed_audio),
          sourceLangFilter: Boolean(health.capabilities.source_lang_filter),
          cache: Boolean(health.capabilities.cache),
        }
      : undefined;

    if (health.status === 'ok') {
      return {
        ok: true,
        status: 'connected',
        apiVersion: health.api_version,
        serviceVersion:
          typeof health.service_version === 'string' ? health.service_version : undefined,
        device,
        mode,
        defaultWindowSec:
          typeof health.default_window_sec === 'number' ? health.default_window_sec : undefined,
        capabilities,
      };
    }

    if (health.status === 'degraded') {
      const degradedMessage =
        capabilities && !capabilities.windowedAudio
          ? 'Local service is degraded: yt-dlp or ffmpeg audio extractor is unavailable'
          : 'Local service is degraded: local transcription/translation runtime or GPU device is unavailable';
      return {
        ok: false,
        status: 'degraded',
        apiVersion: health.api_version,
        serviceVersion:
          typeof health.service_version === 'string' ? health.service_version : undefined,
        device,
        mode,
        defaultWindowSec:
          typeof health.default_window_sec === 'number' ? health.default_window_sec : undefined,
        capabilities,
        errorCode: 'service_degraded',
        errorMessage: degradedMessage,
      };
    }

    return {
      ok: false,
      status: 'error',
      apiVersion: health.api_version,
      serviceVersion:
        typeof health.service_version === 'string' ? health.service_version : undefined,
      device,
      mode,
      defaultWindowSec:
        typeof health.default_window_sec === 'number' ? health.default_window_sec : undefined,
      capabilities,
      errorCode: 'invalid_response',
      errorMessage: 'Unexpected health status from local service',
    };
  }

  async fetchWindow(request: WindowRequest, signal?: AbortSignal): Promise<WindowResponse> {
    validateWindowRequest(request);

    const response = await this.fetchWithTimeout(
      `${this.baseUrl}/v1/windows`,
      {
        method: 'POST',
        headers: this.buildHeaders(true),
        body: JSON.stringify({
          vod_id: request.vodId,
          window_start_sec: request.windowStartSec,
          window_end_sec: request.windowEndSec,
          source_lang: request.sourceLang,
          target_lang: request.targetLang,
          source_only: request.sourceOnly,
        }),
      },
      this.windowTimeoutMs,
      signal,
    );

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ProviderError(
        'invalid_response',
        'Local service returned non-JSON window response',
        response.status,
      );
    }

    if (!response.ok) {
      const err = parseErrorEnvelope(body, response.status);
      throw new ProviderError(err.code, err.message, response.status);
    }

    if (!isRecord(body)) {
      throw new ProviderError('invalid_response', 'Unexpected window payload shape');
    }

    const payload = body as RawWindowBody;
    if (
      payload.api_version !== API_VERSION ||
      !isValidVodId(payload.vod_id) ||
      typeof payload.window_start_sec !== 'number' ||
      typeof payload.window_end_sec !== 'number' ||
      !isValidLanguageCode(payload.source_lang) ||
      !isValidLanguageCode(payload.target_lang) ||
      typeof payload.source_only !== 'boolean' ||
      typeof payload.cached !== 'boolean' ||
      !Array.isArray(payload.cues)
    ) {
      throw new ProviderError('invalid_response', 'Window response violated v1 contract');
    }

    const cues: SubtitleCue[] = [];
    for (const rawCue of payload.cues) {
      const parsedCue = parseCue(rawCue);
      if (parsedCue === null) {
        throw new ProviderError('invalid_response', 'Window response contained an invalid cue');
      }
      cues.push(parsedCue);
    }

    return {
      apiVersion: payload.api_version,
      vodId: payload.vod_id,
      windowStartSec: payload.window_start_sec,
      windowEndSec: payload.window_end_sec,
      sourceLang: payload.source_lang,
      targetLang: payload.target_lang,
      sourceOnly: payload.source_only,
      cached: payload.cached,
      cues,
    };
  }
}
