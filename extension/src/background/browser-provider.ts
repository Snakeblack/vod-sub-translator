import { ProviderError, type SubtitleProvider } from '../core/provider';
import { BROWSER_ENGINE_UNAVAILABLE } from '../core/provider-selector';
import {
  API_VERSION,
  type ProviderHealth,
  type SubtitleCue,
  type WindowRequest,
  type WindowResponse,
} from '../core/types';
import type { WindowCache } from '../core/window-cache';
import type { EngineAvailability } from '../offscreen/messages';
import { validateWindowRequest } from './local-provider';

/** The in-browser inference engine, wherever it runs. */
export interface BrowserEngine {
  checkAvailability(signal?: AbortSignal): Promise<EngineAvailability>;
  processWindow(request: WindowRequest, signal?: AbortSignal): Promise<SubtitleCue[]>;
}

export interface BrowserWebGPUProviderOptions {
  engine: BrowserEngine;
  cache: WindowCache;
}

/**
 * Subtitle provider that needs no local service: windows come from its own cache or from
 * the WebGPU engine of the browser. The cache only saves work, so its failures never fail a window.
 */
export class BrowserWebGPUProvider implements SubtitleProvider {
  readonly id = 'browser-webgpu';
  private readonly engine: BrowserEngine;
  private readonly cache: WindowCache;

  constructor(options: BrowserWebGPUProviderOptions) {
    this.engine = options.engine;
    this.cache = options.cache;
  }

  async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    let availability: EngineAvailability;
    try {
      availability = await this.engine.checkAvailability(signal);
    } catch (error) {
      availability = {
        available: false,
        reason: error instanceof Error ? error.message : 'Browser engine did not answer',
      };
    }
    if (!availability.available) {
      return {
        ok: false,
        status: 'error',
        mode: 'browser',
        errorCode: BROWSER_ENGINE_UNAVAILABLE,
        errorMessage: availability.reason ?? 'Browser engine is unavailable',
      };
    }
    return {
      ok: true,
      status: 'connected',
      apiVersion: API_VERSION,
      device: 'webgpu',
      mode: 'browser',
      capabilities: { windowedAudio: true, sourceLangFilter: true, cache: true },
    };
  }

  async fetchWindow(request: WindowRequest, signal?: AbortSignal): Promise<WindowResponse> {
    validateWindowRequest(request);
    if (signal?.aborted) {
      throw new ProviderError('aborted', 'Request was cancelled');
    }
    const cached = await this.cache.get(request).catch(() => null);
    if (cached !== null) {
      return toResponse(request, cached, true);
    }
    const cues = await this.engine.processWindow(request, signal);
    await this.cache.put(request, cues).catch(() => undefined);
    return toResponse(request, cues, false);
  }
}

function toResponse(request: WindowRequest, cues: SubtitleCue[], cached: boolean): WindowResponse {
  return {
    apiVersion: API_VERSION,
    vodId: request.vodId,
    windowStartSec: request.windowStartSec,
    windowEndSec: request.windowEndSec,
    sourceLang: request.sourceLang,
    targetLang: request.targetLang,
    sourceOnly: request.sourceOnly,
    cached,
    cues,
  };
}
