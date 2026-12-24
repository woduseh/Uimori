import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import {
  personalWorkspaceEndpoints,
  type UpdateUserPreferences,
  type UserPreferences,
} from '#contracts';
import {
  personalWorkspaceOperations,
  userPreferences as userPreferencesSchema,
} from '#contracts/operations';
import { assertRevision } from './app-errors.js';
import { registerEndpoint } from './endpoint.js';
import type { Store } from './store.js';

const KEY = 'user-preferences';

export function readUserPreferences(db: DatabaseSync): UserPreferences {
  const row = db.prepare('SELECT value FROM app_metadata WHERE key=?').get(KEY);
  if (!row) return { revision: 0 };
  try {
    const parsed = userPreferencesSchema.safeParse(JSON.parse(String(row.value)));
    if (parsed.success) return parsed.data;
  } catch {
    // Ignore corrupted metadata and fall back to default state.
  }
  return { revision: 0 };
}

export function saveUserPreferences(
  store: Store,
  { expectedRevision, ...patch }: UpdateUserPreferences
): UserPreferences {
  return store.transaction(() => {
    const previous = readUserPreferences(store.db);
    if (expectedRevision !== undefined) assertRevision(previous.revision, expectedRevision);
    const next: UserPreferences = {
      ...previous,
      revision: previous.revision + 1,
      ...(patch.readability !== undefined ? { readability: patch.readability } : {}),
      ...(patch.readingLanguage !== undefined ? { readingLanguage: patch.readingLanguage } : {}),
      ...(patch.responseDisplay !== undefined ? { responseDisplay: patch.responseDisplay } : {}),
      ...(patch.illustrationsCollapsed !== undefined
        ? { illustrationsCollapsed: patch.illustrationsCollapsed }
        : {}),
      ...(patch.visualDensity !== undefined ? { visualDensity: patch.visualDensity } : {}),
      ...(patch.visualScale !== undefined ? { visualScale: patch.visualScale } : {}),
      ...(patch.workDesignEnabled !== undefined
        ? { workDesignEnabled: patch.workDesignEnabled }
        : {}),
      ...(patch.favoriteThemes !== undefined ? { favoriteThemes: patch.favoriteThemes } : {}),
      ...(patch.botTreeSort !== undefined ? { botTreeSort: patch.botTreeSort } : {}),
      ...(patch.botTreeOrder !== undefined ? { botTreeOrder: patch.botTreeOrder } : {}),
    };
    store.db
      .prepare(
        'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
      )
      .run(KEY, JSON.stringify(next));
    store.invalidated('settings');
    return next;
  });
}

export function userPreferenceRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.readUserPreferences,
    personalWorkspaceOperations.readUserPreferences,
    () => readUserPreferences(store.db)
  );
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.updateUserPreferences,
    personalWorkspaceOperations.updateUserPreferences,
    (input) => saveUserPreferences(store, input)
  );
}
