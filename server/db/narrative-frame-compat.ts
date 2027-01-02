import type { DatabaseSync } from 'node:sqlite';
import { mergeTurnDirections } from '../../core/narrative-ledger.js';

/** @deprecated 1.x migration marker for `chat_turn_frame.defaults_json.sceneOverrides` (v2.0 removal). */
export const SCENE_OVERRIDES_MIGRATION_MARKER = 'migration:scene-overrides-to-context:v1';

/**
 * @deprecated 1.x compatibility helper for legacy `sceneOverrides` (scheduled for v2.0 removal).
 * Never fall back to the full manuscript when a backup asks us to show
 * only a replacement text. Current frames can still omit that scene.
 */
export function normalizeStoredSceneOverride(rule: unknown): unknown {
  return rule && typeof rule === 'object' && 'kind' in rule && rule.kind === 'restricted'
    ? { kind: 'omitted' }
    : rule;
}

function isOmittedSceneOverride(rule: unknown): boolean {
  const normalized = normalizeStoredSceneOverride(rule);
  return Boolean(
    normalized &&
      typeof normalized === 'object' &&
      'kind' in normalized &&
      (normalized as { kind?: unknown }).kind === 'omitted'
  );
}

function disableMigratedScenesInContext(
  db: DatabaseSync,
  chatId: string,
  rawOverrides: unknown
): void {
  if (!rawOverrides || typeof rawOverrides !== 'object' || Array.isArray(rawOverrides)) return;
  const findSource = db.prepare('SELECT 1 FROM sources WHERE id=? AND chat_id=?');
  const upsertContext = db.prepare(
    `INSERT INTO scene_context(source_id, revision, request_text, request_enabled, scene_enabled)
     VALUES(?, 1, NULL, 1, 0)
     ON CONFLICT(source_id) DO UPDATE SET
       revision = CASE WHEN scene_context.scene_enabled = 0 THEN scene_context.revision ELSE scene_context.revision + 1 END,
       scene_enabled = 0`
  );
  for (const [sourceId, rule] of Object.entries(rawOverrides)) {
    if (isOmittedSceneOverride(rule) && findSource.get(sourceId, chatId)) {
      upsertContext.run(sourceId);
    }
  }
}

/**
 * @deprecated 1.x startup migration for `chat_turn_frame.defaults_json.sceneOverrides` (v2.0 removal).
 * Losslessly migrates legacy `sceneOverrides` (including `restricted`) into `scene_context.scene_enabled = 0`
 * while preserving existing `request_enabled`/`request_text` fields, then clears `sceneOverrides`.
 */
export function migrateSceneOverridesToContext(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT chat_id, defaults_json FROM chat_turn_frame
       WHERE json_valid(defaults_json)
         AND json_type(defaults_json, '$.sceneOverrides') IS NOT NULL`
    )
    .all() as { chat_id: string; defaults_json: string }[];
  if (!rows.length) return;

  const updateFrame = db.prepare('UPDATE chat_turn_frame SET defaults_json=? WHERE chat_id=?');
  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.defaults_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    disableMigratedScenesInContext(db, row.chat_id, parsed.sceneOverrides);
    const { sceneOverrides: _removed, ...rest } = parsed;
    const nextDefaultsJson = JSON.stringify(rest);
    if (nextDefaultsJson !== row.defaults_json) {
      updateFrame.run(nextDefaultsJson, row.chat_id);
    }
  }
}

/** @deprecated 1.x startup migration for legacy `sceneOverrides` (v2.0 removal). */
export function migrateSceneOverridesToContextOnce(db: DatabaseSync): void {
  const done = db
    .prepare('SELECT 1 FROM app_metadata WHERE key=?')
    .get(SCENE_OVERRIDES_MIGRATION_MARKER);
  if (done) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    migrateSceneOverridesToContext(db);
    db.prepare("INSERT OR IGNORE INTO app_metadata(key,value) VALUES(?,'1')").run(
      SCENE_OVERRIDES_MIGRATION_MARKER
    );
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// Project only live settings, leaving historical request identities and
// narrative receipts intact. Empty directions no longer own a branch head.
export function migrateNarrativeFrames(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT chat_id, head_source_id, defaults_json, direction_json FROM chat_turn_frame
       WHERE json_valid(defaults_json)
         AND (direction_json IS NULL OR direction_json='' OR json_valid(direction_json))`
    )
    .all();
  const update = db.prepare(
    'UPDATE chat_turn_frame SET head_source_id=?, defaults_json=?, direction_json=? WHERE chat_id=?'
  );
  for (const row of rows) {
    const parsedDefaults = JSON.parse(String(row.defaults_json)) as Record<string, unknown> | null;
    if (parsedDefaults && typeof parsedDefaults === 'object' && !Array.isArray(parsedDefaults)) {
      disableMigratedScenesInContext(db, String(row.chat_id), parsedDefaults.sceneOverrides);
    }
    const defaults = '{}';
    const raw = row.direction_json ? JSON.parse(String(row.direction_json)) : null;
    const retained = mergeTurnDirections({
      timeAnchor: raw?.timeAnchor,
      revealAuthorizations: raw?.revealAuthorizations,
    });
    const direction = retained ? JSON.stringify(retained) : null;
    const head = retained ? row.head_source_id : null;
    if (
      head !== row.head_source_id ||
      defaults !== row.defaults_json ||
      direction !== row.direction_json
    )
      update.run(head, defaults, direction, row.chat_id);
  }
}
