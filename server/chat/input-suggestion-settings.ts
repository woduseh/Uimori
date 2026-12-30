import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import {
  personalWorkspaceEndpoints as endpoints,
  type InputSuggestionEffort,
  type InputSuggestionModelSource,
  type InputSuggestionSettings,
  type InputSuggestionStats,
  type InputSuggestionVoiceScope,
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

const DEFAULT_EFFORT: InputSuggestionEffort = 'preset';
const DEFAULT_VOICE_SCOPE: InputSuggestionVoiceScope = 'workspace';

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

function normalizeStoredSettings(raw: unknown): InputSuggestionSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      revision: 0,
      mode: 'off',
      modelSource: 'follow-main',
      model: null,
      effort: DEFAULT_EFFORT,
      voiceScope: DEFAULT_VOICE_SCOPE,
      timeoutSeconds: null,
      examples: [],
    };
  }
  const obj = raw as Record<string, unknown>;
  const model = obj.model ?? null;
  const modelSource: InputSuggestionModelSource =
    obj.modelSource === 'follow-main' || obj.modelSource === 'custom'
      ? obj.modelSource
      : model !== null
        ? 'custom'
        : 'follow-main';
  return settingsSchema.parse({
    revision: obj.revision ?? 0,
    mode: obj.mode ?? 'off',
    modelSource,
    model: modelSource === 'custom' ? model : null,
    effort: obj.effort ?? DEFAULT_EFFORT,
    voiceScope: obj.voiceScope ?? DEFAULT_VOICE_SCOPE,
    timeoutSeconds: obj.timeoutSeconds ?? null,
    examples: obj.examples ?? [],
  });
}

export function inputSuggestionSettings(db: DatabaseSync): InputSuggestionSettings {
  return normalizeStoredSettings(read(db, SETTINGS));
}

export function saveInputSuggestionSettings(
  store: Store,
  { expectedRevision, ...values }: UpdateInputSuggestionSettings
): InputSuggestionSettings {
  return store.transaction(() => {
    const previous = inputSuggestionSettings(store.db);
    if (expectedRevision !== undefined) assertRevision(previous.revision, expectedRevision);
    const modelSource: InputSuggestionModelSource =
      values.modelSource ?? (values.model ? 'custom' : previous.modelSource);
    const model = modelSource === 'custom' ? values.model : null;
    if (values.mode !== 'off' && modelSource === 'custom' && !model)
      throw new AppError(400, 'MODEL_REQUIRED', { role: 'inputSuggestion' });
    if (modelSource === 'custom') {
      assertModelSelection(store.product, model, previous.model);
    }
    const next: InputSuggestionSettings = {
      revision: previous.revision + 1,
      mode: values.mode,
      modelSource,
      model,
      effort: values.effort ?? previous.effort,
      voiceScope: values.voiceScope ?? previous.voiceScope,
      timeoutSeconds:
        values.timeoutSeconds !== undefined ? values.timeoutSeconds : previous.timeoutSeconds,
      examples: values.examples,
    };
    write(store.db, SETTINGS, next);
    store.invalidated('settings');
    return next;
  });
}

export function clearHiddenSuggestionModel(store: Store) {
  const current = inputSuggestionSettings(store.db);
  if (
    current.modelSource === 'custom' &&
    current.model &&
    store.product.isHidden('model', current.model.id)
  ) {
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
