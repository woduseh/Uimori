import { deleteHelperAttachmentDraft } from './helper-attachment-draft.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

export function readHelperDraftStorage(kind: 'input' | 'selection', id: string): string | null {
  if (!id) return null;
  const key = kind === 'input' ? storageKeys.helperInput(id) : storageKeys.helperSelection(id);
  return readOptionalStorage('session', key);
}

export function writeHelperDraftStorage(
  kind: 'input' | 'selection',
  id: string,
  value: string | null
): void {
  if (!id) return;
  const key = kind === 'input' ? storageKeys.helperInput(id) : storageKeys.helperSelection(id);
  if (value === null || (kind === 'input' && value === '')) removeOptionalStorage('session', key);
  else writeOptionalStorage('session', key, value);
}

export async function deleteHelperSessionRecovery(id: string): Promise<void> {
  deleteHelperAttachmentDraft(id);
  removeOptionalStorage('session', storageKeys.helperInput(id));
  removeOptionalStorage('session', storageKeys.helperSelection(id));
}
