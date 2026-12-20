import { randomInt, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { libraryEndpoints, storyEndpoints } from '#contracts';
import { libraryOperations, storyOperations } from '#contracts/operations';
import type { FastifyInstance } from 'fastify';
import { isLegacyRisuContent, isNativeWorkContent } from '../../core/content-model.js';
import { filterGalleryOpenings, pickRandomOpeningId } from '../../core/opening-gallery.js';
import { ValidationError } from '../../core/validation-error.js';
import { defaultWorkValues, type WorkValues } from '../../core/work-fields.js';
import { validateNativeWorkScripts } from '../../core/work-script-types.js';
import {
  reduceWorkStateMutations,
  validateWorkStateMutationOps,
  WORK_STATE_MAX_JSON_BYTES,
  WORK_STATE_MAX_KEYS,
  type WorkStateMutationOp,
} from '../../core/work-state-actions.js';
import { AppError, validationAppError } from '../app-errors.js';
import { isSourceAuthoredOpening } from '../chat/authored-opening.js';
import {
  assertNoActiveRuns,
  collectAncestrySourceIds,
  ensureSceneCheckpointInTransaction,
  indexSceneTree,
  readSceneCheckpoint,
  resolveEffectiveSceneCheckpoint,
  resolveWorkControlsAtRevision,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointRow,
  writeSceneCheckpointWorkControlsInTransaction,
  writeSceneCheckpointWorkStateInTransaction,
  type SceneTreeRow,
} from '../chat/scene-tree.js';
import { registerEndpoint } from '../endpoint.js';
import type { TaskQueuePort } from '../execution/task-runtime.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import {
  applyNativePackageStart,
  canChangePackageStart,
  previewNativeWorkOpening,
} from '../library/package-start.js';
import {
  compileAndInspectWorkScripts,
  runWorkScriptActionHook,
  type WorkScriptProviderHooks,
} from '../work-scripts/work-script-runtime.js';
import type { Store } from '../store.js';
import {
  collectLegacyOutfitKeysForEntity,
  findEntityForOutfit,
  resolveCanonicalOutfitValue,
} from './outfit-state.js';

function assertChatSourceId(store: Store, chatId: string, sourceId: string): void {
  let source: { id: string; chatId: string };
  try {
    source = store.source(sourceId);
  } catch {
    throw new AppError(404, 'READING_SCENE_NOT_FOUND');
  }
  if (source.chatId !== chatId) {
    throw new AppError(404, 'READING_SCENE_NOT_FOUND');
  }
}

export function readChatWorkState(store: Store, chatId: string, sourceId?: string | null) {
  const chat = store.chat(chatId);
  const targetRevision = sourceId !== undefined ? sourceId : chat.headRevision;
  if (targetRevision !== null) {
    assertChatSourceId(store, chatId, targetRevision);
  }
  const profile = store.product.profile(chatId, chat);
  const { checkpoint, corruptCheckpointIds } = resolveEffectiveSceneCheckpoint(
    store,
    chatId,
    targetRevision,
    { onCorrupt: 'report' }
  );
  const workState = checkpoint.workState ? structuredClone(checkpoint.workState) : {};
  const workStateRevision = checkpoint.workStateRevision ?? 0;
  const workControls = resolveWorkControlsAtRevision(store, chatId, targetRevision, {
    profile,
    checkpoint,
  });
  const workControlsRevision = checkpoint.workControlsRevision ?? 0;

  return {
    chatId,
    sourceId: targetRevision,
    workState,
    workStateRevision,
    workControls,
    workControlsRevision,
    ...(corruptCheckpointIds.length > 0 ? { corruptCheckpointIds } : {}),
  };
}

