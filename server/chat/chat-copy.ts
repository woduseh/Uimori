import { randomUUID } from 'node:crypto';
import { captureIllustrations, restoreIllustrations } from '../illustration/illustration-copy.js';
import {
  captureIllustrationContinuity,
  restoreIllustrationContinuity,
} from '../illustration/illustration-continuity.js';
import {
  captureIllustrationReferences,
  restoreIllustrationReferences,
} from '../illustration/illustration-reference-copy.js';
import { captureBookmarks, restoreBookmarks } from './reading-state.js';
import { captureSceneCheckpointInTransaction } from './scene-tree.js';
import { captureChatAuthoring, restoreChatAuthoring } from './chat-copy-authoring.js';
import {
  captureCopiedMessages,
  readChatRunCaptureFields,
  restoreCopiedMessages,
  mapCopiedMessageTexts,
} from './chat-copy-messages.js';
import { successfulTranslationsBatch } from '../execution/translation-artifacts.js';
import { independentTextMedia } from './chat-media.js';
import { independentTranscriptMedia } from './chat-media.js';
import type { Store, Chat } from '../store.js';
import type {
  ChatCopy,
  ScriptReplay,
  PortableNarrativeLedgerEvent,
  PortableNarrativeSceneOverride,
} from '../../core/chat-backup.js';
import {
  hasNonEmptyNarrativeDefaults,
  mapLedgerPayloadTexts,
  type ChatNarrativeDefaults,
  type SceneVisibilityOverride,
  validateChatNarrativeDefaults,
  validateClaimId,
  validateLedgerKind,
  validateLedgerOp,
  validateLedgerOrigin,
  validateLedgerPayload,
  validateLedgerStatus,
} from '../../core/narrative-ledger.js';
import { sha256Hex } from '../../core/sha256.js';
import { mapJsonStrings } from '../../core/portable-media-refs.js';
import { WORK_STATE_MAX_JSON_BYTES, WORK_STATE_MAX_KEYS } from '../../core/work-state-actions.js';
import { visibleAuthorNotes, type AuthorNote } from '../../core/notes.js';
import { validateChatVariableState } from '../../core/chat-variables.js';
import { exportChatTranscript, importChatTranscript } from './chat-transcript.js';
import { readChatVariables } from './chat-variables.js';
import { HttpError } from '../request-validation.js';
import { sceneTitles, restoreSceneTitles } from './scene-titles.js';
import {
  parseSceneCheckpointBody,
  readChatSceneCheckpointsRaw,
  resolveEffectiveSceneCheckpoint,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointRow,
  type SceneStateCheckpoint,
} from './scene-tree.js';
import {
  normalizeWorkValues,
  validateWorkSession,
  type WorkSession,
  type WorkValues,
} from '../../core/work-fields.js';
import { AppError } from '../app-errors.js';
import { z } from 'zod/v4';
import { CHAT_AUTHOR_NOTE_MAX_CHARS } from '#contracts';
import { pinnedProfile } from '#contracts/operations';

