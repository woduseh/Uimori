import {
  PERSISTENT_DRAFT_MAX_CHARS,
  readPersistentDraft,
  removePersistentDraft,
  writePersistentDraft,
} from '../../lib/storage-keys.js';

export type DraftImage = { id: string; name: string; blob: Blob; width: number; height: number };
export type RequestDraft = { text: string; images: DraftImage[] };

const imagesByKey = new Map<string, DraftImage[]>();

export function readRequestText(key: string): string {
  return readPersistentDraft(key) ?? '';
}

export function writeRequestText(key: string, text: string): boolean {
  if (!text) {
    removePersistentDraft(key);
    return true;
  }
  return writePersistentDraft(key, text, PERSISTENT_DRAFT_MAX_CHARS);
}

export function readDraftImages(key: string): DraftImage[] {
  return imagesByKey.get(key) ?? [];
}

export function writeDraftImages(key: string, images: DraftImage[]): void {
  if (images.length) imagesByKey.set(key, images);
  else imagesByKey.delete(key);
}

export function clearRequestDraft(key: string): void {
  removePersistentDraft(key);
  imagesByKey.delete(key);
}
