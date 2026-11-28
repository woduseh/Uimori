import type { DatabaseSync } from 'node:sqlite';

export const PROMPT_WORKSPACE_UPDATED = 'prompt-workspace.updated';

export type PromptWorkspaceUpdate = { seq: number; at: string };

export function reserveEventSequence(db: DatabaseSync): number {
  const row = db.prepare('UPDATE event_sequence SET seq=seq+1 WHERE id=1 RETURNING seq').get() as {
    seq: number;
  };
  return Number(row.seq);
}

export function recordPromptWorkspaceUpdate(db: DatabaseSync): void {
  const seq = reserveEventSequence(db);
  const at = new Date().toISOString();
  db.prepare(
    'INSERT INTO prompt_workspace_state(id,seq,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET seq=excluded.seq,updated_at=excluded.updated_at'
  ).run(seq, at);
}

export function latestPromptWorkspaceUpdate(db: DatabaseSync): PromptWorkspaceUpdate | undefined {
  const row = db
    .prepare('SELECT seq,updated_at AS at FROM prompt_workspace_state WHERE id=1')
    .get() as { seq: number; at: string } | undefined;
  return row ? { seq: Number(row.seq), at: String(row.at) } : undefined;
}
