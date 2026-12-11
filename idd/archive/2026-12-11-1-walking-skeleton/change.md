# 1-walking-skeleton

## Intent and acceptance

Create Phase 1 walking skeleton: MV3 extension scaffold, local /v1 HTTP service scaffold, OpenAPI contract, SubtitleProvider port, status popup, and synced Twitch overlay

Acceptance: GET /v1/health and POST /v1/windows pass contract and security tests (Origin, custom header/optional token, numeric vod_id); MV3 extension builds cleanly with SubtitleProvider port, status popup, and synced Twitch overlay verified with a fake provider; all declared checks (test, lint, typecheck) pass.

## Request and answers

<!-- ospec:log:start -->
Request (2026-12-11T20:05:52.364Z):

> Construir la Fase 1 (Walking skeleton) en IDD interactivo para dejar checks en verde, y luego lanzar ospec auto para Fases 2–4

Answer 1 — open-facts, user-unverified, 2026-12-11T20:07:10.488Z:

> todo lo recomendado (1: 127.0.0.1:8765, 30s aligned windows, en->es source_only=true; 2: fallback to defaults + non-blocking popup notice on corruption; 3: English UI copy; 4: aria-live=polite, high-contrast pointer-events:none overlay + keyboard-accessible popup; 5: 403 invalid Origin, 401 invalid header/token, 422 invalid vod_id/window with {error:{code,message}}, empty overlay and diagnostics only in popup)
<!-- ospec:log:end -->

## Plan

<!-- ospec:plan:start -->
- Files: `.gitignore`, `contracts/local-service-v1.openapi.yaml`, `extension/eslint.config.js`, `extension/package.json`, `extension/pnpm-lock.yaml`, `extension/pnpm-workspace.yaml`, `extension/public/manifest.json`, `extension/src/background/index.ts`, `extension/src/background/local-provider.ts`, `extension/src/content/index.ts`, `extension/src/content/overlay.ts`, `extension/src/core/preferences.ts`, `extension/src/core/provider.ts`, `extension/src/core/twitch.ts`, `extension/src/core/types.ts`, `extension/src/core/windowing.ts`, `extension/src/popup/index.html`, `extension/src/popup/index.ts`, `extension/src/popup/styles.css`, `extension/tests/core.test.ts`, `extension/tests/local-provider.test.ts`, `extension/tests/overlay.test.ts`, `extension/tsconfig.json`, `extension/vite.config.ts`, `service/pyproject.toml`, `service/src/vod_sub_service/__init__.py`, `service/src/vod_sub_service/api/__init__.py`, `service/src/vod_sub_service/api/app.py`, `service/src/vod_sub_service/api/schemas.py`, `service/src/vod_sub_service/api/security.py`, `service/src/vod_sub_service/main.py`, `service/tests/test_api_v1.py`, `service/uv.lock`
- Work units: 3
<!-- ospec:plan:end -->

## Decisions

<!-- ospec:decisions:start -->
- Validate Host header strictly against 127.0.0.1[:port] alongside Origin, X-VST-Client, and optional X-VST-Token to prevent DNS rebinding on loopback.
- Restrict GET_PREFERENCES, SAVE_PREFERENCES, and GET_DIAGNOSTICS to extension pages (sender.tab absent) so Twitch tab content scripts receive only PublicPlaybackPreferences without authToken or serviceUrl.
- Build MV3 extension with dual-mode Vite config: ESM output for background service worker and popup, self-contained IIFE for content.js without external bundler plugins.
- Version chrome.storage.local preferences with schemaVersion: 1; reset corrupted or unknown schema payloads to defaults and surface a non-blocking notice in the popup.
<!-- ospec:decisions:end -->

## Evidence

<!-- ospec:evidence:start -->
- ev-1: migration-test for migration-compat-and-test (2026-12-11T20:16:24.243Z)
- ev-2: check-run for checks-pass (2026-12-11T20:16:48.937Z)
- ev-3: contract-spec-and-test for contract-spec-and-test (2026-12-11T20:16:48.937Z)
- ev-4: adr-impact-declaration for adr-impact-declaration (2026-12-11T20:16:48.937Z)
- ev-5: frozen-review for trust-review (2026-12-11T20:21:02.120Z, relayed)
- ev-6: check-run for checks-pass (2026-12-11T20:22:03.415Z)
- ev-7: contract-spec-and-test for contract-spec-and-test (2026-12-11T20:22:03.415Z)
- ev-8: migration-test for migration-compat-and-test (2026-12-11T20:22:12.904Z)
- ev-9: frozen-review for trust-review (2026-12-11T20:26:20.318Z, relayed)
- ev-10: check-run for checks-pass (2026-12-11T20:26:22.735Z)
- ev-11: contract-spec-and-test for contract-spec-and-test (2026-12-11T20:26:22.735Z)
- ev-12: living-doc-current for living-doc (2026-12-11T20:26:40.360Z)
<!-- ospec:evidence:end -->
