# hybrid-lang-filter

## Intent and acceptance

Hybrid acoustic+text language filtering, tuned Silero VAD, per-segment language re-check on every segment, and popup [hidden] display fix

Acceptance: English segments rejected by Whisper acoustic language ID but whose transcribed text is confidently English are kept when source_lang=en; confidently Spanish text is dropped even if acoustic ID said English; VAD threshold and max speech length are configurable with tuned defaults; every segment gets its own language check; the popup LAST ERROR panel and other [hidden] rows are not shown when hidden

## Request and answers

<!-- ospec:log:start -->
Request (2026-12-12T17:29:52.377Z):

> haz la A de primeras (Opción A: pipeline híbrido audio + texto y VAD afinado, re-evalúa idioma en todos los segmentos y corrige el bug visual [hidden] de LAST ERROR en el popup)

Answer 1 — open-facts, user, 2026-12-12T17:30:24.559Z:

> las recomendadas (lingua restricted to configured pair languages; rescue >=0.80 & >=3 words plus veto >=0.90 & >=4 words, configurable VST_TEXT_LANG_*; change defaults: VAD threshold 0.35, max speech 8s, max_no_speech 0.85, min_lang_prob 0.60; fallback to acoustic-only with warning)
<!-- ospec:log:end -->

## Plan

<!-- ospec:plan:start -->
- Files: `deploy/systemd/service.env.example`, `extension/src/popup/index.html`, `extension/src/popup/index.ts`, `extension/src/popup/styles.css`, `extension/tests/popup-hidden.test.ts`, `service/pyproject.toml`, `service/src/vod_sub_service/pipeline/config.py`, `service/src/vod_sub_service/pipeline/filtering.py`, `service/src/vod_sub_service/pipeline/processor.py`, `service/src/vod_sub_service/pipeline/text_language.py`, `service/src/vod_sub_service/pipeline/transcriber.py`, `service/tests/test_pipeline_filtering_dedup.py`, `service/tests/test_pipeline_processor.py`, `service/tests/test_pipeline_text_language.py`, `service/tests/test_pipeline_transcriber_translator.py`, `service/uv.lock`
<!-- ospec:plan:end -->

## Decisions

<!-- ospec:decisions:start -->
- Text language ID uses lingua-language-detector restricted to the languages of the configured translation pairs plus the request languages, so short transcripts get a reliable guess
- Text rescues acoustically rejected segments (>=0.80, >=3 words) and vetoes acoustically accepted ones in another language (>=0.90, >=4 words); without lingua the filter stays acoustic-only with one warning
- [hidden] rule sits last in the popup stylesheet with !important so class display rules never override it
<!-- ospec:decisions:end -->

## Evidence

<!-- ospec:evidence:start -->
- ev-1: check-run for checks-pass (2026-12-12T17:33:03.196Z)
- ev-2: living-doc-current for living-doc (2026-12-12T17:33:05.579Z)
<!-- ospec:evidence:end -->
