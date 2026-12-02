import { deleteHelperAttachmentDraft } from './helper-attachment-draft.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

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

export async function deleteHelperSessionRecovery(id: string): Promise<void> {
  deleteHelperAttachmentDraft(id);
  removeOptionalStorage('session', storageKeys.helperInput(id));
  removeOptionalStorage('session', storageKeys.helperSelection(id));
  removeOptionalStorage('session', storageKeys.helperOutline(id));
}
