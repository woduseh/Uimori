import { createHash, randomUUID } from 'node:crypto';
import { splitSource, validateSourceIdentity } from '../../core/source-blocks.js';
import type { RunSnapshot } from '../../core/types.js';
import { AppError } from '../app-errors.js';
import { HttpError } from '../request-validation.js';
import type { Source, Store } from '../store.js';
import {
  assertNoActiveRuns,
  captureSceneCheckpointInTransaction,
  ensureSceneCheckpointInTransaction,
  inheritSceneCheckpointInTransaction,
  restoreSceneCheckpointInTransaction,
  ROOT_SCENE_CHECKPOINT_ID,
} from './scene-tree.js';
import { editSource } from './source-editing.js';

const SOURCE_HASH_PATTERN = /^[a-f0-9]{64}$/u;

export type SourceHistoryMeta = {
  revision: string;
  parentRevision: string | null;
  contentHash: string;
  sceneEnabled: boolean;
};
type SourceMetaRow = {
  id: string;
  chatId: string | null;
  parentRevision: string | null;
  hash: string | null;
  editedHash: string | null;
  sceneEnabled: number | null;
};

function toSourceHistoryMeta(source: SourceMetaRow): SourceHistoryMeta {
  if (!source.chatId || !source.hash || !SOURCE_HASH_PATTERN.test(source.hash)) {
    throw new Error('SOURCE_IDENTITY_INVALID');
  }
  if (source.editedHash !== null && !SOURCE_HASH_PATTERN.test(source.editedHash)) {
    throw new Error('SOURCE_IDENTITY_INVALID');
  }
  return {
    revision: source.id,
    parentRevision: source.parentRevision,
    contentHash: source.editedHash ?? source.hash,
    sceneEnabled: source.sceneEnabled !== 0,
  };
}
export type PinCandidateScene = {
  id: string;
  text: string;
  hash: string;
};
type Row = Record<string, any>;
type SourceRow = {
  id: string;
  chatId: string;
  runId: string | null;
  parentRevision: string | null;
  text: string;
  hash: string;
  createdAt: string;
  requestText: string | null;
  isOpening: number | null;
  editText: string | null;
  editHash: string | null;
  editRevision: number | null;
  translationRevision: number | null;
};

const SOURCE_SELECT = `SELECT s.id, s.chat_id AS chatId, s.run_id AS runId, s.parent_revision AS parentRevision,
  s.text, s.hash, s.created_at AS createdAt, s.request_text AS requestText, s.is_opening AS isOpening,
  e.text AS editText, e.hash AS editHash, e.revision AS editRevision,
  COALESCE(
    (SELECT j.revision FROM jobs j WHERE j.source_revision=s.id AND j.kind='translation'
      AND j.source_hash=COALESCE(e.hash,s.hash)
      ORDER BY j.revision DESC, j.created_at DESC, j.id DESC LIMIT 1),
    (SELECT j.revision FROM jobs j WHERE j.source_revision=s.id AND j.kind='translation'
      ORDER BY j.revision DESC, j.created_at DESC, j.id DESC LIMIT 1)
  ) AS translationRevision
 FROM sources s
 LEFT JOIN source_edits e ON e.source_id=s.id
   AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id)`;

