import {
  isBuiltInTranslationPair,
  normalizeLoopbackServiceUrl,
} from '../core/preferences';
import type {
  DiagnosticsSnapshot,
  HealthCapabilities,
  PreferencesLoadResult,
  ProviderHealth,
  RuntimeRequestMessage,
  RuntimeResponse,
  UserPreferences,
} from '../core/types';

const ERROR_RECOVERY_HINTS: Readonly<Record<string, string>> = {
  service_unreachable:
    'Start the local companion service on 127.0.0.1 (CLI or systemctl --user start vod-sub-service) and click Check service.',
  service_degraded:
    'Verify yt-dlp, ffmpeg, and the local ML runtime/CUDA setup, then check local service logs.',
  unauthorized_token:
    'Local service requires VST_AUTH_TOKEN. Enter the matching token under Playback & connection.',
  unauthorized_client:
    'Extension and local service protocol headers do not match. Reload the extension and restart the local service.',
  forbidden_origin:
    'Add this extension ID to VST_ALLOWED_ORIGINS on the local service and restart it.',
  forbidden_host:
    'Ensure the local service URL targets http://127.0.0.1[:port] only.',
  incompatible_api_version:
    'Local service API version is incompatible with extension v1. Update both to matching versions.',
  browser_engine_unavailable:
    'This browser exposes no WebGPU adapter. Enable WebGPU or use the local companion service.',
  unsupported_language_pair:
    'Choose a built-in pair (e.g. en -> es) or configure VST_TRANSLATION_MODELS on the local service.',
  vod_unavailable:
    'This Twitch VOD is private, subscriber-only, or restricted. Only public VODs are supported in the MVP.',
  vod_not_found:
    'This Twitch VOD was not found or has been deleted.',
  extractor_unavailable:
    'Install yt-dlp and ffmpeg on the host running the local companion service.',
  pipeline_unavailable:
    'Check faster-whisper/OPUS-MT runtime availability or set VST_DEVICE=auto to allow CPU fallback.',
  audio_extraction_timeout:
    'Audio window extraction timed out. Retry or reduce window size under Playback & connection.',
  timeout:
    'Local service request timed out (cold model loading can take extra time on the first window).',
};

export function getErrorRecoveryHint(code: string | null | undefined): string | null {
  if (!code) {
    return null;
  }
  return ERROR_RECOVERY_HINTS[code] ?? null;
}

function sendRuntimeMessage<T>(message: RuntimeRequestMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response: RuntimeResponse<T> | undefined) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError) {
        reject(new Error(runtimeError.message ?? 'Extension background unavailable'));
        return;
      }
      if (!response) {
        reject(new Error('No response from extension background'));
        return;
      }
      if (!response.ok) {
        reject(new Error(response.error.message));
        return;
      }
      resolve(response.data);
    });
  });
}

function getElement<T extends HTMLElement>(doc: Document, id: string): T {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`Missing required popup element #${id}`);
  }
  return el as T;
}

function formatDeviceLabel(device: ProviderHealth['device']): string {
  if (device === 'cuda') {
    return 'CUDA GPU';
  }
  if (device === 'cpu') {
    return 'CPU';
  }
  if (device === 'webgpu') {
    return 'WebGPU';
  }
  return 'Unknown';
}

function formatEngineLabel(engine: ProviderHealth['engine']): string {
  if (engine === 'local') {
    return 'Local service';
  }
  if (engine === 'browser') {
    return 'Browser (WebGPU)';
  }
  return 'Unknown';
}