function propagateBranchStateInTransaction(
  store: Store,
  params: {
    chatId: string;
    headRevision: string | null;
    targetSourceId: string | null;
    changedControls: boolean;
    baseControls: WorkValues | null;
    nextControls: WorkValues | null;
    changedState: boolean;
    baseState: Record<string, unknown>;
    nextState: Record<string, unknown>;
  }
): void {
  const {
    chatId,
    headRevision,
    targetSourceId,
    changedControls,
    baseControls,
    nextControls,
    changedState,
    baseState,
    nextState,
  } = params;
  const rows = store.db
    .prepare(
      'SELECT id, parent_revision AS parentRevision, created_at AS createdAt FROM sources WHERE chat_id=?'
    )
    .all(chatId) as SceneTreeRow[];
  const { childrenByParent } = indexSceneTree(rows);
  const activeAncestry = new Set(collectAncestrySourceIds(store, chatId, headRevision));
  const targetIsOnActiveBranch = targetSourceId === null || activeAncestry.has(targetSourceId);
  const directChildren = [...(childrenByParent.get(targetSourceId) ?? [])];

  // Preserve off-branch sibling children's pre-mutation inherited values so mutating a shared
  // ancestor `sourceId` never pollutes inactive sibling branches.
  for (const child of directChildren) {
    const isActiveChild = targetIsOnActiveBranch && activeAncestry.has(child.id);
    if (isActiveChild) continue;
    ensureSceneCheckpointInTransaction(store, chatId, child.id);
    const siblingCp = readSceneCheckpoint(store, chatId, child.id);
    if (!siblingCp) continue;
    const frozenCp = structuredClone(siblingCp);
    let frozenTouched = false;
    if (changedControls && baseControls && frozenCp.workControls === undefined) {
      frozenCp.workControls = structuredClone(baseControls);
      frozenCp.workControlsRevision = 0;
      frozenTouched = true;
    }
    if (changedState && frozenCp.workState === undefined) {
      frozenCp.workState = structuredClone(baseState);
      frozenCp.workStateRevision = 0;
      frozenTouched = true;
    }
    if (frozenTouched) {
      writeSceneCheckpointRow(store, chatId, child.id, frozenCp);
    }
  }

  // Propagate ONLY down the active branch's unedited inherited checkpoints.
  const queue = targetIsOnActiveBranch
    ? directChildren.filter((c) => activeAncestry.has(c.id))
    : [];
  while (queue.length > 0) {
    const child = queue.shift()!;
    const childCp = readSceneCheckpoint(store, chatId, child.id);
    let childTouched = false;
    const nextChildCp = childCp ? structuredClone(childCp) : undefined;
    let stopControlsSubtree = false;
    let stopStateSubtree = false;

    if (changedControls && nextControls && nextChildCp) {
      if (
        nextChildCp.workControls !== undefined &&
        (nextChildCp.workControlsRevision ?? 0) === 0 &&
        isDeepStrictEqual(nextChildCp.workControls, baseControls)
      ) {
        nextChildCp.workControls = structuredClone(nextControls);
        childTouched = true;
      } else if (
        nextChildCp.workControls !== undefined &&
        (nextChildCp.workControlsRevision ?? 0) > 0
      ) {
        stopControlsSubtree = true;
      }
    }
    if (changedState && nextChildCp) {
      if (
        nextChildCp.workState !== undefined &&
        (nextChildCp.workStateRevision ?? 0) === 0 &&
        isDeepStrictEqual(nextChildCp.workState, baseState)
      ) {
        nextChildCp.workState = structuredClone(nextState);
        childTouched = true;
      } else if (nextChildCp.workState !== undefined && (nextChildCp.workStateRevision ?? 0) > 0) {
        stopStateSubtree = true;
      }
    }
    if (childTouched && nextChildCp) {
      writeSceneCheckpointRow(store, chatId, child.id, nextChildCp);
    }
    if (!(stopControlsSubtree && stopStateSubtree)) {
      const nextActiveChildren = (childrenByParent.get(child.id) ?? []).filter((c) =>
        activeAncestry.has(c.id)
      );
      queue.push(...nextActiveChildren);
    }
  }
}

