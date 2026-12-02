import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';

export type DraftImage = { id: string; name: string; blob: Blob; width: number; height: number };
export type RequestDraft = { text: string; images: DraftImage[] };

const imagesByKey = new Map<string, DraftImage[]>();

export function readRequestText(key: string): string {
  return readOptionalStorage('session', key) ?? '';
}

export function writeRequestText(key: string, text: string): boolean {
  if (!text) {
    removeOptionalStorage('session', key);
    return true;
  }
  return writeOptionalStorage('session', key, text);
}

export function readDraftImages(key: string): DraftImage[] {
  return imagesByKey.get(key) ?? [];
}

export function writeDraftImages(key: string, images: DraftImage[]): void {
  if (images.length) imagesByKey.set(key, images);
  else imagesByKey.delete(key);
}

export function clearRequestDraft(key: string): void {
  removeOptionalStorage('session', key);
  imagesByKey.delete(key);
}
