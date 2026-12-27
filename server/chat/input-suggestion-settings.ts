import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import {
  personalWorkspaceEndpoints as endpoints,
  type InputSuggestionSettings,
  type InputSuggestionStats,
  type UpdateInputSuggestionSettings,
} from '#contracts';
import {
  personalWorkspaceOperations as operations,
  inputSuggestionSettings as settingsSchema,
  inputSuggestionStats as statsSchema,
} from '#contracts/operations';
import { AppError, assertRevision } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { assertModelSelection } from '../providers/provider-selection.js';
import type { Store } from '../store.js';

// Personal examples must stay out of writing snapshots, prompts and chat exports.
const SETTINGS = 'input-suggestion-settings';
const STATS = 'input-suggestion-stats';

function read(db: DatabaseSync, key: string) {
  const row = db.prepare('SELECT value FROM app_metadata WHERE key=?').get(key);
  return row ? JSON.parse(String(row.value)) : null;
}

function write(
  db: DatabaseSync,
  key: string,
  value: InputSuggestionSettings | InputSuggestionStats
) {
  db.prepare(
    'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).run(key, JSON.stringify(value));
}

export function inputSuggestionSettings(db: DatabaseSync): InputSuggestionSettings {
  const saved = read(db, SETTINGS);
  return saved === null
    ? { revision: 0, mode: 'off', model: null, examples: [] }
    : settingsSchema.parse(saved);
}

export function saveInputSuggestionSettings(
  store: Store,
  { expectedRevision, ...values }: UpdateInputSuggestionSettings
): InputSuggestionSettings {
  return store.transaction(() => {
    const previous = inputSuggestionSettings(store.db);
    if (expectedRevision !== undefined) assertRevision(previous.revision, expectedRevision);
    if (values.mode !== 'off' && !values.model)
      throw new AppError(400, 'MODEL_REQUIRED', { role: 'inputSuggestion' });
    assertModelSelection(store.product, values.model, previous.model);
    const next = { ...values, revision: previous.revision + 1 };
    write(store.db, SETTINGS, next);
    store.invalidated('settings');
    return next;
  });
}

export function clearHiddenSuggestionModel(store: Store) {
  const current = inputSuggestionSettings(store.db);
  if (current.model && store.product.isHidden('model', current.model.id)) {
    write(store.db, SETTINGS, {
      ...current,
      mode: 'off',
      model: null,
      revision: current.revision + 1,
    });
    store.invalidated('settings');
  }
}

function stats(db: DatabaseSync): InputSuggestionStats {
  const saved = read(db, STATS);
  return saved === null
    ? { shown: 0, sent: 0, edited: 0, dismissed: 0, discarded: 0 }
    : statsSchema.parse(saved);
}

export function inputSuggestionSettingsRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    endpoints.readInputSuggestionSettings,
    operations.readInputSuggestionSettings,
    () => inputSuggestionSettings(store.db)
  );
  registerEndpoint(
    app,
    endpoints.updateInputSuggestionSettings,
    operations.updateInputSuggestionSettings,
    (values) => saveInputSuggestionSettings(store, values)
  );
  registerEndpoint(
    app,
    endpoints.readInputSuggestionStats,
    operations.readInputSuggestionStats,
    () => stats(store.db)
  );
  registerEndpoint(
    app,
    endpoints.recordInputSuggestionEvent,
    operations.recordInputSuggestionEvent,
    ({ event }) =>
      store.transaction(() => {
        const next = stats(store.db);
        next[event]++;
        write(store.db, STATS, next);
        return next;
      })
  );
}
