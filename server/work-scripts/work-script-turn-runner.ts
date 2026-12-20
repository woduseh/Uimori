import { randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isNativeWorkContent } from '../../core/content-model.js';
import { defaultWorkValues, type WorkValues } from '../../core/work-fields.js';
import {
  reduceWorkStateMutations,
  WORK_STATE_MAX_JSON_BYTES,
  WORK_STATE_MAX_KEYS,
  type WorkStateMutationOp,
} from '../../core/work-state-actions.js';
import { isSourceAuthoredOpening } from '../chat/authored-opening.js';
import {
  collectAncestrySourceIds,
  ensureSceneCheckpointInTransaction,
  indexSceneTree,
  readSceneCheckpoint,
  resolveEffectiveSceneCheckpoint,
  resolveWorkControlsAtRevision,
  resolveWorkStateAtRevision,
  writeSceneCheckpointRow,
  writeSceneCheckpointWorkControlsInTransaction,
  writeSceneCheckpointWorkStateInTransaction,
  type SceneScriptTurnReceipt,
  type SceneTreeRow,
} from '../chat/scene-tree.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import type { Store } from '../store.js';
import {
  collectLegacyOutfitKeysForEntity,
  findEntityForOutfit,
  resolveCanonicalOutfitValue,
} from '../story/outfit-state.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import {
  compileAndInspectWorkScripts,
  runWorkScriptTurnCommittedHook,
  type WorkScriptProviderHooks,
} from './work-script-runtime.js';

function resolveChatOpeningMeta(
  store: Store,
  headRevision: string | null,
  work: { openings: readonly { id: string; title: string }[] }
): {
  openingId: string | null;
  openingTitle: string | null;
  sceneCount: number;
  turnNumber: number;
} {
  const history = store.historyMeta(headRevision);
  let openingId: string | null = null;
  let openingTitle: string | null = null;
  let openingCount = 0;
  if (history.length > 0) {
    const first = history[0]!;
    if (isSourceAuthoredOpening(store, first.revision)) {
      openingCount = 1;
      const row = store.db
        .prepare(
          `SELECT json_extract(r.snapshot,'$.packageStart.startId') AS startId,
                  json_extract(r.snapshot,'$.packageStart.title') AS title
           FROM sources s JOIN runs r ON r.id=s.run_id WHERE s.id=?`
        )
        .get(first.revision) as { startId: string | null; title: string | null } | undefined;
      openingId = row?.startId ?? null;
      openingTitle = row?.title ?? work.openings.find((o) => o.id === openingId)?.title ?? null;
    }
  }
  return {
    openingId,
    openingTitle,
    sceneCount: history.length,
    turnNumber: Math.max(0, history.length - openingCount),
  };
}

function resolveChatPersonaTitle(store: Store, chatId: string): string {
  try {
    const profile = store.product.profile(chatId);
    const personaRef = profile.packageAttachments?.find((a) => a.role === 'persona');
    if (!personaRef) return 'User';
    return (
      store.product.stored('content', personaRef.id, personaRef.revision).title?.trim() || 'User'
    );
  } catch {
    return 'User';
  }
}

/**
 * Executes a Native Work's `onTurnCommitted` script hook after a scene commits or is edited.
 * - Strictly branch-isolated on `sourceId`'s `scene_checkpoint`.
 * - Idempotent on edit: replays from `scriptReceipt.baseWorkState` (captured before the hook
 *   first ran on this scene) so XP/calendar/counters never double-count.
 * - Non-destructive: script errors/timeouts never revert or lose committed story prose.
 */
