# 2-audio-window-cache

## Intent and acceptance

Replace Phase 1 stub window response with bounded Audio_Only yt-dlp/ffmpeg extraction (shell=False), guaranteed ephemeral temp cleanup, persistent disk subtitle cache, and structured phase-timing logs

Acceptance: POST /v1/windows resolves and extracts only the requested Audio_Only VOD window via yt-dlp and ffmpeg with shell=False, deletes temporary audio files unconditionally on success and failure, serves repeated window requests from persistent disk cache across restarts (cached=true), emits structured JSON logs with per-phase durations, returns typed HTTP errors (403/404/502/503/504) documented in contracts/local-service-v1.openapi.yaml, and passes all project checks (test, lint, typecheck).

## Request and answers

<!-- ospec:log:start -->
Request (2026-12-11T20:32:04.791Z):

> Work roadmap item 2 of docs/roadmap.md: Extracción acotada Audio_Only por ventanas y caché local. Name its change 2-<slug>, so the roadmap counts it done.

Answer 1 — open-facts, delegated, run auto-20261211-202809, 2026-12-11T20:32:49.872Z:

> What subprocess timeouts, extracted audio output format, and /v1/health mode and capabilities should apply for Phase 2 Audio_Only window extraction? → Use default timeouts of 15s for yt-dlp stream resolution (VST_YTDLP_TIMEOUT_SEC) and 45s for ffmpeg bounded extraction (VST_FFMPEG_TIMEOUT_SEC); extract Audio_Only (format selector Audio_Only/bestaudio[vcodec=none]) to 16kHz mono 16-bit PCM WAV (pcm_s16le) with -vn -sn -dn and -protocol_whitelist https,tls,tcp,crypto; report GET /v1/health as mode='local', status='ok' (or 'degraded' if yt-dlp/ffmpeg binaries are missing), capabilities={windowed_audio: binaries_available, source_lang_filter: false, cache: true}.
> How should cache keys normalize window bounds and isolate Phase 2 probe entries from future Phase 3 STT/translation entries, and should resolved Audio_Only URLs and concurrent identical requests be deduplicated? → Normalize window bounds to integer milliseconds (start_ms, end_ms) and key cache entries by SHA-256 of canonical (v1, pipeline_id, vod_id, source_lang, target_lang, filter_mode, start_ms, end_ms) with pipeline_id='audio-probe-v1' for Phase 2 so Phase 3 STT/translation entries never collide with Phase 2 probe entries; cache resolved HTTPS Audio_Only stream URLs in memory per vod_id for 300s (VST_STREAM_URL_TTL_SEC, bounded to 64 VODs, with one transparent refresh if ffmpeg fails on a cached URL); serialize concurrent in-flight requests for the same cache key via a per-key lock so duplicate requests reuse the populated cache entry.
> What on-disk storage format, default directory, TTL, quota/eviction policy, and corrupt/unknown-schema recovery should the subtitle cache use, and where should ephemeral audio temp files live? → Persist one versioned JSON file per window (schema_version=1, atomic temp file + os.replace, 0o700 dir / 0o600 files) under $XDG_CACHE_HOME/vod-sub-translator/windows (fallback ~/.cache/vod-sub-translator/windows, overridable via VST_CACHE_DIR); enforce 7-day TTL (VST_CACHE_TTL_SEC=604800), 100 MiB size quota (VST_CACHE_MAX_BYTES), and 5000 max entries (VST_CACHE_MAX_ENTRIES) with LRU mtime eviction; treat corrupt JSON, invalid cues, or unknown schema_version as a cache miss, log a warning, unlink the corrupt file, and degrade gracefully if disk writes fail; create ephemeral per-window audio temp dirs (prefix vst-audio-, 0o700) under VST_TEMP_DIR (or system temp) and unconditionally delete them in finally on success and failure.
> What cue text should the Phase 2 default audio processor return before Phase 3 adds STT/translation, and what language and sanitization rules should govern API error messages and structured phase-timing logs? → Return a single aligned diagnostic cue from the Phase 2 AudioProbeWindowProcessor summarizing the extracted audio window (e.g. '[Audio_Only extracted: <dur>s, 16kHz mono] VOD <vod_id> (<start>s-<end>s)') until Phase 3 plugs in real STT/translation behind the AudioWindowProcessor port; keep all HTTP ErrorResponse messages in concise English without leaking raw stderr, filesystem paths, or signed CDN URLs; emit single-line JSON structured logs on stdout with per-phase timings (cache_lookup_ms, resolve_url_ms, extract_audio_ms, process_audio_ms, cache_write_ms, total_ms), vod_id, window bounds, cache_hit, and sanitized error_code.
> Which HTTP status codes and error.code values should POST /v1/windows return for VOD not found, private/subscriber-only VOD, extraction/upstream failure, subprocess timeout, and missing yt-dlp/ffmpeg binaries? → Map extractor failures on POST /v1/windows to typed ErrorResponse envelopes documented in contracts/local-service-v1.openapi.yaml: 404 vod_not_found (deleted or missing VOD), 403 vod_unavailable (private, subscriber-only, or restricted VOD), 502 audio_extraction_failed (no Audio_Only stream, invalid/non-HTTPS stream URL, or yt-dlp/ffmpeg extraction error), 503 extractor_unavailable (missing yt-dlp or ffmpeg binary), and 504 audio_extraction_timeout (subprocess timeout), preserving strict security/CORS headers and guaranteed temp cleanup on every error path.
<!-- ospec:log:end -->