export class SourceStore {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  get db() {
    return this.store.db;
  }
  private mapRow(row: SourceRow): Source {
    const base: Source = {
      id: row.id,
      chatId: row.chatId,
      runId: row.runId,
      parentRevision: row.parentRevision,
      ...(row.requestText !== null && row.requestText !== undefined
        ? { requestText: row.requestText }
        : {}),
      ...(row.isOpening ? { isOpening: true } : {}),
      text: row.editText !== null ? row.editText : row.text,
      hash: row.editHash !== null ? row.editHash : row.hash,
      createdAt: row.createdAt,
      editRevision: row.editRevision ?? 0,
      translationRevision: row.translationRevision ?? 0,
    };
    return { ...base, blocks: splitSource(base) };
  }
  private walkAncestryChain(head: string): { chatId: string; chainFromHead: string[] } {
    const headRow = this.store
      .stmt(
        `SELECT chat_id AS chatId FROM sources
         WHERE id = ? AND (run_id IS NULL OR EXISTS (SELECT 1 FROM runs r WHERE r.id = run_id))`
      )
      .get(head) as { chatId: string } | undefined;
    if (!headRow) throw new HttpError(404, 'Source not found');

    const edgeRows = this.store
      .stmt(
        `SELECT id, parent_revision AS parentRevision FROM sources
         WHERE chat_id = ? AND (run_id IS NULL OR EXISTS (SELECT 1 FROM runs r WHERE r.id = run_id))`
      )
      .all(headRow.chatId) as { id: string; parentRevision: string | null }[];
    const parentById = new Map<string, string | null>();
    for (const row of edgeRows) {
      parentById.set(row.id, row.parentRevision);
    }

    const chainFromHead: string[] = [];
    const seen = new Set<string>();
    let cursor: string | null = head;
    while (cursor !== null) {
      if (seen.has(cursor)) throw new HttpError(400, 'Source ancestry cycle');
      let nextParent: string | null;
      if (parentById.has(cursor)) {
        nextParent = parentById.get(cursor) ?? null;
      } else {
        const crossChat = this.store
          .stmt(
            `SELECT parent_revision AS parentRevision FROM sources
             WHERE id = ? AND (run_id IS NULL OR EXISTS (SELECT 1 FROM runs r WHERE r.id = run_id))`
          )
          .get(cursor) as { parentRevision: string | null } | undefined;
        if (!crossChat) throw new HttpError(404, 'Source not found');
        nextParent = crossChat.parentRevision;
      }
      seen.add(cursor);
      chainFromHead.push(cursor);
      cursor = nextParent;
    }

    return { chatId: headRow.chatId, chainFromHead };
  }
  history(head: string | null, recentVisible?: { maxScenes: number }): RunSnapshot['history'] {
    if (!head) return [];
    const { chainFromHead } = this.walkAncestryChain(head);
    // Limit after context exclusion, before fetching potentially long scene bodies.
    const orderedIds = recentVisible
      ? (
          this.store
            .stmt(`SELECT branch.value AS id FROM json_each(?) branch
            LEFT JOIN scene_context sc ON sc.source_id = branch.value
            WHERE sc.scene_enabled IS NOT 0 ORDER BY branch.key LIMIT ?`)
            .all(JSON.stringify(chainFromHead), recentVisible.maxScenes) as { id: string }[]
        )
          .map((row) => row.id)
          .reverse()
      : chainFromHead.reverse();
    const rows = this.store
      .stmt(`SELECT s.id,
        s.chat_id AS chatId,
        s.text,
        s.hash,
        e.text AS editedText,
        e.hash AS editedHash,
        sc.revision AS sceneControlRevision,
        sc.request_text AS sceneControlRequest,
        sc.request_enabled AS sceneControlRequestEnabled,
        sc.scene_enabled AS sceneControlSceneEnabled
      FROM sources s
      LEFT JOIN scene_context sc ON sc.source_id = s.id
      LEFT JOIN source_edits e ON e.source_id = s.id
        AND e.revision = (SELECT MAX(revision) FROM source_edits WHERE source_id = s.id)
      WHERE s.id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(orderedIds)) as {
      id: string;
      chatId: string | null;
      text: string | null;
      hash: string | null;
      editedText: string | null;
      editedHash: string | null;
      sceneControlRevision: number | null;
      sceneControlRequest: string | null;
      sceneControlRequestEnabled: number | null;
      sceneControlSceneEnabled: number | null;
    }[];
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const history: RunSnapshot['history'] = [];
    for (const id of orderedIds) {
      const source = rowById.get(id);
      if (!source) throw new HttpError(404, 'Source not found');
      if (
        !source.chatId ||
        !source.text?.trim() ||
        !source.hash ||
        !SOURCE_HASH_PATTERN.test(source.hash)
      )
        throw new Error('SOURCE_IDENTITY_INVALID');
      if (
        source.editedText !== null &&
        (!source.editedText.trim() ||
          !source.editedHash ||
          !SOURCE_HASH_PATTERN.test(source.editedHash))
      )
        throw new Error('SOURCE_IDENTITY_INVALID');
      history.push({
        ...(source.sceneControlRevision === null
          ? {}
          : {
              sceneContext: {
                revision: source.sceneControlRevision,
                requestText: source.sceneControlRequest,
                requestEnabled: source.sceneControlRequestEnabled !== 0,
                sceneEnabled: source.sceneControlSceneEnabled !== 0,
              },
            }),
        revision: source.id,
        text: source.editedText ?? source.text,
        ...(source.editedHash !== null && source.editedHash !== source.hash
          ? { contentHash: source.editedHash }
          : {}),
      });
    }
    return history;
  }
  historyMeta(head: string | null): SourceHistoryMeta[] {
    if (!head) return [];
    const { chainFromHead } = this.walkAncestryChain(head);
    const orderedIds = chainFromHead.slice().reverse();
    const rows = this.store
      .stmt(`SELECT s.id,
        s.chat_id AS chatId,
        s.parent_revision AS parentRevision,
        s.hash,
        (SELECT e.hash FROM source_edits e WHERE e.source_id = s.id ORDER BY e.revision DESC LIMIT 1) AS editedHash,
        sc.scene_enabled AS sceneEnabled
      FROM sources s
      LEFT JOIN scene_context sc ON sc.source_id = s.id
      WHERE s.id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(orderedIds)) as SourceMetaRow[];
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const history: SourceHistoryMeta[] = [];
    for (const id of orderedIds) {
      const source = rowById.get(id);
      if (!source) throw new HttpError(404, 'Source not found');
      history.push(toSourceHistoryMeta(source));
    }
    return history;
  }
  chatHistoryMetaLookup(chatId: string): (head: string | null) => SourceHistoryMeta[] {
    let byId: Map<string, SourceMetaRow> | undefined;
    return (head) => {
      if (!head) return [];
      if (!byId) {
        const rows = this.store
          .stmt(`SELECT s.id,
            s.chat_id AS chatId,
            s.parent_revision AS parentRevision,
            s.hash,
            (SELECT e.hash FROM source_edits e WHERE e.source_id = s.id ORDER BY e.revision DESC LIMIT 1) AS editedHash,
            sc.scene_enabled AS sceneEnabled
          FROM sources s
          LEFT JOIN scene_context sc ON sc.source_id = s.id
          WHERE s.chat_id = ?
            AND (s.run_id IS NULL OR EXISTS (SELECT 1 FROM runs r WHERE r.id = s.run_id))`)
          .all(chatId) as SourceMetaRow[];
        byId = new Map(rows.map((row) => [row.id, row]));
      }
      const chain: SourceHistoryMeta[] = [];
      const seen = new Set<string>();
      let cursor: string | null = head;
      while (cursor !== null) {
        if (seen.has(cursor)) throw new HttpError(400, 'Source ancestry cycle');
        const row = byId.get(cursor);
        if (!row) return this.historyMeta(head);
        seen.add(cursor);
        chain.push(toSourceHistoryMeta(row));
        cursor = row.parentRevision;
      }
      return chain.reverse();
    };
  }
  pinCandidates(head: string | null): PinCandidateScene[] {
    if (!head) return [];
    const { chainFromHead } = this.walkAncestryChain(head);
    const rows = this.store
      .stmt(`SELECT s.id,
        s.chat_id AS chatId,
        COALESCE(e.text, s.text) AS text,
        COALESCE(e.hash, s.hash) AS hash
      FROM sources s
      LEFT JOIN source_edits e ON e.source_id = s.id
        AND e.revision = (SELECT MAX(revision) FROM source_edits WHERE source_id = s.id)
      WHERE s.id IN (SELECT value FROM json_each(?))
        AND COALESCE(e.text, s.text) LIKE '%pin%'`)
      .all(JSON.stringify(chainFromHead)) as {
      id: string;
      chatId: string | null;
      text: string | null;
      hash: string | null;
    }[];
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const candidates: PinCandidateScene[] = [];
    for (const id of chainFromHead) {
      const row = rowById.get(id);
      if (!row) continue;
      if (!row.chatId || !row.text?.trim() || !row.hash || !SOURCE_HASH_PATTERN.test(row.hash)) {
        throw new Error('SOURCE_IDENTITY_INVALID');
      }
      candidates.push({
        id: row.id,
        text: row.text,
        hash: row.hash,
      });
    }
    return candidates;
  }
  latestCompletedTranslations(
    targets: readonly { sourceId: string; sourceHash: string }[]
  ): Map<string, string> {
    const result = new Map<string, string>();
    if (targets.length === 0) return result;
    const uniqueTargets = new Map<string, { sourceId: string; sourceHash: string }>();
    for (const target of targets) {
      if (!uniqueTargets.has(target.sourceId)) {
        uniqueTargets.set(target.sourceId, target);
      }
    }
    const rows = this.store
      .stmt(`WITH targets(source_id, source_hash) AS (
        SELECT json_extract(value, '$.sourceId'), json_extract(value, '$.sourceHash')
        FROM json_each(?)
      ),
      ranked AS (
        SELECT j.source_revision AS sourceId,
          j.status,
          r.result,
          ROW_NUMBER() OVER (
            PARTITION BY j.source_revision
            ORDER BY j.revision DESC, j.created_at DESC, j.id DESC
          ) AS rn
        FROM targets t
        JOIN jobs j
          ON j.source_revision = t.source_id
         AND j.kind = 'translation'
         AND j.source_hash = t.source_hash
        LEFT JOIN job_results r ON r.job_id = j.id
      )
      SELECT sourceId, result
      FROM ranked
      WHERE rn = 1 AND status = 'completed' AND result IS NOT NULL`)
      .all(JSON.stringify([...uniqueTargets.values()])) as {
      sourceId: string;
      result: string;
    }[];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.result) as { text?: unknown };
        if (typeof parsed?.text === 'string' && parsed.text.length > 0) {
          result.set(row.sourceId, parsed.text);
        }
      } catch {}
    }
    return result;
  }
  metadata(
    id: string
  ): Pick<Source, 'id' | 'chatId' | 'runId' | 'hash' | 'requestText' | 'isOpening'> {
    const row = this.store
      .stmt(`SELECT s.id,s.chat_id AS chatId,s.run_id AS runId,s.request_text AS requestText,s.is_opening AS isOpening,
        COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash) AS hash
        FROM sources s WHERE s.id=?`)
      .get(id) as
      | {
          id: string;
          chatId: string;
          runId: string | null;
          hash: string;
          requestText: string | null;
          isOpening: number | null;
        }
      | undefined;
    if (!row) throw new HttpError(404, 'Source not found');
    return {
      id: row.id,
      chatId: row.chatId,
      runId: row.runId,
      hash: row.hash,
      ...(row.requestText !== null ? { requestText: row.requestText } : {}),
      ...(row.isOpening ? { isOpening: true } : {}),
    };
  }
  writable(id: string): Source {
    const row = this.store.stmt(`${SOURCE_SELECT} WHERE s.id=?`).get(id) as SourceRow | undefined;
    if (!row) throw new AppError(409, 'REVISION_CONFLICT');
    return this.mapRow(row);
  }
  original(id: string): Source {
    const row = this.store
      .stmt(
        'SELECT id,chat_id AS chatId,run_id AS runId,parent_revision AS parentRevision,text,hash,created_at AS createdAt,request_text AS requestText,is_opening AS isOpening FROM sources WHERE id=?'
      )
      .get(id) as
      | (Omit<Source, 'isOpening'> & { createdAt: string; isOpening?: number | null })
      | undefined;
    if (!row) throw new HttpError(404, 'Source not found');
    const translation = this.store
      .stmt(
        "SELECT revision FROM jobs WHERE source_revision=? AND kind='translation' ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1"
      )
      .get(id) as Row | undefined;
    const base = {
      id: row.id,
      chatId: row.chatId,
      runId: row.runId,
      parentRevision: row.parentRevision,
      ...(row.requestText !== null && row.requestText !== undefined
        ? { requestText: row.requestText }
        : {}),
      ...(row.isOpening ? { isOpening: true } : {}),
      text: row.text,
      hash: row.hash,
      createdAt: row.createdAt,
      editRevision: 0,
      translationRevision: translation?.revision ?? 0,
    };
    return {
      ...base,
      blocks: splitSource(base),
    };
  }
  get(id: string): Source {
    const row = this.store.stmt(`${SOURCE_SELECT} WHERE s.id=?`).get(id) as SourceRow | undefined;
    if (!row) throw new HttpError(404, 'Source not found');
    return this.mapRow(row);
  }
  batch(ids: string[]): Source[] {
    if (!ids.length) return [];
    const rows = this.store
      .stmt(`${SOURCE_SELECT} WHERE s.id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as unknown as SourceRow[];
    const byId = new Map<string, Source>();
    for (const row of rows) byId.set(row.id, this.mapRow(row));
    return ids.map((id) => {
      const found = byId.get(id);
      if (!found) throw new HttpError(404, 'Source not found');
      return found;
    });
  }
  atHash(id: string, hash: string): Source {
    const original = this.original(id);
    if (original.hash === hash) return original;
    const edit = this.store
      .stmt(
        'SELECT text,hash,revision FROM source_edits WHERE source_id=? AND hash=? ORDER BY revision DESC LIMIT 1'
      )
      .get(id, hash) as Row | undefined;
    if (!edit) throw new HttpError(400, 'Unknown source content hash');
    const source = { ...original, text: edit.text, hash: edit.hash, editRevision: edit.revision };
    return { ...source, blocks: splitSource(source) };
  }
  edit(id: string, value: { text: string; expectedRevision?: number }): Source {
    return editSource(this.store, id, value);
  }
  createStandaloneInTransaction(
    chatId: string,
    input: {
      id?: string;
      text: string;
      requestText?: string | null;
      parentRevision?: string | null;
      isOpening?: boolean;
      advanceHead?: boolean;
      createdAt?: string;
      deferCheckpoints?: boolean;
    }
  ): Source {
    const chat = this.store.writableChat(chatId);
    const parentRevision =
      input.parentRevision !== undefined ? input.parentRevision : chat.headRevision;
    if (parentRevision !== null) {
      const parent = this.get(parentRevision);
      if (parent.chatId !== chatId) throw new HttpError(400, 'Parent source outside chat');
    }
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const hash = createHash('sha256').update(input.text).digest('hex');
    const requestText =
      typeof input.requestText === 'string' && input.requestText.length > 0
        ? input.requestText
        : null;
    const isOpening = input.isOpening === true ? 1 : 0;
    const candidate = {
      id,
      chatId,
      runId: null,
      parentRevision,
      text: input.text,
      hash,
      createdAt,
    };
    validateSourceIdentity(candidate);
    const shouldAdvanceHead = input.advanceHead !== false;
    const branchingFromOffHead = parentRevision !== chat.headRevision;
    if (shouldAdvanceHead) {
      assertNoActiveRuns(this.store, chatId);
    }
    if (!input.deferCheckpoints) {
      if (shouldAdvanceHead && branchingFromOffHead) {
        captureSceneCheckpointInTransaction(
          this.store,
          chatId,
          chat.headRevision ?? ROOT_SCENE_CHECKPOINT_ID
        );
        restoreSceneCheckpointInTransaction(this.store, chatId, parentRevision);
      } else {
        ensureSceneCheckpointInTransaction(
          this.store,
          chatId,
          parentRevision ?? ROOT_SCENE_CHECKPOINT_ID
        );
      }
    }
    this.store
      .stmt(
        'INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening) VALUES(?,?,NULL,?,?,?,?,?,?)'
      )
      .run(id, chatId, parentRevision, input.text, hash, createdAt, requestText, isOpening);
    if (shouldAdvanceHead) {
      this.store.stmt('UPDATE chats SET head_revision=? WHERE id=?').run(id, chatId);
      if (!input.deferCheckpoints) {
        captureSceneCheckpointInTransaction(this.store, chatId, id, {
          inheritWorkControlsFrom: parentRevision ?? null,
        });
      }
      if (branchingFromOffHead) {
        this.store.event(chatId, 'chat.branch-switched', id);
      }
    } else if (!input.deferCheckpoints) {
      if (branchingFromOffHead) {
        inheritSceneCheckpointInTransaction(this.store, chatId, id, parentRevision);
      } else {
        captureSceneCheckpointInTransaction(this.store, chatId, id, {
          inheritWorkControlsFrom: parentRevision ?? null,
        });
      }
    }
    this.store.event(chatId, 'source.ready', id);
    return this.get(id);
  }
  listForChat(chatId: string): Source[] {
    return (
      this.store
        .stmt(`${SOURCE_SELECT} WHERE s.chat_id=? ORDER BY s.created_at, s.id`)
        .all(chatId) as unknown as SourceRow[]
    ).map((row) => this.mapRow(row));
  }
}
