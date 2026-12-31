import { type AcpScope, acpScopeKey } from '../../../core/acp.js';
import {
  readOptionalJson,
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

export type AcpModelPreference = {
  modelId?: string;
  thoughtLevel?: string;
};

export function selectedAcpSession(scope: AcpScope): string | null {
  const scopeKey = acpScopeKey(scope);
  const selected = readOptionalStorage('local', storageKeys.helperSession(scopeKey));
  if (selected !== null || scope.kind !== 'library') return selected;
  return readOptionalStorage('local', storageKeys.helperSession(`library:${scopeKey}`));
}

export function rememberAcpSession(scope: AcpScope, sessionId: string | null): void {
  const scopeKey = acpScopeKey(scope);
  const key = storageKeys.helperSession(scopeKey);
  if (sessionId) {
    if (!writeOptionalStorage('local', key, sessionId)) return;
  } else {
    removeOptionalStorage('local', key);
  }
  // A later clear must not bring back the old selection.
  if (scope.kind === 'library')
    removeOptionalStorage('local', storageKeys.helperSession(`library:${scopeKey}`));
}

function readPreferenceEntry(raw: unknown): AcpModelPreference | null {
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

export function readAcpModelPreference(): AcpModelPreference | null {
  const raw = readOptionalJson('local', storageKeys.helperPreference, null) as unknown;
  return readPreferenceEntry(raw);
}

export function rememberAcpModelPreference(config?: {
  modelId?: string | null;
  thoughtLevel?: string | null;
}): void {
  const previous = readAcpModelPreference();
  const next: AcpModelPreference = {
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
