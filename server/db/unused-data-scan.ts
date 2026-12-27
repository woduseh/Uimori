import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
// Node runs this worker directly from TypeScript in development.
import { ByteBoundedCache } from '../byte-bounded-cache.ts';
import { parseUndoModel, UndoFrame } from './undo-codec.ts';
import { readUndoRows } from './undo-history.ts';

type Node = { kind: string; id: string; revision?: number; body: unknown };
export type UnusedDataPlan = { hidden: { kind: string; id: string }[]; images: string[] };
const media =
  /\/api\/(assets|illustration-images|package-image-blobs|package-media-blobs)\/([A-Za-z0-9_.-]+)/gu;

export function imageDataHashes(value: unknown): string[] {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text?.match(/[a-f0-9]{64}/gu) ?? [];
}

type ReferenceVisitor = {
  id: (id: string) => void;
  hash: (hash: string) => void;
  illustration: (id: string) => void;
};

function scanReferences(value: unknown, visit: ReferenceVisitor): void {
  if (typeof value === 'string') {
    visit.id(value);
    if (/^[a-f0-9]{64}$/u.test(value)) visit.hash(value);
    for (const match of value.matchAll(media)) {
      if (match[1] === 'package-image-blobs' || match[1] === 'package-media-blobs')
        visit.hash(match[2]);
      else if (match[1] === 'assets') visit.id(match[2]);
      else visit.illustration(match[2]);
    }
  } else if (value && typeof value === 'object') {
    for (const item of Array.isArray(value) ? value : Object.values(value))
      scanReferences(item, visit);
  }
}

// Reuse only reference extraction. Reachability, revision validity and illustration
// lookups always run against the current snapshot. Undo seq and revision can be reused.
export class UndoReferenceCache {
  private readonly entries = new ByteBoundedCache<string>({
    maxBytes: 32 * 1024 * 1024,
    maxEntries: 8192,
  });
  private knownIds = new Set<string>();

  begin(ids: Iterable<string>) {
    const current = new Set(ids);
    // A string ignored on an earlier pass may now be a real library ID.
    for (const id of current) {
      if (!this.knownIds.has(id)) {
        this.entries.clear();
        break;
      }
    }
    this.knownIds = current;
  }

  scan(model: string | UndoFrame, visit: ReferenceVisitor) {
    const key =
      model instanceof UndoFrame ? model.key : createHash('sha256').update(model).digest('hex');
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      const [ids, hashes, illustrations] = JSON.parse(cached) as string[][];
      ids.forEach(visit.id);
      hashes.forEach(visit.hash);
      illustrations.forEach(visit.illustration);
      return;
    }
    const ids = new Set<string>(),
      hashes = new Set<string>(),
      illustrations = new Set<string>();
    const parsed = parseUndoModel(model);
    if (parsed === null) return;
    scanReferences(parsed, {
      id: (id) => {
        if (this.knownIds.has(id)) ids.add(id);
      },
      hash: (hash) => hashes.add(hash),
      illustration: (id) => illustrations.add(id),
    });
    ids.forEach(visit.id);
    hashes.forEach(visit.hash);
    illustrations.forEach(visit.illustration);
    // Detach regex substrings from potentially very large source strings.
    const refs = JSON.stringify([[...ids], [...hashes], [...illustrations]]);
    this.entries.set(key, refs, refs.length * 2);
  }
}

