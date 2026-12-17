import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { sha256Hex } from '../../core/sha256.js';
import { displayTranslationJob } from '../../core/translation-display.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import { pruneUnreferencedIllustrationResearch } from '../execution/execution-retention.js';
import { remapContinuityScenes } from '../illustration/illustration-continuity.js';
import { detachAttemptUsage } from '../providers/usage-accounting.js';
import { fields, HttpError, record, text } from '../request-validation.js';
import type { Source, Store } from '../store.js';
import { compileEditedSourceText } from '../story/story-ui-assets.js';
import { assertChatIdleForDeletion } from './chat-deletion.js';
import { assertSceneOwnedByChat } from './scene-branch-ops.js';
import { reanchorRunsAndTurnFrameInTransaction } from './scene-deletion.js';
import { sceneTitle, setSceneTitle } from './scene-titles.js';
import {
  assertNoActiveRuns,
  captureSceneCheckpointInTransaction,
  collectAncestrySourceIds,
  isContextCheckpointValidForAncestry,
  readSceneCheckpoint,
  reanchorSceneNotesInTransaction,
  resolveEffectiveSceneCheckpoint,
  restoreSceneCheckpointInTransaction,
  scrubDeletedScenesFromCheckpointsInTransaction,
  type SceneStateCheckpoint,
  type SceneWriterWritebackReceipt,
  writeSceneCheckpointRow,
} from './scene-tree.js';
import { latestTranslation } from './source-editing.js';

export type ManuscriptToolOptions = {
  schedulePlacement?: boolean;
};

type NewSceneSpec = {
  text: string;
  requestText?: string | null;
  title?: string | null;
  translationText?: string;
  isOpening?: boolean;
};

