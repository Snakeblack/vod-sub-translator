# 4-look-ahead-scheduler-mvp

## Intent and acceptance

Implement look-ahead window scheduler with end-to-end seek cancellation, complete popup controls and error diagnostics, optional systemd --user unit, and MVP verification runbook

Acceptance: LookAheadWindowScheduler in extension/src/core/ schedules the active window and configurable look-ahead horizon strictly behind SubtitleProvider with bounded concurrency, seek debouncing/cancellation propagated end-to-end through the background service worker to local HTTP fetch, bounded LRU memory caching, and clean error backoff; popup exposes full MVP controls (enable, source/target languages with swap, source-only toggle, window duration, look-ahead buffer, loopback service URL, optional auth token) plus structured service capabilities and actionable error diagnostics with clear/retry actions; hardened optional systemd --user unit and env example operate strictly on 127.0.0.1; README.md and docs/mvp-verification.md document setup and real multilingual Twitch VOD verification; all checks (test, lint, typecheck) and extension build pass.

## Request and answers

<!-- ospec:log:start -->
Request (2026-12-11T21:04:39.290Z):

> Work roadmap item 4 of docs/roadmap.md: Planificador look-ahead, manejo de saltos y cierre de MVP. Name its change 4-<slug>, so the roadmap counts it done.

Answer 1 — open-facts, delegated, run auto-20261211-202809, 2026-12-11T21:05:51.958Z:

> What defaults and limits should apply to lookAheadWindows, scheduler concurrency, seek scrub debounce, separate health vs window HTTP timeouts, popup window-duration options, and the systemd --user unit ExecStart/restart configuration? → Use lookAheadWindows default 2 (validated integer 0..4), scheduler maxConcurrent=1 so active windows never compete with look-ahead on the local GPU lock, seekDebounceMs=200 during rapid seeking (with immediate dispatch on seeked and 0ms render on cache hits), split LocalServiceProvider timeouts (healthTimeoutMs=5000, windowTimeoutMs=90000, retaining timeoutMs as override for both), popup window-duration choices 15/30/45/60s (default 30s), and a hardened systemd --user unit template (ExecStart=%h/.local/bin/vod-sub-service, Environment=VST_HOST=127.0.0.1, Environment=VST_PORT=8765, Environment=PYTHONUNBUFFERED=1, EnvironmentFile=-%h/.config/vod-sub-translator/service.env, Restart=on-failure, RestartSec=3, TimeoutStopSec=15, NoNewPrivileges=true, PrivateTmp=true, UMask=0077, WantedBy=default.target) plus service.env.example.
> How should the look-ahead scheduler deduplicate and prioritize active vs look-ahead windows, preserve an in-flight next window on natural playback transition, bound its in-memory LRU cache, clip look-ahead windows against known VOD duration, and isolate window cancellation per tab? → Plan aligned windows [active, +1..+lookAheadWindows] via getLookAheadWindows clipping any window with windowStartSec >= durationSec when durationSec is finite and > 0; deduplicate by buildWindowCacheKey and dispatch with maxConcurrent=1 strictly prioritizing the active window; keep an already in-flight window running when natural playback advances into it, immediately abort obsolete in-flight fetches and drop stale queued windows on seek or config change; bound the scheduler in-memory session cache with LRU eviction (maxCachedWindows=120); and isolate end-to-end cancellation per tab in the background service worker by tracking requestId with sender.tab.id, verifying ownership on CANCEL_WINDOW, and aborting tab requests on CANCEL_TAB_WINDOWS or config port disconnect.
> How should lookAheadWindows be stored in chrome.storage.local (schemaVersion 1) with backward compatibility for existing stored preferences, and how should loopback serviceUrl and optional authToken edits be validated and saved without leaking secrets to Twitch tabs? → Keep chrome.storage.local preferences on schemaVersion: 1 by adding lookAheadWindows (integer 0..4, default 2) with full backward compatibility for existing partial v1 records (defaulting missing lookAheadWindows to 2 without resetting preferences, while resetting invalid values with CORRUPTED_PREFERENCES_NOTICE); include lookAheadWindows in PublicPlaybackPreferences while continuing to strip serviceUrl and authToken and keeping TRUSTED_CONTEXTS storage isolation and extension-page-only GET_PREFERENCES/SAVE_PREFERENCES/GET_DIAGNOSTICS; validate serviceUrl strictly as http://127.0.0.1[:port] and authToken (<=256 chars, trimmed) on explicit connection save with inline errors and without overwriting valid stored preferences.
> Which controls, language selector options with built-in OPUS-MT pair hints, capability indicators, diagnostic labels, and documentation language should the popup UI, README.md, and docs/mvp-verification.md use? → Keep all popup UI copy, diagnostics, README.md, and docs/mvp-verification.md in English (en, matching delivery.language). Popup includes enable toggle, source/target language selects (en, es, fr, de, it, pt, ja, ko) with a Swap languages button and a non-blocking hint when the pair is outside the 12 built-in OPUS-MT defaults, source-language-only toggle, and a collapsible Playback & connection section (window size 15/30/45/60s, look-ahead buffer 0-4, loopback service URL, optional auth token, Save connection button). Status card shows Connected/Degraded/Disconnected/Error badge, compute device, API version/mode, capability indicators (Audio_Only, Lang filter, Disk cache), and structured last error (code, timestamp, recovery hint, Check service, Clear). README.md documents CLI and systemd --user setup, extension build/load, and security env vars; docs/mvp-verification.md documents the step-by-step real multilingual Twitch VOD verification checklist.
> What keyboard, ARIA live/validation, focus, contrast, and non-blocking overlay accessibility rules should the expanded popup controls, collapsible connection settings, and diagnostics follow? → Follow WCAG 2.2 AA: explicit labels/aria-labels on every control, semantic details/summary for collapsible Playback & connection settings, visible 2px focus-visible rings, keyboard-accessible swap/save/check/clear buttons, status badges combining color dot and text label, role=status + aria-live=polite for notices/save feedback/diagnostics, and aria-invalid=true + aria-describedby + role=alert for inline URL/input validation errors; keep the Twitch overlay role=region, aria-label='Translated subtitles', aria-live=polite, aria-atomic=true, high-contrast semi-opaque styling, and pointer-events: none in normal and fullscreen modes.
> How should the scheduler classify transient vs non-retryable errors and apply backoff, keep user-initiated seek aborts out of diagnostics.lastError, map degraded health status, and present actionable error recovery hints and clear/retry controls in the popup without disrupting Twitch playback? → Treat aborted as normal cancellation (never recording it in diagnostics.lastError, triggering onError, or incurring backoff). Classify per-VOD/config errors (vod_not_found, vod_unavailable, unsupported_language_pair, invalid_vod_id, invalid_language, unauthorized_client, unauthorized_token, forbidden_origin, forbidden_host, incompatible_api_version) as non-retryable for the current (vodId, config) until config/VOD changes or manual retry. Classify transient errors (service_unreachable, timeout, audio_extraction_timeout, audio_extraction_failed, extractor_unavailable, pipeline_unavailable, pipeline_execution_failed, internal_error, runtime_error, http_5xx) with bounded exponential backoff (2000ms initial, 2x multiplier, 15000ms max) resetting on seek to another window, preference change, or successful fetch. Map /v1/health status=degraded to ProviderHealth.status='degraded' (ok: false) naming missing capabilities, clear stale connection errors when GET_HEALTH returns ok=true, provide actionable recovery hints and a Clear button (CLEAR_LAST_ERROR) in the popup, and keep Twitch playback unaffected with an empty overlay on errors.
<!-- ospec:log:end -->

