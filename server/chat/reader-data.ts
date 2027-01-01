import { createHash } from 'node:crypto';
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
) {
  const sources = new Set<string>();
  const illustrations = new Set<string>();
  const jobs = new Set<string>();
  const illustrationJobs = new Set<string>();
  for (const event of events) {
    if (event.kind === 'illustration-layout.updated') illustrations.add(event.entityId);
    if (event.kind.startsWith('source.')) sources.add(event.entityId);
    if (event.kind.startsWith('job.')) jobs.add(event.entityId);
    if (event.kind.startsWith('illustration.')) illustrationJobs.add(event.entityId);
  }
  // Translation revision is part of the source. Illustration progress is independent of both.
  for (const [table, ids, affected] of [
    ['jobs', jobs, sources],
    ['illustration_jobs', illustrationJobs, illustrations],
  ] as const) {
    if (!ids.size) continue;
    const rows = store.db
      .prepare(`SELECT source_revision FROM ${table}
        WHERE chat_id=? AND id IN (SELECT value FROM json_each(?))`)
      .all(chatId, JSON.stringify([...ids])) as { source_revision: string }[];
    for (const row of rows) affected.add(row.source_revision);
  }
  return { sources, illustrations };
}

export function readerJobIdsBatch(
  store: Pick<Store, 'db'>,
  sources: readonly { id: string; hash: string }[]
): Map<string, string[]> {
  const bySource = new Map<string, string[]>();
  if (!sources.length) return bySource;
  const hashBySource = new Map(sources.map((s) => [s.id, s.hash]));
  const rows = store.db
    .prepare(`SELECT j.id,j.source_revision,j.source_hash FROM jobs j
      WHERE j.source_revision IN (SELECT value FROM json_each(?))
        AND j.kind='translation'
        AND j.id=(
          SELECT id FROM jobs WHERE source_revision=j.source_revision AND source_hash=j.source_hash AND kind='translation'
          ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1
        )
      ORDER BY j.created_at,j.id`)
    .all(JSON.stringify(sources.map((s) => s.id))) as {
    id: string;
    source_revision: string;
    source_hash: string;
  }[];
  for (const row of rows) {
    if (row.source_hash !== hashBySource.get(row.source_revision)) continue;
    const list = bySource.get(row.source_revision) ?? [];
    list.push(row.id);
    bySource.set(row.source_revision, list);
  }
  return bySource;
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 12);
}

