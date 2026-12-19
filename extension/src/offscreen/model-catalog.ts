/**
 * A Hugging Face repository at one exact commit, so a later push to its main branch
 * does not change the weights a fresh install downloads.
 */
export interface PinnedModel {
  id: string;
  revision: string;
}

export const WHISPER_MODEL: PinnedModel = {
  id: 'onnx-community/whisper-base',
  revision: '27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c',
};

/** Commit of each converted OPUS-MT repository, one per built-in translation pair. */
const TRANSLATION_REVISIONS: ReadonlyMap<string, string> = new Map([
  ['de->en', '399dfd68706739fffd503f876093e455ae268a06'],
  ['de->es', 'd339419ee3bda301bdcd00249d4436b74664ee7e'],
  ['en->de', '1ca130c44c4c5441ef16d48aae521a424ab644f7'],
  ['en->es', '4b002a4c7edd54a7ced58877258b87f7efd3f892'],
  ['en->fr', '28726206f80896b90035bd99cccd5cc1e151f916'],
  ['en->it', '075406e3c8c2c30634d4a1bd8f00c21d9e162011'],
  ['es->de', '7f493e4b81b684478396f37de4c1ebc28ecd5855'],
  ['es->en', 'eadfd7c658a9d8929ac3b8e996b68a68e2c7d480'],
  ['es->fr', '3bef5f612825d503f6fb85e0527a1fe30f2578c2'],
  ['fr->en', '6b166a182780e118c997879d0ad5be4b53671644'],
  ['fr->es', '962338be51033b548c13dbb6f4da3ddb8c8aba0e'],
  ['it->en', 'fd0b89b9c052adc1f2f64152f555aa17353728be'],
]);

/** The pinned translation weights of a pair, or null when the pair has none. */
export function translationModel(sourceLang: string, targetLang: string): PinnedModel | null {
  const revision = TRANSLATION_REVISIONS.get(`${sourceLang}->${targetLang}`);
  return revision === undefined
    ? null
    : { id: `Xenova/opus-mt-${sourceLang}-${targetLang}`, revision };
}
