import type { ProviderHealth, WindowRequest, WindowResponse } from './types';

export class ProviderError extends Error {
  readonly code: string;
  readonly statusCode?: number;

  constructor(code: string, message: string, statusCode?: number) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Outbound port decoupling overlay and window planning from any subtitle engine
 * (local companion HTTP service A, future browser WebGPU B, or cloud C).
 */
export interface SubtitleProvider {
  readonly id: string;
  checkHealth(signal?: AbortSignal): Promise<ProviderHealth>;
  fetchWindow(request: WindowRequest, signal?: AbortSignal): Promise<WindowResponse>;
}
