import type { DatabaseSync } from 'node:sqlite';
import {
  recordPromptWorkspaceUpdate,
  reserveEventSequence,
} from './library/prompt-workspace-events.js';

function appendProfileUpdatedEvents(db: DatabaseSync, chatIds: string[], at: string) {
  if (!chatIds.length) return;
  const insert = db.prepare('INSERT INTO events(seq,chat_id,kind,entity_id,at) VALUES(?,?,?,?,?)');
  for (const chatId of chatIds) {
    insert.run(reserveEventSequence(db), chatId, 'profile.updated', chatId, at);
  }
}

export function recordContentProfileEvents(db: DatabaseSync, kind: string, id: string): void {
  const at = new Date().toISOString();
  if (kind === 'prompt-preset') {
    const selected = db
      .prepare(`SELECT 1 FROM prompt_workspace WHERE id=1 AND
      (json_extract(body,'$.main.presetId')=? OR json_extract(body,'$.translation.presetId')=?)`)
      .get(id, id);
    if (selected) {
      db.prepare(
        `UPDATE prompt_workspace SET body=json_set(body,'$.revision',json_extract(body,'$.revision')+1) WHERE id=1`
      ).run();
      recordPromptWorkspaceUpdate(db);
    }
    const chatIds = (
      db
        .prepare(
          `SELECT chat_id FROM profiles
          WHERE json_extract(body,'$.pinned.mainPromptPresetId')=? ORDER BY chat_id`
        )
        .all(id) as { chat_id: string }[]
    ).map((row) => String(row.chat_id));
    appendProfileUpdatedEvents(db, chatIds, at);
    return;
  }
  const chatIds = (
    db
      .prepare(`WITH RECURSIVE affected(id) AS (
        SELECT ?
        UNION
        SELECT v.id FROM versions v
          JOIN json_each(
            COALESCE(
              json_extract(v.body,'$.package.modules'),
              json_extract(v.body,'$.work.modules'),
              json_extract(v.body,'$.persona.modules'),
              json_extract(v.body,'$.module.modules'),
              '[]'
            )
          ) m
          JOIN affected a ON json_extract(m.value,'$.id')=a.id WHERE v.kind='content'
      )
      SELECT p.chat_id FROM profiles p
      WHERE EXISTS (SELECT 1 FROM json_each(p.body,'$.packageAttachments') r
        JOIN affected a ON json_extract(r.value,'$.id')=a.id)
      ORDER BY p.chat_id`)
      .all(id) as { chat_id: string }[]
  ).map((row) => String(row.chat_id));
  appendProfileUpdatedEvents(db, chatIds, at);
}
