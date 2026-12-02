import { useCallback, useSyncExternalStore } from 'react';
import { IMAGE_INPUT_MAX_BYTES } from '#contracts';
import type { ProviderProtocol } from '../../../core/product.js';
import { imageInputSupported } from '../../../core/provider-image-reference.js';
import {
  classifyRequestFile,
  fileInputSupported,
  providerFileLimits,
  REQUEST_FILE_MAX_BYTES,
  REQUEST_FILE_MAX_COUNT,
  REQUEST_FILES_MAX_BYTES,
  type RequestFile,
  type RequestFileUpload,
  requestFileAccept,
} from '../../../core/request-files.js';
import { REQUEST_IMAGE_MAX_COUNT, type RequestImageUpload } from '../../../core/request-images.js';
import { apiBinary } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import type { DraftImage } from '../story/request-image-draft.js';
import { UiError } from '../../lib/ui-error.js';

export type DraftFile = {
  id: string;
  name: string;
  blob: Blob;
  mime: string;
  kind: RequestFile['kind'];
};
export type HelperAttachmentDraft = { images: DraftImage[]; files: DraftFile[] };
export type AttachmentModel = { protocol: ProviderProtocol; modelId: string };
export type FrozenHelperAttachments = {
  draftRevision: number;
  images?: RequestImageUpload[];
  files?: RequestFileUpload[];
};

type Snapshot = {
  draft: HelperAttachmentDraft;
  busy: boolean;
  error: string | null;
};
type Entry = {
  generation: number;
  revision: number;
  snapshot: Snapshot;
  listeners: Set<() => void>;
  adding?: Promise<void>;
};

const entries = new Map<string, Entry>();
const emptyDraft = (): HelperAttachmentDraft => ({ images: [], files: [] });

function entry(id: string): Entry {
  let found = entries.get(id);
  if (!found) {
    found = {
      generation: 0,
      revision: 0,
      snapshot: { draft: emptyDraft(), busy: false, error: null },
      listeners: new Set(),
    };
    entries.set(id, found);
  }
  return found;
}

function publish(owner: Entry, update: Partial<Snapshot>) {
  owner.snapshot = { ...owner.snapshot, ...update };
  for (const listener of owner.listeners) listener();
}

export function helperAttachmentDraftMatches(id: string, revision: number): boolean {
  return entry(id).revision === revision;
}

export function helperAttachmentError(
  draft: HelperAttachmentDraft,
  model: AttachmentModel | null
): string | null {
  const count = draft.images.length + draft.files.length;
  if (!count) return null;
  if (!model) return '첨부 파일을 보낼 모델을 선택해 주세요.';
  if (draft.images.length && imageInputSupported(model.protocol, model.modelId) === false)
    return '선택한 모델은 이미지 입력을 지원하지 않아요.';
  const unsupported = draft.files.find(
    (file) => !fileInputSupported(model.protocol, model.modelId, file)
  );
  if (unsupported) return `선택한 모델은 ${unsupported.name} 형식을 지원하지 않아요.`;
  const limits = providerFileLimits(model.protocol);
  const fileLimit = Math.min(limits.maxFileBytes, REQUEST_FILE_MAX_BYTES);
  const large = draft.files.find((file) => file.blob.size > fileLimit);
  if (large)
    return `파일 크기는 ${Math.floor(fileLimit / 1_000_000)}MB 이하여야 해요. 파일: ${large.name}`;
  const totalLimit = Math.min(limits.maxTotalBytes, REQUEST_FILES_MAX_BYTES);
  if (draft.files.reduce((sum, file) => sum + file.blob.size, 0) > totalLimit)
    return `첨부 파일 전체 크기를 ${Math.floor(totalLimit / 1_000_000)}MB 이내로 줄여 주세요.`;
  return null;
}

export async function freezeHelperAttachments(
  id: string,
  model: AttachmentModel | null
): Promise<FrozenHelperAttachments> {
  const owner = entry(id);
  if (owner.snapshot.busy) throw new UiError('첨부 파일을 준비한 뒤 다시 보내 주세요.');
  const draft = owner.snapshot.draft;
  const invalid = helperAttachmentError(draft, model);
  if (invalid) throw new UiError(invalid);
  const frozen: FrozenHelperAttachments = { draftRevision: owner.revision };
  for (const [kind, attachments] of [
    ['images', draft.images],
    ['files', draft.files],
  ] as const) {
    if (!attachments.length) continue;
    const refs: RequestFileUpload[] = [];
    for (const file of attachments) {
      const uploaded = await apiBinary<{ uploadId: string; sha256: string }>('/uploads', file.blob);
      refs.push({ uploadId: uploaded.uploadId, sha256: uploaded.sha256, name: file.name });
    }
    frozen[kind] = refs;
  }
  return frozen;
}