export function planUnusedData(db: DatabaseSync, cache?: UndoReferenceCache): UnusedDataPlan {
  const removedImages = new Set(
    db
      .prepare('SELECT hash FROM image_cleanup_candidates')
      .all()
      .map((row) => String(row.hash))
  );
  const hidden = new Set(
    db
      .prepare('SELECT kind,id FROM library_hidden')
      .all()
      .map((row) => `${row.kind}:${row.id}`)
  );
  const nodes = new Map<string, Node>();
  for (const row of db.prepare('SELECT kind,id,revision,body FROM versions').all())
    nodes.set(String(row.id), {
      kind: String(row.kind),
      id: String(row.id),
      revision: Number(row.revision),
      body: JSON.parse(String(row.body)),
    });
  for (const row of db.prepare('SELECT kind,id,body FROM provider_settings').all())
    nodes.set(String(row.id), {
      kind: String(row.kind),
      id: String(row.id),
      body: JSON.parse(String(row.body)),
    });
  for (const row of db.prepare('SELECT id,body FROM assets').all())
    nodes.set(String(row.id), {
      kind: 'asset',
      id: String(row.id),
      body: JSON.parse(String(row.body)),
    });
  const images = new Map(
    db
      .prepare('SELECT id,hash FROM illustration_images')
      .all()
      .map((row) => [String(row.id), String(row.hash)])
  );
  const hasTable = (name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  const selectTopUndoRevision = db.prepare(
    'SELECT saved_revision FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 1'
  );
  const selectUndoForResource = db.prepare(
    'SELECT seq,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC'
  );
  const selectEntityData = hasTable('narrative_entities')
    ? db.prepare(
        'SELECT summary_md,scene_brief_md,canon_detail_md,voice_profile_json,projection_json FROM narrative_entities WHERE content_id=?'
      )
    : null;
  const selectRelationData = hasTable('narrative_relations')
    ? db.prepare('SELECT summary_md,voice_hint_md FROM narrative_relations WHERE content_id=?')
    : null;
  const selectVoiceSeedData = hasTable('narrative_voice_seeds')
    ? db.prepare('SELECT text_md FROM narrative_voice_seeds WHERE content_id=?')
    : null;
  const selectEpistemicData = hasTable('narrative_epistemics')
    ? db.prepare('SELECT truth_md,reveal_condition_md FROM narrative_epistemics WHERE content_id=?')
    : null;
  const selectHolderData = hasTable('narrative_epistemic_holders')
    ? db.prepare(
        'SELECT perceived_md,observable_behavior_md,cover_story_md,permitted_clues_md FROM narrative_epistemic_holders WHERE content_id=?'
      )
    : null;
  const scanNarrativeGraph = (contentId: string, visitor: (value: unknown) => void) => {
    if (selectEntityData) {
      for (const row of selectEntityData.iterate(contentId)) {
        visitor(row.summary_md);
        visitor(row.scene_brief_md);
        visitor(row.canon_detail_md);
        visitor(row.voice_profile_json);
        visitor(row.projection_json);
      }
    }
    if (selectRelationData) {
      for (const row of selectRelationData.iterate(contentId)) {
        visitor(row.summary_md);
        visitor(row.voice_hint_md);
      }
    }
    if (selectVoiceSeedData) {
      for (const row of selectVoiceSeedData.iterate(contentId)) {
        visitor(row.text_md);
      }
    }
    if (selectEpistemicData) {
      for (const row of selectEpistemicData.iterate(contentId)) {
        visitor(row.truth_md);
        visitor(row.reveal_condition_md);
      }
    }
    if (selectHolderData) {
      for (const row of selectHolderData.iterate(contentId)) {
        visitor(row.perceived_md);
        visitor(row.observable_behavior_md);
        visitor(row.cover_story_md);
        visitor(row.permitted_clues_md);
      }
    }
  };
  const retained = new Set<string>(),
    hashes = new Set<string>(),
    queue: Node[] = [];
  const visitId = (id: string) => {
    const node = nodes.get(id);
    if (node && !retained.has(id)) {
      retained.add(id);
      queue.push(node);
    }
  };
  const visit: ReferenceVisitor = {
    id: visitId,
    hash: (hash) => hashes.add(hash),
    illustration: (id) => {
      const hash = images.get(id);
      if (hash) hashes.add(hash);
    },
  };
  const scan = (value: unknown) => scanReferences(value, visit);
  cache?.begin(nodes.keys());
  const scanUndo = (model: unknown) => {
    if (cache && (typeof model === 'string' || model instanceof UndoFrame))
      cache.scan(model, visit);
    else scan(parseUndoModel(model));
  };
  for (const key of ['theme-preferences', 'illustration-preset-preferences'] as const) {
    const row = db.prepare('SELECT value FROM app_metadata WHERE key=?').get(key);
    if (typeof row?.value === 'string') scan(JSON.parse(row.value));
  }
  for (const row of db.prepare('SELECT body AS value FROM bot_defaults').iterate())
    scan(JSON.parse(String(row.value)));
  for (const node of nodes.values()) if (!hidden.has(`${node.kind}:${node.id}`)) visitId(node.id);
  for (const [table, column] of [
    ['profiles', 'body'],
    ['prompt_workspace', 'body'],
    ['chat_author_notes', 'notes'],
    ['chat_variable_states', 'values_json'],
    ['illustration_settings', 'body'],
    ['illustration_references', 'body'],
    ['job_results', 'result'],
    ['jobs', 'input'],
  ]) {
    for (const row of db.prepare(`SELECT ${column} AS value FROM ${table}`).iterate())
      if (typeof row.value === 'string') scan(JSON.parse(row.value));
  }
  for (const [table, column] of [
    ['narrative_ledger_events', 'payload'],
    ['chat_turn_frame', 'defaults_json'],
    ['chat_turn_frame', 'direction_json'],
    ['scene_checkpoints', 'body'],
  ]) {
    if (!hasTable(table)) continue;
    for (const row of db.prepare(`SELECT ${column} AS value FROM ${table}`).iterate()) {
      if (typeof row.value !== 'string' || !row.value) continue;
      try {
        scan(JSON.parse(row.value));
      } catch {
        scan(row.value);
      }
    }
  }
  for (const sql of [
    'SELECT text AS value FROM sources',
    'SELECT request_text AS value FROM sources WHERE request_text IS NOT NULL',
    'SELECT text AS value FROM source_edits',
    'SELECT bot_id AS value FROM chat_organization',
    'SELECT hash AS value FROM library_folder_covers',
  ])
    for (const row of db.prepare(sql).iterate()) scan(row.value);
  for (const row of db.prepare('SELECT snapshot,status FROM runs').iterate()) {
    const snapshot = JSON.parse(String(row.snapshot));
    scan(snapshot.requestImages);
    if (row.status === 'queued' || row.status === 'running') scan(snapshot);
    else {
      scan(snapshot.messageChanges);
      scan(snapshot.nativeRisuAuthored);
    }
  }
  for (const row of db.prepare('SELECT hash FROM illustration_images').iterate())
    hashes.add(String(row.hash));
  for (const sql of [
    "SELECT body AS value FROM provider_connection_tests WHERE status='running'",
    "SELECT input AS value FROM illustration_jobs WHERE status IN ('queued','running')",
    `SELECT m.value AS value FROM illustration_jobs j
      JOIN app_metadata m ON m.key = 'illustration-research:' || json_extract(j.input, '$.research.packagesHash')
      WHERE j.status IN ('queued','running') AND json_valid(j.input)
        AND json_type(j.input, '$.research.packagesHash') = 'text'`,
  ])
    for (const row of db.prepare(sql).iterate())
      if (typeof row.value === 'string') scan(JSON.parse(row.value));
  for (const row of db
    .prepare("SELECT model FROM resource_undo_entries WHERE kind IN ('prompt-workspace','theme')")
    .iterate()) {
    scanUndo(row.model);
  }
  const checkpointPrefix = 'resource-checkpoint:';
  for (const row of db
    .prepare('SELECT key, value FROM app_metadata WHERE key >= ? AND key < ?')
    .iterate(checkpointPrefix, `${checkpointPrefix}\uffff`)) {
    const key = String(row.key);
    const rest = key.slice(checkpointPrefix.length);
    const first = rest.indexOf(':');
    const last = rest.lastIndexOf(':');
    if (first <= 0 || last <= first + 1) continue;
    const cpKind = rest.slice(0, first);
    let cpId: string;
    try {
      cpId = decodeURIComponent(rest.slice(first + 1, last));
    } catch {
      continue;
    }
    if (hidden.has(`${cpKind}:${cpId}`)) continue;
    try {
      const stored = JSON.parse(String(row.value)) as { payload?: unknown };
      if (typeof stored?.payload === 'string') {
        scanUndo(stored.payload);
      }
    } catch {}
  }
  while (queue.length) {
    const node = queue.pop()!;
    scan(node.body);
    if (node.kind === 'content') {
      scanNarrativeGraph(node.id, (raw) => {
        if (typeof raw !== 'string' || !raw) return;
        if (raw.startsWith('{') || raw.startsWith('[')) {
          try {
            scan(JSON.parse(raw));
            return;
          } catch {}
        }
        scan(raw);
      });
    }
    const topUndo =
      node.revision !== undefined
        ? (selectTopUndoRevision.get(node.kind, node.id) as { saved_revision?: number } | undefined)
        : undefined;
    if (node.revision === undefined || Number(topUndo?.saved_revision) === node.revision) {
      for (const row of readUndoRows(selectUndoForResource.iterate(node.kind, node.id))) {
        scanUndo(row.model);
      }
    }
  }
  const removedHidden: UnusedDataPlan['hidden'] = [];
  for (const key of hidden) {
    const separator = key.indexOf(':'),
      kind = key.slice(0, separator),
      id = key.slice(separator + 1);
    if (retained.has(id)) continue;
    for (const hash of imageDataHashes(nodes.get(id)?.body)) removedImages.add(hash);
    if (kind === 'content') {
      scanNarrativeGraph(id, (raw) => {
        for (const hash of imageDataHashes(raw)) removedImages.add(hash);
      });
    }
    removedHidden.push({ kind, id });
  }
  return { hidden: removedHidden, images: [...removedImages].filter((hash) => !hashes.has(hash)) };
}

if (!isMainThread && workerData?.unusedDataPath) {
  const cache = new UndoReferenceCache();
  parentPort!.on('message', () => {
    const db = new DatabaseSync(String(workerData.unusedDataPath), { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN');
      parentPort!.postMessage({ plan: planUnusedData(db, cache) });
    } catch {
      parentPort!.postMessage({ error: true });
    } finally {
      db.close();
    }
  });
}