export function captureChatCopy(
  store: Store,
  chatId: string,
  sourceId?: string | null,
  binary = false
): ChatCopy {
  const chat = store.chat(chatId);
  const head = sourceId === undefined ? chat.headRevision : sourceId;
  if (head && store.sourceMetadata(head).chatId !== chatId)
    throw new HttpError(400, 'Source outside chat');
  const history = store.history(head);
  const profile = store.product.profile(chatId);
  const sourceIds = history.map((item) => item.revision);
  const sourcesById = new Map(store.sourcesBatch(sourceIds).map((source) => [source.id, source]));
  const rawCheckpoints = readChatSceneCheckpointsRaw(store, chatId);
  const parsedCheckpoints = new Map<string, SceneStateCheckpoint | undefined>();
  const getCheckpoint = (key: string): SceneStateCheckpoint | undefined => {
    if (parsedCheckpoints.has(key)) return parsedCheckpoints.get(key);
    const raw = rawCheckpoints.get(key);
    const parsed =
      raw === undefined
        ? undefined
        : parseSceneCheckpointBody(chatId, key, raw, { onCorrupt: 'report' });
    parsedCheckpoints.set(key, parsed);
    return parsed;
  };
  const runFieldsById = readChatRunCaptureFields(store, chatId);
  const translationsBySourceHash = successfulTranslationsBatch(store, chatId);

  const transcript = independentTranscriptMedia(
    store,
    exportChatTranscript(store, chatId, head, {
      chat,
      history,
      profile,
      sourcesById,
      getCheckpoint,
      translationsBySourceHash,
      runFieldsById,
    })
  );
  const checkpoints = history.map((source) => {
    const sceneCheckpoint = getCheckpoint(source.revision);
    return sceneCheckpoint?.variableState
      ? validateChatVariableState(sceneCheckpoint.variableState)
      : null;
  });
  const variables =
    head === chat.headRevision
      ? readChatVariables(store, chatId)
      : (() => {
          const effective = resolveEffectiveSceneCheckpoint(store, chatId, head, {
            onCorrupt: 'report',
          }).checkpoint.variableState;
          return effective ? validateChatVariableState(effective) : { revision: 0, values: {} };
        })();
  const messages = captureCopiedMessages(store, history, {
    chat,
    sourcesById,
    getCheckpoint,
    runFieldsById,
  });
  mapCopiedMessageTexts(messages, (text) => independentTextMedia(store, text));
  const illustrations = captureIllustrations(store, history, binary, {
    chatId,
    sourcesById,
    translationsBySourceHash,
  });
  const titles = sceneTitles(store, chatId);
  const preRewriteHashByIndex = history.map(
    (source) => source.contentHash ?? sha256Hex(source.text)
  );
  const postRewriteHashByIndex = transcript.entries.map((entry) => sha256Hex(entry.text));
  const indexBySourceId = new Map(history.map((source, idx) => [source.revision, idx]));
  const ancestryEvents = store.narrativeLedger.listAncestryEvents(chatId, head);
  const portableLedger: PortableNarrativeLedgerEvent[] = ancestryEvents.map((event) => {
    const atSceneIndex = event.sourceId === null ? null : indexBySourceId.get(event.sourceId)!;
    const preservedHash =
      event.sourceHash && atSceneIndex !== null
        ? event.sourceHash === preRewriteHashByIndex[atSceneIndex]
          ? postRewriteHashByIndex[atSceneIndex]
          : event.sourceHash
        : event.sourceHash;
    return {
      atSceneIndex,
      seq: event.seq,
      kind: event.kind,
      op: event.op,
      claimId: event.claimId,
      ...(event.supersedesEventId !== null ? { supersedesEventId: event.supersedesEventId } : {}),
      status: event.status,
      origin: event.origin,
      payload: mapLedgerPayloadTexts(event.payload, (text) => independentTextMedia(store, text)),
      ...(preservedHash ? { sourceTextHash: preservedHash } : {}),
      createdAt: event.createdAt,
      originalEventId: event.id,
    };
  });
  const frame = store.narrativeLedger.readFrame(chatId);
  const { sceneOverrides: rawSceneOverrides, ...portableDefaults } = frame.defaults;
  const portableSceneOverrides: PortableNarrativeSceneOverride[] = Object.entries(
    rawSceneOverrides ?? {}
  )
    .flatMap<PortableNarrativeSceneOverride>(([sourceId, override]) => {
      const atSceneIndex = indexBySourceId.get(sourceId);
      if (atSceneIndex === undefined) return [];
      return [{ atSceneIndex, override }];
    })
    .sort((a, b) => a.atSceneIndex - b.atSceneIndex);
  const rootCp = getCheckpoint(ROOT_SCENE_CHECKPOINT_ID);
  const promoteText = (text: string) => independentTextMedia(store, text);
  const rootWorkControls =
    rootCp?.workControls !== undefined ? structuredClone(rootCp.workControls) : undefined;
  const rootWorkState =
    rootCp?.workState !== undefined
      ? (() => {
          const cloned = structuredClone(rootCp.workState);
          const promoted = mapJsonStrings(cloned, promoteText);
          if (
            promoted !== cloned &&
            Buffer.byteLength(JSON.stringify(promoted), 'utf8') > WORK_STATE_MAX_JSON_BYTES
          ) {
            return cloned;
          }
          return promoted;
        })()
      : undefined;
  return {
    transcript,
    state: {
      illustrationContinuity: captureIllustrationContinuity(store, chatId, history),
      sceneTitles: history.flatMap((source, atIndex) => {
        const title = titles.get(source.revision);
        return title ? [{ atIndex, title }] : [];
      }),
      bookmarks: captureBookmarks(
        store,
        chatId,
        history.map((source) => source.revision)
      ),
      ...(profile.workSession ? { workSession: structuredClone(profile.workSession) } : {}),
      ...(rootWorkControls !== undefined ? { rootWorkControls } : {}),
      ...(rootWorkState !== undefined ? { rootWorkState } : {}),
      variables,
      checkpoints,
      messages,
      authoring: captureChatAuthoring(store, chatId),
      ...(portableLedger.length ? { narrativeLedger: portableLedger } : {}),
      ...(hasNonEmptyNarrativeDefaults(portableDefaults)
        ? { narrativeDefaults: portableDefaults }
        : {}),
      ...(portableSceneOverrides.length ? { narrativeSceneOverrides: portableSceneOverrides } : {}),
      illustrationReferences: captureIllustrationReferences(store, chatId, binary),
      settings: chat.settings,
      profile: {
        loreContext: profile.loreContext,
        pinned: profile.pinned,
        authorNote: profile.authorNote,
      },
    },
    illustrations,
  };
}

