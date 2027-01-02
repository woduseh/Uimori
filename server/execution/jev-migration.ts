import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  TYPESAFE_JUDGMENT_MODEL,
  judgmentPriceKey,
  type JudgmentPriceEntry,
} from '../../core/judgment-settings.js';
import { TYPESAFE_API_ENDPOINT, type Connection, type ModelPreset } from '../../core/product.js';
import type { Store } from '../store.js';

/** @deprecated Legacy standalone JEV settings key (auto-migrated to standard connections; v2.0 removal). */
export const LEGACY_JEV_SETTINGS_KEY = 'jev-settings';
/** @deprecated 1.x one-time JEV-to-connection migration marker (v2.0 removal). */
export const LEGACY_JEV_MIGRATION_KEY = 'migration:jev-to-connection:v1';

type LegacyJevMigrationReceipt = {
  connectionId: string;
  modelId: string;
};

function readMigrationReceipt(db: DatabaseSync): LegacyJevMigrationReceipt | null {
  const row = db
    .prepare('SELECT value FROM app_metadata WHERE key=?')
    .get(LEGACY_JEV_MIGRATION_KEY) as { value?: unknown } | undefined;
  if (!row || typeof row.value !== 'string') return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<LegacyJevMigrationReceipt>;
    if (typeof parsed.connectionId === 'string' && typeof parsed.modelId === 'string') {
      return { connectionId: parsed.connectionId, modelId: parsed.modelId };
    }
  } catch {
    // ignore malformed marker
  }
  return null;
}

/** @deprecated 1.x helper for legacy migrated JEV connection receipt (v2.0 removal). */
export function migratedJevConnectionId(db: DatabaseSync): string | null {
  return readMigrationReceipt(db)?.connectionId ?? null;
}

function readLegacyJevState(db: DatabaseSync): {
  apiKey?: string;
  hasSettingsRow: boolean;
  images: boolean;
  longContext: boolean;
} {
  const credRow = db.prepare("SELECT value FROM credentials WHERE id='jev'").get() as
    | { value?: unknown }
    | undefined;
  const apiKey =
    typeof credRow?.value === 'string' && credRow.value.trim().length > 0
      ? credRow.value
      : undefined;
  const settingsRow = db
    .prepare('SELECT value FROM app_metadata WHERE key=?')
    .get(LEGACY_JEV_SETTINGS_KEY) as { value?: unknown } | undefined;
  let images = false;
  let longContext = false;
  if (settingsRow && typeof settingsRow.value === 'string') {
    try {
      const parsed = JSON.parse(settingsRow.value) as {
        images?: unknown;
        longContext?: unknown;
      };
      images = parsed.images === true;
      longContext = parsed.longContext === true;
    } catch {
      // ignore malformed legacy settings
    }
  }
  return {
    ...(apiKey ? { apiKey } : {}),
    hasSettingsRow: Boolean(settingsRow),
    images,
    longContext,
  };
}

/**
 * Atomically and idempotently migrates legacy dedicated JEV data
 * (`credentials.id='jev'`, `app_metadata.key='jev-settings'`, and
 * `prompt_workspace.judgment.provider='typesafe'`) into a standard
 * `typesafe-systemone-v1` provider connection, a JEV model preset, and a
 * `typesafe-compatible` judgment selection without incrementing
 * `DATABASE_SCHEMA_VERSION`.
 */
