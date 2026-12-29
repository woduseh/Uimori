import { randomUUID } from 'node:crypto';
import { textTokenExcerpt } from '../../core/text-tokens.js';
import { displayTranslationJob } from '../../core/translation-display.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { DEFAULT_READ_FIT, type HelperReadFit } from '../helper/helper-read-fit.js';
import { choice, fields, HttpError, number, text } from '../request-validation.js';
import type { Source, Store } from '../store.js';
import { authoredOpeningSql } from './authored-opening.js';
import { deleteScenesSync, sceneDeletionImpact } from './scene-deletion.js';
import { readEnabledSceneRequests } from './scene-context.js';
import { sceneTitles } from './scene-titles.js';
import {
  indexSceneTree,
  resolveEffectiveSceneCheckpoint,
  rewindChatBranch,
  selectChatBranch,
  type SceneTreeRow,
} from './scene-tree.js';
import { latestTranslation } from './source-editing.js';

export function assertSceneOwnedByChat(store: Store, chatId: string, sourceId: string): Source {
  let source: Source;
  try {
    source = store.source(sourceId);
  } catch {
    throw new HelperToolError(404, 'SCENE_NOT_IN_CHAT', `Scene ${sourceId} does not exist.`);
  }
  if (source.chatId !== chatId) {
    throw new HelperToolError(
      404,
      'SCENE_NOT_IN_CHAT',
      `Scene ${sourceId} belongs to another chat.`
    );
  }
  return source;
}

export function isSceneOnActiveBranch(store: Store, chatId: string, sourceId: string): boolean {
  const head = store.chat(chatId).headRevision;
  if (!head) return false;
  return store.historyMeta(head).some((entry) => entry.revision === sourceId);
}

// Keep the enabled-scene ordinal used by agent_messages. The reader also numbers excluded
// scenes and does not advance on an authored opening. Older copies only mark it on the run.
export function helperSceneIndex(store: Store, chatId: string, head: string | null) {
  // Page the index before fetching prose. Both callers use the same lightweight
  // rows, including the flags needed to number scenes on a non-current branch.
  const treeRows = store.db
    .prepare(`SELECT s.id,s.parent_revision AS parentRevision,s.created_at AS createdAt,
      s.hash AS originalHash, t.title, c.revision AS contextRevision,
      c.scene_enabled AS sceneEnabled, c.request_enabled AS requestEnabled,
      (s.is_opening=1 OR ${authoredOpeningSql('r.snapshot')}) AS opening
      FROM sources s LEFT JOIN runs r ON r.id=s.run_id
      LEFT JOIN scene_context c ON c.source_id=s.id
      LEFT JOIN scene_titles t ON t.source_id=s.id
      WHERE s.chat_id=?`)
    .all(chatId) as (SceneTreeRow & {
    originalHash: string;
    title: string | null;
    contextRevision: number | null;
    sceneEnabled: number | null;
    requestEnabled: number | null;
    opening: number;
  })[];
  const metadata = new Map(treeRows.map((row) => [row.id, row]));
  let visible = 0;
  let readerNumber = 0;
  const numbered = store.historyMeta(head).map(({ revision }) => {
    const item = metadata.get(revision);
    if (!item) throw new HttpError(404, 'Scene is not in this chat');
    const sceneEnabled = item.sceneEnabled !== 0;
    const isOpening = !!item.opening;
    if (sceneEnabled) visible++;
    if (!isOpening) readerNumber++;
    return {
      item,
      sceneEnabled,
      isOpening,
      sceneNumber: sceneEnabled ? visible : null,
      readerNumber,
    };
  });
  return { treeRows, metadata, numbered };
}

