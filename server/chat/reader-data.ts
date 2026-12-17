import type { ChatProfile } from '../../core/product.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import type { Settings } from '../../core/types.js';
import type { Store } from '../store.js';
import { latestPromptWorkspaceUpdate } from '../library/prompt-workspace-events.js';
import { resolveRunSettings } from './chat-generation-defaults.js';

type ReaderEvent = { kind: string; entityId: string };

export function changedReaderSources(
  store: Pick<Store, 'db'>,
  chatId: string,
  events: readonly ReaderEvent[]
): Set<string> {
  const changed = new Set<string>();
  const jobs = new Set<string>();
  const illustrations = new Set<string>();
  for (const event of events) {
    if (event.kind === 'illustration-layout.updated') changed.add(event.entityId);
    if (event.kind.startsWith('source.')) changed.add(event.entityId);
    if (event.kind.startsWith('job.')) jobs.add(event.entityId);
    if (event.kind.startsWith('illustration.')) illustrations.add(event.entityId);
  }
  for (const [table, ids] of [
    ['jobs', jobs],
    ['illustration_jobs', illustrations],
  ] as const) {
    if (!ids.size) continue;
    const rows = store.db
      .prepare(`SELECT source_revision FROM ${table}
        WHERE chat_id=? AND id IN (SELECT value FROM json_each(?))`)
      .all(chatId, JSON.stringify([...ids])) as { source_revision: string }[];
    for (const row of rows) changed.add(row.source_revision);
  }
  return changed;
}

export function readerJobIdsBatch(
  store: Pick<Store, 'db'>,
  sources: readonly { id: string; hash: string }[]
): Map<string, string[]> {
  const bySource = new Map<string, string[]>();
  if (!sources.length) return bySource;
  const hashBySource = new Map(sources.map((s) => [s.id, s.hash]));
  const rows = store.db
    .prepare(`SELECT j.id,j.source_revision,j.source_hash,j.kind FROM jobs j
      WHERE j.source_revision IN (SELECT value FROM json_each(?))
        AND j.kind!='status'
        AND (j.kind!='translation' OR j.id=(
          SELECT id FROM jobs WHERE source_revision=j.source_revision AND source_hash=j.source_hash AND kind='translation'
          ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1
        ))
      ORDER BY j.created_at,j.id`)
    .all(JSON.stringify(sources.map((s) => s.id))) as {
    id: string;
    source_revision: string;
    source_hash: string;
    kind: string;
  }[];
  for (const row of rows) {
    if (row.source_hash !== hashBySource.get(row.source_revision)) continue;
    const list = bySource.get(row.source_revision) ?? [];
    list.push(row.id);
    bySource.set(row.source_revision, list);
  }
  return bySource;
}

export function readerPresentationRevisions(
  store: Pick<Store, 'db' | 'product'>,
  chatId: string,
  sourceIds: string[],
  profile?: ChatProfile,
  chatSettings?: Settings
): Record<string, string> {
  const ids = JSON.stringify(sourceIds);
  const shared = store.db
    .prepare(`SELECT MAX(revision) AS revision FROM (
      SELECT COALESCE(MAX(seq),0) AS revision FROM events WHERE chat_id=? AND kind GLOB 'asset.*'
      UNION ALL SELECT COALESCE(MAX(seq),0) FROM events WHERE chat_id=? AND kind GLOB 'narrative.*'
      UNION ALL SELECT COALESCE(MAX(seq),0) FROM events WHERE chat_id=? AND kind IN ('profile.updated','prompt-workspace.updated','chat.variables.changed','source.deleted')
      UNION ALL SELECT ?
    )`)
    .get(chatId, chatId, chatId, latestPromptWorkspaceUpdate(store.db)?.seq ?? 0) as {
    revision: number;
  };
  const head = headDependent(store, chatId, ids, profile)
    ? (
        store.db
          .prepare(
            "SELECT COALESCE(MAX(seq),0) AS revision FROM events WHERE chat_id=? AND kind GLOB 'source.*'"
          )
          .get(chatId) as { revision: number }
      ).revision
    : 0;
  const own = store.db
    .prepare(`SELECT entity_id AS sourceId,MAX(seq) AS revision FROM events
      WHERE chat_id=? AND kind GLOB 'source.*' AND entity_id IN (SELECT value FROM json_each(?))
      GROUP BY entity_id`)
    .all(chatId, ids) as { sourceId: string; revision: number }[];
  const ownBySource = new Map(own.map((row) => [row.sourceId, row.revision]));
  let effectiveSettings = chatSettings;
  if (!effectiveSettings) {
    const chatRow = store.db.prepare('SELECT settings FROM chats WHERE id=?').get(chatId) as
      | { settings?: string }
      | undefined;
    if (chatRow?.settings) {
      try {
        effectiveSettings = JSON.parse(chatRow.settings) as Settings;
      } catch {}
    }
  }
  const assetsFlag = effectiveSettings
    ? botAssetsEnabled(resolveRunSettings(store.db, effectiveSettings))
      ? 1
      : 0
    : 1;
  return Object.fromEntries(
    sourceIds.map((id) => [
      id,
      `${shared.revision}:${head}:${ownBySource.get(id) ?? 0}:${assetsFlag}`,
    ])
  );
}

function headDependent(
  store: Pick<Store, 'db' | 'product'>,
  chatId: string,
  ids: string,
  profile?: ChatProfile
) {
  if (
    store.db
      .prepare(`SELECT 1 FROM sources s JOIN runs r ON r.id=s.run_id
        WHERE s.id IN (SELECT value FROM json_each(?)) AND instr(r.snapshot,'"nativeRisu')>0 LIMIT 1`)
      .get(ids)
  )
    return true;
  return store.product.hasNativeRisuAttachments(chatId, profile);
}
