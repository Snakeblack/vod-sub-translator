import { ProviderError } from '../core/provider';
import { BROWSER_ENGINE_UNAVAILABLE } from '../core/provider-selector';
import type { SubtitleCue, WindowRequest } from '../core/types';
import {
  ENGINE_MESSAGE_TARGET,
  type EngineAvailability,
  type EngineRequestMessage,
} from '../offscreen/messages';
import type { BrowserEngine } from './browser-provider';

/** The first window also downloads the models, so it gets far longer than a local-service window. */
export const ENGINE_WINDOW_TIMEOUT_MS = 240_000;

/** What the client needs from the extension runtime to host and reach the offscreen document. */
export interface OffscreenHost {
  hasDocument(): Promise<boolean>;
  createDocument(): Promise<void>;
  sendMessage(message: EngineRequestMessage): Promise<unknown>;
}

export interface OffscreenEngineClientOptions {
  windowTimeoutMs?: number;
}

function unwrap(response: unknown): unknown {
  if (typeof response === 'object' && response !== null) {
    const envelope = response as { ok?: unknown; data?: unknown; error?: unknown };
    if (envelope.ok === true) {
      return envelope.data;
    }
    if (envelope.ok === false && typeof envelope.error === 'object' && envelope.error !== null) {
      const { code, message } = envelope.error as { code?: unknown; message?: unknown };
      if (typeof code === 'string' && typeof message === 'string') {
        throw new ProviderError(code, message);
      }
    }
  }
  throw new ProviderError(BROWSER_ENGINE_UNAVAILABLE, 'Browser engine did not answer');
}

function unavailable(error: unknown): ProviderError {
  return new ProviderError(
    BROWSER_ENGINE_UNAVAILABLE,
    error instanceof Error ? error.message : 'Browser engine could not be started',
  );
}

/**
 * Reaches the inference engine in the offscreen document from the background worker.
 * The worker may be suspended at any time; the offscreen document keeps the models loaded.
 */
export class OffscreenEngineClient implements BrowserEngine {
  private readonly host: OffscreenHost;
  private readonly windowTimeoutMs: number;
  private creating: Promise<void> | null = null;
  private requestCounter = 0;

  constructor(host: OffscreenHost, options: OffscreenEngineClientOptions = {}) {
    this.host = host;
    this.windowTimeoutMs = options.windowTimeoutMs ?? ENGINE_WINDOW_TIMEOUT_MS;
  }

  async checkAvailability(): Promise<EngineAvailability> {
    await this.ensureDocument();
    const data = unwrap(
      await this.host
        .sendMessage({ target: ENGINE_MESSAGE_TARGET, type: 'ENGINE_AVAILABILITY' })
        .catch((error: unknown) => {
          throw unavailable(error);
        }),
    );
    if (typeof data !== 'object' || data === null) {
      throw new ProviderError(BROWSER_ENGINE_UNAVAILABLE, 'Browser engine did not answer');
    }
    const { available, reason } = data as { available?: unknown; reason?: unknown };
    return {
      available: available === true,
      reason: typeof reason === 'string' ? reason : undefined,
    };
  }

  async processWindow(request: WindowRequest, signal?: AbortSignal): Promise<SubtitleCue[]> {
    if (signal?.aborted) {
      throw new ProviderError('aborted', 'Request was cancelled');
    }
    await this.ensureDocument();
    this.requestCounter += 1;
    const requestId = `engine-${Date.now()}-${this.requestCounter}`;

    return new Promise<SubtitleCue[]>((resolve, reject) => {
      let settled = false;
      const settle = (complete: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        complete();
      };
      const cancelInEngine = (): void => {
        void this.host
          .sendMessage({ target: ENGINE_MESSAGE_TARGET, type: 'ENGINE_CANCEL_WINDOW', requestId })
          .catch(() => undefined);
      };
      const onAbort = (): void => {
        cancelInEngine();
        settle(() => reject(new ProviderError('aborted', 'Request was cancelled')));
      };
      const timer = setTimeout(() => {
        cancelInEngine();
        settle(() =>
          reject(
            new ProviderError(
              'timeout',
              'Browser engine timed out; the first window also downloads the models',
            ),
          ),
        );
      }, this.windowTimeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });

      this.host
        .sendMessage({
          target: ENGINE_MESSAGE_TARGET,
          type: 'ENGINE_PROCESS_WINDOW',
          requestId,
          payload: request,
        })
        .then(
          (response) =>
            settle(() => {
              try {
                const data = unwrap(response);
                if (!Array.isArray(data)) {
                  throw new ProviderError('invalid_response', 'Browser engine returned no cues');
                }
                resolve(data as SubtitleCue[]);
              } catch (error) {
                reject(error);
              }
            }),
          (error: unknown) => settle(() => reject(unavailable(error))),
        );
    });
  }

  private async ensureDocument(): Promise<void> {
    try {
      if (await this.host.hasDocument()) {
        return;
      }
      this.creating ??= this.host.createDocument().finally(() => {
        this.creating = null;
      });
      await this.creating;
    } catch (error) {
      throw unavailable(error);
    }
  }
}
