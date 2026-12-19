# 5-browser-webgpu-provider

## Intent and acceptance

Browser fallback subtitle provider (WebGPU/ONNX) behind SubtitleProvider, with in-browser model download and cache, an IndexedDB window cache and automatic local-to-browser selection

Acceptance: With the local service unreachable and the engine preference on auto, GET_HEALTH reports the browser engine and FETCH_WINDOW returns cues produced by BrowserWebGPUProvider; a repeated window is served from IndexedDB with cached=true; with the local service healthy every window still goes to it; the scheduler and the overlay are not modified. Vitest suites with test doubles show it; a run on a real WebGPU browser stays a documented manual check

## Request and answers

<!-- ospec:log:start -->
Request (2026-12-19T10:43:40.497Z):

> Work roadmap item 5 of docs/roadmap.md: Proveedor de respaldo en navegador (Arquitectura B — WebGPU/ONNX). Name its change 5-<slug>, so the roadmap counts it done.

Answer 1 — open-facts, delegated, run auto-20261219-103827, 2026-12-19T10:44:22.691Z:

> Which values does the engine preference accept and which is its default value (auto, local and browser), or is there no preference at all? → providerMode preference with auto (default), local and browser in the advanced settings of the popup: the roadmap asks for automatic fallback, and a user with the companion can still forbid the model download with local
> Which quota and eviction does the IndexedDB window cache of the browser provider apply (TTL in days, maximum entries), and what happens to a corrupted entry? → Mirror the local service cache: 7-day TTL, 5000 entries with the least recently used evicted first, a corrupted or stale entry counts as a miss and is deleted: one policy to reason about in both engines
> Which visible text does the popup use for the engine selector and for the active engine in the status card? → English like the rest of the popup: selector "Subtitle engine" with "Auto (local service, browser fallback)", "Local service only" and "Browser only (WebGPU)", and a status row "Engine: Local service" or "Engine: Browser (WebGPU)": matches the existing copy
> Which failures of the local service make a window fall back to the browser provider, and what happens on a machine without WebGPU? → Only when the local service is unreachable (connection refused or health timeout); typed errors of a reachable service such as VOD not found, unauthorized or incompatible version surface as today; without a WebGPU adapter the browser provider reports unavailable and the popup keeps the disconnected state: a fallback never hides a real error of A

Answer 2 — adr-amend-or-contradict, user-dialog, 2026-12-19T10:49:04.285Z:

> Este cambio enmienda o contradice un ADR. ¿Apruebas la enmienda? → Apruebo: se enmienda el ADR

Answer 3 — user-decision, user-dialog, 2026-12-19T10:49:27.720Z:

> Deferred roadmap decision due on opening phase 5: which audio capture strategy and which quantized models does the browser fallback use? → Offscreen document fetching the public Audio_Only HLS segments, with onnx-community/whisper-base (fp32 encoder, q4 decoder, about 205 MB) and the quantized Xenova/opus-mt weights of the selected pair (about 110 MB): keeps look-ahead, sends no cookies and fits laptop GPUs; costs host permissions for the Twitch GQL, usher and VOD CDN hosts

Answer 4 — user-decision, user-dialog, 2026-12-19T11:04:06.996Z:

> The automatic run blocked the installation of two dependencies in extension/: do you approve installing @huggingface/transformers@^4.3.2 and the dev dependency fake-indexeddb@^6.2.9? → Approve both: @huggingface/transformers (Apache-2.0, brings onnxruntime-web, MIT) runs the Whisper and OPUS-MT models the approved ADR 0007 names, and fake-indexeddb (Apache-2.0, tests only) lets the cache tests run against real IndexedDB transaction semantics
<!-- ospec:log:end -->

## Plan