const copiedProfile = z.strictObject({
  image: z.boolean().optional(),
  imageTranslation: z.boolean().optional(),
  loreContext: z.unknown().optional(),
  pinned: pinnedProfile.optional(),
  authorNote: z.string().max(CHAT_AUTHOR_NOTE_MAX_CHARS).optional(),
});

export function checkedCopyProfile(value: unknown) {
  const parsed = copiedProfile.safeParse(value);
  if (!parsed.success) throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const { image: _retiredImage, imageTranslation: _retired, ...profile } = parsed.data;
  return profile;
}

const FORBIDDEN_WORK_STATE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function validatePortableWorkState(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const checkJson = (node: unknown, depth: number): boolean => {
    if (depth > 16) return false;
    if (node === null || typeof node === 'string' || typeof node === 'boolean') return true;
    if (typeof node === 'number') return Number.isFinite(node);
    if (Array.isArray(node)) return node.every((item) => checkJson(item, depth + 1));
    if (typeof node === 'object') {
      const proto = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) return false;
      for (const key of Object.getOwnPropertyNames(node)) {
        if (FORBIDDEN_WORK_STATE_KEYS.has(key)) return false;
        if (!checkJson((node as Record<string, unknown>)[key], depth + 1)) return false;
      }
      return true;
    }
    return false;
  };
  if (!value || typeof value !== 'object' || Array.isArray(value) || !checkJson(value, 0)) {
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  }
  const topKeys = Object.keys(value as Record<string, unknown>);
  if (
    topKeys.length > WORK_STATE_MAX_KEYS ||
    Buffer.byteLength(JSON.stringify(value), 'utf8') > WORK_STATE_MAX_JSON_BYTES
  ) {
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  }
  return structuredClone(value as Record<string, unknown>);
}

function portableReplay(raw: unknown, session?: WorkSession): ScriptReplay {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const replay = raw as ScriptReplay;
  const controls = (value: unknown) => {
    if (value === undefined) return undefined;
    if (!session) throw new AppError(400, 'CHAT_BACKUP_INVALID');
    return normalizeWorkValues(session.fields, value, { errorCode: 'INVALID_REQUEST' });
  };
  if (replay.writebackApplied !== undefined && typeof replay.writebackApplied !== 'boolean')
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  return {
    baseWorkState: validatePortableWorkState(replay.baseWorkState ?? {}),
    baseWorkControls: controls(replay.baseWorkControls ?? undefined),
    appliedWorkState: validatePortableWorkState(replay.appliedWorkState),
    appliedWorkControls: controls(replay.appliedWorkControls),
    writebackApplied: replay.writebackApplied,
  };
}

