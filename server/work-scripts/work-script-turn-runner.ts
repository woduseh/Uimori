import { randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isNativeWorkContent } from '../../core/content-model.js';
import { mapJsonStrings } from '../../core/portable-media-refs.js';
import { defaultWorkValues, type WorkValues } from '../../core/work-fields.js';
import {
  reduceWorkStateMutations,
  WORK_STATE_MAX_JSON_BYTES,
  WORK_STATE_MAX_KEYS,
  type WorkStateMutationOp,
} from '../../core/work-state-actions.js';
import { propagateBranchStateInTransaction } from '../chat/propagate-work-state.js';
import { independentTextMedia } from '../chat/chat-media.js';
import { isSourceAuthoredOpening } from '../chat/authored-opening.js';
import { readEnabledSceneRequests } from '../chat/scene-context.js';
import { recentScriptTurns } from './work-script-context.js';
import {
  ensureSceneCheckpointInTransaction,
  readSceneCheckpoint,
  resolveEffectiveSceneCheckpoint,
  resolveWorkControlsAtRevision,
  writeSceneCheckpointRow,
  type SceneScriptTurnReceipt,
} from '../chat/scene-tree.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import type { Store } from '../store.js';
import {
  collectLegacyOutfitKeysForEntity,
  findEntityForOutfit,
  resolveCanonicalOutfitValue,
} from '../story/outfit-state.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { mergeScriptChanges } from './script-state.js';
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
    editedHash?: string;
    allowAux?: boolean;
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
  if (params.editedHash && source.hash !== params.editedHash) return { ran: false, changed: false };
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

  const previous = params.trigger === 'edit' ? existingCp?.scriptReceipt : undefined;
  const writebackApplied =
    params.writebackApplied ??
    (existingCp?.writerWriteback
      ? !existingCp.writerWriteback.undoneAt
      : (previous?.writebackApplied ?? false));
  const stillCurrent = () => {
    try {
      const latest = store.source(params.sourceId);
      return (
        latest.hash === source.hash &&
        latest.editRevision === source.editRevision &&
        latest.parentRevision === source.parentRevision
      );
    } catch {
      return false;
    }
  };
  const inspected = await compileAndInspectWorkScripts(bot.work.scripts);
  if (!inspected.ok || !inspected.hooks.includes('onTurnCommitted') || !stillCurrent()) {
    return { ran: false, changed: false };
  }

  const openingMeta = resolveChatOpeningMeta(store, params.sourceId, bot.work);
  const recentTurns = recentScriptTurns(store, store.history(source.parentRevision));
  const requestText = readEnabledSceneRequests(store, [source.id]).get(source.id) ?? '';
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
    writebackApplied,
    workState: baseState,
    workControls: baseControls,
    openingId: openingMeta.openingId,
    openingTitle: openingMeta.openingTitle,
    userName,
    sceneCount: openingMeta.sceneCount,
    chatSettings:
      params.allowAux === false ? { ...chat.settings, workScriptAuxEnabled: false } : chat.settings,
    providerHooks: params.providerHooks,
    signal: params.signal,
  });

  const receipt: SceneScriptTurnReceipt = {
    trigger: params.trigger,
    baseWorkState: baseState,
    baseWorkStateRevision: baseStateRev,
    baseWorkControls: baseControls,
    baseWorkControlsRevision: baseControlsRev,
    writebackApplied,
    appliedAt: new Date().toISOString(),
  };
  const recordScriptErrorReceipt = (message: string) => {
    reportUnexpectedFailure('work-script.on-turn-committed', new Error(message));
    try {
      store.transaction(() => {
        if (!stillCurrent()) return;
        ensureSceneCheckpointInTransaction(store, params.chatId, params.sourceId);
        const targetCp = readSceneCheckpoint(store, params.chatId, params.sourceId);
        if (targetCp) {
          // A failed edit never applied an output. Keep the last successful comparison point.
          writeSceneCheckpointRow(store, params.chatId, params.sourceId, {
            ...targetCp,
            scriptReceipt: { ...(previous ?? receipt), error: message.slice(0, 500) },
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

  let persisted: { changed: boolean; deliverEffects?: boolean };
  try {
    persisted = store.transaction(() => {
      if (!stillCurrent()) return { changed: false };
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
      const promoteText = (text: string) => independentTextMedia(store, text);
      const reduced = reduceWorkStateMutations({
        ops: mapJsonStrings(ops, promoteText),
        fields,
        baseControls,
        baseState: mapJsonStrings(hookResult.nextState, promoteText),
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

      ensureSceneCheckpointInTransaction(store, params.chatId, params.sourceId);
      const prevCp = readSceneCheckpoint(store, params.chatId, params.sourceId)!;
      const checkpoint = resolveEffectiveSceneCheckpoint(
        store,
        params.chatId,
        params.sourceId
      ).checkpoint;
      const prevEffectiveState = checkpoint.workState ?? {};
      const prevEffectiveControls = resolveWorkControlsAtRevision(
        store,
        params.chatId,
        params.sourceId,
        { profile: currentProfile, checkpoint }
      );

      // Compare only the hook's applied changes, excluding user actions.
      // Older checkpoints lack outputs. In that case preserve differences from the base.
      const { merged: nextState, applied: appliedState } = mergeScriptChanges(
        previous?.appliedWorkState ?? baseState,
        reduced.nextState,
        prevEffectiveState,
        'keep-live'
      );
      const controls =
        reduced.nextControls && prevEffectiveControls && baseControls
          ? mergeScriptChanges(
              previous?.appliedWorkControls ?? baseControls,
              reduced.nextControls,
              prevEffectiveControls,
              'keep-live'
            )
          : { merged: reduced.nextControls, applied: reduced.nextControls };
      const nextControls = controls.merged;
      for (const state of new Set([nextState, appliedState])) {
        if (Object.keys(state).length > WORK_STATE_MAX_KEYS) {
          throw new Error('WORK_STATE_TOO_MANY_KEYS');
        }
        if (Buffer.byteLength(JSON.stringify(state)) > WORK_STATE_MAX_JSON_BYTES) {
          throw new Error('WORK_STATE_TOO_LARGE');
        }
      }
      const stateChanged = !isDeepStrictEqual(nextState, prevEffectiveState);
      const controlsChanged =
        nextControls !== null && !isDeepStrictEqual(nextControls, prevEffectiveControls);
      writeSceneCheckpointRow(store, params.chatId, params.sourceId, {
        ...prevCp,
        ...(stateChanged
          ? {
              workState: nextState,
              workStateRevision: Math.max(baseStateRev, prevCp.workStateRevision ?? 0) + 1,
            }
          : {}),
        ...(controlsChanged
          ? {
              workControls: nextControls,
              workControlsRevision: Math.max(baseControlsRev, prevCp.workControlsRevision ?? 0) + 1,
            }
          : {}),
        scriptReceipt: {
          ...receipt,
          ...(!isDeepStrictEqual(appliedState, baseState)
            ? { appliedWorkState: appliedState }
            : {}),
          ...(controls.applied && !isDeepStrictEqual(controls.applied, baseControls)
            ? { appliedWorkControls: controls.applied }
            : {}),
          error: null,
        },
      });

      if (stateChanged || controlsChanged) {
        const headRevision = store.chat(params.chatId).headRevision;
        if (params.trigger === 'edit' || headRevision !== params.sourceId) {
          propagateBranchStateInTransaction(store, {
            chatId: params.chatId,
            headRevision,
            targetSourceId: params.sourceId,
            changedControls: controlsChanged,
            baseControls: prevEffectiveControls,
            nextControls,
            changedState: stateChanged,
            baseState: prevEffectiveState,
            nextState,
          });
        }
      }

      if (controlsChanged) {
        store.event(params.chatId, 'work-controls.updated', params.sourceId);
      }
      if (stateChanged || controlsChanged) {
        store.event(params.chatId, 'context.updated', params.sourceId);
      }
      return {
        changed: stateChanged || controlsChanged,
        deliverEffects: store.chat(params.chatId).headRevision === params.sourceId,
      };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordScriptErrorReceipt(message);
    return { ran: true, changed: false, error: message };
  }

  if (persisted.changed) {
    params.publish?.(params.chatId);
  }
  if (persisted.deliverEffects) {
    const sfx = hookResult.uiEffects.flatMap((effect) =>
      effect.type === 'playSfx' ? [effect.track] : []
    );
    if (hookResult.notice || sfx.length) {
      store.onTurnEffects?.(params.chatId, { notice: hookResult.notice, sfx });
    }
  }
  return { ran: true, changed: persisted.changed };
}
