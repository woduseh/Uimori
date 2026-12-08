import { type AcpScope, acpScopeKey } from '../../../core/acp.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

export function selectedAcpSession(scope: AcpScope): string | null {
  return readOptionalStorage('local', storageKeys.helperSession(acpScopeKey(scope)));
}

export function rememberAcpSession(scope: AcpScope, sessionId: string | null): void {
  const key = storageKeys.helperSession(acpScopeKey(scope));
  if (sessionId) writeOptionalStorage('local', key, sessionId);
  else removeOptionalStorage('local', key);
}

export function forgetAcpSessionById(sessionId: string): void {
  try {
    const prefix = storageKeys.helperSession.prefix;
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix) && localStorage.getItem(key) === sessionId) {
        removeOptionalStorage('local', key);
      }
    }
  } catch {
    // Ignore storage unavailability.
  }
}