export async function runPostCommitWorkScript(
  store: Store,
  params: {
    chatId: string;
    sourceId: string;
    runId?: string | null;
    trigger: 'commit' | 'edit';
    writebackApplied?: boolean;
    providerHooks?: WorkScriptProviderHooks;
    publish?: (chatId: string) => void;
    signal?: AbortSignal;
  }
): Promise<{ ran: boolean; changed: boolean; error?: string }> {
  let chat: ReturnType<Store['chat']>;
  let source: ReturnType<Store['source']>;
  try {
    chat = store.chat(params.chatId);
    source = store.source(params.sourceId);
  } catch {
    return { ran: false, changed: false };
  }
  if (source.chatId !== params.chatId) return { ran: false, changed: false };
  if (!chat.botId) return { ran: false, changed: false };

  let bot: ReturnType<Store['product']['stored']>;
  try {
    const profile = store.product.profile(params.chatId, chat);
    const botAtt = profile.packageAttachments?.find((a) => a.role === 'bot' && a.id === chat.botId);
    bot = store.product.stored('content', chat.botId, botAtt?.revision);
  } catch {
    return { ran: false, changed: false };
  }
  if (!isNativeWorkContent(bot) || !bot.work.scripts?.modules.length) {
    return { ran: false, changed: false };
  }

  // Skip authored openings and flashback/omitted scenes.
  const isOpening = isSourceAuthoredOpening(store, params.sourceId);
  if (isOpening) return { ran: false, changed: false };
  try {
    const frame = store.narrativeLedger.readFrame(params.chatId);
    if (frame.defaults.sceneOverrides?.[params.sourceId]?.kind === 'omitted') {
      return { ran: false, changed: false };
    }
  } catch {}

  const inspected = await compileAndInspectWorkScripts(bot.work.scripts);
  if (!inspected.ok || !inspected.hooks.includes('onTurnCommitted')) {
    return { ran: false, changed: false };
  }

  const expectedHash = source.hash;
  const profile = store.product.profile(params.chatId, chat);
  const existingCp = readSceneCheckpoint(store, params.chatId, params.sourceId);

  // Determine pre-hook base state/controls so edits replay cleanly without double-counting.
  let baseState: Record<string, unknown>;
  let baseStateRev: number;
  let baseControls: WorkValues | null;
  let baseControlsRev: number;

  if (params.trigger === 'edit' && existingCp?.scriptReceipt) {
    baseState = existingCp.scriptReceipt.baseWorkState
      ? structuredClone(existingCp.scriptReceipt.baseWorkState)
      : {};
    baseStateRev = existingCp.scriptReceipt.baseWorkStateRevision ?? 0;
    baseControls = existingCp.scriptReceipt.baseWorkControls
      ? structuredClone(existingCp.scriptReceipt.baseWorkControls)
      : resolveWorkControlsAtRevision(store, params.chatId, source.parentRevision, { profile });
    baseControlsRev = existingCp.scriptReceipt.baseWorkControlsRevision ?? 0;
  } else if (params.trigger === 'edit') {
    const parentResolved = resolveEffectiveSceneCheckpoint(
      store,
      params.chatId,
      source.parentRevision
    ).checkpoint;
    baseState = parentResolved.workState ? structuredClone(parentResolved.workState) : {};
    baseStateRev = parentResolved.workStateRevision ?? 0;
    baseControls = resolveWorkControlsAtRevision(store, params.chatId, source.parentRevision, {
      profile,
      checkpoint: parentResolved,
    });
    baseControlsRev = parentResolved.workControlsRevision ?? 0;
  } else {
    const currentResolved = resolveEffectiveSceneCheckpoint(
      store,
      params.chatId,
      params.sourceId
    ).checkpoint;
    baseState = currentResolved.workState ? structuredClone(currentResolved.workState) : {};
    baseStateRev = currentResolved.workStateRevision ?? 0;
    baseControls = resolveWorkControlsAtRevision(store, params.chatId, params.sourceId, {
      profile,
      checkpoint: currentResolved,
    });
    baseControlsRev = currentResolved.workControlsRevision ?? 0;
  }

  const openingMeta = resolveChatOpeningMeta(store, params.sourceId, bot.work);
  const historyEntries = store.history(source.parentRevision).slice(-3);
  const recentTurns = historyEntries.map((h) => {
    let prevRequestText = '';
    try {
      prevRequestText = store.sourceMetadata(h.revision).requestText ?? '';
    } catch {}
    return {
      sourceId: h.revision,
      requestText: prevRequestText,
      text: h.text,
    };
  });
  const runRequestRow = source.runId
    ? (store.db.prepare('SELECT request FROM runs WHERE id=?').get(source.runId) as
        | { request: string | null }
        | undefined)
    : undefined;
  const requestText = runRequestRow?.request ?? '';
  const userName = resolveChatPersonaTitle(store, params.chatId);

  const hookResult = await runWorkScriptTurnCommittedHook(store, {
    content: bot,
    chatId: params.chatId,
    runId: params.runId ?? source.runId ?? null,
    trigger: params.trigger,
    turn: {
      sourceId: source.id,
      parentRevision: source.parentRevision,
      requestText,
      text: source.text,
      turnNumber: openingMeta.turnNumber,
      isOpening: false,
    },
    recentTurns,
    writebackApplied: Boolean(params.writebackApplied),
    workState: baseState,
    workControls: baseControls,
    openingId: openingMeta.openingId,
    openingTitle: openingMeta.openingTitle,
    userName,
    sceneCount: openingMeta.sceneCount,
    chatSettings: chat.settings,
    providerHooks: params.providerHooks,
    signal: params.signal,
  });

  const recordScriptErrorReceipt = (message: string) => {
    reportUnexpectedFailure('work-script.on-turn-committed', new Error(message));
    try {
      store.transaction(() => {
        const currentCp = readSceneCheckpoint(store, params.chatId, params.sourceId);
        if (!currentCp) ensureSceneCheckpointInTransaction(store, params.chatId, params.sourceId);
        const targetCp = readSceneCheckpoint(store, params.chatId, params.sourceId);
        if (targetCp) {
          const receipt: SceneScriptTurnReceipt = {
            trigger: params.trigger,
            baseWorkState: structuredClone(baseState),
            baseWorkStateRevision: baseStateRev,
            baseWorkControls: baseControls ? structuredClone(baseControls) : null,
            baseWorkControlsRevision: baseControlsRev,
            appliedAt: new Date().toISOString(),
            error: message.slice(0, 500),
          };
          writeSceneCheckpointRow(store, params.chatId, params.sourceId, {
            ...targetCp,
            scriptReceipt: receipt,
          });
        }
      });
    } catch {}
  };

  if (!hookResult.ok) {
    recordScriptErrorReceipt(hookResult.message);
    return { ran: true, changed: false, error: hookResult.message };
  }

  if (!hookResult.hasHook) {
    return { ran: false, changed: false };
  }

  let persisted: { changed: boolean };
  try {
    persisted = store.transaction(() => {
      // Verify source still exists & wasn't edited again while hook was awaiting async aux LLM.
      let latestSource: ReturnType<Store['source']>;
      try {
        latestSource = store.source(params.sourceId);
      } catch {
        return { changed: false };
      }
      if (latestSource.hash !== expectedHash) {
        return { changed: false };
      }

      let currentProfile = store.product.profile(params.chatId);
      if (
        hookResult.controlOps.length > 0 &&
        !currentProfile.workSession?.fields.length &&
        bot.work.controls?.length
      ) {
        store.product.setProfileWorkSessionInTransaction(params.chatId, {
          fields: structuredClone(bot.work.controls),
          initialValues: defaultWorkValues(bot.work.controls),
        });
        currentProfile = store.product.profile(params.chatId);
      }

      const fields = currentProfile.workSession?.fields ?? [];
      const graph = hookResult.outfitOps.length > 0 ? readNarrativeGraph(store.db, bot.id) : null;
      const outfitEntityById = new Map(
        (graph?.entities ?? []).map((entity) => [entity.id, entity] as const)
      );
      const ops: WorkStateMutationOp[] = [];
      for (const cOp of hookResult.controlOps) {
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
      for (const oOp of hookResult.outfitOps) {
        const matched = graph ? findEntityForOutfit(graph.entities, oOp.entity) : undefined;
        ops.push({
          type: 'setOutfit',
          entity: matched ? matched.id : oOp.entity,
          outfit: oOp.outfit === null ? null : resolveCanonicalOutfitValue(matched, oOp.outfit),
        });
      }

      // Apply control/outfit ops on top of hookResult.nextState (validated for size & key count).
      const reduced = reduceWorkStateMutations({
        ops,
        fields,
        baseControls,
        baseState: hookResult.nextState,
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

      if (Object.keys(reduced.nextState).length > WORK_STATE_MAX_KEYS) {
        throw new Error('WORK_STATE_TOO_MANY_KEYS');
      }
      const stateBytes = new TextEncoder().encode(JSON.stringify(reduced.nextState)).byteLength;
      if (stateBytes > WORK_STATE_MAX_JSON_BYTES) {
        throw new Error('WORK_STATE_TOO_LARGE');
      }

      const prevCp = readSceneCheckpoint(store, params.chatId, params.sourceId);
      const prevEffectiveState = resolveWorkStateAtRevision(
        store,
        params.chatId,
        params.sourceId
      ).values;
      const prevEffectiveControls = resolveWorkControlsAtRevision(
        store,
        params.chatId,
        params.sourceId,
        {
          profile: currentProfile,
        }
      );
      const stateChanged = !isDeepStrictEqual(reduced.nextState, prevEffectiveState);
      const controlsChanged = Boolean(
        reduced.changedControls &&
          reduced.nextControls &&
          !isDeepStrictEqual(reduced.nextControls, prevEffectiveControls)
      );

      const nextStateRev = stateChanged
        ? Math.max(baseStateRev, prevCp?.workStateRevision ?? 0) + 1
        : (prevCp?.workStateRevision ?? baseStateRev);
      const nextControlsRev = controlsChanged
        ? Math.max(baseControlsRev, prevCp?.workControlsRevision ?? 0) + 1
        : (prevCp?.workControlsRevision ?? baseControlsRev);

      if (controlsChanged && reduced.nextControls) {
        writeSceneCheckpointWorkControlsInTransaction(
          store,
          params.chatId,
          params.sourceId,
          reduced.nextControls,
          nextControlsRev
        );
      }
      if (stateChanged) {
        writeSceneCheckpointWorkStateInTransaction(
          store,
          params.chatId,
          params.sourceId,
          reduced.nextState,
          nextStateRev
        );
      }

      const currentCp = readSceneCheckpoint(store, params.chatId, params.sourceId);
      if (currentCp) {
        const receipt: SceneScriptTurnReceipt = {
          trigger: params.trigger,
          baseWorkState: structuredClone(baseState),
          baseWorkStateRevision: baseStateRev,
          baseWorkControls: baseControls ? structuredClone(baseControls) : null,
          baseWorkControlsRevision: baseControlsRev,
          appliedAt: new Date().toISOString(),
          error: null,
        };
        writeSceneCheckpointRow(store, params.chatId, params.sourceId, {
          ...currentCp,
          scriptReceipt: receipt,
        });
      }

      // On edit of an ancestor node, propagate down active-branch unedited inherited checkpoints
      // while freezing off-branch siblings so sibling branches stay 100% isolated.
      if (params.trigger === 'edit' && (stateChanged || controlsChanged)) {
        const currentChat = store.chat(params.chatId);
        const rows = store.db
          .prepare(
            'SELECT id, parent_revision AS parentRevision, created_at AS createdAt FROM sources WHERE chat_id=?'
          )
          .all(params.chatId) as SceneTreeRow[];
        const { childrenByParent } = indexSceneTree(rows);
        const activeAncestry = new Set(
          collectAncestrySourceIds(store, params.chatId, currentChat.headRevision)
        );
        const targetOnActive = activeAncestry.has(params.sourceId);
        const directChildren = [...(childrenByParent.get(params.sourceId) ?? [])];

        for (const child of directChildren) {
          if (targetOnActive && activeAncestry.has(child.id)) continue;
          ensureSceneCheckpointInTransaction(store, params.chatId, child.id);
          const siblingCp = readSceneCheckpoint(store, params.chatId, child.id);
          if (!siblingCp) continue;
          const frozen = structuredClone(siblingCp);
          let frozenTouched = false;
          if (controlsChanged && prevEffectiveControls && frozen.workControls === undefined) {
            frozen.workControls = structuredClone(prevEffectiveControls);
            frozen.workControlsRevision = 0;
            frozenTouched = true;
          }
          if (stateChanged && frozen.workState === undefined) {
            frozen.workState = structuredClone(prevEffectiveState);
            frozen.workStateRevision = 0;
            frozenTouched = true;
          }
          if (frozenTouched) writeSceneCheckpointRow(store, params.chatId, child.id, frozen);
        }

        const queue = targetOnActive ? directChildren.filter((c) => activeAncestry.has(c.id)) : [];
        while (queue.length > 0) {
          const child = queue.shift()!;
          const childCp = readSceneCheckpoint(store, params.chatId, child.id);
          if (!childCp) continue;
          const nextChild = structuredClone(childCp);
          let childTouched = false;
          let stopCtrl = false;
          let stopState = false;
          if (controlsChanged && reduced.nextControls) {
            if (
              nextChild.workControls !== undefined &&
              (nextChild.workControlsRevision ?? 0) === 0 &&
              isDeepStrictEqual(nextChild.workControls, prevEffectiveControls)
            ) {
              nextChild.workControls = structuredClone(reduced.nextControls);
              childTouched = true;
            } else if ((nextChild.workControlsRevision ?? 0) > 0) {
              stopCtrl = true;
            }
          }
          if (stateChanged) {
            if (
              nextChild.workState !== undefined &&
              (nextChild.workStateRevision ?? 0) === 0 &&
              isDeepStrictEqual(nextChild.workState, prevEffectiveState)
            ) {
              nextChild.workState = structuredClone(reduced.nextState);
              childTouched = true;
            } else if ((nextChild.workStateRevision ?? 0) > 0) {
              stopState = true;
            }
          }
          if (childTouched) writeSceneCheckpointRow(store, params.chatId, child.id, nextChild);
          if (!(stopCtrl && stopState)) {
            queue.push(
              ...(childrenByParent.get(child.id) ?? []).filter((c) => activeAncestry.has(c.id))
            );
          }
        }
      }

      if (controlsChanged) {
        store.event(params.chatId, 'work-controls.updated', params.sourceId);
      }
      if (stateChanged || controlsChanged) {
        store.event(params.chatId, 'context.updated', params.sourceId);
      }
      return { changed: stateChanged || controlsChanged };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordScriptErrorReceipt(message);
    return { ran: true, changed: false, error: message };
  }

  if (persisted.changed) {
    params.publish?.(params.chatId);
  }
  return { ran: true, changed: persisted.changed };
}
