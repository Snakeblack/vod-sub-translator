# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Browser fallback subtitle provider (WebGPU/ONNX) behind SubtitleProvider, with in-browser model download and cache, an IndexedDB window cache and automatic local-to-browser selection (5-browser-webgpu-provider)

## [0.1.0] - 2026-12-19

### Added
- Create Phase 1 walking skeleton: MV3 extension scaffold, local /v1 HTTP service scaffold, OpenAPI contract, SubtitleProvider port, status popup, and synced Twitch overlay (1-walking-skeleton)
- Replace Phase 1 stub window response with bounded Audio_Only yt-dlp/ffmpeg extraction (shell=False), guaranteed ephemeral temp cleanup, persistent disk subtitle cache, and structured phase-timing logs (2-audio-window-cache)
- Integrate GPU multilingual transcription (faster-whisper), deterministic source_lang filtering, local neural translation (OPUS-MT / configurable pairs), and window-boundary deduplication (3-gpu-multilingual-pipeline)
- Implement look-ahead window scheduler with end-to-end seek cancellation, complete popup controls and error diagnostics, optional systemd --user unit, and MVP verification runbook (4-look-ahead-scheduler-mvp)
- Hybrid acoustic+text language filtering, tuned Silero VAD, per-segment language re-check on every segment, and popup [hidden] display fix (hybrid-lang-filter)
- Optional pre-transcription audio separation: Demucs htdemucs vocal isolation (B) and MossFormer2 two-speaker separation (C), selected by VST_SEPARATION, with ADR 0003 amended (audio-separation)

### Changed
- Document that the separation extra must be synced together with the cuda (and hf-translator) extras (separation-sync-docs)
