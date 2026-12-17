import { randomUUID } from 'node:crypto';
import { isNativeWorkContent } from '../../core/content-model.js';
import {
  canonicalTurnDirection,
  hasNonEmptyTurnDirection,
  mapLedgerPayloadTexts,
  mergeTurnDirections,
  replayNarrativeLedger,
  resolveEffectivePerspective,
  validateChatNarrativeDefaults,
  validateClaimId,
  validateLedgerKind,
  validateLedgerOp,
  validateLedgerOrigin,
  validateLedgerPayload,
  validateLedgerStatus,
  validateTurnDirection,
  type ChatNarrativeDefaults,
  type ChatTurnFrameState,
  type NarrativeLedgerEvent,
  type NarrativeLedgerKind,
  type NarrativeLedgerOp,
  type NarrativeLedgerOrigin,
  type NarrativeLedgerPayload,
  type NarrativeLedgerStatus,
  type NarrativeReceipt,
  type PerspectiveOverride,
  type ReplayedNarrativeState,
  type RevealAuthorization,
  type SceneVisibilityOverride,
  type TurnDirection,
} from '../../core/narrative-ledger.js';
import { ValidationError } from '../../core/validation-error.js';
import { AppError, validationAppError } from '../app-errors.js';
import { independentTextMedia } from '../chat/chat-media.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import { hasNarrativeGraph, readNarrativeGraph } from '../library/narrative-graph-store.js';
import type { Store } from '../store.js';
import {
  summarizeSceneWriterWriteback,
  type HeadWriterWritebackSummary,
} from './writer-writeback.js';

type Row = Record<string, unknown>;

function runValidated<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ValidationError) throw validationAppError(error);
    throw error;
  }
}

function mapEventRow(row: Row): NarrativeLedgerEvent {
  return {
    id: String(row.id),
    chatId: String(row.chat_id),
    sourceId: row.source_id === null || row.source_id === undefined ? null : String(row.source_id),
    sourceHash:
      row.source_hash === null || row.source_hash === undefined ? null : String(row.source_hash),
    seq: Number(row.seq),
    kind: String(row.kind) as NarrativeLedgerKind,
    op: String(row.op) as NarrativeLedgerOp,
    claimId: String(row.claim_id),
    supersedesEventId:
      row.supersedes_event_id === null || row.supersedes_event_id === undefined
        ? null
        : String(row.supersedes_event_id),
    status: String(row.status) as NarrativeLedgerStatus,
    origin: String(row.origin) as NarrativeLedgerOrigin,
    payload: JSON.parse(String(row.payload)) as NarrativeLedgerPayload,
    createdAt: String(row.created_at),
  };
}

export type AppendLedgerEventInput = {
  sourceId?: string | null;
  kind: NarrativeLedgerKind;
  op: NarrativeLedgerOp;
  claimId?: string;
  supersedesEventId?: string | null;
  status?: NarrativeLedgerStatus;
  origin?: NarrativeLedgerOrigin;
  payload: unknown;
};

export type UpdateLedgerEventInput = {
  op?: NarrativeLedgerOp;
  status?: NarrativeLedgerStatus;
  payload?: unknown;
  forceConfirmStale?: boolean;
};

export type UpdateTurnFrameInput = {
  defaults?: unknown;
  direction?: unknown;
  expectedHeadRevision?: string | null;
  expectedFrameRevision?: number;
};

export class NarrativeLedgerStore {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  private get db() {
    return this.store.db;
  }

  private assertEntityExists(contentId: string, entityId: string): void {
    const row = this.db
      .prepare('SELECT 1 FROM narrative_entities WHERE content_id=? AND id=?')
      .get(contentId, entityId);
    if (!row) throw new AppError(404, 'NARRATIVE_ENTITY_NOT_FOUND');
  }