export function inspectSceneBranchTree(
  store: Store,
  chatId: string,
  args: Record<string, unknown> = {}
) {
  fields(args, ['rootSourceId', 'includePreviews', 'offset', 'limit']);
  const chat = store.chat(chatId);
  const includePreviews = args.includePreviews !== false;
  const offset = args.offset === undefined ? 0 : number(args.offset, 'offset', 0);
  const limit = args.limit === undefined ? 200 : number(args.limit, 'limit', 1, 2000);
  const rootSourceId =
    args.rootSourceId === undefined || args.rootSourceId === null
      ? null
      : text(args.rootSourceId, 'rootSourceId', 100);
  if (rootSourceId !== null) {
    assertSceneOwnedByChat(store, chatId, rootSourceId);
  }

  const { treeRows, metadata, numbered } = helperSceneIndex(store, chatId, chat.headRevision);
  const { childrenByParent, latestLeaf } = indexSceneTree(treeRows);
  const activeIndexById = new Map(numbered.map((entry) => [entry.item.id, entry]));

  const orderedIds: string[] = [];
  const depthById = new Map<string, number>();
  const visited = new Set<string>();
  const startStack: { id: string | null; depth: number }[] =
    rootSourceId !== null ? [{ id: rootSourceId, depth: 0 }] : [{ id: null, depth: -1 }];

  while (startStack.length > 0) {
    const current = startStack.pop()!;
    if (current.id !== null) {
      if (visited.has(current.id)) continue;
      visited.add(current.id);
      orderedIds.push(current.id);
      depthById.set(current.id, current.depth);
    }
    const kids = childrenByParent.get(current.id) ?? [];
    const activeChild = kids.find((k) => activeIndexById.has(k.id));
    for (let i = kids.length - 1; i >= 0; i--) {
      const child = kids[i]!;
      if (child !== activeChild) {
        startStack.push({ id: child.id, depth: current.depth + 1 });
      }
    }
    if (activeChild) {
      startStack.push({ id: activeChild.id, depth: current.depth + 1 });
    }
  }

  let branchPointCount = 0;
  for (const kids of childrenByParent.values()) {
    if (kids.length > 1) branchPointCount++;
  }

  let leafCount = 0;
  for (const id of orderedIds) {
    if ((childrenByParent.get(id) ?? []).length === 0) leafCount++;
  }

  const pagedIds = orderedIds.slice(offset, offset + limit);
  const ledgerCounts = new Map(
    store.db
      .prepare(`SELECT source_id, COUNT(*) AS cnt FROM narrative_ledger_events
        WHERE chat_id=? AND source_id IN (SELECT value FROM json_each(?)) GROUP BY source_id`)
      .all(chatId, JSON.stringify(pagedIds))
      .map((row) => [String(row.source_id), Number(row.cnt)])
  );
  const requests = readEnabledSceneRequests(store, includePreviews ? pagedIds : []);
  const nodes = store.sourcesBatch(pagedIds).map((src) => {
    const id = src.id;
    const row = metadata.get(id)!;
    const siblings = childrenByParent.get(row.parentRevision) ?? [row];
    const children = childrenByParent.get(id) ?? [];
    const isLeaf = children.length === 0;
    const takeIndex = Math.max(1, siblings.findIndex((s) => s.id === id) + 1);
    const active = activeIndexById.get(id);
    const request = requests.get(id);
    return {
      sourceId: id,
      parentRevision: src.parentRevision,
      childIds: children.map((c) => c.id),
      depth: depthById.get(id) ?? 0,
      activeBranch: Boolean(active),
      isHead: chat.headRevision === id,
      isLeaf,
      isOpening: !!row.opening,
      sceneNumber: active?.sceneNumber ?? null,
      readerNumber: active?.readerNumber ?? null,
      takeIndex,
      takeCount: siblings.length,
      branchLeafRevision: latestLeaf(id),
      title: row.title,
      createdAt: src.createdAt,
      charCount: src.text.length,
      editRevision: src.editRevision ?? 0,
      translationRevision: src.translationRevision ?? 0,
      ledgerEventCount: ledgerCounts.get(id) ?? 0,
      ...(includePreviews
        ? {
            preview: textTokenExcerpt(src.text, 45).text,
            ...(request ? { requestPreview: textTokenExcerpt(request, 30).text } : {}),
          }
        : {}),
    };
  });

  const nextOffset = offset + nodes.length < orderedIds.length ? offset + nodes.length : null;
  return {
    chatId,
    headRevision: chat.headRevision,
    rootSourceId,
    totalScenes: treeRows.length,
    subtreeSceneCount: orderedIds.length,
    activeSceneCount: numbered.length,
    branchPointCount,
    leafCount,
    offset,
    nextOffset,
    nodes,
  };
}