function formatStatusLabel(status: ProviderHealth['status']): string {
  if (status === 'connected') {
    return 'Connected';
  }
  if (status === 'degraded') {
    return 'Degraded';
  }
  if (status === 'error') {
    return 'Error';
  }
  return 'Disconnected';
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss} UTC`;
}

function ensureSelectOption(select: HTMLSelectElement, value: string, label?: string): void {
  const exists = Array.from(select.options).some((option) => option.value === value);
  if (!exists) {
    const option = select.ownerDocument.createElement('option');
    option.value = value;
    option.textContent = label ?? value;
    select.appendChild(option);
  }
  select.value = value;
}

export async function initializePopup(doc: Document = document): Promise<void> {
  const noticeEl = getElement<HTMLDivElement>(doc, 'preferences-notice');
  const checkBtn = getElement<HTMLButtonElement>(doc, 'check-service-btn');
  const clearErrorBtn = getElement<HTMLButtonElement>(doc, 'clear-error-btn');
  const statusBadge = getElement<HTMLSpanElement>(doc, 'status-badge');
  const statusText = getElement<HTMLSpanElement>(doc, 'status-text');
  const engineText = getElement<HTMLElement>(doc, 'engine-text');
  const deviceText = getElement<HTMLElement>(doc, 'device-text');
  const apiVersionText = getElement<HTMLElement>(doc, 'api-version-text');
  const capabilitiesRow = getElement<HTMLDivElement>(doc, 'capabilities-row');
  const capabilitiesList = getElement<HTMLElement>(doc, 'capabilities-list');
  const lastErrorRow = getElement<HTMLDivElement>(doc, 'last-error-row');
  const lastErrorCode = getElement<HTMLElement>(doc, 'last-error-code');
  const lastErrorTime = getElement<HTMLElement>(doc, 'last-error-time');
  const lastErrorText = getElement<HTMLElement>(doc, 'last-error-text');
  const lastErrorHint = getElement<HTMLParagraphElement>(doc, 'last-error-hint');
  const form = getElement<HTMLFormElement>(doc, 'preferences-form');
  const enabledInput = getElement<HTMLInputElement>(doc, 'enabled-input');
  const sourceLangSelect = getElement<HTMLSelectElement>(doc, 'source-lang-select');
  const targetLangSelect = getElement<HTMLSelectElement>(doc, 'target-lang-select');
  const swapLangsBtn = getElement<HTMLButtonElement>(doc, 'swap-langs-btn');
  const languagePairHint = getElement<HTMLParagraphElement>(doc, 'language-pair-hint');
  const sourceOnlyInput = getElement<HTMLInputElement>(doc, 'source-only-input');
  const windowDurationSelect = getElement<HTMLSelectElement>(doc, 'window-duration-select');
  const lookAheadSelect = getElement<HTMLSelectElement>(doc, 'look-ahead-select');
  const providerModeSelect = getElement<HTMLSelectElement>(doc, 'provider-mode-select');
  const serviceUrlInput = getElement<HTMLInputElement>(doc, 'service-url-input');
  const serviceUrlError = getElement<HTMLParagraphElement>(doc, 'service-url-error');
  const authTokenInput = getElement<HTMLInputElement>(doc, 'auth-token-input');
  const saveConnectionBtn = getElement<HTMLButtonElement>(doc, 'save-connection-btn');
  const saveFeedback = getElement<HTMLParagraphElement>(doc, 'save-feedback');

  const renderNotice = (notice: string | null | undefined): void => {
    if (notice) {
      noticeEl.textContent = notice;
      noticeEl.hidden = false;
    } else {
      noticeEl.textContent = '';
      noticeEl.hidden = true;
    }
  };

  const renderLanguagePairHint = (): void => {
    const sourceLang = sourceLangSelect.value;
    const targetLang = targetLangSelect.value;
    if (isBuiltInTranslationPair(sourceLang, targetLang)) {
      languagePairHint.textContent = '';
      languagePairHint.hidden = true;
      return;
    }
    languagePairHint.textContent =
      `Custom pair (${sourceLang} -> ${targetLang}): requires VST_TRANSLATION_MODELS configured in the local service.`;
    languagePairHint.hidden = false;
  };

  const setServiceUrlValidationError = (message: string | null): void => {
    if (message) {
      serviceUrlInput.setAttribute('aria-invalid', 'true');
      serviceUrlError.textContent = message;
      serviceUrlError.hidden = false;
    } else {
      serviceUrlInput.removeAttribute('aria-invalid');
      serviceUrlError.textContent = '';
      serviceUrlError.hidden = true;
    }
  };

  const renderCapabilities = (capabilities: HealthCapabilities | undefined): void => {
    capabilitiesList.textContent = '';
    if (!capabilities) {
      capabilitiesRow.hidden = true;
      return;
    }

    const items: Array<{ label: string; ready: boolean }> = [
      { label: 'Audio_Only', ready: capabilities.windowedAudio },
      { label: 'Lang filter', ready: capabilities.sourceLangFilter },
      { label: 'Disk cache', ready: capabilities.cache },
    ];

    for (const item of items) {
      const pill = doc.createElement('span');
      pill.className = `capability-pill ${item.ready ? 'capability-pill--ready' : 'capability-pill--missing'}`;
      pill.textContent = `${item.ready ? 'OK' : 'Off'}: ${item.label}`;
      capabilitiesList.appendChild(pill);
    }
    capabilitiesRow.hidden = false;
  };

  const renderErrorPanel = (
    error: { code?: string; message: string; at?: string } | null,
  ): void => {
    if (!error) {
      lastErrorCode.textContent = '';
      lastErrorCode.hidden = true;
      lastErrorTime.textContent = '';
      lastErrorTime.hidden = true;
      lastErrorText.textContent = '';
      lastErrorHint.textContent = '';
      lastErrorHint.hidden = true;
      lastErrorRow.hidden = true;
      return;
    }

    if (error.code) {
      lastErrorCode.textContent = error.code;
      lastErrorCode.hidden = false;
    } else {
      lastErrorCode.textContent = '';
      lastErrorCode.hidden = true;
    }

    const formattedTime = formatTimestamp(error.at);
    if (formattedTime) {
      lastErrorTime.textContent = formattedTime;
      lastErrorTime.hidden = false;
    } else {
      lastErrorTime.textContent = '';
      lastErrorTime.hidden = true;
    }

    lastErrorText.textContent = error.message;
    const hint = getErrorRecoveryHint(error.code);
    if (hint) {
      lastErrorHint.textContent = hint;
      lastErrorHint.hidden = false;
    } else {
      lastErrorHint.textContent = '';
      lastErrorHint.hidden = true;
    }
    lastErrorRow.hidden = false;
  };

  const renderHealth = (
    health: ProviderHealth,
    lastError?: DiagnosticsSnapshot['lastError'],
  ): void => {
    statusBadge.className = `status-badge status-badge--${health.status}`;
    statusText.textContent = formatStatusLabel(health.status);
    engineText.textContent = formatEngineLabel(health.engine);
    deviceText.textContent = formatDeviceLabel(health.device);
    apiVersionText.textContent = health.apiVersion
      ? `v${health.apiVersion}${health.mode ? ` (${health.mode})` : ''}`
      : 'Unavailable';
    renderCapabilities(health.capabilities);

    if (!health.ok && health.errorMessage) {
      renderErrorPanel({
        code: health.errorCode ?? lastError?.code,
        message: health.errorMessage,
        at: lastError?.at,
      });
    } else if (lastError) {
      renderErrorPanel(lastError);
    } else {
      renderErrorPanel(null);
    }
  };

  const renderPreferences = (prefs: UserPreferences): void => {
    enabledInput.checked = prefs.enabled;
    ensureSelectOption(sourceLangSelect, prefs.sourceLang);
    ensureSelectOption(targetLangSelect, prefs.targetLang);
    sourceOnlyInput.checked = prefs.sourceOnly;
    providerModeSelect.value = prefs.providerMode;
    ensureSelectOption(
      windowDurationSelect,
      String(prefs.windowDurationSec),
      `${prefs.windowDurationSec} s`,
    );
    ensureSelectOption(
      lookAheadSelect,
      String(prefs.lookAheadWindows),
      prefs.lookAheadWindows === 0 ? 'Off (0)' : `${prefs.lookAheadWindows} windows`,
    );
    serviceUrlInput.value = prefs.serviceUrl;
    authTokenInput.value = prefs.authToken;
    setServiceUrlValidationError(null);
    renderLanguagePairHint();
  };

  const refreshHealth = async (): Promise<void> => {
    statusText.textContent = 'Checking...';
    checkBtn.disabled = true;
    try {
      const health = await sendRuntimeMessage<ProviderHealth>({ type: 'GET_HEALTH' });
      const diagnostics = await sendRuntimeMessage<DiagnosticsSnapshot>({
        type: 'GET_DIAGNOSTICS',
      });
      renderHealth(health, diagnostics.lastError);
      renderNotice(diagnostics.preferencesNotice);
    } catch (error) {
      renderHealth({
        ok: false,
        status: 'disconnected',
        errorCode: 'service_unreachable',
        errorMessage: error instanceof Error ? error.message : 'Unable to reach extension worker',
      });
    } finally {
      checkBtn.disabled = false;
    }
  };

  const persistPlaybackForm = async (): Promise<void> => {
    saveFeedback.textContent = 'Saving...';
    renderLanguagePairHint();
    try {
      const updated = await sendRuntimeMessage<UserPreferences>({
        type: 'SAVE_PREFERENCES',
        payload: {
          enabled: enabledInput.checked,
          sourceLang: sourceLangSelect.value,
          targetLang: targetLangSelect.value,
          sourceOnly: sourceOnlyInput.checked,
          windowDurationSec: Number(windowDurationSelect.value),
          lookAheadWindows: Number(lookAheadSelect.value),
          providerMode: providerModeSelect.value as UserPreferences['providerMode'],
        },
      });
      renderPreferences(updated);
      renderNotice(null);
      saveFeedback.textContent = 'Preferences saved.';
    } catch (error) {
      saveFeedback.textContent =
        error instanceof Error ? error.message : 'Failed to save preferences.';
    }
  };

  const persistConnectionForm = async (): Promise<void> => {
    const normalizedUrl = normalizeLoopbackServiceUrl(serviceUrlInput.value);
    if (normalizedUrl === null) {
      setServiceUrlValidationError('URL must target http://127.0.0.1[:port] with no path.');
      saveFeedback.textContent = 'Fix the local service URL before saving.';
      serviceUrlInput.focus();
      return;
    }

    const trimmedToken = authTokenInput.value.trim();
    if (trimmedToken.length > 256) {
      saveFeedback.textContent = 'Auth token must be 256 characters or fewer.';
      authTokenInput.focus();
      return;
    }

    setServiceUrlValidationError(null);
    saveConnectionBtn.disabled = true;
    saveFeedback.textContent = 'Saving connection...';
    try {
      const updated = await sendRuntimeMessage<UserPreferences>({
        type: 'SAVE_PREFERENCES',
        payload: {
          serviceUrl: normalizedUrl,
          authToken: trimmedToken,
        },
      });
      renderPreferences(updated);
      renderNotice(null);
      saveFeedback.textContent = 'Connection settings saved.';
      await refreshHealth();
    } catch (error) {
      saveFeedback.textContent =
        error instanceof Error ? error.message : 'Failed to save connection settings.';
    } finally {
      saveConnectionBtn.disabled = false;
    }
  };

  checkBtn.addEventListener('click', () => {
    void refreshHealth();
  });

  clearErrorBtn.addEventListener('click', () => {
    clearErrorBtn.disabled = true;
    void sendRuntimeMessage<DiagnosticsSnapshot>({ type: 'CLEAR_LAST_ERROR' })
      .then((diagnostics) => {
        renderErrorPanel(diagnostics.lastError);
      })
      .catch(() => {
        renderErrorPanel(null);
      })
      .finally(() => {
        clearErrorBtn.disabled = false;
      });
  });

  swapLangsBtn.addEventListener('click', () => {
    const previousSource = sourceLangSelect.value;
    const previousTarget = targetLangSelect.value;
    ensureSelectOption(sourceLangSelect, previousTarget);
    ensureSelectOption(targetLangSelect, previousSource);
    void persistPlaybackForm();
  });

  for (const control of [
    enabledInput,
    sourceLangSelect,
    targetLangSelect,
    sourceOnlyInput,
    windowDurationSelect,
    lookAheadSelect,
  ]) {
    control.addEventListener('change', () => {
      void persistPlaybackForm();
    });
  }

  providerModeSelect.addEventListener('change', () => {
    void persistPlaybackForm().then(refreshHealth);
  });

  serviceUrlInput.addEventListener('input', () => {
    if (serviceUrlInput.getAttribute('aria-invalid') === 'true') {
      if (normalizeLoopbackServiceUrl(serviceUrlInput.value) !== null) {
        setServiceUrlValidationError(null);
      }
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void persistConnectionForm();
  });

  try {
    const loaded = await sendRuntimeMessage<PreferencesLoadResult>({ type: 'GET_PREFERENCES' });
    renderPreferences(loaded.preferences);
    renderNotice(loaded.notice ?? null);
  } catch (error) {
    saveFeedback.textContent =
      error instanceof Error ? error.message : 'Unable to load preferences.';
  }

  await refreshHealth();
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime) {
  document.addEventListener('DOMContentLoaded', () => {
    void initializePopup(document);
  });
}
