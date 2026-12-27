import type { DatabaseSync } from 'node:sqlite';
import { mergeTurnDirections } from '../../core/narrative-ledger.js';

// Never fall back to the full manuscript when a backup asks us to show
// only a replacement text. Current frames can still omit that scene.
export function normalizeStoredSceneOverride(rule: unknown): unknown {
  return rule && typeof rule === 'object' && 'kind' in rule && rule.kind === 'restricted'
    ? { kind: 'omitted' }
    : rule;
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
    const scenes = Object.entries(JSON.parse(String(row.defaults_json))?.sceneOverrides ?? {});
    const defaults = scenes.length
      ? JSON.stringify({
          sceneOverrides: Object.fromEntries(
            scenes.map(([id, rule]) => [id, normalizeStoredSceneOverride(rule)])
          ),
        })
      : '{}';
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
