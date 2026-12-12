import { type AcpHarness, type AcpScope, acpScopeKey } from '../../../core/acp.js';
import {
  readOptionalJson,
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

export type HelperHarnessModelPreference = {
  modelId?: string;
  thoughtLevel?: string;
};

export type HelperPreference = {
  harness: AcpHarness;
  models: Partial<Record<AcpHarness, HelperHarnessModelPreference>>;
};

function isHarness(value: unknown): value is AcpHarness {
  return value === 'agy' || value === 'codex' || value === 'claude';
}

export function selectedAcpSession(scope: AcpScope): string | null {
  return readOptionalStorage('local', storageKeys.helperSession(acpScopeKey(scope)));
}

export function rememberAcpSession(scope: AcpScope, sessionId: string | null): void {
  const key = storageKeys.helperSession(acpScopeKey(scope));
  if (sessionId) writeOptionalStorage('local', key, sessionId);
  else removeOptionalStorage('local', key);
}

export function readHelperPreference(): HelperPreference | null {
  const raw = readOptionalJson('local', storageKeys.helperPreference, null) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isHarness(obj.harness)) return null;
  const models: Partial<Record<AcpHarness, HelperHarnessModelPreference>> = {};
  if (obj.models && typeof obj.models === 'object' && !Array.isArray(obj.models)) {
    for (const [key, value] of Object.entries(obj.models as Record<string, unknown>)) {
      if (!isHarness(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      const modelId =
        typeof entry.modelId === 'string' && entry.modelId.trim()
          ? entry.modelId.trim()
          : undefined;
      const thoughtLevel =
        typeof entry.thoughtLevel === 'string' && entry.thoughtLevel.trim()
          ? entry.thoughtLevel.trim()
          : undefined;
      if (modelId || thoughtLevel) {
        models[key] = {
          ...(modelId ? { modelId } : {}),
          ...(thoughtLevel ? { thoughtLevel } : {}),
        };
      }
    }
  }
  return { harness: obj.harness, models };
}

export function rememberHelperPreference(
  harness: AcpHarness,
  config?: { modelId?: string | null; thoughtLevel?: string | null }
): void {
  const previous = readHelperPreference();
  const prevModel = previous?.models[harness];
  const nextEntry: HelperHarnessModelPreference = {
    ...(config?.modelId !== undefined
      ? config.modelId
        ? { modelId: config.modelId }
        : {}
      : prevModel?.modelId
        ? { modelId: prevModel.modelId }
        : {}),
    ...(config?.thoughtLevel !== undefined
      ? config.thoughtLevel
        ? { thoughtLevel: config.thoughtLevel }
        : {}
      : prevModel?.thoughtLevel
        ? { thoughtLevel: prevModel.thoughtLevel }
        : {}),
  };
  const next: HelperPreference = {
    harness,
    models: {
      ...(previous?.models ?? {}),
      ...(nextEntry.modelId || nextEntry.thoughtLevel ? { [harness]: nextEntry } : {}),
    },
  };
  writeOptionalStorage('local', storageKeys.helperPreference, JSON.stringify(next));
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
