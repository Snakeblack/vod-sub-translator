import type { SubtitleCue, WindowRequest } from '../core/types';

/** Marks the runtime messages meant for the offscreen engine, so other listeners ignore them. */
export const ENGINE_MESSAGE_TARGET = 'vst-offscreen-engine';
export const OFFSCREEN_DOCUMENT_PATH = 'src/offscreen/index.html';

export type EngineRequestMessage =
  | { target: typeof ENGINE_MESSAGE_TARGET; type: 'ENGINE_AVAILABILITY' }
  | {
      target: typeof ENGINE_MESSAGE_TARGET;
      type: 'ENGINE_PROCESS_WINDOW';
      requestId: string;
      payload: WindowRequest;
    }
  | { target: typeof ENGINE_MESSAGE_TARGET; type: 'ENGINE_CANCEL_WINDOW'; requestId: string };

export interface EngineAvailability {
  available: boolean;
  reason?: string;
}

export type EngineResponse<T = SubtitleCue[] | EngineAvailability | null> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };
