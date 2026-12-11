import type {
  DiagnosticsSnapshot,
  PreferencesLoadResult,
  ProviderHealth,
  RuntimeRequestMessage,
  RuntimeResponse,
  UserPreferences,
} from '../core/types';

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
  return 'Unknown';
}

function formatStatusLabel(status: ProviderHealth['status']): string {
  if (status === 'connected') {
    return 'Connected';
  }
  if (status === 'error') {
    return 'Error';
  }
  return 'Disconnected';
}

export async function initializePopup(doc: Document = document): Promise<void> {
  const noticeEl = getElement<HTMLDivElement>(doc, 'preferences-notice');
  const checkBtn = getElement<HTMLButtonElement>(doc, 'check-service-btn');
  const statusBadge = getElement<HTMLSpanElement>(doc, 'status-badge');
  const statusText = getElement<HTMLSpanElement>(doc, 'status-text');
  const deviceText = getElement<HTMLElement>(doc, 'device-text');
  const apiVersionText = getElement<HTMLElement>(doc, 'api-version-text');
  const lastErrorRow = getElement<HTMLDivElement>(doc, 'last-error-row');
  const lastErrorText = getElement<HTMLElement>(doc, 'last-error-text');
  const enabledInput = getElement<HTMLInputElement>(doc, 'enabled-input');
  const sourceLangSelect = getElement<HTMLSelectElement>(doc, 'source-lang-select');
  const targetLangSelect = getElement<HTMLSelectElement>(doc, 'target-lang-select');
  const sourceOnlyInput = getElement<HTMLInputElement>(doc, 'source-only-input');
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

  const renderHealth = (health: ProviderHealth, fallbackError?: string | null): void => {
    statusBadge.className = `status-badge status-badge--${health.status}`;
    statusText.textContent = formatStatusLabel(health.status);
    deviceText.textContent = formatDeviceLabel(health.device);
    apiVersionText.textContent = health.apiVersion
      ? `v${health.apiVersion}${health.mode ? ` (${health.mode})` : ''}`
      : 'Unavailable';

    const errorMessage = health.ok ? fallbackError : (health.errorMessage ?? fallbackError);
    if (errorMessage) {
      lastErrorText.textContent = errorMessage;
      lastErrorRow.hidden = false;
    } else {
      lastErrorText.textContent = '';
      lastErrorRow.hidden = true;
    }
  };

  const renderPreferences = (prefs: UserPreferences): void => {
    enabledInput.checked = prefs.enabled;
    sourceLangSelect.value = prefs.sourceLang;
    targetLangSelect.value = prefs.targetLang;
    sourceOnlyInput.checked = prefs.sourceOnly;
  };

  const refreshHealth = async (): Promise<void> => {
    statusText.textContent = 'Checking...';
    checkBtn.disabled = true;
    try {
      const health = await sendRuntimeMessage<ProviderHealth>({ type: 'GET_HEALTH' });
      const diagnostics = await sendRuntimeMessage<DiagnosticsSnapshot>({
        type: 'GET_DIAGNOSTICS',
      });
      renderHealth(health, diagnostics.lastError?.message ?? null);
      renderNotice(diagnostics.preferencesNotice);
    } catch (error) {
      renderHealth({
        ok: false,
        status: 'disconnected',
        errorMessage: error instanceof Error ? error.message : 'Unable to reach extension worker',
      });
    } finally {
      checkBtn.disabled = false;
    }
  };

  const persistCurrentForm = async (): Promise<void> => {
    saveFeedback.textContent = 'Saving...';
    try {
      const updated = await sendRuntimeMessage<UserPreferences>({
        type: 'SAVE_PREFERENCES',
        payload: {
          enabled: enabledInput.checked,
          sourceLang: sourceLangSelect.value,
          targetLang: targetLangSelect.value,
          sourceOnly: sourceOnlyInput.checked,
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

  checkBtn.addEventListener('click', () => {
    void refreshHealth();
  });

  for (const control of [enabledInput, sourceLangSelect, targetLangSelect, sourceOnlyInput]) {
    control.addEventListener('change', () => {
      void persistCurrentForm();
    });
  }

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