  private assertEpistemicExists(contentId: string, epistemicId: string): void {
    const row = this.db
      .prepare('SELECT 1 FROM narrative_epistemics WHERE content_id=? AND id=?')
      .get(contentId, epistemicId);
    if (!row) throw new AppError(404, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
  }

  private assertRelationExists(contentId: string, relationId: string): void {
    const row = this.db
      .prepare('SELECT 1 FROM narrative_relations WHERE content_id=? AND id=?')
      .get(contentId, relationId);
    if (!row) throw new AppError(404, 'NARRATIVE_RELATION_NOT_FOUND');
  }

  private assertVisibilityRefs(
    contentId: string,
    visibility: { kind: string; entityIds?: string[]; secretId?: string } | undefined
  ): void {
    if (!visibility) return;
    if (visibility.kind === 'known-by' && visibility.entityIds) {
      for (const id of visibility.entityIds) this.assertEntityExists(contentId, id);
    } else if (visibility.kind === 'requires-secret' && visibility.secretId) {
      this.assertEpistemicExists(contentId, visibility.secretId);
    }
  }

  assertPayloadRefs(contentId: string, payload: NarrativeLedgerPayload): void {
    if (payload.kind === 'fact') {
      if (payload.subjectEntityId) this.assertEntityExists(contentId, payload.subjectEntityId);
      if (payload.locationId) this.assertEntityExists(contentId, payload.locationId);
      for (const id of payload.entityIds ?? []) this.assertEntityExists(contentId, id);
      if (payload.relationship)
        this.assertRelationExists(contentId, payload.relationship.relationId);
      this.assertVisibilityRefs(contentId, payload.visibility);
      return;
    }
    if (payload.kind === 'epistemic') {
      this.assertEpistemicExists(contentId, payload.epistemicId);
      this.assertEntityExists(contentId, payload.holderEntityId);
      return;
    }
    for (const id of payload.entityIds ?? []) this.assertEntityExists(contentId, id);
    this.assertVisibilityRefs(contentId, payload.visibility);
  }

  assertDefaultsRefs(contentId: string, defaults: ChatNarrativeDefaults): void {
    const focal = defaults.defaultPerspective?.focalEntityId;
    if (typeof focal === 'string') this.assertEntityExists(contentId, focal);
  }

  assertTurnDirectionRefs(contentId: string, direction: TurnDirection): void {
    for (const id of direction.includeIds ?? []) this.assertEntityExists(contentId, id);
    for (const id of direction.excludeIds ?? []) this.assertEntityExists(contentId, id);
    if (typeof direction.locationId === 'string') {
      this.assertEntityExists(contentId, direction.locationId);
    }
    if (typeof direction.perspective?.focalEntityId === 'string') {
      this.assertEntityExists(contentId, direction.perspective.focalEntityId);
    }
    for (const auth of direction.revealAuthorizations ?? []) {
      this.assertEpistemicExists(contentId, auth.secretId);
      for (const recipient of auth.intendedRecipients ?? []) {
        this.assertEntityExists(contentId, recipient);
      }
    }
  }

  pruneMissingTurnDirectionRefs(
    contentId: string,
    direction: TurnDirection
  ): TurnDirection | undefined {
    const checkEntity = this.db.prepare(
      'SELECT 1 FROM narrative_entities WHERE content_id=? AND id=?'
    );
    const checkEpistemic = this.db.prepare(
      'SELECT 1 FROM narrative_epistemics WHERE content_id=? AND id=?'
    );
    const hasEntity = (id: string) => Boolean(checkEntity.get(contentId, id));
    const hasEpistemic = (id: string) => Boolean(checkEpistemic.get(contentId, id));

    const includeIds = direction.includeIds?.filter(hasEntity);
    const excludeIds = direction.excludeIds?.filter(hasEntity);
    const locationId =
      direction.locationId === undefined
        ? undefined
        : direction.locationId === null
          ? null
          : hasEntity(direction.locationId)
            ? direction.locationId
            : undefined;

    let perspective: PerspectiveOverride | undefined;
    if (direction.perspective) {
      const next: PerspectiveOverride = {
        ...(direction.perspective.person !== undefined
          ? { person: direction.perspective.person }
          : {}),
        ...(direction.perspective.distance !== undefined
          ? { distance: direction.perspective.distance }
          : {}),
        ...(direction.perspective.unreliableNarrator !== undefined
          ? { unreliableNarrator: direction.perspective.unreliableNarrator }
          : {}),
      };
      if (direction.perspective.focalEntityId === null) {
        next.focalEntityId = null;
      } else if (
        typeof direction.perspective.focalEntityId === 'string' &&
        hasEntity(direction.perspective.focalEntityId)
      ) {
        next.focalEntityId = direction.perspective.focalEntityId;
      }
      if (Object.keys(next).length) perspective = next;
    }

    let revealAuthorizations: RevealAuthorization[] | undefined;
    if (direction.revealAuthorizations?.length) {
      const kept: RevealAuthorization[] = [];
      for (const auth of direction.revealAuthorizations) {
        if (!hasEpistemic(auth.secretId)) continue;
        if (auth.intendedRecipients !== undefined) {
          const validRecipients = auth.intendedRecipients.filter(hasEntity);
          // Do not broaden a recipient-scoped reveal into an unscoped broadcast if all recipients were deleted.
          if (!validRecipients.length) continue;
          kept.push({ ...auth, intendedRecipients: validRecipients });
        } else {
          kept.push(auth);
        }
      }
      if (kept.length) revealAuthorizations = kept;
    }

    const pruned: TurnDirection = {
      ...(includeIds?.length ? { includeIds } : {}),
      ...(excludeIds?.length ? { excludeIds } : {}),
      ...(locationId !== undefined ? { locationId } : {}),
      ...(perspective ? { perspective } : {}),
      ...(revealAuthorizations?.length ? { revealAuthorizations } : {}),
      ...(direction.situationTags?.length ? { situationTags: direction.situationTags } : {}),
      ...(direction.timeAnchor ? { timeAnchor: direction.timeAnchor } : {}),
    };
    const canonical = canonicalTurnDirection(pruned);
    return hasNonEmptyTurnDirection(canonical) ? canonical : undefined;
  }

  private queueRemovedImageHashes(values: readonly unknown[]): void {
    const candidates = new Set<string>();
    for (const value of values) {
      for (const hash of imageDataHashes(value)) candidates.add(hash);
    }
    if (!candidates.size) return;
    const check = this.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?');
    const existing = [...candidates].filter((hash) => !!check.get(hash));
    if (existing.length) scheduleImageCleanup(this.store, existing);
  }

  readFrame(chatId: string): ChatTurnFrameState {
    const chat = this.store.chat(chatId);
    const row = this.db
      .prepare(
        'SELECT head_source_id, defaults_json, direction_json, revision, updated_at FROM chat_turn_frame WHERE chat_id=?'
      )
      .get(chatId) as Row | undefined;
    if (!row) {
      return {
        chatId,
        headSourceId: null,
        chatHeadRevision: chat.headRevision,
        defaults: {},
        direction: null,
        directionActiveForHead: false,
        revision: 0,
        updatedAt: null,
      };
    }
    const headSourceId =
      row.head_source_id === null || row.head_source_id === undefined
        ? null
        : String(row.head_source_id);
    const defaults = runValidated(() =>
      validateChatNarrativeDefaults(JSON.parse(String(row.defaults_json)))
    );
    const direction =
      row.direction_json === null || row.direction_json === undefined
        ? null
        : runValidated(() => validateTurnDirection(JSON.parse(String(row.direction_json))));
    return {
      chatId,
      headSourceId,
      chatHeadRevision: chat.headRevision,
      defaults,
      direction,
      directionActiveForHead: direction !== null && headSourceId === chat.headRevision,
      revision: Number(row.revision),
      updatedAt: String(row.updated_at),
    };
  }

  readFrameRevision(chatId: string): number {
    const row = this.db
      .prepare('SELECT revision FROM chat_turn_frame WHERE chat_id=?')
      .get(chatId) as { revision: number } | undefined;
    return row ? Number(row.revision) : 0;
  }

  peekTurnFrame(
    chatId: string,
    headRevision: string | null
  ): { revision: number; defaults: ChatNarrativeDefaults; activeDirection: TurnDirection | null } {
    const row = this.db
      .prepare(
        'SELECT head_source_id, defaults_json, direction_json, revision FROM chat_turn_frame WHERE chat_id=?'
      )
      .get(chatId) as Row | undefined;
    if (!row) {
      return { revision: 0, defaults: {}, activeDirection: null };
    }
    const headSourceId =
      row.head_source_id === null || row.head_source_id === undefined
        ? null
        : String(row.head_source_id);
    const defaults = runValidated(() =>
      validateChatNarrativeDefaults(JSON.parse(String(row.defaults_json)))
    );
    const activeDirection =
      row.direction_json !== null &&
      row.direction_json !== undefined &&
      headSourceId === headRevision
        ? runValidated(() => validateTurnDirection(JSON.parse(String(row.direction_json))))
        : null;
    return {
      revision: Number(row.revision),
      defaults,
      activeDirection,
    };
  }

  consumeTurnDirectionInTransaction(
    chatId: string,
    headRevision: string | null
  ): {
    frameRevision: number;
    defaults: ChatNarrativeDefaults;
    consumedDirection: TurnDirection | null;
  } {
    this.store.assertInTransaction();
    const row = this.db
      .prepare(
        'SELECT head_source_id, defaults_json, direction_json, revision FROM chat_turn_frame WHERE chat_id=?'
      )
      .get(chatId) as Row | undefined;
    if (!row) {
      return { frameRevision: 0, defaults: {}, consumedDirection: null };
    }
    const headSourceId =
      row.head_source_id === null || row.head_source_id === undefined
        ? null
        : String(row.head_source_id);
    const defaults = runValidated(() =>
      validateChatNarrativeDefaults(JSON.parse(String(row.defaults_json)))
    );
    const currentRevision = Number(row.revision);
    if (
      row.direction_json !== null &&
      row.direction_json !== undefined &&
      headSourceId === headRevision
    ) {
      const consumedDirection = runValidated(() =>
        validateTurnDirection(JSON.parse(String(row.direction_json)))
      );
      const now = new Date().toISOString();
      this.db
        .prepare(
          'UPDATE chat_turn_frame SET head_source_id=NULL, direction_json=NULL, revision=revision+1, updated_at=? WHERE chat_id=?'
        )
        .run(now, chatId);
      this.store.event(chatId, 'narrative.frame.updated', chatId);
      return {
        frameRevision: currentRevision + 1,
        defaults,
        consumedDirection,
      };
    }
    return {
      frameRevision: currentRevision,
      defaults,
      consumedDirection: null,
    };
  }

  updateFrame(chatId: string, patch: UpdateTurnFrameInput): ChatTurnFrameState {
    return this.store.transaction(() => {
      const chat = this.store.writableChat(chatId);
      const existingRow = this.db
        .prepare(
          'SELECT head_source_id, defaults_json, direction_json, revision FROM chat_turn_frame WHERE chat_id=?'
        )
        .get(chatId) as Row | undefined;

      const currentRevision = existingRow ? Number(existingRow.revision) : 0;
      if (
        patch.expectedHeadRevision !== undefined &&
        chat.headRevision !== patch.expectedHeadRevision
      ) {
        throw new AppError(409, 'REVISION_CONFLICT');
      }
      if (
        patch.expectedFrameRevision !== undefined &&
        currentRevision !== patch.expectedFrameRevision
      ) {
        throw new AppError(409, 'REVISION_CONFLICT');
      }

      const currentHeadSourceId =
        existingRow &&
        existingRow.head_source_id !== null &&
        existingRow.head_source_id !== undefined
          ? String(existingRow.head_source_id)
          : null;
      const currentDefaults = existingRow
        ? runValidated(() =>
            validateChatNarrativeDefaults(JSON.parse(String(existingRow.defaults_json)))
          )
        : {};
      const currentDirection =
        existingRow &&
        existingRow.direction_json !== null &&
        existingRow.direction_json !== undefined
          ? runValidated(() =>
              validateTurnDirection(JSON.parse(String(existingRow.direction_json)))
            )
          : null;

      let nextDefaults = currentDefaults;
      if (patch.defaults !== undefined) {
        nextDefaults = runValidated(() => validateChatNarrativeDefaults(patch.defaults));
        this.assertDefaultsRefs(chat.botId, nextDefaults);
      }

      let nextDirection: TurnDirection | null;
      if (patch.direction !== undefined) {
        if (patch.direction === null) {
          nextDirection = null;
        } else {
          const validated = runValidated(() => validateTurnDirection(patch.direction));
          this.assertTurnDirectionRefs(chat.botId, validated);
          let cleaned =
            validated.revealAuthorizations && validated.revealAuthorizations.length === 0
              ? (({ revealAuthorizations: _empty, ...rest }) => rest)(validated)
              : validated;
          if (cleaned.timeAnchor === null) {
            const { timeAnchor: _cleared, ...rest } = cleaned;
            cleaned = rest;
          }
          if (cleaned.timeAnchor) {
            const history = this.store.historyMeta(chat.headRevision);
            const anchorScene = history.find(
              (entry) => entry.revision === cleaned.timeAnchor!.sourceId
            );
            if (!anchorScene || anchorScene.contentHash !== cleaned.timeAnchor.sourceHash) {
              throw new AppError(409, 'NARRATIVE_TIME_ANCHOR_STALE');
            }
          }
          nextDirection = hasNonEmptyTurnDirection(cleaned)
            ? canonicalTurnDirection(cleaned)
            : null;
        }
      } else {
        nextDirection = currentHeadSourceId === chat.headRevision ? currentDirection : null;
      }

      const nextHeadSourceId = nextDirection !== null ? chat.headRevision : null;
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO chat_turn_frame(chat_id, head_source_id, defaults_json, direction_json, revision, updated_at)
           VALUES(?, ?, ?, ?, 1, ?)
           ON CONFLICT(chat_id) DO UPDATE SET
             head_source_id = excluded.head_source_id,
             defaults_json = excluded.defaults_json,
             direction_json = excluded.direction_json,
             revision = chat_turn_frame.revision + 1,
             updated_at = excluded.updated_at`
        )
        .run(
          chatId,
          nextHeadSourceId,
          JSON.stringify(nextDefaults),
          nextDirection ? JSON.stringify(nextDirection) : null,
          now
        );
      if (existingRow) {
        this.queueRemovedImageHashes([existingRow.defaults_json, existingRow.direction_json]);
      }
      this.store.event(chatId, 'narrative.frame.updated', chatId);
      return this.readFrame(chatId);
    });
  }

  recordSceneOverrideInTransaction(
    chatId: string,
    sourceId: string,
    override: SceneVisibilityOverride
  ): void {
    this.store.assertInTransaction();
    const existingRow = this.db
      .prepare(
        'SELECT head_source_id, defaults_json, direction_json, revision FROM chat_turn_frame WHERE chat_id=?'
      )
      .get(chatId) as Row | undefined;
    const currentDefaults = existingRow
      ? runValidated(() =>
          validateChatNarrativeDefaults(JSON.parse(String(existingRow.defaults_json)))
        )
      : {};
    const nextDefaults = runValidated(() =>
      validateChatNarrativeDefaults({
        ...currentDefaults,
        sceneOverrides: {
          ...(currentDefaults.sceneOverrides ?? {}),
          [sourceId]: override,
        },
      })
    );
    const now = new Date().toISOString();
    if (existingRow) {
      this.db
        .prepare(
          'UPDATE chat_turn_frame SET defaults_json=?, revision=revision+1, updated_at=? WHERE chat_id=?'
        )
        .run(JSON.stringify(nextDefaults), now, chatId);
    } else {
      this.db
        .prepare(
          `INSERT INTO chat_turn_frame(chat_id, head_source_id, defaults_json, direction_json, revision, updated_at)
           VALUES(?, NULL, ?, NULL, 1, ?)`
        )
        .run(chatId, JSON.stringify(nextDefaults), now);
    }
    this.store.event(chatId, 'narrative.frame.updated', chatId);
  }

  listAncestryEvents(
    chatId: string,
    headRevision: string | null,
    precomputedAncestryIds?: readonly string[]
  ): NarrativeLedgerEvent[] {
    const ancestryIds =
      precomputedAncestryIds ??
      this.store.historyMeta(headRevision).map((source) => source.revision);
    const indexBySource = new Map(ancestryIds.map((id, idx) => [id, idx]));
    const rows = this.db
      .prepare(
        `SELECT id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
                supersedes_event_id, status, origin, payload, created_at
         FROM narrative_ledger_events
         WHERE chat_id = ?
           AND (source_id IS NULL OR source_id IN (SELECT value FROM json_each(?)))`
      )
      .all(chatId, JSON.stringify(ancestryIds)) as Row[];
    return rows.map(mapEventRow).sort((a, b) => {
      const bucketA = a.sourceId === null ? -1 : (indexBySource.get(a.sourceId) ?? 0);
      const bucketB = b.sourceId === null ? -1 : (indexBySource.get(b.sourceId) ?? 0);
      if (bucketA !== bucketB) return bucketA - bucketB;
      if (a.seq !== b.seq) return a.seq - b.seq;
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  listSourceEvents(chatId: string, sourceId: string): NarrativeLedgerEvent[] {
    this.store.chat(chatId);
    let meta: { chatId: string };
    try {
      meta = this.store.sourceMetadata(sourceId);
    } catch {
      throw new AppError(404, 'READING_SCENE_NOT_FOUND');
    }
    if (meta.chatId !== chatId) throw new AppError(404, 'READING_SCENE_NOT_FOUND');
    const rows = this.db
      .prepare(
        `SELECT id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
                supersedes_event_id, status, origin, payload, created_at
         FROM narrative_ledger_events
         WHERE chat_id = ? AND source_id = ?
         ORDER BY seq ASC, created_at ASC, id ASC`
      )
      .all(chatId, sourceId) as Row[];
    return rows.map(mapEventRow);
  }

  readReplayedState(
    chatId: string,
    headRevision?: string | null
  ): {
    chatId: string;
    headRevision: string | null;
    state: ReplayedNarrativeState;
    events: NarrativeLedgerEvent[];
    headWriteback: HeadWriterWritebackSummary | null;
  } {
    const chat = this.store.chat(chatId);
    const head = headRevision === undefined ? chat.headRevision : headRevision;
    if (head !== null) {
      let meta: { chatId: string };
      try {
        meta = this.store.sourceMetadata(head);
      } catch {
        throw new AppError(404, 'READING_SCENE_NOT_FOUND');
      }
      if (meta.chatId !== chatId) throw new AppError(404, 'READING_SCENE_NOT_FOUND');
    }
    const historyMeta = this.store.historyMeta(head);
    const ancestry = historyMeta.map((source) => ({
      revision: source.revision,
      contentHash: source.contentHash,
    }));
    const ancestryIds = historyMeta.map((source) => source.revision);
    const graph = readNarrativeGraph(this.db, chat.botId);
    const bot = this.store.product.stored('content', chat.botId);
    const defaultLocationId = isNativeWorkContent(bot) ? bot.work.defaultLocationId : undefined;
    const events = this.listAncestryEvents(chatId, head, ancestryIds);
    const state = replayNarrativeLedger(
      {
        epistemics: graph.epistemics,
        ...(defaultLocationId !== undefined ? { defaultLocationId } : {}),
      },
      ancestry,
      events
    );
    const headWriteback = summarizeSceneWriterWriteback(this.store, chatId, head);
    return { chatId, headRevision: head, state, events, headWriteback };
  }

  readAncestryDigest(chatId: string, headRevision: string | null): string {
    const hasConfirmed = this.db
      .prepare(
        "SELECT 1 FROM narrative_ledger_events WHERE chat_id=? AND status='confirmed' LIMIT 1"
      )
      .get(chatId);
    if (!hasConfirmed) return '';
    return this.readReplayedState(chatId, headRevision).state.digest;
  }

  appendEvent(chatId: string, input: AppendLedgerEventInput): NarrativeLedgerEvent {
    return this.store.transaction(() => {
      const chat = this.store.writableChat(chatId);
      const kind = runValidated(() => validateLedgerKind(input.kind));
      const op = runValidated(() => validateLedgerOp(input.op));
      const origin = runValidated(() => validateLedgerOrigin(input.origin ?? 'author'));
      const defaultStatus: NarrativeLedgerStatus =
        origin === 'mcp' || origin === 'extracted' ? 'proposed' : 'confirmed';
      const status = runValidated(() => validateLedgerStatus(input.status ?? defaultStatus));
      const validatedPayload = runValidated(() => validateLedgerPayload(kind, op, input.payload));
      const payload = runValidated(() =>
        validateLedgerPayload(
          kind,
          op,
          mapLedgerPayloadTexts(validatedPayload, (text) => independentTextMedia(this.store, text))
        )
      );
      this.assertPayloadRefs(chat.botId, payload);

      const sourceId = input.sourceId === undefined ? chat.headRevision : input.sourceId;
      let sourceHash: string | null = null;
      if (sourceId !== null) {
        let meta: { chatId: string; hash: string };
        try {
          meta = this.store.sourceMetadata(sourceId);
        } catch {
          throw new AppError(404, 'READING_SCENE_NOT_FOUND');
        }
        if (meta.chatId !== chatId) throw new AppError(404, 'READING_SCENE_NOT_FOUND');
        sourceHash = meta.hash;
      }

      const explicitClaimId =
        input.claimId !== undefined && input.claimId.trim() !== ''
          ? runValidated(() => validateClaimId(input.claimId!.trim()))
          : undefined;

      const supersedesEventId =
        input.supersedesEventId === undefined || input.supersedesEventId === null
          ? null
          : String(input.supersedesEventId);

      let claimId: string;
      if (supersedesEventId !== null) {
        const refRow = this.db
          .prepare(
            'SELECT id, kind, claim_id, source_id, payload FROM narrative_ledger_events WHERE chat_id=? AND id=?'
          )
          .get(chatId, supersedesEventId) as Row | undefined;
        if (!refRow) throw new AppError(404, 'NARRATIVE_LEDGER_EVENT_NOT_FOUND');

        const refKind = String(refRow.kind);
        const refClaimId = String(refRow.claim_id);
        const refSourceId =
          refRow.source_id === null || refRow.source_id === undefined
            ? null
            : String(refRow.source_id);

        if (refKind !== kind) {
          throw new AppError(400, 'NARRATIVE_LEDGER_INVALID');
        }
        if (explicitClaimId !== undefined && explicitClaimId !== refClaimId) {
          throw new AppError(400, 'NARRATIVE_LEDGER_INVALID');
        }
        if (refSourceId !== null) {
          if (sourceId === null) {
            throw new AppError(400, 'NARRATIVE_LEDGER_INVALID');
          }
          const ancestryIds = new Set(this.store.historyMeta(sourceId).map((s) => s.revision));
          if (!ancestryIds.has(refSourceId)) {
            throw new AppError(400, 'NARRATIVE_LEDGER_INVALID');
          }
        }
        if (kind === 'epistemic' && payload.kind === 'epistemic') {
          const refPayload = JSON.parse(String(refRow.payload)) as NarrativeLedgerPayload;
          if (
            refPayload.kind !== 'epistemic' ||
            refPayload.epistemicId !== payload.epistemicId ||
            refPayload.holderEntityId !== payload.holderEntityId
          ) {
            throw new AppError(400, 'NARRATIVE_LEDGER_INVALID');
          }
        }
        claimId = explicitClaimId ?? refClaimId;
      } else {
        if (op !== 'assert' && explicitClaimId === undefined) {
          throw new AppError(400, 'NARRATIVE_LEDGER_INVALID');
        }
        claimId = explicitClaimId ?? `claim_${randomUUID().slice(0, 12)}`;
      }

      const seqRow =
        sourceId !== null
          ? (this.db
              .prepare(
                'SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM narrative_ledger_events WHERE chat_id=? AND source_id=?'
              )
              .get(chatId, sourceId) as { nextSeq: number })
          : (this.db
              .prepare(
                'SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM narrative_ledger_events WHERE chat_id=? AND source_id IS NULL'
              )
              .get(chatId) as { nextSeq: number });
      const seq = Number(seqRow.nextSeq);
      const id = randomUUID();
      const createdAt = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO narrative_ledger_events(
             id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
             supersedes_event_id, status, origin, payload, created_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          chatId,
          sourceId,
          sourceHash,
          seq,
          kind,
          op,
          claimId,
          supersedesEventId,
          status,
          origin,
          JSON.stringify(payload),
          createdAt
        );
      this.store.event(chatId, 'narrative.ledger.updated', id);
      const inserted = this.db
        .prepare(
          `SELECT id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
                  supersedes_event_id, status, origin, payload, created_at
           FROM narrative_ledger_events WHERE id=?`
        )
        .get(id) as Row;
      return mapEventRow(inserted);
    });
  }

  updateEvent(
    chatId: string,
    eventId: string,
    patch: UpdateLedgerEventInput
  ): NarrativeLedgerEvent {
    return this.store.transaction(() => {
      const chat = this.store.writableChat(chatId);
      const existingRow = this.db
        .prepare(
          `SELECT id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
                  supersedes_event_id, status, origin, payload, created_at
           FROM narrative_ledger_events
           WHERE chat_id = ? AND id = ?`
        )
        .get(chatId, eventId) as Row | undefined;
      if (!existingRow) throw new AppError(404, 'NARRATIVE_LEDGER_EVENT_NOT_FOUND');

      const existing = mapEventRow(existingRow);
      const nextOp =
        patch.op !== undefined ? runValidated(() => validateLedgerOp(patch.op)) : existing.op;
      const nextStatus =
        patch.status !== undefined
          ? runValidated(() => validateLedgerStatus(patch.status))
          : existing.status;
      const validatedPayload = runValidated(() =>
        validateLedgerPayload(
          existing.kind,
          nextOp,
          patch.payload !== undefined ? patch.payload : existing.payload
        )
      );
      const nextPayload = runValidated(() =>
        validateLedgerPayload(
          existing.kind,
          nextOp,
          mapLedgerPayloadTexts(validatedPayload, (text) => independentTextMedia(this.store, text))
        )
      );
      this.assertPayloadRefs(chat.botId, nextPayload);
      if (
        existing.kind === 'epistemic' &&
        existing.supersedesEventId !== null &&
        existing.payload.kind === 'epistemic' &&
        nextPayload.kind === 'epistemic' &&
        (nextPayload.epistemicId !== existing.payload.epistemicId ||
          nextPayload.holderEntityId !== existing.payload.holderEntityId)
      ) {
        throw new AppError(400, 'NARRATIVE_LEDGER_INVALID');
      }
      const currentSourceHash =
        existing.sourceId !== null && existing.origin !== 'reanchored'
          ? this.store.sourceMetadata(existing.sourceId).hash
          : existing.sourceHash;
      const isStale =
        existing.sourceId !== null &&
        existing.sourceHash !== null &&
        existing.origin !== 'reanchored' &&
        currentSourceHash !== existing.sourceHash;
      if (
        existing.status === 'proposed' &&
        nextStatus === 'confirmed' &&
        isStale &&
        !patch.forceConfirmStale
      ) {
        throw new AppError(409, 'NARRATIVE_LEDGER_PROPOSAL_STALE');
      }
      const nextSourceHash =
        existing.status === 'proposed' && nextStatus === 'proposed' && isStale
          ? existing.sourceHash
          : currentSourceHash;

      this.db
        .prepare(
          'UPDATE narrative_ledger_events SET op=?, status=?, payload=?, source_hash=? WHERE chat_id=? AND id=?'
        )
        .run(nextOp, nextStatus, JSON.stringify(nextPayload), nextSourceHash, chatId, eventId);
      this.queueRemovedImageHashes([existingRow.payload]);
      this.store.event(chatId, 'narrative.ledger.updated', eventId);

      const updated = this.db
        .prepare(
          `SELECT id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
                  supersedes_event_id, status, origin, payload, created_at
           FROM narrative_ledger_events WHERE chat_id=? AND id=?`
        )
        .get(chatId, eventId) as Row;
      return mapEventRow(updated);
    });
  }

  deleteEvent(
    chatId: string,
    eventId: string,
    options: { onlyIfProposed?: boolean } = {}
  ): { deleted: true; id: string } {
    return this.store.transaction(() => {
      this.store.writableChat(chatId);
      const existingRow = this.db
        .prepare('SELECT status, payload FROM narrative_ledger_events WHERE chat_id=? AND id=?')
        .get(chatId, eventId) as { status: string; payload: string } | undefined;
      if (!existingRow) throw new AppError(404, 'NARRATIVE_LEDGER_EVENT_NOT_FOUND');
      if (options.onlyIfProposed && existingRow.status !== 'proposed') {
        throw new AppError(409, 'REVISION_CONFLICT');
      }

      const info = options.onlyIfProposed
        ? this.db
            .prepare(
              "DELETE FROM narrative_ledger_events WHERE chat_id=? AND id=? AND status='proposed'"
            )
            .run(chatId, eventId)
        : this.db
            .prepare('DELETE FROM narrative_ledger_events WHERE chat_id=? AND id=?')
            .run(chatId, eventId);
      if (Number(info.changes) === 0) {
        throw new AppError(409, 'REVISION_CONFLICT');
      }
      this.queueRemovedImageHashes([existingRow.payload]);
      this.store.event(chatId, 'narrative.ledger.updated', eventId);
      return { deleted: true as const, id: eventId };
    });
  }

  hasNarrativeActivity(chatId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM chat_turn_frame WHERE chat_id=?
         UNION ALL
         SELECT 1 FROM narrative_ledger_events WHERE chat_id=? AND status='confirmed'
         LIMIT 1`
      )
      .get(chatId, chatId);
    return Boolean(row);
  }

  prepareNarrativeReceipt(
    chatId: string,
    parentRevision: string | null,
    options: { consume: boolean; inlineDirection?: TurnDirection }
  ): NarrativeReceipt | undefined {
    const chat = this.store.chat(chatId);
    const bot = this.store.product.stored('content', chat.botId);
    const inlineDirection = options.inlineDirection
      ? runValidated(() => validateTurnDirection(options.inlineDirection))
      : undefined;

    const frameResult = options.consume
      ? this.consumeTurnDirectionInTransaction(chatId, parentRevision)
      : (() => {
          const peeked = this.peekTurnFrame(chatId, parentRevision);
          return {
            frameRevision: peeked.revision,
            defaults: peeked.defaults,
            consumedDirection: peeked.activeDirection,
          };
        })();

    const mergedDirection = mergeTurnDirections(frameResult.consumedDirection, inlineDirection);
    const hasEvents = Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM narrative_ledger_events WHERE chat_id=? AND status='confirmed' LIMIT 1"
        )
        .get(chatId)
    );

    if (
      frameResult.frameRevision === 0 &&
      !mergedDirection &&
      !hasEvents &&
      !hasNarrativeGraph(this.db, chat.botId) &&
      !isNativeWorkContent(bot)
    ) {
      return undefined;
    }

    const replayed = this.readReplayedState(chatId, parentRevision);
    const authorizedSecretIds = [
      ...new Set((mergedDirection?.revealAuthorizations ?? []).map((item) => item.secretId)),
    ].sort();
    const effectivePerspective = resolveEffectivePerspective(frameResult.defaults, mergedDirection);

    return {
      version: 1,
      contentId: bot.id,
      contentRevision: bot.revision,
      ledgerDigest: replayed.state.digest,
      ledgerEventCount: replayed.state.appliedEventCount,
      frameRevision: frameResult.frameRevision,
      ...(mergedDirection ? { consumedDirection: mergedDirection } : {}),
      authorizedSecretIds,
      ...(effectivePerspective ? { effectivePerspective } : {}),
    };
  }

