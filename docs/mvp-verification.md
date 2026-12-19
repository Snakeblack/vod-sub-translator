# MVP Manual Verification Guide

Use this guide to verify `vod-sub-translator` end-to-end on a real multilingual public Twitch VOD in Brave or Chrome (for example, a Spanish-speaking streamer reacting to an English event).

## Prerequisites

- Local companion service running via CLI (`uv run --project service vod-sub-service`) or `systemd --user` ([README.md](../README.md))
- Unpacked extension loaded from `extension/dist` in Brave or Chrome (with Brave Shields at default settings on Brave)
- A public Twitch VOD URL (`/videos/<vod_id>`) containing segments in at least two languages (e.g. English media + Spanish commentary)
- Terminal open to inspect service logs (`stdout` or `journalctl --user -u vod-sub-service.service -f`)

## 1. Service health, capabilities, and device check

1. Open the extension popup and click **Check service**.
2. Confirm **Connection** displays **Connected**, **Contract API** displays `v1 (local)`, **Compute device** shows `CUDA GPU` (or `CPU` if running without CUDA), and **Capabilities** lists `OK: Audio_Only`, `OK: Lang filter`, and `OK: Disk cache`.
3. Confirm no error panel is shown.

## 2. Selective multilingual translation and overlay sync

1. Open the multilingual public Twitch VOD and verify **Enable translated subtitles on Twitch VODs** is checked, **Source language** is `English (en)`, **Target language** is `Spanish (es)`, and **Source language only** is checked.
2. Start playback during an English segment (note: the first window downloads Whisper and OPUS-MT weights if not cached yet under `~/.cache/vod-sub-translator/models`).
3. Confirm Spanish subtitles appear inside the Twitch player aligned to speech, with pointer events passing through to player controls.
4. Continue playback into a purely Spanish commentary segment.
5. Confirm the overlay stays empty during non-source-language commentary (minor drops during directly overlapping voices are expected in the MVP).
6. Enter Twitch fullscreen mode and exit back to normal/theatre mode.
7. Confirm the overlay remains visible and centered inside the player container in both modes.

## 3. Look-ahead fluency, seek cancellation, and cache reuse

1. Open **Playback & connection** in the popup and confirm **Window size** is `30 s (default)` and **Look-ahead buffer** is `2 windows (default)`.
2. Let playback run across a 30-second window boundary (for example from `00:00:25` to `00:00:35`) and watch the service logs.
3. Confirm the next window (`30s–60s`) was pre-fetched before playback crossed `00:00:30` and subtitles continue smoothly without duplicating sentences at the boundary.
4. Scrub rapidly across the timeline and release far ahead (for example, jump from `00:01:00` to `01:30:00`).
5. Confirm stale cues clear immediately, the new target window (`5400s–5430s`) is prioritized first in the logs, and no torrent of intermediate scrub windows is processed.
6. Seek back to a window you already played (`00:00:10`).
7. Confirm subtitles appear immediately, and if the window is evicted from tab memory (or after reloading the tab), the service log records `"cache_hit":true` with `"extract_audio_ms":0.0`.
8. Check your temp directory (`ls /tmp/vst-audio-* 2>/dev/null`) and confirm zero leftover ephemeral audio directories exist.

## 4. Graceful degradation and error diagnostics

1. Stop the local service (`Ctrl+C` or `systemctl --user stop vod-sub-service.service`) while the Twitch VOD is playing.
2. Seek to an uncached position in the VOD.
3. Confirm Twitch playback continues smoothly with an empty overlay and no modal/page errors.
4. Open the popup and click **Check service**.
5. Confirm **Connection** shows **Disconnected**, the error panel displays `service_unreachable` with a recovery hint, and clicking **Clear** dismisses the error panel.
6. Restart the service, open the popup, and click **Check service**.
7. Confirm **Connection** returns to **Connected** and the stale connection error clears automatically.
8. Optional checks: select an unconfigured custom language pair (e.g. `ja -> es` without `VST_TRANSLATION_MODELS`) to confirm the popup shows the custom-pair hint and surfaces `unsupported_language_pair` cleanly; enter a non-loopback URL (e.g. `https://example.com`) under **Playback & connection** and click **Save connection** to confirm inline validation rejects it without overwriting valid settings.

## Expected log fields

Each processed window emits a single-line JSON record on stdout / `journald` with timing per stage (`cache_lookup_ms`, `resolve_url_ms`, `extract_audio_ms`, `transcribe_ms`, `filter_ms`, `translate_ms`, `deduplicate_ms`, `cache_write_ms`, `total_ms`), `cache_hit`, `device`, `segments_total`, `segments_retained`, `segments_filtered`, and `cues_deduplicated`, without raw transcript text or signed CDN URLs.

## Browser engine fallback (needs WebGPU)

Automated tests cover the engine with test doubles only; run these steps on a real browser after changing anything under `extension/src/offscreen/`. A headless Brave or Chromium on Linux exposes a WebGPU adapter only with `--enable-unsafe-webgpu --ignore-gpu-blocklist --use-angle=vulkan --enable-features=Vulkan --disable-vulkan-surface`.

1. Stop the local companion service, open the popup and set **Subtitle engine** to `Auto (local service, browser fallback)`.
2. Click **Check service** and confirm **Connection** shows **Connected**, **Engine** shows `Browser (WebGPU)` and **Compute device** shows `WebGPU`.
3. Open a public multilingual Twitch VOD and play it. The first window downloads the models: expect a `timeout` error in the popup on a slow connection, then subtitles once the download ends.
4. Confirm translated cues appear in sync, and that speech outside the source language shows no cue while **Source language only** is checked.
5. Seek back to a minute already subtitled and confirm its cues appear at once, also after restarting the browser.
6. Start the local service, click **Check service** and confirm **Engine** returns to `Local service`.
7. Set **Subtitle engine** to `Local service only`, stop the service and confirm **Connection** shows **Disconnected** and no subtitles appear.
8. In a browser profile with WebGPU disabled, confirm `Auto` keeps **Disconnected** and the error panel names the missing WebGPU adapter.