function parseNewSceneSpec(raw: unknown, label = 'scene'): NewSceneSpec {
  const obj = record(raw);
  fields(obj, ['text', 'requestText', 'title', 'translationText', 'isOpening']);
  const sceneText = text(obj.text, `${label} text`, SOURCE_TEXT_MAX_CHARS);
  if (!sceneText.trim()) throw new HttpError(400, `${label} text must not be blank`);
  const requestText =
    obj.requestText === undefined || obj.requestText === null
      ? (obj.requestText as null | undefined)
      : text(obj.requestText, `${label} requestText`, SOURCE_TEXT_MAX_CHARS, true);
  const title =
    obj.title === undefined || obj.title === null
      ? (obj.title as null | undefined)
      : text(obj.title, `${label} title`, 200);
  const translationText =
    obj.translationText === undefined
      ? undefined
      : text(obj.translationText, `${label} translationText`, SOURCE_TEXT_MAX_CHARS);
  if (obj.isOpening !== undefined && typeof obj.isOpening !== 'boolean') {
    throw new HttpError(400, `Invalid ${label} isOpening option`);
  }
  return {
    text: sceneText,
    ...(requestText !== undefined ? { requestText } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(translationText !== undefined ? { translationText } : {}),
    ...(typeof obj.isOpening === 'boolean' ? { isOpening: obj.isOpening } : {}),
  };
}

function finalizeCreatedStandaloneScene(
  store: Store,
  chatId: string,
  created: Source,
  spec: NewSceneSpec,
  options: ManuscriptToolOptions
) {
  let finalSource = created;
  const compiled = compileEditedSourceText(store, created.id, spec.text);
  if (compiled.text !== spec.text) {
    const nextHash = sha256Hex(compiled.text);
    store
      .stmt('UPDATE sources SET text=?, hash=? WHERE id=?')
      .run(compiled.text, nextHash, created.id);
    finalSource = store.source(created.id);
  }
  if (typeof spec.title === 'string' && spec.title.trim().length > 0) {
    setSceneTitle(store, finalSource.id, { title: spec.title.trim(), expectedTitle: '' });
  }
  let translationRevision: number | undefined;
  if (typeof spec.translationText === 'string' && spec.translationText.trim().length > 0) {
    translationRevision =
      store.editTranslation(
        finalSource.id,
        { text: spec.translationText, expectedSourceHash: finalSource.hash },
        options
      ).revision ?? 0;
  }
  return {
    source: finalSource,
    storyUiFailures: compiled.failures,
    translationRevision,
    receipt: {
      sourceId: finalSource.id,
      parentRevision: finalSource.parentRevision,
      sourceHash: finalSource.hash,
      ...(spec.title ? { title: spec.title.trim() } : {}),
      ...(translationRevision !== undefined ? { translationRevision } : {}),
      ...(compiled.failures.length ? { storyUiFailures: compiled.failures } : {}),
      editTarget: {
        chatId,
        sourceId: finalSource.id,
        target: 'original' as const,
        expectedRevision: 0,
        expectedSourceHash: finalSource.hash,
        expectedTextHash: sha256Hex(finalSource.text),
      },
    },
  };
}

export function appendManyHelperScenes(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  options: ManuscriptToolOptions = {}
) {
  fields(args, ['scenes', 'parentRevision', 'advanceHead', 'expectedHeadRevision']);
  if (!Array.isArray(args.scenes) || args.scenes.length < 1 || args.scenes.length > 128) {
    throw new HttpError(400, 'scenes must contain 1 to 128 scene items');
  }
  const specs = args.scenes.map((item, idx) => parseNewSceneSpec(item, `scenes[${idx}]`));
  if (args.advanceHead !== undefined && typeof args.advanceHead !== 'boolean') {
    throw new HttpError(400, 'Invalid advanceHead option');
  }
  const advanceHead = args.advanceHead !== false;
  const explicitParent =
    args.parentRevision === undefined
      ? undefined
      : args.parentRevision === null
        ? null
        : text(args.parentRevision, 'parentRevision', 100);

  return store.transaction(() => {
    const chat = store.writableChat(chatId);
    assertNoActiveRuns(store, chatId);
    if (
      args.expectedHeadRevision !== undefined &&
      args.expectedHeadRevision !== chat.headRevision
    ) {
      throw new HttpError(409, 'Chat head changed; read current head again');
    }
    let cursorParent = explicitParent !== undefined ? explicitParent : chat.headRevision;
    if (cursorParent !== null) {
      assertSceneOwnedByChat(store, chatId, cursorParent);
    }

    const items = [];
    for (const spec of specs) {
      const created = store.sources.createStandaloneInTransaction(chatId, {
        text: spec.text,
        ...(spec.requestText !== undefined ? { requestText: spec.requestText } : {}),
        parentRevision: cursorParent,
        advanceHead,
        ...(spec.isOpening !== undefined ? { isOpening: spec.isOpening } : {}),
      });
      const finalized = finalizeCreatedStandaloneScene(store, chatId, created, spec, options);
      items.push(finalized.receipt);
      cursorParent = finalized.source.id;
    }

    return {
      changed: true,
      chatId,
      count: items.length,
      firstSourceId: items[0]!.sourceId,
      lastSourceId: items[items.length - 1]!.sourceId,
      sourceIds: items.map((i) => i.sourceId),
      headRevision: store.chat(chatId).headRevision,
      items,
    };
  });
}

export function insertScenesBetween(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  options: ManuscriptToolOptions = {}
) {
  fields(args, [
    'beforeSourceId',
    'parentRevision',
    'text',
    'requestText',
    'title',
    'translationText',
    'isOpening',
    'scenes',
    'expectedHeadRevision',
  ]);
  const beforeSourceId = text(args.beforeSourceId, 'beforeSourceId', 100);
  if (args.scenes !== undefined && args.text !== undefined) {
    throw new HttpError(400, 'Pass either text (single scene) or scenes (array), not both');
  }
  let specs: NewSceneSpec[];
  if (args.scenes !== undefined) {
    if (!Array.isArray(args.scenes) || args.scenes.length < 1 || args.scenes.length > 64) {
      throw new HttpError(400, 'scenes must contain 1 to 64 scene items');
    }
    specs = args.scenes.map((item, idx) => parseNewSceneSpec(item, `scenes[${idx}]`));
  } else {
    specs = [
      parseNewSceneSpec(
        {
          text: args.text,
          ...(args.requestText !== undefined ? { requestText: args.requestText } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.translationText !== undefined ? { translationText: args.translationText } : {}),
          ...(args.isOpening !== undefined ? { isOpening: args.isOpening } : {}),
        },
        'scene'
      ),
    ];
  }
  const explicitParent =
    args.parentRevision === undefined
      ? undefined
      : args.parentRevision === null
        ? null
        : text(args.parentRevision, 'parentRevision', 100);

  return store.transaction(() => {
    const chat = store.writableChat(chatId);
    assertNoActiveRuns(store, chatId);
    if (
      args.expectedHeadRevision !== undefined &&
      args.expectedHeadRevision !== chat.headRevision
    ) {
      throw new HttpError(409, 'Chat head changed; read current head again');
    }
    assertSceneOwnedByChat(store, chatId, beforeSourceId);
    const beforeOriginal = store.sourceOriginal(beforeSourceId);
    if (explicitParent !== undefined && beforeOriginal.parentRevision !== explicitParent) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }

    let cursorParent = beforeOriginal.parentRevision;
    const items = [];
    for (const spec of specs) {
      const created = store.sources.createStandaloneInTransaction(chatId, {
        text: spec.text,
        ...(spec.requestText !== undefined ? { requestText: spec.requestText } : {}),
        parentRevision: cursorParent,
        advanceHead: false,
        ...(spec.isOpening !== undefined ? { isOpening: spec.isOpening } : {}),
      });
      const finalized = finalizeCreatedStandaloneScene(store, chatId, created, spec, options);
      items.push(finalized.receipt);
      cursorParent = finalized.source.id;
    }

    const lastInsertedId = items[items.length - 1]!.sourceId;
    store.db
      .prepare('UPDATE sources SET parent_revision=? WHERE id=? AND chat_id=?')
      .run(lastInsertedId, beforeSourceId, chatId);
    if (beforeOriginal.runId) {
      store.db
        .prepare('UPDATE runs SET parent_revision=? WHERE id=? AND chat_id=?')
        .run(lastInsertedId, beforeOriginal.runId, chatId);
    }
    invalidateCompactedCheckpointsTouching(store, chatId, new Set([beforeSourceId]));
    store.db
      .prepare('UPDATE chats SET settings_revision=settings_revision+1 WHERE id=?')
      .run(chatId);
    store.event(chatId, 'context.updated', chatId);

    return {
      changed: true,
      chatId,
      afterParentRevision: beforeOriginal.parentRevision,
      beforeSourceId,
      count: items.length,
      firstInsertedId: items[0]!.sourceId,
      lastInsertedId,
      sourceIds: items.map((i) => i.sourceId),
      headRevision: store.chat(chatId).headRevision,
      items,
    };
  });
}