export function switchSceneBranch(store: Store, chatId: string, args: Record<string, unknown>) {
  fields(args, ['targetSourceId', 'sourceId', 'toLeaf', 'expectedHeadRevision']);
  const rawTarget = args.targetSourceId ?? args.sourceId;
  if (rawTarget === undefined || rawTarget === null) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'Pass targetSourceId (or sourceId) to branch_switch. To rewind before the first scene, use action="rewind" with toSourceId=null.'
    );
  }
  const requestedId = text(rawTarget, 'targetSourceId', 100);
  if (args.toLeaf !== undefined && typeof args.toLeaf !== 'boolean') {
    throw new HttpError(400, 'Invalid toLeaf option');
  }
  assertSceneOwnedByChat(store, chatId, requestedId);

  let targetHeadRevision = requestedId;
  if (args.toLeaf === true) {
    const rows = store.db
      .prepare(
        'SELECT id, parent_revision AS parentRevision, created_at AS createdAt FROM sources WHERE chat_id=?'
      )
      .all(chatId) as SceneTreeRow[];
    const { latestLeaf } = indexSceneTree(rows);
    targetHeadRevision = latestLeaf(requestedId);
  }

  const beforeHead = store.chat(chatId).headRevision;
  const expectedHeadRevision =
    args.expectedHeadRevision === undefined
      ? undefined
      : args.expectedHeadRevision === null
        ? null
        : text(args.expectedHeadRevision, 'expectedHeadRevision', 100);

  const updated = selectChatBranch(store, chatId, {
    targetHeadRevision,
    ...(expectedHeadRevision !== undefined ? { expectedHeadRevision } : {}),
  });

  const { checkpoint } = resolveEffectiveSceneCheckpoint(store, chatId, updated.headRevision);
  return {
    changed: beforeHead !== updated.headRevision,
    chatId,
    previousHeadRevision: beforeHead,
    requestedSourceId: requestedId,
    headRevision: updated.headRevision,
    activeSceneCount: store.historyMeta(updated.headRevision).length,
    restoredState: {
      variablesRevision: checkpoint.variableState?.revision ?? 0,
      workControlsRevision: checkpoint.workControlsRevision ?? 0,
      workStateRevision: checkpoint.workStateRevision ?? 0,
    },
  };
}

export function rewindSceneBranch(store: Store, chatId: string, args: Record<string, unknown>) {
  fields(args, ['toSourceId', 'sourceId', 'expectedHeadRevision']);
  const rawTarget = args.toSourceId !== undefined ? args.toSourceId : args.sourceId;
  if (rawTarget === undefined) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'Pass toSourceId (scene ID or null to rewind before opening).'
    );
  }
  const toSourceId = rawTarget === null ? null : text(rawTarget, 'toSourceId', 100);
  if (toSourceId !== null) {
    assertSceneOwnedByChat(store, chatId, toSourceId);
  }
  const beforeHead = store.chat(chatId).headRevision;
  const expectedHeadRevision =
    args.expectedHeadRevision === undefined
      ? undefined
      : args.expectedHeadRevision === null
        ? null
        : text(args.expectedHeadRevision, 'expectedHeadRevision', 100);

  const updated = rewindChatBranch(store, chatId, {
    toSourceId,
    ...(expectedHeadRevision !== undefined ? { expectedHeadRevision } : {}),
  });

  return {
    changed: beforeHead !== updated.headRevision,
    chatId,
    previousHeadRevision: beforeHead,
    headRevision: updated.headRevision,
    activeSceneCount: store.historyMeta(updated.headRevision).length,
  };
}