  reanchorLedgerEventsOnOnlyDeleteInTransaction(
    chatId: string,
    deletedSourceId: string,
    directChildIds: readonly string[]
  ): number {
    this.store.assertInTransaction();
    // Proposed events belong strictly to the deleted scene text and must be dropped rather than re-attached to child scenes.
    this.db
      .prepare(
        "DELETE FROM narrative_ledger_events WHERE chat_id = ? AND source_id = ? AND status = 'proposed'"
      )
      .run(chatId, deletedSourceId);
    if (!directChildIds.length) return 0;
    const sourceEvents = this.db
      .prepare(
        `SELECT id, kind, op, claim_id, supersedes_event_id, status, payload, created_at
         FROM narrative_ledger_events
         WHERE chat_id = ? AND source_id = ? AND status = 'confirmed'
         ORDER BY seq ASC, created_at ASC, id ASC`
      )
      .all(chatId, deletedSourceId) as Row[];
    if (!sourceEvents.length) return 0;

    const offset = sourceEvents.length;
    const shiftNeg = this.db.prepare(
      'UPDATE narrative_ledger_events SET seq = -(seq + ?) WHERE chat_id = ? AND source_id = ?'
    );
    const shiftPos = this.db.prepare(
      'UPDATE narrative_ledger_events SET seq = -seq WHERE chat_id = ? AND source_id = ? AND seq < 0'
    );
    const insertClone = this.db.prepare(
      `INSERT INTO narrative_ledger_events(
         id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
         supersedes_event_id, status, origin, payload, created_at
       ) VALUES(?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'reanchored', ?, ?)`
    );
    const remapChildSupersedes = this.db.prepare(
      'UPDATE narrative_ledger_events SET supersedes_event_id = ? WHERE chat_id = ? AND source_id = ? AND seq > ? AND supersedes_event_id = ?'
    );
    const remapDescendantSupersedes = this.db.prepare(
      'UPDATE narrative_ledger_events SET supersedes_event_id = ? WHERE chat_id = ? AND source_id IN (SELECT value FROM json_each(?)) AND supersedes_event_id = ?'
    );

    const childrenByParent = new Map<string, string[]>();
    for (const row of this.db
      .prepare('SELECT id, parent_revision AS parentRevision FROM sources WHERE chat_id=?')
      .all(chatId) as { id: string; parentRevision: string | null }[]) {
      if (!row.parentRevision) continue;
      const list = childrenByParent.get(row.parentRevision);
      if (list) list.push(row.id);
      else childrenByParent.set(row.parentRevision, [row.id]);
    }
    const collectStrictDescendants = (rootId: string): string[] => {
      const out: string[] = [];
      const queue = [...(childrenByParent.get(rootId) ?? [])];
      const seen = new Set<string>([rootId]);
      while (queue.length) {
        const cur = queue.shift()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        out.push(cur);
        for (const next of childrenByParent.get(cur) ?? []) queue.push(next);
      }
      return out;
    };

    let cloned = 0;
    for (const childId of directChildIds) {
      // Two-step negative shift guarantees zero UNIQUE(chat_id, source_id, seq) collision in SQLite.
      shiftNeg.run(offset, chatId, childId);
      shiftPos.run(chatId, childId);
      const idMap = new Map<string, string>();
      for (const ev of sourceEvents) {
        idMap.set(String(ev.id), randomUUID());
      }
      sourceEvents.forEach((ev, idx) => {
        const newId = idMap.get(String(ev.id))!;
        const oldSupersedes =
          ev.supersedes_event_id === null || ev.supersedes_event_id === undefined
            ? null
            : String(ev.supersedes_event_id);
        const mappedSupersedes =
          oldSupersedes !== null ? (idMap.get(oldSupersedes) ?? oldSupersedes) : null;
        insertClone.run(
          newId,
          chatId,
          childId,
          idx + 1,
          String(ev.kind),
          String(ev.op),
          String(ev.claim_id),
          mappedSupersedes,
          String(ev.status),
          String(ev.payload),
          String(ev.created_at)
        );
        cloned++;
      });
      const descendants = collectStrictDescendants(childId);
      const descendantsJson = descendants.length ? JSON.stringify(descendants) : null;
      for (const [oldId, newId] of idMap) {
        remapChildSupersedes.run(newId, chatId, childId, offset, oldId);
        if (descendantsJson) {
          remapDescendantSupersedes.run(newId, chatId, descendantsJson, oldId);
        }
      }
    }
    return cloned;
  }
}