export function splitHelperScene(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  options: ManuscriptToolOptions = {}
) {
  fields(args, [
    'sourceId',
    'parts',
    'expectedRevision',
    'expectedSourceHash',
    'moveLedgerToLastPart',
  ]);
  const sourceId = text(args.sourceId, 'sourceId', 100);
  if (!Array.isArray(args.parts) || args.parts.length < 2 || args.parts.length > 16) {
    throw new HttpError(400, 'parts must contain 2 to 16 scene segments');
  }
  const specs = args.parts.map((item, idx) => parseNewSceneSpec(item, `parts[${idx}]`));
  if (args.moveLedgerToLastPart !== undefined && typeof args.moveLedgerToLastPart !== 'boolean') {
    throw new HttpError(400, 'Invalid moveLedgerToLastPart option');
  }
  const moveLedgerToLastPart = args.moveLedgerToLastPart !== false;

  return store.transaction(() => {
    const chat = store.writableChat(chatId);
    assertNoActiveRuns(store, chatId);
    const source = assertSceneOwnedByChat(store, chatId, sourceId);
    if (
      args.expectedRevision !== undefined &&
      Number(args.expectedRevision) !== (source.editRevision ?? 0)
    ) {
      throw new HttpError(409, 'Scene changed; read the current scene again');
    }
    if (args.expectedSourceHash !== undefined && args.expectedSourceHash !== source.hash) {
      throw new HttpError(409, 'Scene changed; read the current scene again');
    }

    const directChildren = (
      store.db
        .prepare('SELECT id, run_id AS runId FROM sources WHERE chat_id=? AND parent_revision=?')
        .all(chatId, sourceId) as { id: string; runId: string | null }[]
    ).map((r) => ({ id: String(r.id), runId: r.runId ? String(r.runId) : null }));

    if (chat.headRevision === sourceId) {
      captureSceneCheckpointInTransaction(store, chatId, sourceId);
    }
    const originalCheckpoint = readSceneCheckpoint(store, chatId, sourceId);

    const firstSpec = specs[0]!;
    const compiledFirst = compileEditedSourceText(store, sourceId, firstSpec.text);
    const updatedFirst =
      compiledFirst.text !== source.text
        ? store.editSource(sourceId, {
            text: compiledFirst.text,
            expectedRevision: source.editRevision ?? 0,
          })
        : source;
    if (firstSpec.requestText !== undefined) {
      store.db
        .prepare('UPDATE sources SET request_text=? WHERE id=? AND chat_id=?')
        .run(
          firstSpec.requestText && firstSpec.requestText.length > 0 ? firstSpec.requestText : null,
          sourceId,
          chatId
        );
    }
    if (firstSpec.title !== undefined) {
      const currentTitle = sceneTitle(store, sourceId);
      setSceneTitle(store, sourceId, {
        title: firstSpec.title === null ? '' : firstSpec.title.trim(),
        expectedTitle: currentTitle,
      });
    }
    let firstTransRev: number | undefined;
    if (
      typeof firstSpec.translationText === 'string' &&
      firstSpec.translationText.trim().length > 0
    ) {
      firstTransRev =
        store.editTranslation(
          sourceId,
          { text: firstSpec.translationText, expectedSourceHash: updatedFirst.hash },
          options
        ).revision ?? 0;
    }

    const items = [
      {
        sourceId: updatedFirst.id,
        parentRevision: updatedFirst.parentRevision,
        sourceHash: updatedFirst.hash,
        ...(firstTransRev !== undefined ? { translationRevision: firstTransRev } : {}),
        ...(compiledFirst.failures.length ? { storyUiFailures: compiledFirst.failures } : {}),
        editTarget: {
          chatId,
          sourceId: updatedFirst.id,
          target: 'original' as const,
          expectedRevision: updatedFirst.editRevision ?? 0,
          expectedSourceHash: updatedFirst.hash,
          expectedTextHash: sha256Hex(updatedFirst.text),
        },
      },
    ];

    let cursorParent = updatedFirst.id;
    const extraSpecs = specs.slice(1);
    for (let idx = 0; idx < extraSpecs.length; idx++) {
      const spec = extraSpecs[idx]!;
      const isLastPart = idx === extraSpecs.length - 1;
      const created = store.sources.createStandaloneInTransaction(chatId, {
        text: spec.text,
        ...(spec.requestText !== undefined ? { requestText: spec.requestText } : {}),
        parentRevision: cursorParent,
        advanceHead: false,
      });
      const finalized = finalizeCreatedStandaloneScene(store, chatId, created, spec, options);
      if (originalCheckpoint) {
        const cloned = structuredClone(originalCheckpoint);
        if (!moveLedgerToLastPart || !isLastPart) {
          delete cloned.writerWriteback;
        }
        writeSceneCheckpointRow(store, chatId, finalized.source.id, {
          ...cloned,
          capturedAt: new Date().toISOString(),
        });
      }
      items.push(finalized.receipt);
      cursorParent = finalized.source.id;
    }
    if (moveLedgerToLastPart && originalCheckpoint?.writerWriteback !== undefined) {
      const firstCp = readSceneCheckpoint(store, chatId, sourceId);
      if (firstCp && firstCp.writerWriteback !== undefined) {
        delete firstCp.writerWriteback;
        writeSceneCheckpointRow(store, chatId, sourceId, firstCp);
      }
    }

    const lastPart = store.source(cursorParent);
    for (const child of directChildren) {
      store.db
        .prepare('UPDATE sources SET parent_revision=? WHERE id=? AND chat_id=?')
        .run(lastPart.id, child.id, chatId);
      if (child.runId) {
        store.db
          .prepare('UPDATE runs SET parent_revision=? WHERE id=? AND chat_id=?')
          .run(lastPart.id, child.runId, chatId);
      }
    }

    if (moveLedgerToLastPart && lastPart.id !== sourceId) {
      store.db
        .prepare(
          'UPDATE narrative_ledger_events SET source_id=?, source_hash=CASE WHEN source_hash IS NULL THEN NULL ELSE ? END WHERE chat_id=? AND source_id=?'
        )
        .run(lastPart.id, lastPart.hash, chatId, sourceId);
    } else {
      store.db
        .prepare(
          'UPDATE narrative_ledger_events SET source_hash=CASE WHEN source_hash IS NULL THEN NULL ELSE ? END WHERE chat_id=? AND source_id=?'
        )
        .run(updatedFirst.hash, chatId, sourceId);
    }

    const nextHead = chat.headRevision === sourceId ? lastPart.id : chat.headRevision;
    store.db
      .prepare('UPDATE chats SET head_revision=?, settings_revision=settings_revision+1 WHERE id=?')
      .run(nextHead, chatId);
    invalidateCompactedCheckpointsTouching(store, chatId, new Set([sourceId]));
    store.event(chatId, 'context.updated', chatId);

    return {
      changed: true,
      chatId,
      splitFromSourceId: sourceId,
      sourceIds: items.map((i) => i.sourceId),
      lastPartSourceId: lastPart.id,
      headRevision: nextHead,
      items,
    };
  });
}

