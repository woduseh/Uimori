import {
  PERSISTENT_DRAFT_MAX_CHARS,
  readPersistentDraft,
  removePersistentDraft,
  writePersistentDraft,
} from '../../lib/storage-keys.js';

export type DraftImage = { id: string; name: string; blob: Blob; width: number; height: number };
export type RequestDraft = { text: string; images: DraftImage[] };

const DRAFT_PERSIST_DEBOUNCE_MS = 250;
const imagesByKey = new Map<string, DraftImage[]>();
const pendingTextWrites = new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>();
let flushListenersAttached = false;

function ensureFlushListeners() {
  if (flushListenersAttached || typeof window === 'undefined') return;
  flushListenersAttached = true;
  window.addEventListener('pagehide', () => flushPendingRequestTextWrites());
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushPendingRequestTextWrites();
  });
}

function commitRequestText(key: string, text: string): boolean {
  if (!text) {
    removePersistentDraft(key);
    return true;
  }
  return writePersistentDraft(key, text, PERSISTENT_DRAFT_MAX_CHARS);
}

export function flushPendingRequestTextWrites(onlyKey?: string): void {
  if (onlyKey !== undefined) {
    const entry = pendingTextWrites.get(onlyKey);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingTextWrites.delete(onlyKey);
    commitRequestText(onlyKey, entry.text);
    return;
  }
  for (const [key, entry] of [...pendingTextWrites]) {
    clearTimeout(entry.timer);
    pendingTextWrites.delete(key);
    commitRequestText(key, entry.text);
  }
}

export function readRequestText(key: string): string {
  const pending = pendingTextWrites.get(key);
  if (pending) return pending.text;
  return readPersistentDraft(key) ?? '';
}

export function writeRequestText(key: string, text: string): boolean {
  const pending = pendingTextWrites.get(key);
  if (pending) {
    clearTimeout(pending.timer);
    pendingTextWrites.delete(key);
  }
  return commitRequestText(key, text);
}

export function scheduleRequestTextWrite(key: string, text: string): void {
  ensureFlushListeners();
  const existing = pendingTextWrites.get(key);
  if (existing) clearTimeout(existing.timer);
  if (!text) {
    pendingTextWrites.delete(key);
    removePersistentDraft(key);
    return;
  }
  const timer = setTimeout(() => {
    const current = pendingTextWrites.get(key);
    if (!current || current.timer !== timer) return;
    pendingTextWrites.delete(key);
    commitRequestText(key, current.text);
  }, DRAFT_PERSIST_DEBOUNCE_MS);
  pendingTextWrites.set(key, { text, timer });
}

export function readDraftImages(key: string): DraftImage[] {
  return imagesByKey.get(key) ?? [];
}

export function writeDraftImages(key: string, images: DraftImage[]): void {
  if (images.length) imagesByKey.set(key, images);
  else imagesByKey.delete(key);
}

export function clearRequestDraft(key: string): void {
  const pending = pendingTextWrites.get(key);
  if (pending) {
    clearTimeout(pending.timer);
    pendingTextWrites.delete(key);
  }
  removePersistentDraft(key);
  imagesByKey.delete(key);
}