export function validatePortableWorkControlsState(
  state: Record<string, unknown>
): { workSession: WorkSession; rootWorkControls?: WorkValues } | undefined {
  const hasMessageControls =
    Array.isArray(state.messages) &&
    state.messages.some(
      (message) =>
        Boolean(message) &&
        typeof message === 'object' &&
        'workControls' in message &&
        (message as { workControls?: unknown }).workControls !== undefined
    );
  if (state.workSession === undefined) {
    if (state.rootWorkControls !== undefined || hasMessageControls) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    if (Array.isArray(state.messages)) {
      for (const message of state.messages) {
        if (message?.scriptReplay !== undefined) portableReplay(message.scriptReplay);
      }
    }
    return undefined;
  }
  try {
    const workSession = validateWorkSession(state.workSession, { errorCode: 'INVALID_REQUEST' });
    const rootWorkControls =
      state.rootWorkControls !== undefined
        ? normalizeWorkValues(workSession.fields, state.rootWorkControls, {
            errorCode: 'INVALID_REQUEST',
          })
        : undefined;
    if (Array.isArray(state.messages)) {
      for (const message of state.messages) {
        if (message?.scriptReplay !== undefined) portableReplay(message.scriptReplay, workSession);
        if (
          message &&
          typeof message === 'object' &&
          'workControls' in message &&
          (message as { workControls?: unknown }).workControls !== undefined
        ) {
          normalizeWorkValues(
            workSession.fields,
            (message as { workControls?: unknown }).workControls,
            { errorCode: 'INVALID_REQUEST' }
          );
        }
      }
    }
    return {
      workSession,
      ...(rootWorkControls !== undefined ? { rootWorkControls } : {}),
    };
  } catch {
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  }
}

const PORTABLE_LEDGER_FIELDS = [
  'atSceneIndex',
  'seq',
  'kind',
  'op',
  'claimId',
  'supersedesEventId',
  'status',
  'origin',
  'payload',
  'sourceTextHash',
  'createdAt',
  'originalEventId',
];

const PORTABLE_SCENE_OVERRIDE_FIELDS = ['atSceneIndex', 'override'];

export function validatePortableNarrativeSceneOverrides(
  value: unknown,
  sceneCount: number
): PortableNarrativeSceneOverride[] {
  if (!Array.isArray(value) || value.length > 500) {
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  }
  const seenIndices = new Set<number>();
  const out: PortableNarrativeSceneOverride[] = [];
  for (const item of value) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(item)) ||
      Reflect.ownKeys(item).some(
        (key) => typeof key !== 'string' || !PORTABLE_SCENE_OVERRIDE_FIELDS.includes(key)
      )
    ) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    const raw = item as Record<string, unknown>;
    const atSceneIndex = raw.atSceneIndex;
    if (
      typeof atSceneIndex !== 'number' ||
      !Number.isSafeInteger(atSceneIndex) ||
      atSceneIndex < 0 ||
      atSceneIndex >= sceneCount ||
      seenIndices.has(atSceneIndex)
    ) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    seenIndices.add(atSceneIndex);
    try {
      const checked = validateChatNarrativeDefaults({
        sceneOverrides: { placeholder: raw.override },
      });
      const validatedOverride = checked.sceneOverrides?.placeholder;
      if (!validatedOverride) throw new Error('MISSING_OVERRIDE');
      out.push({ atSceneIndex, override: validatedOverride });
    } catch {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
  }
  return out;
}

