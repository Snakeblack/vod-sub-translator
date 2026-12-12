# audio-separation

## Intent and acceptance

Optional pre-transcription audio separation: Demucs htdemucs vocal isolation (B) and MossFormer2 two-speaker separation (C), selected by VST_SEPARATION, with ADR 0003 amended

Acceptance: With VST_SEPARATION=vocals the window audio is reduced to Demucs vocals before VAD/Whisper; with speakers it is split into two MossFormer2 tracks each transcribed and merged through the hybrid language filter and existing cue dedup; vocals+speakers chains both; off (default) behaves exactly as before; a separation failure falls back to the original audio with one warning; pipeline_id changes per mode; ADR 0003 records the amendment

## Request and answers

<!-- ospec:log:start -->
Request (2026-12-12T17:41:50.909Z):

> ahora haz la B Y la C (B: limpieza de música/ruido con Demucs vocals; C: separación de voces solapadas MossFormer2/SepFormer, requiere reabrir ADR 0003) — respuesta a las preguntas: todas las recomendadas

Answer 1 — open-facts, user-unverified, 2026-12-12T17:41:54.240Z:

> todas las recomendadas (answer to: commit A first; approve ADR 0003 amendment; VST_SEPARATION off|vocals|speakers|vocals+speakers default off in optional extra; Demucs htdemucs + MossFormer2_SS_16K pending license check; per-track transcription merged via hybrid filter and existing dedup; fallback to original audio with warning; ~3-7 s/window accepted)

Answer 2 — adr-amend-or-contradict, user-unverified, 2026-12-12T17:42:03.813Z:

> todas las recomendadas — includes question 2: approve amending ADR 0003 with an optional, default-off separation stage before transcription
<!-- ospec:log:end -->

## Plan

<!-- ospec:plan:start -->
- Files: `deploy/systemd/service.env.example`, `docs/architecture/decisions/0003-multilingual-transcribe-then-filter-and-translate.md`, `docs/architecture/decisions/0006-optional-pre-transcription-audio-separation.md`, `docs/architecture/technical-baseline.md`, `service/pyproject.toml`, `service/src/vod_sub_service/pipeline/config.py`, `service/src/vod_sub_service/pipeline/separation.py`, `service/src/vod_sub_service/pipeline/transcriber.py`, `service/tests/test_pipeline_separation.py`, `service/uv.lock`
<!-- ospec:plan:end -->

## Decisions

<!-- ospec:decisions:start -->
- Limit uv resolution to Linux (tool.uv.environments) because demucs pins torch<2.3 on Intel macOS, which conflicts with hf-translator; the service is Linux-only
- VST_SEPARATION=off stays out of the pipeline_id fingerprint so caches from the previous release survive
- MossFormer2 checkpoints are pinned under the service model cache dir instead of ClearerVoice's CWD-relative default
<!-- ospec:decisions:end -->

## Evidence

<!-- ospec:evidence:start -->
- ev-1: check-run for checks-pass (2026-12-12T17:44:46.465Z)
- ev-2: adr-impact-declaration for adr-impact-declaration (2026-12-12T17:44:46.465Z)
- ev-3: living-doc-current for living-doc (2026-12-12T17:44:51.960Z)
<!-- ospec:evidence:end -->
