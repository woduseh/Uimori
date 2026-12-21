import { createHash } from 'node:crypto';
import type { ChatProfile } from '../../core/product.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import type { Settings } from '../../core/types.js';
import type { Store } from '../store.js';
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
  const rows = store.db
    .prepare(
      `SELECT source_id AS sourceId, id, seq, op, status, payload
       FROM narrative_ledger_events
       WHERE chat_id=?
       ORDER BY seq, id`
    )
    .all(chatId) as {
    sourceId: string | null;
    id: string;
    seq: number;
    op: string;
    status: string;
    payload: string;
  }[];
  if (!rows.length) {
    for (const id of sourceIds) out.set(id, '0');
    return out;
  }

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

  if (chain?.length) {
    const chainSet = new Set(chain);
    if (sourceIds.every((id) => chainSet.has(id))) {
      let currentStamp = rootStamp;
      for (const nodeId of chain) {
        const nodeEvents = eventsBySource.get(nodeId);
        if (nodeEvents) {
          currentStamp = shortHash(`${currentStamp}\n${nodeId}\n${nodeEvents.join('\n')}`);
        }
        if (sourceIds.includes(nodeId)) out.set(nodeId, currentStamp);
      }
      return out;
    }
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

export type ReaderPresentationRevisionsOptions = {
  workspaceSeq?: number;
  assetEventSeq?: number;
  sharedEventSeq?: number;
  sourceEventSeq?: number;
  frameDefaultsJson?: string | null;
  hasNarrativeLedger?: boolean;
  hasNativeRisu?: boolean;
  allowBotAssets?: boolean;
  ownBySource?: ReadonlyMap<string, number>;
};

export function readerPresentationRevisions(
  store: Pick<Store, 'db' | 'product'>,
  chatId: string,
  sourceIds: string[],
  profile?: ChatProfile,
  chatSettings?: Settings,
  chain?: readonly string[],
  options?: ReaderPresentationRevisionsOptions
): Record<string, string> {
  const ids = JSON.stringify(sourceIds);
  let sharedRevision: number;
  let sourceEventSeq: number;
  let frameDefaultsJson: string | null | undefined;

  if (
    options?.assetEventSeq !== undefined &&
    options?.sharedEventSeq !== undefined &&
    options?.sourceEventSeq !== undefined &&
    options?.workspaceSeq !== undefined &&
    options?.frameDefaultsJson !== undefined
  ) {
    sharedRevision = Math.max(options.assetEventSeq, options.sharedEventSeq, options.workspaceSeq);
    sourceEventSeq = options.sourceEventSeq;
    frameDefaultsJson = options.frameDefaultsJson;
  } else {
    const row = store.db
      .prepare(
        `SELECT
          COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=? AND kind GLOB 'asset.*'),0) AS assetSeq,
          COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=? AND kind IN ('profile.updated','prompt-workspace.updated','chat.variables.changed','source.deleted')),0) AS sharedSeq,
          COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=? AND kind GLOB 'source.*'),0) AS sourceSeq,
          COALESCE((SELECT seq FROM prompt_workspace_state WHERE id=1),0) AS wsSeq,
          (SELECT defaults_json FROM chat_turn_frame WHERE chat_id=?) AS defaultsJson`
      )
      .get(chatId, chatId, chatId, chatId) as {
      assetSeq: number;
      sharedSeq: number;
      sourceSeq: number;
      wsSeq: number;
      defaultsJson: string | null;
    };
    const wsSeq = options?.workspaceSeq ?? Number(row.wsSeq ?? 0);
    sharedRevision = Math.max(Number(row.assetSeq ?? 0), Number(row.sharedSeq ?? 0), wsSeq);
    sourceEventSeq = Number(row.sourceSeq ?? 0);
    frameDefaultsJson = row.defaultsJson;
  }

  const rawDefaults = frameDefaultsJson?.trim();
  const frameDefaultsStamp = rawDefaults && rawDefaults !== '{}' ? shortHash(rawDefaults) : '0';
  const ledgerBySource =
    options?.hasNarrativeLedger === false
      ? new Map<string, string>()
      : narrativeLedgerRevisionsBySource(store, chatId, sourceIds, chain);
  const isHeadDependent =
    options?.hasNativeRisu !== undefined
      ? options.hasNativeRisu
      : headDependent(store, chatId, ids, profile);
  const head = isHeadDependent ? sourceEventSeq : 0;

  let ownBySource: ReadonlyMap<string, number>;
  if (options?.ownBySource !== undefined) {
    ownBySource = options.ownBySource;
  } else {
    const own = store.db
      .prepare(`SELECT entity_id AS sourceId,MAX(seq) AS revision FROM events
        WHERE chat_id=? AND kind GLOB 'source.*' AND entity_id IN (SELECT value FROM json_each(?))
        GROUP BY entity_id`)
      .all(chatId, ids) as { sourceId: string; revision: number }[];
    ownBySource = new Map(own.map((row) => [row.sourceId, row.revision]));
  }

  let assetsFlag: 0 | 1;
  if (options?.allowBotAssets !== undefined) {
    assetsFlag = options.allowBotAssets ? 1 : 0;
  } else {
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
    assetsFlag = effectiveSettings
      ? botAssetsEnabled(resolveRunSettings(store.db, effectiveSettings))
        ? 1
        : 0
      : 1;
  }

  return Object.fromEntries(
    sourceIds.map((id) => [
      id,
      `${sharedRevision}:${frameDefaultsStamp}:${ledgerBySource.get(id) ?? '0'}:${head}:${ownBySource.get(id) ?? 0}:${assetsFlag}`,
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
