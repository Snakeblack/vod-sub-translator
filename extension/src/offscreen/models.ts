import { Tensor, env, pipeline } from '@huggingface/transformers';
import { ProviderError } from '../core/provider';
import type { RecognizedSegment, SpeechRecognizer, TextTranslator } from './engine';
import { WHISPER_MODEL, translationModel } from './model-catalog';

export const RECOGNIZER_SAMPLE_RATE = 16000;

type Device = 'webgpu' | 'wasm' | 'cpu';

export interface ModelOptions {
  device?: Device;
}

/**
 * Points ONNX Runtime at the wasm binaries packaged with the extension: Manifest V3 forbids
 * remotely hosted code, and the wasm cache would import its glue from a blob: URL that the
 * extension CSP rejects.
 */
export function configureRuntime(ortBaseUrl: string): void {
  env.allowLocalModels = false;
  env.useWasmCache = false;
  const wasm = env.backends.onnx.wasm;
  if (wasm) {
    wasm.wasmPaths = {
      mjs: `${ortBaseUrl}ort-wasm-simd-threaded.asyncify.mjs`,
      wasm: `${ortBaseUrl}ort-wasm-simd-threaded.asyncify.wasm`,
    };
  }
}

interface WhisperPipeline {
  (
    audio: Float32Array,
    options: { language: string; task: 'transcribe'; return_timestamps: true },
  ): Promise<{ text: string; chunks?: Array<{ timestamp: [number, number | null]; text: string }> }>;
  processor: (audio: Float32Array) => Promise<{ input_features: unknown }>;
  model: {
    (inputs: Record<string, unknown>): Promise<{ logits: { data: ArrayLike<number> } }>;
    generation_config: { decoder_start_token_id: number; lang_to_id: Record<string, number> };
  };
}

/** Multilingual Whisper: fp32 encoder and 4-bit decoder, the split its WebGPU build is published for. */
export class WhisperRecognizer implements SpeechRecognizer {
  private readonly device: Device;
  private loading: Promise<WhisperPipeline> | null = null;

  constructor(options: ModelOptions = {}) {
    this.device = options.device ?? 'webgpu';
  }

  async detectLanguage(samples: Float32Array): Promise<string> {
    const whisper = await this.load();
    const { input_features } = await whisper.processor(samples);
    const config = whisper.model.generation_config;
    // One decoder step after <|startoftranscript|> scores every language token.
    const { logits } = await whisper.model({
      input_features,
      decoder_input_ids: new Tensor(
        'int64',
        BigInt64Array.from([BigInt(config.decoder_start_token_id)]),
        [1, 1],
      ),
    });
    let language = 'en';
    let best = Number.NEGATIVE_INFINITY;
    for (const [token, id] of Object.entries(config.lang_to_id)) {
      const score = logits.data[id] ?? Number.NEGATIVE_INFINITY;
      if (score > best) {
        best = score;
        language = token.slice(2, -2);
      }
    }
    return language;
  }

  async transcribe(samples: Float32Array, language: string): Promise<RecognizedSegment[]> {
    const whisper = await this.load();
    const output = await whisper(samples, {
      language,
      task: 'transcribe',
      return_timestamps: true,
    });
    const durationSec = samples.length / RECOGNIZER_SAMPLE_RATE;
    return (output.chunks ?? []).map((chunk) => ({
      startSec: chunk.timestamp[0],
      endSec: chunk.timestamp[1] ?? durationSec,
      text: chunk.text,
    }));
  }

  private load(): Promise<WhisperPipeline> {
    if (this.loading === null) {
      const loading = pipeline('automatic-speech-recognition', WHISPER_MODEL.id, {
        revision: WHISPER_MODEL.revision,
        device: this.device,
        dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
      }) as unknown as Promise<WhisperPipeline>;
      loading.catch(() => {
        this.loading = null;
      });
      this.loading = loading;
    }
    return this.loading;
  }
}

interface TranslationPipeline {
  (texts: string[]): Promise<Array<{ translation_text: string }>>;
  dispose(): Promise<unknown>;
}

/**
 * OPUS-MT weights of one language pair at a time, 8-bit quantized. They run on the wasm
 * backend: 8-bit graphs gain nothing on WebGPU and the texts of a window are short.
 */
export class OpusMtTranslator implements TextTranslator {
  private readonly device: Device;
  private loaded: { pair: string; pipeline: Promise<TranslationPipeline> } | null = null;

  constructor(options: ModelOptions = {}) {
    this.device = options.device ?? 'wasm';
  }

  async translate(texts: string[], sourceLang: string, targetLang: string): Promise<string[]> {
    const pair = `${sourceLang}-${targetLang}`;
    if (this.loaded?.pair !== pair) {
      const model = translationModel(sourceLang, targetLang);
      if (model === null) {
        throw new ProviderError(
          'unsupported_language_pair',
          `The browser engine has no translation weights for ${sourceLang} to ${targetLang}`,
        );
      }
      const previous = this.loaded;
      const loading = pipeline('translation', model.id, {
        revision: model.revision,
        device: this.device,
        dtype: 'q8',
      }) as unknown as Promise<TranslationPipeline>;
      loading.catch(() => {
        if (this.loaded?.pipeline === loading) {
          this.loaded = null;
        }
      });
      this.loaded = { pair, pipeline: loading };
      void previous?.pipeline.then((old) => old.dispose()).catch(() => undefined);
    }
    const translate = await this.loaded.pipeline;
    // One text per call: in a padded batch the shorter sentences keep generating past
    // their end and come back with a tail of repeated tokens.
    const translated: string[] = [];
    for (const text of texts) {
      translated.push((await translate([text]))[0]?.translation_text ?? text);
    }
    return translated;
  }
}