## Plan

<!-- ospec:plan:start -->
- Files: `README.md`, `deploy/systemd/service.env.example`, `deploy/systemd/vod-sub-service.service`, `docs/mvp-verification.md`, `extension/src/background/index.ts`, `extension/src/background/local-provider.ts`, `extension/src/content/index.ts`, `extension/src/content/overlay.ts`, `extension/src/core/preferences.ts`, `extension/src/core/scheduler.ts`, `extension/src/core/types.ts`, `extension/src/core/windowing.ts`, `extension/src/popup/index.html`, `extension/src/popup/index.ts`, `extension/src/popup/styles.css`, `extension/tests/core.test.ts`, `extension/tests/local-provider.test.ts`, `extension/tests/overlay.test.ts`, `extension/tests/scheduler.test.ts`, `service/tests/test_systemd_unit.py`
- Work units: 4
<!-- ospec:plan:end -->

## Decisions

<!-- ospec:decisions:start -->
- Place LookAheadWindowScheduler in extension/src/core/scheduler.ts depending solely on SubtitleProvider with maxConcurrent=1 so GPU work is never contended by stale prefetch windows and Phase 5 BrowserWebGPUProvider can reuse it unchanged.
- Propagate AbortSignal cancellation end-to-end from content script to background fetch via requestId + CANCEL_WINDOW and tab port disconnect cleanup while enforcing sender.id and tab ownership.
- Keep chrome.storage.local preferences on schemaVersion=1 by defaulting missing lookAheadWindows to 2 and restricting full preferences (serviceUrl, authToken) to trusted extension contexts.
- Ship a hardened loopback-only systemd --user unit template (ExecStart=%h/.local/bin/vod-sub-service, EnvironmentFile=-%h/.config/vod-sub-translator/service.env, NoNewPrivileges=true, PrivateTmp=true) without hardcoded developer paths.
<!-- ospec:decisions:end -->

- Prior decision (memory): Version chrome.storage.local preferences with schemaVersion: 1 and safe corruption reset -> extension/src/core/preferences.ts: current
- Prior decision (memory): Restrict preferences/diagnostics to trusted extension pages and TRUSTED_CONTEXTS storage -> extension/src/background/index.ts: current
- Prior decision (memory): Build MV3 extension with dual-mode Vite config (ESM background/popup + IIFE content) -> extension/vite.config.ts: current
- Prior decision (memory): Symmetric overlap extraction with half-open midpoint ownership and boundary dedup -> service/src/vod_sub_service/pipeline/deduplication.py: current

## Evidence

<!-- ospec:evidence:start -->
- ev-1: migration-test for migration-compat-and-test (2026-12-11T21:15:34.294Z)
- ev-2: check-run for checks-pass (2026-12-11T21:16:07.093Z)
- ev-3: adr-impact-declaration for adr-impact-declaration (2026-12-11T21:16:07.093Z)
- ev-4: frozen-review for trust-review (2026-12-11T21:19:03.920Z, relayed)
- ev-5: living-doc-current for living-doc (2026-12-11T21:19:18.575Z)
<!-- ospec:evidence:end -->