export function validatePortableNarrativeLedger(
  value: unknown,
  sceneCount: number
): PortableNarrativeLedgerEvent[] {
  if (!Array.isArray(value)) {
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  }
  const seenSeq = new Set<string>();
  const seenOriginalIds = new Set<string>();
  const out: PortableNarrativeLedgerEvent[] = [];
  for (const item of value) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(item)) ||
      Reflect.ownKeys(item).some(
        (key) => typeof key !== 'string' || !PORTABLE_LEDGER_FIELDS.includes(key)
      )
    ) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    const raw = item as Record<string, unknown>;
    const atSceneIndex = raw.atSceneIndex;
    if (
      atSceneIndex !== null &&
      (typeof atSceneIndex !== 'number' ||
        !Number.isSafeInteger(atSceneIndex) ||
        atSceneIndex < 0 ||
        atSceneIndex >= sceneCount)
    ) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    const seq = raw.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    const seqKey = `${atSceneIndex === null ? 'root' : atSceneIndex}:${seq}`;
    if (seenSeq.has(seqKey)) throw new AppError(400, 'CHAT_BACKUP_INVALID');
    seenSeq.add(seqKey);

    if (
      raw.supersedesEventId !== undefined &&
      raw.supersedesEventId !== null &&
      (typeof raw.supersedesEventId !== 'string' ||
        !raw.supersedesEventId.trim() ||
        raw.supersedesEventId.length > 100)
    ) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    if (
      raw.sourceTextHash !== undefined &&
      (typeof raw.sourceTextHash !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.sourceTextHash))
    ) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    if (typeof raw.createdAt !== 'string' || !raw.createdAt.trim() || raw.createdAt.length > 64) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    if (
      raw.originalEventId !== undefined &&
      (typeof raw.originalEventId !== 'string' ||
        !raw.originalEventId.trim() ||
        raw.originalEventId.length > 100 ||
        seenOriginalIds.has(raw.originalEventId))
    ) {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
    if (typeof raw.originalEventId === 'string') {
      seenOriginalIds.add(raw.originalEventId);
    }

    if (raw.status === 'proposed') continue;
    try {
      const kind = validateLedgerKind(raw.kind);
      const op = validateLedgerOp(raw.op);
      const status = validateLedgerStatus(raw.status);
      const origin = validateLedgerOrigin(raw.origin);
      const claimId = validateClaimId(raw.claimId);
      const payload = validateLedgerPayload(kind, op, raw.payload);
      out.push({
        atSceneIndex,
        seq,
        kind,
        op,
        claimId,
        ...(raw.supersedesEventId !== undefined
          ? { supersedesEventId: raw.supersedesEventId as string | null }
          : {}),
        status,
        origin,
        payload,
        ...(raw.sourceTextHash !== undefined
          ? { sourceTextHash: raw.sourceTextHash as string }
          : {}),
        createdAt: raw.createdAt,
        ...(raw.originalEventId !== undefined
          ? { originalEventId: raw.originalEventId as string }
          : {}),
      });
    } catch {
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    }
  }
  return out;
}

export function restoreChatCopy(
  store: Store,
  copy: ChatCopy,
  requestKey: string,
  title = copy.transcript.title,
  readBinary?: (reference: string) => Buffer
): Chat {
  const profile = checkedCopyProfile(copy.state.profile);
  return store.transaction(() => {
    const imported = importChatTranscript(
      store,
      { transcript: copy.transcript, title, idempotencyKey: requestKey },
      'preserve',
      { initializeWorkSession: false, createBackingRuns: true, deferCheckpoints: true }
    );
    if (!imported.created) return imported.chat;
    try {
      return restoreCopiedState(store, copy, profile, imported.chat, readBinary);
    } catch (error) {
      if (error instanceof HttpError && !(error instanceof AppError) && error.statusCode === 400)
        throw new AppError(400, 'CHAT_BACKUP_INVALID');
      throw error;
    }
  });
}