export function mergeHelperScenes(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  options: ManuscriptToolOptions = {}
) {
  fields(args, ['sourceIds', 'text', 'separator', 'title', 'translationText']);
  if (!Array.isArray(args.sourceIds) || args.sourceIds.length < 2 || args.sourceIds.length > 32) {
    throw new HttpError(400, 'sourceIds must list 2 to 32 consecutive scene IDs to merge');
  }
  const sourceIds = args.sourceIds.map((raw, idx) => text(raw, `sourceIds[${idx}]`, 100));
  if (new Set(sourceIds).size !== sourceIds.length) {
    throw new HttpError(400, 'Duplicate sourceId in merge list');
  }
  const separator =
    args.separator === undefined ? '\n\n' : text(args.separator, 'separator', 200, true);
  const customText =
    args.text === undefined ? undefined : text(args.text, 'merged text', SOURCE_TEXT_MAX_CHARS);
  if (customText !== undefined && !customText.trim()) {
    throw new HttpError(400, 'Merged scene text must not be blank');
  }
  const explicitTitle =
    args.title === undefined || args.title === null
      ? (args.title as null | undefined)
      : text(args.title, 'title', 200);
  const explicitTranslation =
    args.translationText === undefined
      ? undefined
      : text(args.translationText, 'translationText', SOURCE_TEXT_MAX_CHARS);

  return store.transaction(() => {
    const chat = store.writableChat(chatId);
    assertNoActiveRuns(store, chatId);
    assertChatIdleForDeletion(store, chatId);
    if (chat.headRevision) {
      captureSceneCheckpointInTransaction(store, chatId, chat.headRevision);
    }

    const chainSources = sourceIds.map((id) => assertSceneOwnedByChat(store, chatId, id));
    const chainOriginals = sourceIds.map((id) => store.sourceOriginal(id));
    for (let i = 1; i < chainOriginals.length; i++) {
      if (chainOriginals[i]!.parentRevision !== chainOriginals[i - 1]!.id) {
        throw new HelperToolError(
          400,
          'SCENES_NOT_CONSECUTIVE',
          `Scene ${chainOriginals[i]!.id} is not a direct child of ${chainOriginals[i - 1]!.id}. Pass sourceIds in chronological parent -> child order.`
        );
      }
    }

    for (let i = 0; i < chainOriginals.length - 1; i++) {
      const currentId = chainOriginals[i]!.id;
      const expectedNextId = chainOriginals[i + 1]!.id;
      const extraChild = store.db
        .prepare('SELECT id FROM sources WHERE chat_id=? AND parent_revision=? AND id!=? LIMIT 1')
        .get(chatId, currentId, expectedNextId) as { id?: string } | undefined;
      if (extraChild?.id) {
        throw new HelperToolError(
          409,
          'SCENE_MERGE_HAS_BRANCHES',
          `Scene ${currentId} has a sibling branch (${extraChild.id}). Prune or resolve the side branch before merging across it.`
        );
      }
    }

    const survivorId = chainSources[0]!.id;
    const lastId = chainSources[chainSources.length - 1]!.id;
    const absorbedIds = sourceIds.slice(1);
    const absorbedSet = new Set(absorbedIds);

    for (const id of absorbedIds) {
      if (
        store.db
          .prepare('SELECT 1 FROM sources WHERE chat_id!=? AND parent_revision=?')
          .get(chatId, id) ||
        store.db.prepare('SELECT 1 FROM chats WHERE id!=? AND head_revision=?').get(chatId, id) ||
        store.db
          .prepare('SELECT 1 FROM runs WHERE chat_id!=? AND parent_revision=?')
          .get(chatId, id)
      ) {
        throw new AppError(409, 'SCENE_DELETE_REFERENCED');
      }
    }

    let mergedTranslationText = explicitTranslation;
    if (mergedTranslationText === undefined && customText === undefined) {
      const parts: string[] = [];
      let allTranslated = true;
      for (const src of chainSources) {
        const latest = latestTranslation(store, src.id);
        const displayed = latest ? displayTranslationJob(src, latest) : undefined;
        if (typeof displayed?.result?.text === 'string' && displayed.result.text.trim()) {
          parts.push(displayed.result.text);
        } else {
          allTranslated = false;
          break;
        }
      }
      if (allTranslated && parts.length === chainSources.length) {
        mergedTranslationText = parts.join(separator);
      }
    }

    const existingTitles = sourceIds.map((id) => sceneTitle(store, id)).filter(Boolean);
    const rawMergedText = customText ?? chainSources.map((s) => s.text).join(separator);
    const compiled = compileEditedSourceText(store, survivorId, rawMergedText);
    const updatedSurvivor =
      compiled.text !== chainSources[0]!.text
        ? store.editSource(survivorId, {
            text: compiled.text,
            expectedRevision: chainSources[0]!.editRevision ?? 0,
          })
        : chainSources[0]!;

    if (explicitTitle !== undefined) {
      setSceneTitle(store, survivorId, {
        title: explicitTitle === null ? '' : explicitTitle.trim(),
        expectedTitle: sceneTitle(store, survivorId),
      });
    } else if (!sceneTitle(store, survivorId) && existingTitles[0]) {
      setSceneTitle(store, survivorId, {
        title: existingTitles[0]!,
        expectedTitle: '',
      });
    }

    let translationRevision: number | undefined;
    if (typeof mergedTranslationText === 'string' && mergedTranslationText.trim().length > 0) {
      translationRevision =
        store.editTranslation(
          survivorId,
          { text: mergedTranslationText, expectedSourceHash: updatedSurvivor.hash },
          options
        ).revision ?? 0;
    }

    const { checkpoint: endState } = resolveEffectiveSceneCheckpoint(store, chatId, lastId);
    const survivorExistingCp = readSceneCheckpoint(store, chatId, survivorId);
    const mergedWriteback = mergeChainWritebackReceipts(
      sourceIds.map((id) => readSceneCheckpoint(store, chatId, id)?.writerWriteback)
    );
    const mergedCheckpoint: SceneStateCheckpoint = {
      loreState: endState.loreState
        ? {
            sourceId: absorbedSet.has(endState.loreState.sourceId)
              ? survivorId
              : endState.loreState.sourceId,
            body: endState.loreState.body,
          }
        : null,
      illustrationContinuity: endState.illustrationContinuity ?? null,
      authorNotes: endState.authorNotes ?? survivorExistingCp?.authorNotes ?? null,
      variableState: endState.variableState ?? survivorExistingCp?.variableState ?? null,
      ...(endState.workControls !== undefined
        ? {
            workControls: endState.workControls,
            workControlsRevision: endState.workControlsRevision ?? 0,
          }
        : {}),
      ...(endState.workState !== undefined
        ? {
            workState: endState.workState,
            workStateRevision: endState.workStateRevision ?? 0,
          }
        : {}),
      ...(endState.contextCheckpointId !== undefined
        ? { contextCheckpointId: endState.contextCheckpointId }
        : {}),
      ...(mergedWriteback !== undefined ? { writerWriteback: mergedWriteback } : {}),
      capturedAt: new Date().toISOString(),
    };
    writeSceneCheckpointRow(store, chatId, survivorId, mergedCheckpoint);

    const allChainLedgerRows = store.db
      .prepare(
        `SELECT id, source_id AS sourceId, seq FROM narrative_ledger_events
         WHERE chat_id=? AND source_id IN (SELECT value FROM json_each(?))`
      )
      .all(chatId, JSON.stringify(sourceIds)) as { id: string; sourceId: string; seq: number }[];
    if (allChainLedgerRows.length > 0) {
      const orderMap = new Map(sourceIds.map((id, idx) => [id, idx]));
      allChainLedgerRows.sort((a, b) => {
        const idxDiff = (orderMap.get(a.sourceId) ?? 0) - (orderMap.get(b.sourceId) ?? 0);
        return idxDiff !== 0 ? idxDiff : a.seq - b.seq;
      });
      const tempBump = store.db.prepare(
        'UPDATE narrative_ledger_events SET seq=? WHERE id=? AND chat_id=?'
      );
      allChainLedgerRows.forEach((row, idx) => {
        tempBump.run(-(idx + 1), row.id, chatId);
      });
      const finalizeLedger = store.db.prepare(
        'UPDATE narrative_ledger_events SET source_id=?, source_hash=CASE WHEN source_hash IS NULL THEN NULL ELSE ? END, seq=? WHERE id=? AND chat_id=?'
      );
      allChainLedgerRows.forEach((row, idx) => {
        finalizeLedger.run(survivorId, updatedSurvivor.hash, idx + 1, row.id, chatId);
      });
      store.event(chatId, 'narrative.ledger.updated', survivorId);
    }

    const nowIso = new Date().toISOString();
    store.db
      .prepare(
        `UPDATE bookmarks
         SET source_id=?, target=json_set(target,'$.sourceId',?), revision=revision+1, updated_at=?
         WHERE chat_id=? AND source_id IN (SELECT value FROM json_each(?))`
      )
      .run(survivorId, survivorId, nowIso, chatId, JSON.stringify(absorbedIds));
    store.db
      .prepare(
        `UPDATE reading_positions
         SET source_id=?, target=json_set(target,'$.sourceId',?), revision=revision+1, updated_at=?
         WHERE chat_id=? AND source_id IN (SELECT value FROM json_each(?))`
      )
      .run(survivorId, survivorId, nowIso, chatId, JSON.stringify(absorbedIds));
    store.db
      .prepare(
        'UPDATE chat_lore_state SET source_id=? WHERE chat_id=? AND source_id IN (SELECT value FROM json_each(?))'
      )
      .run(survivorId, chatId, JSON.stringify(absorbedIds));

    store.db
      .prepare('UPDATE sources SET parent_revision=? WHERE chat_id=? AND parent_revision=?')
      .run(survivorId, chatId, lastId);

    remapContinuityScenes(store, chatId, absorbedSet, survivorId);
    const remainingSourceIds = (
      store.db.prepare('SELECT id FROM sources WHERE chat_id=?').all(chatId) as { id: string }[]
    )
      .map((r) => String(r.id))
      .filter((id) => !absorbedSet.has(id));
    const activeAncestryBefore = new Set(
      collectAncestrySourceIds(store, chatId, chat.headRevision)
    );
    const mergedTouchesActivePath = sourceIds.some((id) => activeAncestryBefore.has(id));
    reanchorSceneNotesInTransaction(
      store,
      chatId,
      absorbedSet,
      survivorId,
      new Set(remainingSourceIds),
      { liveNotesMode: mergedTouchesActivePath ? 'reanchor' : 'remove' }
    );

    const absorbedRunIds = new Set(
      chainOriginals
        .slice(1)
        .filter((s) => s.runId !== null)
        .map((s) => String(s.runId))
    );
    const images = new Set<string>();
    const rememberImages = (val: unknown) => {
      for (const h of imageDataHashes(val)) images.add(h);
    };
    for (const orig of chainOriginals.slice(1)) rememberImages(orig.text);

    const attemptIds = new Set<string>();
    const remapAbsorbed = (id: string | null) => (id && absorbedSet.has(id) ? survivorId : id);
    reanchorRunsAndTurnFrameInTransaction(store, chatId, absorbedSet, absorbedRunIds, {
      resolveParent: remapAbsorbed,
      resolvePredecessor: remapAbsorbed,
      remapTurnFrameHeadTo: survivorId,
      rememberImages,
      attemptIds,
    });

    for (const id of absorbedIds) {
      for (const row of store.db.prepare('SELECT text FROM source_edits WHERE source_id=?').all(id))
        rememberImages(row.text);
      for (const job of store.db
        .prepare('SELECT id, input FROM jobs WHERE source_revision=?')
        .all(id)) {
        rememberImages(job.input);
        for (const r of store.db
          .prepare('SELECT result FROM job_results WHERE job_id=?')
          .all(job.id))
          rememberImages(r.result);
        for (const a of store.db.prepare('SELECT id FROM attempts WHERE job_id=?').all(job.id))
          attemptIds.add(String(a.id));
        store.db.prepare('DELETE FROM provider_batches WHERE job_id=?').run(job.id);
        store.db.prepare('DELETE FROM job_results WHERE job_id=?').run(job.id);
      }
      for (const job of store.db
        .prepare('SELECT id, input, diagnostic FROM illustration_jobs WHERE source_revision=?')
        .all(id)) {
        rememberImages(job.input);
        const diag = job.diagnostic ? JSON.parse(String(job.diagnostic)) : {};
        for (const a of diag.attempts ?? []) {
          if (
            typeof a === 'string' &&
            store.db
              .prepare("SELECT 1 FROM attempts WHERE id=? AND chat_id=? AND role='illustration'")
              .get(a, chatId)
          ) {
            attemptIds.add(a);
          }
        }
        for (const img of store.db
          .prepare('SELECT hash FROM illustration_images WHERE job_id=?')
          .all(job.id)) {
          images.add(String(img.hash));
        }
        store.db.prepare('DELETE FROM illustration_images WHERE job_id=?').run(job.id);
        store.db.prepare('DELETE FROM illustration_jobs WHERE id=?').run(job.id);
      }
      store.db.prepare('DELETE FROM source_edits WHERE source_id=?').run(id);
    }

    for (const rId of absorbedRunIds) {
      for (const a of store.db.prepare('SELECT id FROM attempts WHERE run_id=?').all(rId))
        attemptIds.add(String(a.id));
      for (const tbl of [
        'provider_batches',
        'model_inputs',
        'tool_events',
        'execution_tool_diagnostics',
      ]) {
        store.db.prepare(`DELETE FROM ${tbl} WHERE run_id=?`).run(rId);
      }
    }
    detachAttemptUsage(store.db, [...attemptIds]);
    for (const id of absorbedIds) {
      store.db.prepare('DELETE FROM push_outbox WHERE source_id=?').run(id);
      store.db.prepare('DELETE FROM jobs WHERE source_revision=?').run(id);
      store.db
        .prepare('DELETE FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
        .run(chatId, id);
    }
    pruneUnreferencedIllustrationResearch(store.db);

    for (const id of [...absorbedIds].reverse()) {
      store.db.prepare('DELETE FROM sources WHERE id=?').run(id);
    }
    for (const rId of absorbedRunIds) {
      store.db.prepare('DELETE FROM runs WHERE id=?').run(rId);
    }

    const invalidatedSourceIds = new Set(sourceIds);
    scrubDeletedScenesFromCheckpointsInTransaction(store, chatId, absorbedSet, remainingSourceIds, {
      remapToSourceId: survivorId,
      invalidatedSourceIds,
    });

    const headWasAbsorbed = chat.headRevision !== null && absorbedSet.has(chat.headRevision);
    const nextHead = headWasAbsorbed ? survivorId : chat.headRevision;
    store.db
      .prepare('UPDATE chats SET head_revision=?, settings_revision=settings_revision+1 WHERE id=?')
      .run(nextHead, chatId);
    invalidateActiveContextHeadIfTouching(
      store,
      chatId,
      nextHead,
      invalidatedSourceIds,
      mergedTouchesActivePath
    );
    if (headWasAbsorbed || nextHead === survivorId) {
      restoreSceneCheckpointInTransaction(store, chatId, survivorId, {
        preserveAuthorNotes: true,
      });
      captureSceneCheckpointInTransaction(store, chatId, survivorId);
    } else if (nextHead && mergedTouchesActivePath) {
      captureSceneCheckpointInTransaction(store, chatId, nextHead);
    }
    store.event(chatId, 'context.updated', chatId);
    scheduleImageCleanup(store, images);

    const finalSurvivor = store.source(survivorId);
    return {
      changed: true,
      chatId,
      mergedIntoSourceId: survivorId,
      absorbedSourceIds: absorbedIds,
      headRevision: nextHead,
      sourceHash: finalSurvivor.hash,
      revision: finalSurvivor.editRevision ?? 0,
      ...(translationRevision !== undefined ? { translationRevision } : {}),
      ...(compiled.failures.length ? { storyUiFailures: compiled.failures } : {}),
      editTarget: {
        chatId,
        sourceId: survivorId,
        target: 'original' as const,
        expectedRevision: finalSurvivor.editRevision ?? 0,
        expectedSourceHash: finalSurvivor.hash,
        expectedTextHash: sha256Hex(finalSurvivor.text),
      },
    };
  });
}

function mergeChainWritebackReceipts(
  receipts: (SceneWriterWritebackReceipt | null | undefined)[]
): SceneWriterWritebackReceipt | null | undefined {
  const active = receipts.filter((item): item is SceneWriterWritebackReceipt =>
    Boolean(item && typeof item === 'object' && !item.undoneAt)
  );
  if (active.length === 0) {
    return receipts.some((item) => item === null) ? null : undefined;
  }
  const first = active[0]!;
  const last = active[active.length - 1]!;
  const ledgerEventIds = [...new Set(active.flatMap((item) => item.ledgerEventIds ?? []))];
  const firstWithControls = active.find((item) => item.previousWorkControls !== undefined);
  const firstWithState = active.find((item) => item.previousWorkState !== undefined);
  return {
    ledgerEventIds,
    ...(firstWithControls
      ? {
          previousWorkControls: firstWithControls.previousWorkControls,
          ...(firstWithControls.previousWorkControlsRevision !== undefined
            ? { previousWorkControlsRevision: firstWithControls.previousWorkControlsRevision }
            : {}),
        }
      : {}),
    ...(firstWithState
      ? {
          previousWorkState: firstWithState.previousWorkState,
          ...(firstWithState.previousWorkStateRevision !== undefined
            ? { previousWorkStateRevision: firstWithState.previousWorkStateRevision }
            : {}),
        }
      : {}),
    appliedAt: last.appliedAt || first.appliedAt,
  };
}

function invalidateActiveContextHeadIfTouching(
  store: Store,
  chatId: string,
  activeHead: string | null,
  invalidatedSourceIds: ReadonlySet<string>,
  touchesActivePath: boolean
): void {
  if (!touchesActivePath) return;
  const currentCtxHead = store.db
    .prepare('SELECT checkpoint_id AS checkpointId FROM context_heads WHERE scope_key=?')
    .get(`chat:${chatId}`) as { checkpointId: string | null } | undefined;
  if (!currentCtxHead) return;
  const activeAncestrySet = new Set(collectAncestrySourceIds(store, chatId, activeHead));
  const shouldClear =
    typeof currentCtxHead.checkpointId === 'string' &&
    !isContextCheckpointValidForAncestry(
      store,
      chatId,
      currentCtxHead.checkpointId,
      activeAncestrySet,
      invalidatedSourceIds
    );
  if (shouldClear) {
    store.db
      .prepare('UPDATE context_heads SET revision=revision+1, checkpoint_id=NULL WHERE chat_id=?')
      .run(chatId);
  } else {
    store.db.prepare('UPDATE context_heads SET revision=revision+1 WHERE chat_id=?').run(chatId);
  }
}

function invalidateCompactedCheckpointsTouching(
  store: Store,
  chatId: string,
  invalidatedSourceIds: ReadonlySet<string>
): void {
  const allSourceIds = (
    store.db.prepare('SELECT id FROM sources WHERE chat_id=?').all(chatId) as { id: string }[]
  ).map((r) => String(r.id));
  scrubDeletedScenesFromCheckpointsInTransaction(store, chatId, new Set(), allSourceIds, {
    invalidatedSourceIds,
  });
  const headRevision = store.chat(chatId).headRevision;
  const activeAncestrySet = new Set(collectAncestrySourceIds(store, chatId, headRevision));
  const touchesActive = [...invalidatedSourceIds].some((id) => activeAncestrySet.has(id));
  if (!touchesActive) return;
  invalidateActiveContextHeadIfTouching(store, chatId, headRevision, invalidatedSourceIds, true);
  if (headRevision) {
    const headCp = readSceneCheckpoint(store, chatId, headRevision);
    if (headCp && headCp.contextCheckpointId !== undefined) {
      const latestCtx = store.db
        .prepare('SELECT checkpoint_id AS checkpointId FROM context_heads WHERE scope_key=?')
        .get(`chat:${chatId}`) as { checkpointId: string | null } | undefined;
      if ((latestCtx?.checkpointId ?? null) !== headCp.contextCheckpointId) {
        headCp.contextCheckpointId = latestCtx?.checkpointId ?? null;
        writeSceneCheckpointRow(store, chatId, headRevision, headCp);
      }
    }
  }
}
