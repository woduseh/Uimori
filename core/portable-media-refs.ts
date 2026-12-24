import type { ChatCopy } from './chat-backup.js';
import type { NativeWork } from './native-work.js';

export const PACKAGE_IMAGE_BLOB_URL_RE = /\/api\/package-image-blobs\/([a-f0-9]{64})/gu;
export const PACKAGE_MEDIA_BLOB_URL_RE = /\/api\/package-media-blobs\/([a-f0-9]{64})/gu;

export function collectPackageBlobHashes(
  value: unknown,
  onImageHash: (hash: string) => void,
  onMediaHash?: (hash: string) => void
): void {
  if (value === undefined || value === null) return;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  if (!raw) return;
  for (const match of raw.matchAll(PACKAGE_IMAGE_BLOB_URL_RE)) {
    onImageHash(match[1]!);
  }
  if (onMediaHash) {
    for (const match of raw.matchAll(PACKAGE_MEDIA_BLOB_URL_RE)) {
      onMediaHash(match[1]!);
    }
  }
}

export function mapJsonStrings<T>(value: T, transform: (text: string) => string): T {
  if (typeof value === 'string') return transform(value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const mapped = mapJsonStrings(item, transform);
      if (mapped !== item) changed = true;
      return mapped;
    });
    return (changed ? next : value) as T;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const record = value as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      const mapped = mapJsonStrings(entry, transform);
      if (mapped !== entry) changed = true;
      next[key] = mapped;
    }
    return (changed ? next : value) as T;
  }
  return value;
}

/**
 * Single canonical mapper over all portable Markdown/text fields of a NativeWork
 * that may embed workspace-local asset URLs (e.g. `/api/assets/...`) or package blob URLs.
 * Shared across ProductStore save/dry-run validation and resource-bundle export so
 * promotion and length validation stay strictly identical across both paths.
 */
export function mapNativeWorkPortableTexts(
  work: NativeWork,
  transform: (text: string) => string
): { work: NativeWork; changed: boolean } {
  let changed = false;
  const apply = (text: string): string => {
    const next = transform(text);
    if (next !== text) changed = true;
    return next;
  };
  const premiseMd = apply(work.premiseMd);
  const worldMd = apply(work.worldMd);
  const openings = work.openings.map((opening) => {
    const textMd = apply(opening.textMd);
    return textMd === opening.textMd ? opening : { ...opening, textMd };
  });
  const documents = work.documents
    ? work.documents.map((doc) => {
        const textMd = apply(doc.textMd);
        return textMd === doc.textMd ? doc : { ...doc, textMd };
      })
    : undefined;
  const visuals =
    work.visuals?.guideMd !== undefined
      ? (() => {
          const guideMd = apply(work.visuals.guideMd);
          return guideMd === work.visuals.guideMd ? work.visuals : { ...work.visuals, guideMd };
        })()
      : work.visuals;
  const audio =
    work.audio?.guideMd !== undefined
      ? (() => {
          const guideMd = apply(work.audio.guideMd);
          return guideMd === work.audio.guideMd ? work.audio : { ...work.audio, guideMd };
        })()
      : work.audio;
  const controls = work.controls
    ? work.controls.map((field) => {
        if (field.type !== 'text' || field.default === undefined) return field;
        const nextDefault = apply(field.default);
        return nextDefault === field.default ? field : { ...field, default: nextDefault };
      })
    : undefined;

  if (!changed) return { work, changed: false };
  return {
    changed: true,
    work: {
      ...work,
      premiseMd,
      worldMd,
      openings,
      ...(documents !== undefined ? { documents } : {}),
      ...(visuals !== undefined ? { visuals } : {}),
      ...(audio !== undefined ? { audio } : {}),
      ...(controls !== undefined ? { controls } : {}),
    },
  };
}

/**
 * Collects optional `/api/package-image-blobs/<hash>` and `/api/package-media-blobs/<hash>`
 * references from chat-copy state containers whose values may include user-authored or
 * script-stored URLs (ledger payloads, rootWorkState, rootWorkControls).
 * Callers include only hashes that actually exist in the database so arbitrary text cannot
 * break export, while all real referenced blobs are preserved in portable archives.
 */
export function collectChatCopyOptionalBlobHashes(copy: ChatCopy): {
  imageHashes: Set<string>;
  mediaHashes: Set<string>;
} {
  const imageHashes = new Set<string>();
  const mediaHashes = new Set<string>();
  const addImage = (hash: string) => imageHashes.add(hash);
  const addMedia = (hash: string) => mediaHashes.add(hash);

  for (const ev of copy.state.narrativeLedger ?? []) {
    collectPackageBlobHashes(ev.payload, addImage, addMedia);
  }
  if (copy.state.rootWorkState !== undefined) {
    collectPackageBlobHashes(copy.state.rootWorkState, addImage, addMedia);
  }
  if (copy.state.rootWorkControls !== undefined) {
    collectPackageBlobHashes(copy.state.rootWorkControls, addImage, addMedia);
  }
  if (copy.state.workSession !== undefined) {
    collectPackageBlobHashes(copy.state.workSession, addImage, addMedia);
  }
  for (const entry of copy.transcript.entries) {
    collectPackageBlobHashes(entry.text, () => {}, addMedia);
    if (entry.translation) collectPackageBlobHashes(entry.translation, () => {}, addMedia);
  }
  if (copy.state.messages?.length) {
    collectPackageBlobHashes(copy.state.messages, () => {}, addMedia);
  }
  return { imageHashes, mediaHashes };
}
