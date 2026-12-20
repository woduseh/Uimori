import { type AcpScope, acpScopeKey } from '../../../core/acp.js';
import {
  readOptionalJson,
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

export type HelperModelPreference = {
  modelId?: string;
  thoughtLevel?: string;
};

export function selectedAcpSession(scope: AcpScope): string | null {
  return readOptionalStorage('local', storageKeys.helperSession(acpScopeKey(scope)));
}

export function rememberAcpSession(scope: AcpScope, sessionId: string | null): void {
  const key = storageKeys.helperSession(acpScopeKey(scope));
  if (sessionId) writeOptionalStorage('local', key, sessionId);
  else removeOptionalStorage('local', key);
}

function readPreferenceEntry(raw: unknown): HelperModelPreference | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const modelId =
    typeof entry.modelId === 'string' && entry.modelId.trim() ? entry.modelId.trim() : undefined;
  const thoughtLevel =
    typeof entry.thoughtLevel === 'string' && entry.thoughtLevel.trim()
      ? entry.thoughtLevel.trim()
      : undefined;
  if (!modelId && !thoughtLevel) return null;
  return {
    ...(modelId ? { modelId } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
  };
}

export function readHelperPreference(): HelperModelPreference | null {
  const raw = readOptionalJson('local', storageKeys.helperPreference, null) as unknown;
  return readPreferenceEntry(raw);
}

export function rememberHelperPreference(config?: {
  modelId?: string | null;
  thoughtLevel?: string | null;
}): void {
  const previous = readHelperPreference();
  const next: HelperModelPreference = {
    ...(config?.modelId !== undefined
      ? config.modelId
        ? { modelId: config.modelId }
        : {}
      : previous?.modelId
        ? { modelId: previous.modelId }
        : {}),
    ...(config?.thoughtLevel !== undefined
      ? config.thoughtLevel
        ? { thoughtLevel: config.thoughtLevel }
        : {}
      : previous?.thoughtLevel
        ? { thoughtLevel: previous.thoughtLevel }
        : {}),
  };
  if (next.modelId || next.thoughtLevel) {
    writeOptionalStorage('local', storageKeys.helperPreference, JSON.stringify(next));
  } else {
    removeOptionalStorage('local', storageKeys.helperPreference);
  }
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