export function compareSceneTakes(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  fits: HelperReadFit = DEFAULT_READ_FIT
) {
  fields(args, ['sourceId', 'parentRevision', 'includeFullText']);
  const chat = store.chat(chatId);
  const includeFullText = args.includeFullText === true;

  let parentRevision: string | null;
  if (args.sourceId !== undefined && args.sourceId !== null) {
    const src = assertSceneOwnedByChat(store, chatId, text(args.sourceId, 'sourceId', 100));
    if (args.parentRevision !== undefined && args.parentRevision !== src.parentRevision) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Pass either sourceId (to inspect its sibling takes) or parentRevision (to inspect child takes under that parent), not conflicting values.'
      );
    }
    parentRevision = src.parentRevision;
  } else if (args.parentRevision !== undefined) {
    parentRevision =
      args.parentRevision === null ? null : text(args.parentRevision, 'parentRevision', 100);
    if (parentRevision !== null) assertSceneOwnedByChat(store, chatId, parentRevision);
  } else if (chat.headRevision) {
    parentRevision = store.sourceOriginal(chat.headRevision).parentRevision;
  } else {
    parentRevision = null;
  }

  const allSources = store.sources.listForChat(chatId);
  const sourceById = new Map(allSources.map((s) => [s.id, s]));
  const treeRows: SceneTreeRow[] = allSources.map((s) => ({
    id: s.id,
    parentRevision: s.parentRevision,
    createdAt: s.createdAt,
  }));
  const { childrenByParent, latestLeaf } = indexSceneTree(treeRows);
  const activeSet = new Set(store.historyMeta(chat.headRevision).map((h) => h.revision));
  const titles = sceneTitles(store, chatId);

  const countDescendants = (startId: string): number => {
    let count = 0;
    const stack = [...(childrenByParent.get(startId) ?? [])];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      count++;
      for (const child of childrenByParent.get(node.id) ?? []) stack.push(child);
    }
    return count;
  };

  const siblings = childrenByParent.get(parentRevision) ?? [];
  const activeTakeId = siblings.find((s) => activeSet.has(s.id))?.id ?? null;
  const requests = readEnabledSceneRequests(
    store,
    siblings.map((s) => s.id)
  );

  const buildResult = (maxExcerptTokens: number | null) => {
    const takes = siblings.map((row, idx) => {
      const src = sourceById.get(row.id)!;
      const request = requests.get(row.id);
      const latestTrans = latestTranslation(store, row.id);
      const displayedTrans = latestTrans ? displayTranslationJob(src, latestTrans) : undefined;
      const ledgerRows = store.db
        .prepare(
          'SELECT id, kind, op, claim_id AS claimId, status, origin FROM narrative_ledger_events WHERE chat_id=? AND source_id=? ORDER BY seq'
        )
        .all(chatId, row.id) as {
        id: string;
        kind: string;
        op: string;
        claimId: string;
        status: string;
        origin: string;
      }[];
      const textBody =
        maxExcerptTokens === null ? src.text : textTokenExcerpt(src.text, maxExcerptTokens).text;
      return {
        takeIndex: idx + 1,
        sourceId: row.id,
        isActive: activeSet.has(row.id),
        isHead: chat.headRevision === row.id,
        createdAt: src.createdAt,
        title: titles.get(row.id) ?? null,
        charCount: src.text.length,
        text: textBody,
        truncated: textBody.length < src.text.length,
        ...(request ? { requestText: textTokenExcerpt(request, 120).text } : {}),
        ...(displayedTrans?.result?.text
          ? {
              translationPreview: textTokenExcerpt(displayedTrans.result.text, 120).text,
            }
          : {}),
        descendantCount: countDescendants(row.id),
        branchLeafRevision: latestLeaf(row.id),
        ledgerEvents: ledgerRows,
      };
    });
    return {
      chatId,
      parentRevision,
      headRevision: chat.headRevision,
      totalTakes: siblings.length,
      activeTakeId,
      takes,
    };
  };

  if (includeFullText) {
    const full = buildResult(null);
    if (fits(full)) return full;
  }
  for (const budget of [400, 180, 80, 30]) {
    const candidate = buildResult(budget);
    if (fits(candidate)) return candidate;
  }
  return buildResult(20);
}

export function adoptSceneTake(store: Store, chatId: string, args: Record<string, unknown>) {
  fields(args, ['sourceId', 'targetSourceId', 'toLeaf', 'expectedHeadRevision']);
  const rawTarget = args.sourceId ?? args.targetSourceId;
  if (rawTarget === undefined || rawTarget === null) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'Pass sourceId of the take to adopt.');
  }
  const toLeaf = args.toLeaf === undefined ? true : Boolean(args.toLeaf);
  const switched = switchSceneBranch(store, chatId, {
    targetSourceId: rawTarget,
    toLeaf,
    ...(args.expectedHeadRevision !== undefined
      ? { expectedHeadRevision: args.expectedHeadRevision }
      : {}),
  });
  return {
    ...switched,
    adoptedTakeId: text(rawTarget, 'sourceId', 100),
    followedToLeaf: toLeaf,
  };
}

export function deleteHelperScenes(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  afterDelete?: (chatId: string) => void
) {
  fields(args, ['sourceId', 'scope', 'expectedHeadRevision', 'expectedSourceHash']);
  const sourceId = text(args.sourceId, 'sourceId', 100);
  const scope =
    args.scope === undefined ? 'only' : choice(args.scope, ['only', 'following'], 'delete scope');
  assertSceneOwnedByChat(store, chatId, sourceId);

  const impact = sceneDeletionImpact(store, chatId, sourceId);
  if (
    args.expectedHeadRevision !== undefined &&
    args.expectedHeadRevision !== impact.request.expectedHeadRevision
  ) {
    throw new AppError(409, 'REVISION_CONFLICT');
  }
  if (
    args.expectedSourceHash !== undefined &&
    args.expectedSourceHash !== impact.request.expectedSourceHash
  ) {
    throw new AppError(409, 'REVISION_CONFLICT');
  }

  const deleted = deleteScenesSync(
    store,
    chatId,
    sourceId,
    {
      scope,
      idempotencyKey: `helper-delete:${randomUUID()}`,
      ...impact.request,
    },
    afterDelete
  );
  return {
    changed: deleted.deleted,
    ...deleted,
    scope,
  };
}
