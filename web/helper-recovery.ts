import { deleteRecoveryIfModel, readRecovery, writeRecovery } from './editor-recovery.js';
import { deleteHelperAttachmentDraft } from './helper-attachment-draft.js';
import { tryParseJson } from './json.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from './optional-storage.js';
import { storageKeys } from './storage-keys.js';
import { UiError } from './ui-error.js';

const diskKey = (key: string) => `helper:${key}`;
const outboxKey = (id: string) => `helper-outbox:${id}`;

export function readHelperDraftStorage(
  kind: 'input' | 'selection' | 'outline',
  id: string
): string | null {
  if (!id) return null;
  const key =
    kind === 'input'
      ? storageKeys.helperInput(id)
      : kind === 'selection'
        ? storageKeys.helperSelection(id)
        : storageKeys.helperOutline(id);
  return readOptionalStorage('session', key);
}

export function writeHelperDraftStorage(
  kind: 'input' | 'selection' | 'outline',
  id: string,
  value: string | null
): void {
  if (!id) return;
  const key =
    kind === 'input'
      ? storageKeys.helperInput(id)
      : kind === 'selection'
        ? storageKeys.helperSelection(id)
        : storageKeys.helperOutline(id);
  if (value === null || (kind === 'input' && value === '')) removeOptionalStorage('session', key);
  else writeOptionalStorage('session', key, value);
}

export async function loadHelperRecovery(key: string): Promise<string | null> {
  try {
    const stored = await readRecovery<string>(diskKey(key));
    return stored?.model ?? null;
  } catch {
    throw new UiError('복구 저장소를 읽지 못했어요.');
  }
}

export function loadHelperOutbox(id: string): Promise<string | null> {
  return loadHelperRecovery(outboxKey(id));
}

export function saveHelperOutbox(id: string, value: string): Promise<void> {
  return writeRecovery(diskKey(outboxKey(id)), { revision: null, model: value, rawFields: {} });
}

export async function clearHelperOutboxIf(id: string, expected: string): Promise<void> {
  await deleteRecoveryIfModel(diskKey(outboxKey(id)), expected);
}

export async function deleteHelperSessionRecovery(id: string): Promise<void> {
  deleteHelperAttachmentDraft(id);
  removeOptionalStorage('session', storageKeys.helperInput(id));
  removeOptionalStorage('session', storageKeys.helperSelection(id));
  removeOptionalStorage('session', storageKeys.helperOutline(id));
  const artifactIndex = `helper-artifacts:${id}`;
  const index = tryParseJson(await loadHelperRecovery(artifactIndex), []);
  const artifactKeys = Array.isArray(index)
    ? index.filter((key): key is string => typeof key === 'string')
    : [];
  await Promise.all(
    [outboxKey(id), ...artifactKeys, artifactIndex].map((key) =>
      writeRecovery(diskKey(key), undefined)
    )
  );
}