export function migrateLegacyJevProvider(store: Store): LegacyJevMigrationReceipt | null {
  const existing = readMigrationReceipt(store.db);
  if (existing) return existing;

  const initial = readLegacyJevState(store.db);
  if (!initial.apiKey && !initial.images && !initial.longContext) return null;

  return store.transaction(() => {
    const inside = readMigrationReceipt(store.db);
    if (inside) return inside;

    const legacy = readLegacyJevState(store.db);
    if (!legacy.apiKey && !legacy.images && !legacy.longContext) return null;

    const liveConnections = store.product
      .all('connection')
      .filter((item) => item.protocol === 'typesafe-systemone-v1');
    let connection: Connection | undefined =
      liveConnections.find(
        (item) => item.endpoint.replace(/\/+$/u, '') === TYPESAFE_API_ENDPOINT
      ) ?? liveConnections[0];

    const allocateCredential = (value: string): string => {
      const reference = `API_${randomUUID().replaceAll('-', '')}`;
      store.credentials.set(reference, value);
      return reference;
    };

    if (!connection) {
      const credentialRef = legacy.apiKey ? allocateCredential(legacy.apiKey) : undefined;
      connection = store.product.saveInTransaction('connection', {
        title: 'TypeSafe AI',
        protocol: 'typesafe-systemone-v1',
        endpoint: TYPESAFE_API_ENDPOINT,
        ...(credentialRef ? { credentialRef } : {}),
        enabled: true,
        catalog: [],
        catalogError: null,
        catalogUpdatedAt: null,
      });
    } else if (legacy.apiKey && !connection.credentialRef) {
      const credentialRef = allocateCredential(legacy.apiKey);
      connection = store.product.saveInTransaction(
        'connection',
        { ...connection, credentialRef },
        connection.id,
        connection.revision
      );
    }

    const workspaceRow = store.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as
      | { body?: unknown }
      | undefined;
    const workspace =
      workspaceRow && typeof workspaceRow.body === 'string'
        ? (JSON.parse(workspaceRow.body) as Record<string, unknown>)
        : null;
    const rawPricing = Array.isArray(workspace?.judgmentPricing)
      ? (workspace.judgmentPricing as JudgmentPriceEntry[])
      : [];
    const legacyPricing = rawPricing.find(
      (entry) => entry?.provider === 'typesafe' && entry?.modelId === TYPESAFE_JUDGMENT_MODEL
    )?.pricing;

    const existingModel = store.product
      .all('model')
      .find(
        (item) => item.connectionId === connection!.id && item.modelId === TYPESAFE_JUDGMENT_MODEL
      );
    let model: ModelPreset;
    if (!existingModel) {
      model = store.product.saveInTransaction('model', {
        title: 'JEV',
        connectionId: connection.id,
        modelId: TYPESAFE_JUDGMENT_MODEL,
        maxOutputTokens: 256,
        temperature: null,
        ...(legacy.longContext ? { longContext: true } : {}),
        capabilityProtocol: 'typesafe-systemone-v1',
        enabled: true,
        ...(legacyPricing ? { pricing: structuredClone(legacyPricing) } : {}),
        source: { kind: 'catalog', catalogUpdatedAt: null },
      });
    } else if (legacy.longContext && existingModel.longContext !== true) {
      model = store.product.saveInTransaction(
        'model',
        { ...existingModel, longContext: true },
        existingModel.id,
        existingModel.revision
      );
    } else {
      model = existingModel;
    }

    if (workspace) {
      let workspaceChanged = false;
      const currentJudgment = workspace.judgment as { provider?: unknown } | undefined;
      if (currentJudgment === undefined || currentJudgment?.provider === 'typesafe') {
        workspace.judgment = {
          provider: 'typesafe-compatible',
          connectionId: connection.id,
          modelId: model.modelId,
          images: legacy.images,
          ...(legacy.longContext ? { longContext: true } : {}),
        };
        workspaceChanged = true;
      }

      if (rawPricing.some((entry) => entry?.provider === 'typesafe')) {
        const seenKeys = new Set<string>();
        const migratedPricing: JudgmentPriceEntry[] = [];
        for (const entry of rawPricing) {
          if (!entry || typeof entry !== 'object') continue;
          const nextEntry: JudgmentPriceEntry =
            entry.provider === 'typesafe'
              ? {
                  provider: 'typesafe-compatible',
                  connectionId: connection.id,
                  modelId: entry.modelId,
                  pricing: entry.pricing,
                }
              : entry;
          const key = judgmentPriceKey(nextEntry);
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          migratedPricing.push(nextEntry);
        }
        workspace.judgmentPricing = migratedPricing;
        workspaceChanged = true;
      }

      if (workspaceChanged) {
        store.db
          .prepare('UPDATE prompt_workspace SET body=? WHERE id=1')
          .run(JSON.stringify(workspace));
      }
    }

    if (legacy.apiKey) {
      store.db.prepare("DELETE FROM credentials WHERE id='jev'").run();
    }
    if (legacy.hasSettingsRow) {
      store.db.prepare('DELETE FROM app_metadata WHERE key=?').run(LEGACY_JEV_SETTINGS_KEY);
    }

    const receipt: LegacyJevMigrationReceipt = {
      connectionId: connection.id,
      modelId: model.id,
    };
    store.db
      .prepare(
        'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
      )
      .run(LEGACY_JEV_MIGRATION_KEY, JSON.stringify(receipt));
    return receipt;
  });
}