function narrativeLedgerRevisionsBySource(
  store: Pick<Store, 'db'>,
  chatId: string,
  sourceIds: readonly string[],
  chain?: readonly string[]
): Map<string, string> {
  const out = new Map<string, string>();
  if (!sourceIds.length) return out;
  // Empty ledgers are common. Avoid expanding a potentially long ancestry list
  // into SQLite just to discover that there is nothing to hash.
  if (
    !store.db.prepare('SELECT 1 FROM narrative_ledger_events WHERE chat_id=? LIMIT 1').get(chatId)
  )
    return out;

  const requested = new Set(sourceIds);
  let prefix: readonly string[] | undefined;
  if (chain) {
    const remaining = new Set(requested);
    for (const [index, id] of chain.entries()) {
      remaining.delete(id);
      if (!remaining.size) {
        prefix = chain.slice(0, index + 1);
        break;
      }
    }
  }
  // Separate the root from the branch so each can use its partial sequence index.
  const select = `SELECT source_id AS sourceId, id, seq, op, status, payload
       FROM narrative_ledger_events WHERE chat_id=?`;
  const query = prefix
    ? `${select} AND source_id IS NULL UNION ALL
       ${select} AND source_id IS NOT NULL AND source_id IN (SELECT value FROM json_each(?))`
    : select;
  const rows = store.db
    .prepare(`${query} ORDER BY seq, id`)
    .all(chatId, ...(prefix ? [chatId, JSON.stringify(prefix)] : [])) as {
    sourceId: string | null;
    id: string;
    seq: number;
    op: string;
    status: string;
    payload: string;
  }[];
  if (!rows.length) return out;

  const eventsBySource = new Map<string | null, string[]>();
  for (const row of rows) {
    const key = row.sourceId ?? null;
    const entry = `${row.id}\0${row.seq}\0${row.op}\0${row.status}\0${row.payload}`;
    const list = eventsBySource.get(key);
    if (list) list.push(entry);
    else eventsBySource.set(key, [entry]);
  }

  const rootEvents = eventsBySource.get(null);
  const rootStamp = rootEvents ? shortHash(rootEvents.join('\n')) : '0';

  if (prefix) {
    let currentStamp = rootStamp;
    for (const nodeId of prefix) {
      const nodeEvents = eventsBySource.get(nodeId);
      if (nodeEvents) {
        currentStamp = shortHash(`${currentStamp}\n${nodeId}\n${nodeEvents.join('\n')}`);
      }
      if (requested.has(nodeId)) out.set(nodeId, currentStamp);
    }
    return out;
  }

  // Fallback for arbitrary or non-chain source sets: walk parent links from sources table.
  const parentRows = store.db
    .prepare('SELECT id, parent_revision AS parentRevision FROM sources WHERE chat_id=?')
    .all(chatId) as { id: string; parentRevision: string | null }[];
  const parentById = new Map(parentRows.map((row) => [row.id, row.parentRevision]));
  const stampThroughCache = new Map<string, string>();

  const computeStampThrough = (id: string, visiting = new Set<string>()): string => {
    const cached = stampThroughCache.get(id);
    if (cached !== undefined) return cached;
    const parent = parentById.get(id) ?? null;
    let baseStamp = rootStamp;
    if (parent && !visiting.has(parent)) {
      visiting.add(id);
      baseStamp = computeStampThrough(parent, visiting);
    }
    const nodeEvents = eventsBySource.get(id);
    const stamp = nodeEvents
      ? shortHash(`${baseStamp}\n${id}\n${nodeEvents.join('\n')}`)
      : baseStamp;
    stampThroughCache.set(id, stamp);
    return stamp;
  };

  for (const id of sourceIds) {
    out.set(id, computeStampThrough(id));
  }
  return out;
}

export function readerPresentationRevisions(
  store: Pick<Store, 'db' | 'profiles'>,
  chatId: string,
  sourceIds: string[],
  profile?: ChatProfile,
  chatSettings?: Settings,
  chain?: readonly string[]
): Record<string, string> {
  const ids = JSON.stringify(sourceIds);
  const shared = store.db
    .prepare(`SELECT MAX(revision) AS revision FROM (
      SELECT COALESCE(MAX(seq),0) AS revision FROM events WHERE chat_id=? AND kind GLOB 'asset.*'
      UNION ALL SELECT COALESCE(MAX(seq),0) FROM events WHERE chat_id=? AND kind IN ('profile.updated','prompt-workspace.updated','chat.variables.changed','source.deleted')
      UNION ALL SELECT ?
    )`)
    .get(chatId, chatId, latestPromptWorkspaceUpdate(store.db)?.seq ?? 0) as {
    revision: number;
  };
  const disabledScenes = store.db
    .prepare(
      `SELECT sc.source_id AS sourceId FROM scene_context sc
       JOIN sources s ON s.id = sc.source_id
       WHERE s.chat_id = ? AND sc.scene_enabled = 0
       ORDER BY sc.source_id`
    )
    .all(chatId) as { sourceId: string }[];
  const disabledScenesStamp = disabledScenes.length
    ? shortHash(disabledScenes.map((row) => row.sourceId).join('\n'))
    : '0';
  const ledgerBySource = narrativeLedgerRevisionsBySource(store, chatId, sourceIds, chain);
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
      `${shared.revision}:${disabledScenesStamp}:${ledgerBySource.get(id) ?? '0'}:${head}:${ownBySource.get(id) ?? 0}:${assetsFlag}`,
    ])
  );
}

function headDependent(
  store: Pick<Store, 'db' | 'profiles'>,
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
  return store.profiles.hasNativeRisuAttachments(chatId, profile);
}