function restoreCopiedState(
  store: Store,
  copy: ChatCopy,
  copied: ReturnType<typeof checkedCopyProfile>,
  chat: Chat,
  readBinary?: (reference: string) => Buffer
): Chat {
  const chatId = chat.id;
  const history = store.history(chat.headRevision);
  if (copy.state.checkpoints.length !== history.length)
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const variables = validateChatVariableState(copy.state.variables);
  const profile = store.product.profile(chatId);
  store.product.updateProfile(
    chatId,
    {
      ...copied,
      expectedRevision: profile.revision,
      packageAttachments: profile.packageAttachments,
    },
    { packageAttachments: profile.packageAttachments, pinned: copied.pinned }
  );
  const workControlsState = validatePortableWorkControlsState(
    copy.state as unknown as Record<string, unknown>
  );
  let previousWorkControls: WorkValues | undefined;
  let rootWorkControls: WorkValues | undefined;
  if (workControlsState) {
    store.product.setProfileWorkSessionInTransaction(chatId, workControlsState.workSession);
    rootWorkControls =
      workControlsState.rootWorkControls ?? workControlsState.workSession.initialValues;
    previousWorkControls = rootWorkControls;
  }
  const validatedRootState =
    copy.state.rootWorkState !== undefined
      ? validatePortableWorkState(copy.state.rootWorkState)!
      : undefined;
  store.settings(chatId, chat.settingsRevision, copy.state.settings);
  restoreIllustrationContinuity(store, chatId, history, copy.state.illustrationContinuity);
  const restoredNotesRow = store.db
    .prepare(
      'SELECT revision, notes, updated_at AS updatedAt FROM chat_author_notes WHERE chat_id=?'
    )
    .get(chatId) as { revision: number; notes: string; updatedAt: string } | undefined;
  const restoredNotes: AuthorNote[] = restoredNotesRow
    ? (JSON.parse(String(restoredNotesRow.notes)) as AuthorNote[])
    : [];
  const validNotes = restoredNotesRow ? visibleAuthorNotes({ chatId, history }, restoredNotes) : [];
  const notesByRevision = new Map<string | null, AuthorNote[]>();
  for (const note of validNotes) {
    const bucket = notesByRevision.get(note.atRevision);
    if (bucket) bucket.push(note);
    else notesByRevision.set(note.atRevision, [note]);
  }
  const runningVisibleNotes: AuthorNote[] = [...(notesByRevision.get(null) ?? [])];
  let runningVisibleNotesJson = restoredNotesRow ? JSON.stringify(runningVisibleNotes) : '';
  const notesRevision = restoredNotesRow ? Number(restoredNotesRow.revision) : 0;
  const notesUpdatedAt = restoredNotesRow ? String(restoredNotesRow.updatedAt) : '';
  const capturedAt = new Date().toISOString();

  if (
    history.length > 0 ||
    rootWorkControls !== undefined ||
    validatedRootState !== undefined ||
    restoredNotesRow !== undefined
  ) {
    const rootPayload: SceneStateCheckpoint = {
      loreState: null,
      illustrationContinuity: null,
      authorNotes: restoredNotesRow
        ? {
            revision: notesRevision,
            notes: runningVisibleNotesJson,
            updatedAt: notesUpdatedAt,
          }
        : null,
      variableState: null,
      ...(rootWorkControls !== undefined
        ? { workControls: structuredClone(rootWorkControls), workControlsRevision: 0 }
        : {}),
      ...(validatedRootState !== undefined
        ? { workState: structuredClone(validatedRootState), workStateRevision: 1 }
        : {}),
      capturedAt,
    };
    writeSceneCheckpointRow(store, chatId, ROOT_SCENE_CHECKPOINT_ID, rootPayload);
  }

  for (const [index, source] of history.entries()) {
    const checkpoint = copy.state.checkpoints[index];
    const message = copy.state.messages?.[index];
    const validated = checkpoint ? validateChatVariableState(checkpoint) : null;
    if (restoredNotesRow) {
      const added = notesByRevision.get(source.revision);
      if (added?.length) {
        runningVisibleNotes.push(...added);
        runningVisibleNotesJson = JSON.stringify(runningVisibleNotes);
      }
    }
    const visibleAtScene = restoredNotesRow
      ? {
          revision: notesRevision,
          notes: runningVisibleNotesJson,
          updatedAt: notesUpdatedAt,
        }
      : null;
    let sceneWorkControls: WorkValues | undefined;
    if (workControlsState) {
      const rawSceneControls = message?.workControls;
      sceneWorkControls =
        rawSceneControls !== undefined
          ? normalizeWorkValues(workControlsState.workSession.fields, rawSceneControls, {
              errorCode: 'INVALID_REQUEST',
            })
          : previousWorkControls;
      previousWorkControls = sceneWorkControls;
    }
    const rawSceneState = message?.workState;
    const validatedSceneState =
      rawSceneState !== undefined ? validatePortableWorkState(rawSceneState)! : undefined;
    const replay = message?.scriptReplay;
    const payload: SceneStateCheckpoint = {
      loreState: null,
      illustrationContinuity: null,
      authorNotes: visibleAtScene,
      variableState: validated,
      ...(sceneWorkControls !== undefined
        ? {
            workControls: structuredClone(sceneWorkControls),
            workControlsRevision: message?.workControlsOverridden === true ? index + 1 : 0,
          }
        : {}),
      ...(validatedSceneState !== undefined
        ? {
            workState: validatedSceneState,
            workStateRevision: message?.workStateInherited === true ? 0 : index + 1,
          }
        : {}),
      ...(replay !== undefined
        ? {
            scriptReceipt: {
              ...portableReplay(replay, workControlsState?.workSession),
              trigger: 'commit',
              appliedAt: capturedAt,
            },
          }
        : {}),
      capturedAt,
    };
    writeSceneCheckpointRow(store, chatId, source.revision, payload);
  }
  store.db
    .prepare(`INSERT INTO chat_variable_states(chat_id,revision,values_json) VALUES(?,?,?)
    ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,values_json=excluded.values_json`)
    .run(chatId, variables.revision, JSON.stringify(variables.values));
  if (copy.state.authoring) restoreChatAuthoring(store, chatId, copy.state.authoring);
  if (
    copy.state.narrativeDefaults !== undefined ||
    copy.state.narrativeSceneOverrides !== undefined
  ) {
    let baseDefaults: ChatNarrativeDefaults = {};
    if (copy.state.narrativeDefaults !== undefined) {
      try {
        const validated = validateChatNarrativeDefaults(copy.state.narrativeDefaults);
        // Strip any unmapped raw sourceId sceneOverrides from legacy/crafted payloads;
        // portable scene overrides are restored strictly through narrativeSceneOverrides below.
        const { sceneOverrides: _unmapped, ...rest } = validated;
        baseDefaults = rest;
      } catch {
        throw new AppError(400, 'CHAT_BACKUP_INVALID');
      }
    }
    let remappedSceneOverrides: Record<string, SceneVisibilityOverride> | undefined;
    if (copy.state.narrativeSceneOverrides !== undefined) {
      const validatedOverrides = validatePortableNarrativeSceneOverrides(
        copy.state.narrativeSceneOverrides,
        history.length
      );
      if (validatedOverrides.length) {
        remappedSceneOverrides = {};
        for (const item of validatedOverrides) {
          const targetSource = history[item.atSceneIndex];
          if (targetSource) {
            remappedSceneOverrides[targetSource.revision] = item.override;
          }
        }
      }
    }
    const restoredDefaults: ChatNarrativeDefaults = {
      ...baseDefaults,
      ...(remappedSceneOverrides && Object.keys(remappedSceneOverrides).length
        ? { sceneOverrides: remappedSceneOverrides }
        : {}),
    };
    if (hasNonEmptyNarrativeDefaults(restoredDefaults)) {
      store.db
        .prepare(
          `INSERT INTO chat_turn_frame(chat_id, head_source_id, defaults_json, direction_json, revision, updated_at)
           VALUES(?, NULL, ?, NULL, 1, ?)`
        )
        .run(chatId, JSON.stringify(restoredDefaults), new Date().toISOString());
    }
  }
  if (copy.state.narrativeLedger?.length) {
    const validatedEvents = validatePortableNarrativeLedger(
      copy.state.narrativeLedger,
      history.length
    );
    const eventIdMap = new Map<string, string>();
    for (const ev of validatedEvents) {
      if (ev.originalEventId) eventIdMap.set(ev.originalEventId, randomUUID());
    }
    const insertLedger = store.db.prepare(
      `INSERT INTO narrative_ledger_events(
         id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
         supersedes_event_id, status, origin, payload, created_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const ev of validatedEvents) {
      const newId = (ev.originalEventId && eventIdMap.get(ev.originalEventId)) || randomUUID();
      const scene = ev.atSceneIndex === null ? null : history[ev.atSceneIndex]!;
      const sourceId = scene ? scene.revision : null;
      const sourceHash =
        scene === null || ev.origin === 'reanchored'
          ? null
          : (ev.sourceTextHash ?? scene.contentHash ?? sha256Hex(scene.text));
      const supersedesEventId = ev.supersedesEventId
        ? (eventIdMap.get(ev.supersedesEventId) ?? ev.supersedesEventId)
        : null;
      insertLedger.run(
        newId,
        chatId,
        sourceId,
        sourceHash,
        ev.seq,
        ev.kind,
        ev.op,
        ev.claimId,
        supersedesEventId,
        ev.status,
        ev.origin,
        JSON.stringify(ev.payload),
        ev.createdAt
      );
    }
  }
  if (copy.state.illustrationReferences)
    restoreIllustrationReferences(store, chatId, copy.state.illustrationReferences, readBinary);
  if (copy.state.messages) restoreCopiedMessages(store, copy.state.messages, history);
  restoreSceneTitles(
    store,
    history.map((source) => source.revision),
    copy.state.sceneTitles
  );
  restoreBookmarks(
    store,
    chatId,
    history.map((source) => source.revision),
    copy.state.bookmarks
  );
  restoreIllustrations(store, history, copy.illustrations, readBinary);
  if (chat.headRevision) captureSceneCheckpointInTransaction(store, chatId, chat.headRevision);
  return store.chat(chatId);
}