export function applyChatWorkStateAction(
  store: Store,
  input: {
    chatId: string;
    sourceId?: string | null;
    operations: unknown;
  }
) {
  return store.transaction(() => {
    const chat = store.writableChat(input.chatId);
    assertNoActiveRuns(store, input.chatId);

    const targetSourceId = input.sourceId !== undefined ? input.sourceId : chat.headRevision;
    if (targetSourceId !== null) {
      assertChatSourceId(store, input.chatId, targetSourceId);
    }

    let ops: WorkStateMutationOp[];
    try {
      ops = validateWorkStateMutationOps(input.operations);
    } catch (error) {
      if (error instanceof ValidationError) throw validationAppError(error);
      throw error;
    }

    let profile = store.product.profile(input.chatId, chat);
    const touchesControls = ops.some(
      (op) => op.type === 'setControl' || op.type === 'toggleControl'
    );
    if (touchesControls && !profile.workSession?.fields.length && chat.botId) {
      try {
        const bot = store.product.stored('content', chat.botId);
        if (isNativeWorkContent(bot) && bot.work.controls?.length) {
          store.product.setProfileWorkSessionInTransaction(input.chatId, {
            fields: structuredClone(bot.work.controls),
            initialValues: defaultWorkValues(bot.work.controls),
          });
          profile = store.product.profile(input.chatId, chat);
        }
      } catch {}
    }

    const graph =
      chat.botId && ops.some((op) => op.type === 'setOutfit')
        ? readNarrativeGraph(store.db, chat.botId)
        : null;
    const outfitEntityById = new Map(
      (graph?.entities ?? []).map((entity) => [entity.id, entity] as const)
    );
    if (graph && graph.entities.length > 0) {
      ops = ops.map((op) => {
        if (op.type !== 'setOutfit') return op;
        const matched = findEntityForOutfit(graph.entities, op.entity);
        if (!matched) return op;
        const canonicalEntity = matched.id;
        if (op.outfit === null) {
          return { ...op, entity: canonicalEntity };
        }
        return {
          ...op,
          entity: canonicalEntity,
          outfit: resolveCanonicalOutfitValue(matched, op.outfit),
        };
      });
    }

    const targetKey = targetSourceId ?? ROOT_SCENE_CHECKPOINT_ID;
    const prevCp = readSceneCheckpoint(store, input.chatId, targetKey);
    const { checkpoint: effCp } = resolveEffectiveSceneCheckpoint(
      store,
      input.chatId,
      targetSourceId
    );
    const fields = profile.workSession?.fields ?? [];
    const baseControls: WorkValues | null =
      fields.length > 0
        ? resolveWorkControlsAtRevision(store, input.chatId, targetSourceId, {
            profile,
            checkpoint: effCp,
          })
        : null;
    const baseControlsRev = effCp.workControlsRevision ?? 0;
    const baseState = effCp.workState ? structuredClone(effCp.workState) : {};
    const baseStateRev = effCp.workStateRevision ?? 0;

    let reduced: ReturnType<typeof reduceWorkStateMutations>;
    try {
      reduced = reduceWorkStateMutations({
        ops,
        fields,
        baseControls,
        baseState,
        rollDie: (sides) => randomInt(1, sides + 1),
        ...(outfitEntityById.size > 0
          ? {
              pruneLegacyOutfitKeys: (canonicalEntityKey, existingKeys) => {
                const entity = outfitEntityById.get(canonicalEntityKey);
                return entity ? collectLegacyOutfitKeysForEntity(entity, existingKeys) : [];
              },
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof ValidationError) throw validationAppError(error);
      throw error;
    }

    const nextControlsRev = reduced.changedControls
      ? Math.max(baseControlsRev, prevCp?.workControlsRevision ?? 0) + 1
      : baseControlsRev;
    const nextStateRev = reduced.changedState
      ? Math.max(baseStateRev, prevCp?.workStateRevision ?? 0) + 1
      : baseStateRev;

    if (reduced.changedControls && reduced.nextControls) {
      writeSceneCheckpointWorkControlsInTransaction(
        store,
        input.chatId,
        targetKey,
        reduced.nextControls,
        nextControlsRev
      );
    }
    if (reduced.changedState) {
      writeSceneCheckpointWorkStateInTransaction(
        store,
        input.chatId,
        targetKey,
        reduced.nextState,
        nextStateRev
      );
    }

    if (reduced.changedControls || reduced.changedState) {
      propagateBranchStateInTransaction(store, {
        chatId: input.chatId,
        headRevision: chat.headRevision,
        targetSourceId,
        changedControls: reduced.changedControls,
        baseControls,
        nextControls: reduced.nextControls,
        changedState: reduced.changedState,
        baseState,
        nextState: reduced.nextState,
      });

      if (reduced.changedControls) {
        store.event(input.chatId, 'work-controls.updated', targetKey);
      }
      store.event(input.chatId, 'context.updated', targetKey);
    }

    return {
      chatId: input.chatId,
      sourceId: targetSourceId,
      changedControls: reduced.changedControls,
      changedState: reduced.changedState,
      workState: reduced.nextState,
      workStateRevision: nextStateRev,
      workControls: reduced.nextControls,
      workControlsRevision: nextControlsRev,
      ...(Object.keys(reduced.diceResults).length > 0 ? { diceResults: reduced.diceResults } : {}),
    };
  });
}

type OpeningSwitchOp =
  | { type: 'selectOpening'; openingId: string | null }
  | {
      type: 'randomOpening';
      language?: string;
      group?: string;
      excludeCurrent?: boolean;
      hidden?: 'all' | 'only' | 'exclude';
    };

async function executeTurnZeroOpeningSwitch(
  store: Store,
  chatId: string,
  op: OpeningSwitchOp,
  queue?: Pick<TaskQueuePort, 'abortJob' | 'abortIllustration' | 'abortStaleSceneJobs'>
): Promise<{ startId: string | null; sourceId: string | null }> {
  const chat = store.chat(chatId);
  if (!canChangePackageStart(store, chatId)) {
    throw new AppError(409, 'PACKAGE_START_CONVERSATION_STARTED');
  }
  const profile = store.product.profile(chatId, chat);
  const botAttachment = profile.packageAttachments?.find(
    (item) => item.role === 'bot' && item.id === chat.botId
  );
  if (!botAttachment) {
    throw new AppError(409, 'PACKAGE_START_OWNER_CHANGED');
  }
  const content = store.product.stored('content', botAttachment.id, botAttachment.revision);

  let currentStartId: string | null = null;
  let headSourceHash: string | undefined;
  if (chat.headRevision) {
    const src = store.source(chat.headRevision);
    headSourceHash = src.hash;
    const row = store.db
      .prepare(
        `SELECT json_extract(r.snapshot,'$.packageStart.startId') AS startId
         FROM sources s JOIN runs r ON r.id=s.run_id WHERE s.id=?`
      )
      .get(chat.headRevision) as { startId: string | null } | undefined;
    currentStartId = row?.startId ?? null;
  }

  let targetStartId: string | null = null;
  if (op.type === 'selectOpening') {
    targetStartId = op.openingId;
  } else {
    if (!isNativeWorkContent(content)) {
      const starts = isLegacyRisuContent(content) ? (content.package?.starts ?? []) : [];
      if (starts.length === 0) throw new AppError(400, 'PACKAGE_START_NOT_FOUND');
      const pool =
        op.excludeCurrent !== false && currentStartId && starts.length > 1
          ? starts.filter((s) => s.id !== currentStartId)
          : starts;
      targetStartId = pool[randomInt(0, pool.length)]!.id;
    } else {
      const hiddenFiltered =
        op.hidden === 'only'
          ? content.work.openings.filter((o) => o.hidden === true)
          : op.hidden === 'exclude'
            ? content.work.openings.filter((o) => !o.hidden)
            : content.work.openings;
      const basePool = hiddenFiltered.length > 0 ? hiddenFiltered : content.work.openings;
      const filtered = filterGalleryOpenings(basePool, {
        language: op.language ?? null,
        group: op.group ?? null,
      });
      const candidates = filtered.length > 0 ? filtered : basePool;
      targetStartId = pickRandomOpeningId(
        candidates,
        op.excludeCurrent === false ? '' : (currentStartId ?? ''),
        () => randomInt(0, 1_000_000) / 1_000_000
      );
      if (!targetStartId) throw new AppError(400, 'PACKAGE_START_NOT_FOUND');
    }
  }

  // No-op when clearing an already empty Turn 0 chat.
  if (targetStartId === null && !chat.headRevision) {
    return { startId: null, sourceId: null };
  }

  const applied = await applyNativePackageStart(
    store,
    chatId,
    {
      packageId: botAttachment.id,
      packageRevision: botAttachment.revision,
      startId: targetStartId,
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      ...(chat.headRevision
        ? { expectedRevision: chat.headRevision, expectedSourceHash: headSourceHash }
        : {}),
      idempotencyKey: `ui-opening:${randomUUID()}`,
    },
    queue
  );

  return {
    startId: targetStartId,
    sourceId: applied.run?.sourceRevision ?? null,
  };
}

function resolveChatScriptMeta(
  store: Store,
  chatId: string,
  targetSourceId: string | null,
  work: { openings: readonly { id: string; title: string }[] }
) {
  const chat = store.chat(chatId);
  const profile = store.product.profile(chatId, chat);
  const history = store.historyMeta(targetSourceId);
  const canChangeOpening = canChangePackageStart(store, chatId, {
    chat,
    profile,
    chain: history.map((h) => h.revision),
  });
  let openingId: string | null = null;
  let openingTitle: string | null = null;
  let openingCount = 0;
  if (history.length > 0 && isSourceAuthoredOpening(store, history[0]!.revision)) {
    openingCount = 1;
    const row = store.db
      .prepare(
        `SELECT json_extract(r.snapshot,'$.packageStart.startId') AS startId,
                json_extract(r.snapshot,'$.packageStart.title') AS title
         FROM sources s JOIN runs r ON r.id=s.run_id WHERE s.id=?`
      )
      .get(history[0]!.revision) as { startId: string | null; title: string | null } | undefined;
    openingId = row?.startId ?? null;
    openingTitle = row?.title ?? work.openings.find((o) => o.id === openingId)?.title ?? null;
  }
  const personaRef = profile.packageAttachments?.find((a) => a.role === 'persona');
  let userName = 'User';
  if (personaRef) {
    try {
      userName =
        store.product.stored('content', personaRef.id, personaRef.revision).title?.trim() || 'User';
    } catch {}
  }
  return {
    canChangeOpening,
    openingId,
    openingTitle,
    userName,
    sceneCount: history.length,
    turnNumber: Math.max(0, history.length - openingCount),
  };
}

export async function executeChatWorkScriptAction(
  store: Store,
  input: {
    chatId: string;
    sourceId?: string | null;
    action: string;
    payload?: unknown;
    form?: Record<string, unknown>;
    viewTag?: string;
    dataset?: Record<string, string>;
  },
  options: {
    queue?: Pick<TaskQueuePort, 'abortJob' | 'abortIllustration' | 'abortStaleSceneJobs'>;
    providerHooks?: WorkScriptProviderHooks;
    signal?: AbortSignal;
  } = {}
) {
  const chat = store.chat(input.chatId);
  assertNoActiveRuns(store, input.chatId);
  const targetSourceId = input.sourceId !== undefined ? input.sourceId : chat.headRevision;
  if (targetSourceId !== null) {
    assertChatSourceId(store, input.chatId, targetSourceId);
  }
  const profile = store.product.profile(input.chatId, chat);
  const botAtt = profile.packageAttachments?.find(
    (item) => item.role === 'bot' && item.id === chat.botId
  );
  if (!botAtt) throw new AppError(400, 'NATIVE_WORK_REQUIRED');
  const content = store.product.stored('content', botAtt.id, botAtt.revision);
  if (!isNativeWorkContent(content) || !content.work.scripts?.modules.length) {
    throw new AppError(400, 'NATIVE_WORK_SCRIPTS_REQUIRED');
  }

  const effCp = resolveEffectiveSceneCheckpoint(store, input.chatId, targetSourceId).checkpoint;
  const baseControls = resolveWorkControlsAtRevision(store, input.chatId, targetSourceId, {
    profile,
    checkpoint: effCp,
  });
  const baseState = effCp.workState ? structuredClone(effCp.workState) : {};
  const meta = resolveChatScriptMeta(store, input.chatId, targetSourceId, content.work);

  const hookRes = await runWorkScriptActionHook(store, {
    content,
    chatId: input.chatId,
    sourceId: targetSourceId,
    actionName: input.action,
    payload: input.payload,
    form: input.form,
    viewTag: input.viewTag,
    dataset: input.dataset,
    workState: baseState,
    workControls: baseControls,
    ...meta,
    chatSettings: chat.settings,
    providerHooks: options.providerHooks,
    signal: options.signal,
  });

  if (!hookRes.ok) {
    const snap = readChatWorkState(store, input.chatId, targetSourceId);
    return {
      chatId: input.chatId,
      sourceId: targetSourceId,
      changedControls: false,
      changedState: false,
      workState: snap.workState,
      workStateRevision: snap.workStateRevision,
      workControls: snap.workControls,
      workControlsRevision: snap.workControlsRevision,
      uiEffects: [],
      logs: hookRes.logs,
      error: `${hookRes.code}: ${hookRes.message}`,
    };
  }

  const persisted = store.transaction(() => {
    const writable = store.writableChat(input.chatId);
    assertNoActiveRuns(store, input.chatId);

    let currentProfile = store.product.profile(input.chatId, writable);
    if (
      hookRes.controlOps.length > 0 &&
      !currentProfile.workSession?.fields.length &&
      content.work.controls?.length
    ) {
      store.product.setProfileWorkSessionInTransaction(input.chatId, {
        fields: structuredClone(content.work.controls),
        initialValues: defaultWorkValues(content.work.controls),
      });
      currentProfile = store.product.profile(input.chatId, writable);
    }

    const fields = currentProfile.workSession?.fields ?? [];
    const graph = hookRes.outfitOps.length > 0 ? readNarrativeGraph(store.db, content.id) : null;
    const outfitEntityById = new Map(
      (graph?.entities ?? []).map((entity) => [entity.id, entity] as const)
    );
    const ops: WorkStateMutationOp[] = [];
    for (const cOp of hookRes.controlOps) {
      if (cOp.type === 'toggleControl') {
        ops.push({ type: 'toggleControl', fieldId: cOp.fieldId });
      } else {
        ops.push({
          type: 'setControl',
          fieldId: cOp.fieldId,
          value: cOp.value as boolean | number | string | string[] | { customText: string },
        });
      }
    }
    for (const oOp of hookRes.outfitOps) {
      const matched = graph ? findEntityForOutfit(graph.entities, oOp.entity) : undefined;
      ops.push({
        type: 'setOutfit',
        entity: matched ? matched.id : oOp.entity,
        outfit: oOp.outfit === null ? null : resolveCanonicalOutfitValue(matched, oOp.outfit),
      });
    }

    const targetKey = targetSourceId ?? ROOT_SCENE_CHECKPOINT_ID;
    const prevCp = readSceneCheckpoint(store, input.chatId, targetKey);
    const liveEffCp = resolveEffectiveSceneCheckpoint(
      store,
      input.chatId,
      targetSourceId
    ).checkpoint;
    const liveControls =
      fields.length > 0
        ? resolveWorkControlsAtRevision(store, input.chatId, targetSourceId, {
            profile: currentProfile,
            checkpoint: liveEffCp,
          })
        : null;
    const liveControlsRev = liveEffCp.workControlsRevision ?? 0;
    const liveState = liveEffCp.workState ? structuredClone(liveEffCp.workState) : {};
    const liveStateRev = liveEffCp.workStateRevision ?? 0;

    let reduced: ReturnType<typeof reduceWorkStateMutations>;
    try {
      reduced = reduceWorkStateMutations({
        ops,
        fields,
        baseControls: liveControls,
        baseState: hookRes.nextState,
        rollDie: (sides) => randomInt(1, sides + 1),
        ...(outfitEntityById.size > 0
          ? {
              pruneLegacyOutfitKeys: (canonicalEntityKey, existingKeys) => {
                const entity = outfitEntityById.get(canonicalEntityKey);
                return entity ? collectLegacyOutfitKeysForEntity(entity, existingKeys) : [];
              },
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof ValidationError) throw validationAppError(error);
      throw error;
    }

    if (Object.keys(reduced.nextState).length > WORK_STATE_MAX_KEYS) {
      throw validationAppError(
        new ValidationError(400, 'INVALID_REQUEST', 'WORK_STATE_TOO_MANY_KEYS')
      );
    }
    const serializedBytes = new TextEncoder().encode(JSON.stringify(reduced.nextState)).byteLength;
    if (serializedBytes > WORK_STATE_MAX_JSON_BYTES) {
      throw validationAppError(new ValidationError(400, 'INVALID_REQUEST', 'WORK_STATE_TOO_LARGE'));
    }

    const changedControls = Boolean(
      reduced.changedControls &&
        reduced.nextControls &&
        !isDeepStrictEqual(reduced.nextControls, liveControls)
    );
    const changedState = !isDeepStrictEqual(reduced.nextState, liveState);

    const nextControlsRev = changedControls
      ? Math.max(liveControlsRev, prevCp?.workControlsRevision ?? 0) + 1
      : liveControlsRev;
    const nextStateRev = changedState
      ? Math.max(liveStateRev, prevCp?.workStateRevision ?? 0) + 1
      : liveStateRev;

    if (changedControls && reduced.nextControls) {
      writeSceneCheckpointWorkControlsInTransaction(
        store,
        input.chatId,
        targetKey,
        reduced.nextControls,
        nextControlsRev
      );
    }
    if (changedState) {
      writeSceneCheckpointWorkStateInTransaction(
        store,
        input.chatId,
        targetKey,
        reduced.nextState,
        nextStateRev
      );
    }

    if (changedControls || changedState) {
      propagateBranchStateInTransaction(store, {
        chatId: input.chatId,
        headRevision: writable.headRevision,
        targetSourceId,
        changedControls,
        baseControls: liveControls,
        nextControls: reduced.nextControls,
        changedState,
        baseState: liveState,
        nextState: reduced.nextState,
      });
      if (changedControls) {
        store.event(input.chatId, 'work-controls.updated', targetKey);
      }
      store.event(input.chatId, 'context.updated', targetKey);
    }

    return {
      changedControls,
      changedState,
      workState: reduced.nextState,
      workStateRevision: nextStateRev,
      workControls: reduced.nextControls,
      workControlsRevision: nextControlsRev,
    };
  });

  let openingChanged: { startId: string | null; sourceId: string | null } | undefined;
  let finalSnap = persisted;
  let finalSourceId = targetSourceId;

  if (hookRes.openingOp) {
    openingChanged = await executeTurnZeroOpeningSwitch(
      store,
      input.chatId,
      hookRes.openingOp,
      options.queue
    );
    finalSourceId = openingChanged.sourceId;
    const refreshed = readChatWorkState(store, input.chatId, finalSourceId);
    finalSnap = {
      ...persisted,
      workState: refreshed.workState,
      workStateRevision: refreshed.workStateRevision,
      workControls: refreshed.workControls,
      workControlsRevision: refreshed.workControlsRevision,
    };
  }

  return {
    chatId: input.chatId,
    sourceId: finalSourceId,
    changedControls: finalSnap.changedControls,
    changedState: finalSnap.changedState,
    workState: finalSnap.workState,
    workStateRevision: finalSnap.workStateRevision,
    workControls: finalSnap.workControls,
    workControlsRevision: finalSnap.workControlsRevision,
    uiEffects: hookRes.uiEffects,
    ...(hookRes.notice ? { notice: hookRes.notice } : {}),
    ...(openingChanged ? { openingChanged } : {}),
    logs: hookRes.logs,
  };
}

export function workStateActionRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void,
  options: {
    queue?: Pick<TaskQueuePort, 'abortJob' | 'abortIllustration' | 'abortStaleSceneJobs'>;
    resolveCredential?: WorkScriptProviderHooks['resolveCredential'];
    executeCodex?: WorkScriptProviderHooks['executeCodex'];
  } = {}
): void {
  registerEndpoint(
    app,
    storyEndpoints.readWorkState,
    storyOperations.readWorkState,
    ({ chatId, sourceId }) => readChatWorkState(store, chatId, sourceId)
  );
  registerEndpoint(
    app,
    storyEndpoints.applyWorkStateAction,
    storyOperations.applyWorkStateAction,
    async (input) => {
      let validatedOps: WorkStateMutationOp[];
      try {
        validatedOps = validateWorkStateMutationOps(input.operations);
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }

      const openingOps = validatedOps.filter(
        (op): op is OpeningSwitchOp => op.type === 'selectOpening' || op.type === 'randomOpening'
      );
      const stateOps = validatedOps.filter(
        (op) => op.type !== 'selectOpening' && op.type !== 'randomOpening'
      );

      let result: ReturnType<typeof applyChatWorkStateAction> | undefined;
      if (stateOps.length > 0) {
        result = applyChatWorkStateAction(store, {
          chatId: input.chatId,
          sourceId: input.sourceId,
          operations: stateOps,
        });
      }

      let openingChanged: { startId: string | null; sourceId: string | null } | undefined;
      if (openingOps.length > 0) {
        const lastOpeningOp = openingOps[openingOps.length - 1]!;
        openingChanged = await executeTurnZeroOpeningSwitch(
          store,
          input.chatId,
          lastOpeningOp,
          options.queue
        );
      }

      const finalSourceId = openingChanged ? openingChanged.sourceId : (result?.sourceId ?? null);
      const latest = openingChanged
        ? readChatWorkState(store, input.chatId, finalSourceId)
        : (result ?? readChatWorkState(store, input.chatId, input.sourceId));

      if (result?.changedControls || result?.changedState || openingChanged) {
        publish(input.chatId);
      }

      return {
        chatId: input.chatId,
        sourceId: finalSourceId,
        changedControls: result?.changedControls ?? false,
        changedState: result?.changedState ?? false,
        workState: latest.workState,
        workStateRevision: latest.workStateRevision,
        workControls: latest.workControls,
        workControlsRevision: latest.workControlsRevision,
        ...(result?.diceResults ? { diceResults: result.diceResults } : {}),
        ...(openingChanged ? { openingChanged } : {}),
      };
    }
  );
  registerEndpoint(
    app,
    storyEndpoints.runWorkScriptAction,
    storyOperations.runWorkScriptAction,
    async (input, _request, reply) => {
      const disconnected = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) disconnected.abort();
      };
      reply.raw.on('close', onClose);
      try {
        const result = await executeChatWorkScriptAction(store, input, {
          queue: options.queue,
          providerHooks: {
            resolveCredential: options.resolveCredential,
            executeCodex: options.executeCodex,
          },
          signal: disconnected.signal,
        });
        if (
          result.changedControls ||
          result.changedState ||
          ('openingChanged' in result && result.openingChanged)
        ) {
          publish(input.chatId);
        }
        return result;
      } finally {
        reply.raw.off('close', onClose);
      }
    }
  );
  registerEndpoint(
    app,
    storyEndpoints.validateWorkScripts,
    storyOperations.validateWorkScripts,
    async ({ scripts }) => {
      let validated: ReturnType<typeof validateNativeWorkScripts>;
      try {
        validated = validateNativeWorkScripts(scripts);
      } catch (error) {
        return {
          ok: false,
          hooks: [],
          exports: [],
          logs: [],
          code: 'NATIVE_WORK_SCRIPTS_INVALID',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      if (!validated) {
        return { ok: true, hooks: [], exports: [], logs: [] };
      }
      const inspected = await compileAndInspectWorkScripts(validated);
      if (!inspected.ok) {
        return {
          ok: false,
          hooks: [],
          exports: [],
          logs: inspected.logs,
          code: inspected.code,
          ...(inspected.moduleId ? { moduleId: inspected.moduleId } : {}),
          message: inspected.message,
        };
      }
      return {
        ok: true,
        hooks: inspected.hooks,
        exports: inspected.exports,
        logs: inspected.logs,
      };
    }
  );
  registerEndpoint(
    app,
    libraryEndpoints.previewNativeOpening,
    libraryOperations.previewNativeOpening,
    async (input) => previewNativeWorkOpening(store, input)
  );
}