export function clearHelperAttachmentsIf(id: string, expectedRevision: number): boolean {
  const owner = entry(id);
  if (owner.revision !== expectedRevision) return false;
  owner.revision++;
  publish(owner, { draft: emptyDraft(), error: null });
  return true;
}

export function deleteHelperAttachmentDraft(id: string): void {
  const owner = entries.get(id);
  if (!owner) return;
  owner.generation++;
  owner.revision++;
  publish(owner, { draft: emptyDraft(), busy: false, error: null });
  if (!owner.listeners.size) entries.delete(id);
}

export function addHelperAttachmentFiles(
  id: string,
  files: File[],
  model: AttachmentModel | null
): Promise<void> {
  const owner = entry(id);
  if (!id || !files.length) return Promise.resolve();
  const generation = owner.generation;
  const append = () => appendHelperAttachmentFiles(owner, files, model, generation);
  const added: Promise<void> = owner.adding ? owner.adding.then(append) : append();
  owner.adding = added;
  void added.then(() => {
    if (owner.adding === added) owner.adding = undefined;
  });
  return added;
}

async function appendHelperAttachmentFiles(
  owner: Entry,
  files: File[],
  model: AttachmentModel | null,
  generation: number
): Promise<void> {
  if (owner.generation !== generation) return;
  publish(owner, { busy: true, error: null });
  try {
    const images: DraftImage[] = [];
    const additions: DraftFile[] = [];
    for (const file of files) {
      const name = file.name || '첨부 파일';
      if (!file.size || name.length > 300) throw new UiError('파일을 열지 못했어요.');
      if (['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
        if (file.size > IMAGE_INPUT_MAX_BYTES)
          throw new UiError('이미지는 파일당 64MB 이내로 첨부해 주세요.');
        const bitmap = await createImageBitmap(file);
        images.push({
          id: crypto.randomUUID(),
          name,
          blob: file,
          width: bitmap.width,
          height: bitmap.height,
        });
        bitmap.close();
      } else {
        const kind = classifyRequestFile(name, file.type);
        if (!kind) throw new UiError(`지원하지 않는 파일 형식이에요: ${name}`);
        additions.push({ id: crypto.randomUUID(), name, blob: file, ...kind });
      }
    }
    const previous = owner.snapshot.draft;
    if (owner.generation !== generation) return;
    const draft = {
      images: [...previous.images, ...images],
      files: [...previous.files, ...additions],
    };
    if (
      draft.images.length > REQUEST_IMAGE_MAX_COUNT ||
      draft.files.length > REQUEST_FILE_MAX_COUNT
    )
      throw new UiError(
        `이미지는 최대 ${REQUEST_IMAGE_MAX_COUNT}장, 파일은 최대 ${REQUEST_FILE_MAX_COUNT}개까지 첨부할 수 있어요.`
      );
    const invalid = helperAttachmentError(draft, model);
    if (invalid) throw new UiError(invalid);
    owner.revision++;
    publish(owner, { draft, error: null });
  } catch (cause) {
    publish(owner, { error: toUiMessage(cause, '파일을 열지 못했어요.') });
  } finally {
    publish(owner, { busy: false });
  }
}

export function useHelperAttachmentDraft(id: string, model: AttachmentModel | null) {
  const owner = entry(id);
  const subscribe = useCallback(
    (listener: () => void) => {
      owner.listeners.add(listener);
      return () => {
        owner.listeners.delete(listener);
      };
    },
    [owner]
  );
  const snapshot = useSyncExternalStore(subscribe, () => owner.snapshot);
  const accept = model
    ? [
        ...(imageInputSupported(model.protocol, model.modelId) !== false
          ? ['image/png', 'image/jpeg', 'image/webp']
          : []),
        requestFileAccept(model.protocol, model.modelId),
      ]
        .filter(Boolean)
        .join(',')
    : undefined;
  const remove = (fileId: string) => {
    if (owner.snapshot.busy) return;
    const draft = owner.snapshot.draft;
    owner.revision++;
    publish(owner, {
      draft: {
        images: draft.images.filter((item) => item.id !== fileId),
        files: draft.files.filter((item) => item.id !== fileId),
      },
      error: null,
    });
  };
  const invalid = helperAttachmentError(snapshot.draft, model);
  return {
    ...snapshot,
    accept,
    error: snapshot.error ?? invalid,
    hasAttachments: !!(snapshot.draft.images.length || snapshot.draft.files.length),
    addFiles: (files: File[]) => addHelperAttachmentFiles(id, files, model),
    remove,
    clearError: () => publish(owner, { error: null }),
    freeze: () => freezeHelperAttachments(id, model),
  };
}