## Plan

<!-- ospec:plan:start -->
- Files: `contracts/local-service-v1.openapi.yaml`, `service/src/vod_sub_service/api/app.py`, `service/src/vod_sub_service/audio/__init__.py`, `service/src/vod_sub_service/audio/extractor.py`, `service/src/vod_sub_service/cache/__init__.py`, `service/src/vod_sub_service/cache/subtitle_cache.py`, `service/src/vod_sub_service/main.py`, `service/src/vod_sub_service/provider.py`, `service/tests/test_api_v1.py`, `service/tests/test_audio_extractor.py`, `service/tests/test_subtitle_cache.py`, `service/tests/test_window_provider.py`
- Work units: 3
<!-- ospec:plan:end -->

## Decisions

<!-- ospec:decisions:start -->
- Separate Audio_Only extraction into two shell=False subprocesses (yt-dlp --ignore-config --get-url with 300s per-VOD HTTPS URL cache + ffmpeg -protocol_whitelist https,tls,tcp,crypto -ss/-t to 16kHz mono PCM WAV) inside a per-window 0o700 temp dir always removed in finally.
- Persist subtitle windows as atomic 0o600 versioned JSON files (schema_version=1) keyed by SHA-256 of canonical (v1, pipeline_id, vod_id, source_lang, target_lang, filter_mode, start_ms, end_ms), enforcing 7-day TTL, 100 MiB / 5000-entry LRU eviction, and miss-and-unlink recovery on corruption.
- Introduce an AudioWindowProcessor port with Phase 2 AudioProbeWindowProcessor (pipeline_id=audio-probe-v1) and per-key in-flight locking inside LocalWindowProvider so Phase 3 STT/translation plugs in without cache collisions.
<!-- ospec:decisions:end -->

- Prior decision (memory): Validate Host header strictly against 127.0.0.1[:port] alongside Origin, X-VST-Client, and optional X-VST-Token -> service/src/vod_sub_service/api/security.py: current

## Evidence

<!-- ospec:evidence:start -->
- ev-1: migration-test for migration-compat-and-test (2026-12-11T20:38:41.058Z)
- ev-2: check-run for checks-pass (2026-12-11T20:38:53.773Z)
- ev-3: contract-spec-and-test for contract-spec-and-test (2026-12-11T20:38:53.773Z)
- ev-4: adr-impact-declaration for adr-impact-declaration (2026-12-11T20:38:53.773Z)
- ev-5: frozen-review for trust-review (2026-12-11T20:41:43.795Z, relayed)
- ev-6: living-doc-current for living-doc (2026-12-11T20:41:50.690Z)
<!-- ospec:evidence:end -->
