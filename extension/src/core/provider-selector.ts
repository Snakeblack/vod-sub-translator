import { ProviderError, type SubtitleProvider } from './provider';
import type {
  ProviderHealth,
  ProviderMode,
  SubtitleEngine,
  WindowRequest,
  WindowResponse,
} from './types';

/** Code the browser engine reports when it cannot run at all (no WebGPU adapter). */
export const BROWSER_ENGINE_UNAVAILABLE = 'browser_engine_unavailable';

/** Health codes that mean the local service did not answer, as opposed to answering with an error. */
const LOCAL_UNREACHABLE_HEALTH_CODES: ReadonlySet<string> = new Set([
  'service_unreachable',
  'timeout',
]);

export interface EngineSelectorOptions {
  mode: ProviderMode;
  local: SubtitleProvider;
  browser: SubtitleProvider;
}

/**
 * Chooses between the local service and the browser engine behind the provider port.
 * In `auto` the local service always goes first and the browser engine takes over only
 * when the local service is unreachable, so a real error of a reachable service is never hidden.
 */
export class EngineSelectingProvider implements SubtitleProvider {
  readonly id = 'engine-selector';
  private readonly mode: ProviderMode;
  private readonly local: SubtitleProvider;
  private readonly browser: SubtitleProvider;

  constructor(options: EngineSelectorOptions) {
    this.mode = options.mode;
    this.local = options.local;
    this.browser = options.browser;
  }

  async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    if (this.mode === 'browser') {
      return withEngine(await this.browser.checkHealth(signal), 'browser');
    }
    const localHealth = await this.local.checkHealth(signal);
    if (this.mode === 'local' || localHealth.ok || !isLocalUnreachable(localHealth)) {
      return withEngine(localHealth, 'local');
    }
    const browserHealth = await this.browser.checkHealth(signal);
    if (browserHealth.ok) {
      return withEngine(browserHealth, 'browser');
    }
    return withEngine(
      {
        ...localHealth,
        errorMessage: [
          localHealth.errorMessage ?? 'Local service unavailable',
          `Browser engine unavailable: ${browserHealth.errorMessage ?? 'unknown reason'}`,
        ].join(' '),
      },
      'local',
    );
  }

  async fetchWindow(request: WindowRequest, signal?: AbortSignal): Promise<WindowResponse> {
    if (this.mode === 'browser') {
      return this.browser.fetchWindow(request, signal);
    }
    if (this.mode === 'local') {
      return this.local.fetchWindow(request, signal);
    }
    try {
      return await this.local.fetchWindow(request, signal);
    } catch (localError) {
      if (!(localError instanceof ProviderError) || localError.code !== 'service_unreachable') {
        throw localError;
      }
      if (signal?.aborted) {
        throw new ProviderError('aborted', 'Request was cancelled');
      }
      try {
        return await this.browser.fetchWindow(request, signal);
      } catch (browserError) {
        if (
          browserError instanceof ProviderError &&
          browserError.code === BROWSER_ENGINE_UNAVAILABLE
        ) {
          throw localError;
        }
        throw browserError;
      }
    }
  }
}

function withEngine(health: ProviderHealth, engine: SubtitleEngine): ProviderHealth {
  return { ...health, engine };
}

function isLocalUnreachable(health: ProviderHealth): boolean {
  return health.errorCode !== undefined && LOCAL_UNREACHABLE_HEALTH_CODES.has(health.errorCode);
}
