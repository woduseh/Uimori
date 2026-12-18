import { randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { storyEndpoints } from '#contracts';
import { storyOperations } from '#contracts/operations';
import type { FastifyInstance } from 'fastify';
import { isNativeWorkContent } from '../../core/content-model.js';
import { ValidationError } from '../../core/validation-error.js';
import { defaultWorkValues, type WorkValues } from '../../core/work-fields.js';
import {
  reduceWorkStateMutations,
  validateWorkStateMutationOps,
  type WorkStateMutationOp,
} from '../../core/work-state-actions.js';
import { AppError, validationAppError } from '../app-errors.js';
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
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import type { Store } from '../store.js';

function normRef(value: string): string {
  return value.trim().normalize('NFKC').toLowerCase();
}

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
  const { checkpoint } = resolveEffectiveSceneCheckpoint(store, chatId, targetRevision);
  const workState = checkpoint.workState ? structuredClone(checkpoint.workState) : {};
  const workStateRevision = checkpoint.workStateRevision ?? 0;
  const workControls = resolveWorkControlsAtRevision(store, chatId, targetRevision, { profile });
  const workControlsRevision = checkpoint.workControlsRevision ?? 0;

  return {
    chatId,
    sourceId: targetRevision,
    workState,
    workStateRevision,
    workControls,
    workControlsRevision,
  };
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
    if (graph && graph.entities.length > 0) {
      ops = ops.map((op) => {
        if (op.type !== 'setOutfit') return op;
        const needle = normRef(op.entity);
        const matched =
          graph.entities.find(
            (e) =>
              e.kind === 'character' &&
              (e.id === op.entity ||
                normRef(e.slug) === needle ||
                normRef(e.name) === needle ||
                e.aliases.some((alias) => normRef(alias) === needle))
          ) ??
          graph.entities.find(
            (e) =>
              e.id === op.entity ||
              normRef(e.slug) === needle ||
              normRef(e.name) === needle ||
              e.aliases.some((alias) => normRef(alias) === needle)
          );
        if (!matched) return op;
        const canonicalEntity = matched.slug || matched.id;
        if (op.outfit === null) {
          return { ...op, entity: canonicalEntity };
        }
        const outfitNeedle = normRef(op.outfit);
        const matchedOutfit = matched.projection?.illustration?.outfits?.find(
          (o) => o.id === op.outfit || normRef(o.name) === outfitNeedle
        );
        return {
          ...op,
          entity: canonicalEntity,
          outfit: matchedOutfit ? matchedOutfit.id : op.outfit,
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
        ? resolveWorkControlsAtRevision(store, input.chatId, targetSourceId, { profile })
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
      const rows = store.db
        .prepare(
          'SELECT id, parent_revision AS parentRevision, created_at AS createdAt FROM sources WHERE chat_id=?'
        )
        .all(input.chatId) as SceneTreeRow[];
      const { childrenByParent } = indexSceneTree(rows);
      const activeAncestry = new Set(
        collectAncestrySourceIds(store, input.chatId, chat.headRevision)
      );
      const targetIsOnActiveBranch = targetSourceId === null || activeAncestry.has(targetSourceId);
      const directChildren = [...(childrenByParent.get(targetSourceId) ?? [])];

      // Preserve off-branch sibling children's pre-mutation inherited values so mutating a shared
      // ancestor `sourceId` never pollutes inactive sibling branches!
      for (const child of directChildren) {
        const isActiveChild = targetIsOnActiveBranch && activeAncestry.has(child.id);
        if (isActiveChild) continue;
        ensureSceneCheckpointInTransaction(store, input.chatId, child.id);
        const siblingCp = readSceneCheckpoint(store, input.chatId, child.id);
        if (!siblingCp) continue;
        const frozenCp = structuredClone(siblingCp);
        let frozenTouched = false;
        if (reduced.changedControls && baseControls && frozenCp.workControls === undefined) {
          frozenCp.workControls = structuredClone(baseControls);
          frozenCp.workControlsRevision = 0;
          frozenTouched = true;
        }
        if (reduced.changedState && frozenCp.workState === undefined) {
          frozenCp.workState = structuredClone(baseState);
          frozenCp.workStateRevision = 0;
          frozenTouched = true;
        }
        if (frozenTouched) {
          writeSceneCheckpointRow(store, input.chatId, child.id, frozenCp);
        }
      }

      // Propagate ONLY down the active branch's unedited inherited checkpoints.
      const queue = targetIsOnActiveBranch
        ? directChildren.filter((c) => activeAncestry.has(c.id))
        : [];
      while (queue.length > 0) {
        const child = queue.shift()!;
        const childCp = readSceneCheckpoint(store, input.chatId, child.id);
        let childTouched = false;
        const nextChildCp = childCp ? structuredClone(childCp) : undefined;
        let stopControlsSubtree = false;
        let stopStateSubtree = false;

        if (reduced.changedControls && reduced.nextControls && nextChildCp) {
          if (
            nextChildCp.workControls !== undefined &&
            (nextChildCp.workControlsRevision ?? 0) === 0 &&
            isDeepStrictEqual(nextChildCp.workControls, baseControls)
          ) {
            nextChildCp.workControls = structuredClone(reduced.nextControls);
            childTouched = true;
          } else if (
            nextChildCp.workControls !== undefined &&
            (nextChildCp.workControlsRevision ?? 0) > 0
          ) {
            stopControlsSubtree = true;
          }
        }
        if (reduced.changedState && nextChildCp) {
          if (
            nextChildCp.workState !== undefined &&
            (nextChildCp.workStateRevision ?? 0) === 0 &&
            isDeepStrictEqual(nextChildCp.workState, baseState)
          ) {
            nextChildCp.workState = structuredClone(reduced.nextState);
            childTouched = true;
          } else if (
            nextChildCp.workState !== undefined &&
            (nextChildCp.workStateRevision ?? 0) > 0
          ) {
            stopStateSubtree = true;
          }
        }
        if (childTouched && nextChildCp) {
          writeSceneCheckpointRow(store, input.chatId, child.id, nextChildCp);
        }
        if (!(stopControlsSubtree && stopStateSubtree)) {
          const nextActiveChildren = (childrenByParent.get(child.id) ?? []).filter((c) =>
            activeAncestry.has(c.id)
          );
          queue.push(...nextActiveChildren);
        }
      }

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

export function workStateActionRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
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
    (input) => {
      const result = applyChatWorkStateAction(store, input);
      if (result.changedControls || result.changedState) {
        publish(input.chatId);
      }
      return result;
    }
  );
}
