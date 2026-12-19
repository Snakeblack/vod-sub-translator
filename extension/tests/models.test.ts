import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILT_IN_TRANSLATION_PAIRS } from '../src/core/preferences';
import { WHISPER_MODEL, translationModel } from '../src/offscreen/model-catalog';
import { OpusMtTranslator, WhisperRecognizer } from '../src/offscreen/models';

const COMMIT = /^[0-9a-f]{40}$/;

const transformers = vi.hoisted(() => ({
  pipeline: vi.fn(),
  disposed: [] as string[],
}));

vi.mock('@huggingface/transformers', () => ({
  pipeline: transformers.pipeline,
  env: { backends: { onnx: { wasm: {} } } },
  Tensor: class {},
}));

beforeEach(() => {
  transformers.disposed.length = 0;
  transformers.pipeline.mockReset();
  transformers.pipeline.mockImplementation(async (task: string, model: string) => {
    if (task === 'translation') {
      const translate = async (texts: string[]) =>
        texts.map((text) => ({ translation_text: `${model}:${text}` }));
      return Object.assign(translate, {
        dispose: async () => {
          transformers.disposed.push(model);
        },
      });
    }
    return async () => ({
      text: 'hello there',
      chunks: [
        { timestamp: [0.5, 2], text: ' hello' },
        { timestamp: [2, null], text: ' there' },
      ],
    });
  });
});

describe('model catalog', () => {
  it('pins Whisper and every built-in translation pair to an exact commit', () => {
    expect(WHISPER_MODEL.id).toBe('onnx-community/whisper-base');
    expect(WHISPER_MODEL.revision).toMatch(COMMIT);
    for (const pair of BUILT_IN_TRANSLATION_PAIRS) {
      const [sourceLang, targetLang] = pair.split('->') as [string, string];
      const model = translationModel(sourceLang, targetLang);
      expect(model?.id).toBe(`Xenova/opus-mt-${sourceLang}-${targetLang}`);
      expect(model?.revision).toMatch(COMMIT);
    }
  });

  it('has no weights for a pair outside the built-in ones', () => {
    expect(translationModel('ja', 'es')).toBeNull();
    expect(translationModel('en', 'en')).toBeNull();
    expect(translationModel('constructor', 'x')).toBeNull();
  });
});

describe('model loading', () => {
  it('loads Whisper at its pinned commit and closes an open last timestamp with the audio length', async () => {
    const segments = await new WhisperRecognizer().transcribe(new Float32Array(16000 * 4), 'en');

    expect(transformers.pipeline).toHaveBeenCalledTimes(1);
    expect(transformers.pipeline).toHaveBeenCalledWith(
      'automatic-speech-recognition',
      WHISPER_MODEL.id,
      expect.objectContaining({ revision: WHISPER_MODEL.revision, device: 'webgpu' }),
    );
    expect(segments).toEqual([
      { startSec: 0.5, endSec: 2, text: ' hello' },
      { startSec: 2, endSec: 4, text: ' there' },
    ]);
  });

  it('loads the weights of the pair at their pinned commit and translates one text per call', async () => {
    const translator = new OpusMtTranslator();

    const translated = await translator.translate(['one', 'two'], 'en', 'es');
    await translator.translate(['three'], 'en', 'es');

    expect(translated).toEqual(['Xenova/opus-mt-en-es:one', 'Xenova/opus-mt-en-es:two']);
    expect(transformers.pipeline).toHaveBeenCalledTimes(1);
    expect(transformers.pipeline).toHaveBeenCalledWith(
      'translation',
      'Xenova/opus-mt-en-es',
      expect.objectContaining({ revision: translationModel('en', 'es')?.revision }),
    );
  });

  it('releases the previous pair when the language pair changes', async () => {
    const translator = new OpusMtTranslator();
    await translator.translate(['one'], 'en', 'es');

    expect(await translator.translate(['uno'], 'es', 'en')).toEqual(['Xenova/opus-mt-es-en:uno']);
    await vi.waitFor(() => expect(transformers.disposed).toEqual(['Xenova/opus-mt-en-es']));
  });

  it('refuses a pair without pinned weights instead of downloading an unknown repository', async () => {
    await expect(new OpusMtTranslator().translate(['x'], 'ja', 'es')).rejects.toMatchObject({
      code: 'unsupported_language_pair',
    });
    expect(transformers.pipeline).not.toHaveBeenCalled();
  });
});