<!-- ospec:plan:start -->
- Files: `README.md`, `docs/architecture/decisions/0007-browser-webgpu-fallback-provider.md`, `docs/architecture/technical-baseline.md`, `docs/mvp-verification.md`, `docs/product/functional-scope.md`, `docs/product/glossary.md`, `docs/roadmap.md`, `extension/package.json`, `extension/pnpm-lock.yaml`, `extension/public/manifest.json`, `extension/src/background/browser-provider.ts`, `extension/src/background/index.ts`, `extension/src/background/local-provider.ts`, `extension/src/background/offscreen-engine.ts`, `extension/src/core/preferences.ts`, `extension/src/core/provider-selector.ts`, `extension/src/core/types.ts`, `extension/src/core/window-cache.ts`, `extension/src/offscreen/engine.ts`, `extension/src/offscreen/index.html`, `extension/src/offscreen/index.ts`, `extension/src/offscreen/messages.ts`, `extension/src/offscreen/model-catalog.ts`, `extension/src/offscreen/models.ts`, `extension/src/offscreen/speech-chunks.ts`, `extension/src/offscreen/ts-demux.ts`, `extension/src/offscreen/twitch-audio.ts`, `extension/src/popup/index.html`, `extension/src/popup/index.ts`, `extension/tests/browser-engine.test.ts`, `extension/tests/browser-provider.test.ts`, `extension/tests/core.test.ts`, `extension/tests/models.test.ts`, `extension/tests/overlay.test.ts`, `extension/tests/provider-selector.test.ts`, `extension/tests/speech-chunks.test.ts`, `extension/tests/ts-demux.test.ts`, `extension/tests/twitch-audio.test.ts`, `extension/tests/window-cache.test.ts`, `extension/vite.config.ts`
- Work units: 5
<!-- ospec:plan:end -->

## Decisions

<!-- ospec:decisions:start -->
- Inference runs in an MV3 offscreen document, not in the service worker: Chrome suspends an idle worker after 30 seconds and the loaded models must outlive one message; the background reaches it by runtime messaging
- The automatic selection is itself a SubtitleProvider that wraps the local and the browser adapters, so the background, the scheduler and the overlay keep depending only on the port
- Model weights are downloaded from huggingface.co on first use and kept in the Cache API store of transformers.js; the ONNX Runtime wasm binaries ship inside the extension because MV3 forbids remotely hosted code
- With sourceOnly the browser provider detects the language of each speech chunk with Whisper and drops the chunks of another language before translating: ADR 0003 forbids forcing one fixed language while the filter is on
- Whisper runs on WebGPU and the OPUS-MT weights on the wasm backend: 8-bit graphs gain nothing on WebGPU and the texts of one window are short
- Speech is cut by frame energy, not by a neural VAD: it adds no third model to download, at the price of a coarser language filter than the local service
- Host permissions and the media allow-list name only the hosts probed on a real VOD (gql.twitch.tv, usher.ttvnw.net and the cloudfront.net CDN); every Twitch request omits credentials
- A failure of the IndexedDB cache never fails a window: the provider treats a read error as a miss and ignores a write error
- Each model is loaded at a pinned commit of its Hugging Face repository, listed in model-catalog.ts, and a pair without an entry is refused: a later push to the main branch of a repository cannot change the weights a fresh install downloads
<!-- ospec:decisions:end -->

## Evidence

<!-- ospec:evidence:start -->
- ev-1: migration-test for migration-compat-and-test (2026-12-19T10:46:46.543Z)
- ev-2: check-run for checks-pass (2026-12-19T11:10:59.850Z)
- ev-3: adr-impact-declaration for adr-impact-declaration (2026-12-19T11:10:59.850Z)
- ev-4: migration-test for migration-compat-and-test (2026-12-19T11:11:13.387Z)
- ev-5: frozen-review for trust-review (2026-12-19T11:17:27.489Z, relayed)
- ev-6: check-run for checks-pass (2026-12-19T11:19:27.870Z)
- ev-7: migration-test for migration-compat-and-test (2026-12-19T11:19:36.575Z)
- ev-8: frozen-review for trust-review (2026-12-19T11:22:08.932Z, relayed)
- ev-9: check-run for checks-pass (2026-12-19T11:22:17.167Z)
- ev-10: living-doc-current for living-doc (2026-12-19T11:22:21.154Z)
<!-- ospec:evidence:end -->
