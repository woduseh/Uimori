import { illustrationRerollOptionsInput } from '#contracts/operations';
import { parseInput } from '../endpoint.js';
import { splitSource } from '../../core/source-blocks.js';
import { cutsFor } from '../../core/illustration-cuts.js';
import { prepareHelperImage, readMode } from './helper-image-tools.js';
import { helperSceneSource } from './helper-scene-tools.js';
import {
  illustrationPresentation,
  saveIllustrationPresentation,
} from '../illustration/illustration-presentation.js';
import {
  illustrationJob,
  illustrationsForSources,
  projectIllustration,
  regenerateIllustration,
  removeIllustration,
} from '../illustration/illustrations.js';
import { HelperToolError } from '../app-errors.js';
import { fields, HttpError, number, text } from '../request-validation.js';
import type { Store } from '../store.js';

type Args = Record<string, unknown>;
const SCENE_CUTS_MAX = 20;
function page(args: Args) {
  return {
    offset: args.offset === undefined ? 0 : number(args.offset, 'offset', 0),
    limit: args.limit === undefined ? 20 : number(args.limit, 'limit'),
  };
}
export function readIllustrationScene(store: Store, chatId: string, args: Args) {
  fields(args, ['sourceId', 'expectedSourceHash', 'anchor', 'offset', 'limit', 'maxBlockChars']);
  const source = helperSceneSource(store, chatId, text(args.sourceId, 'source ID', 100));
  if (args.expectedSourceHash !== undefined && args.expectedSourceHash !== source.hash)
    throw new HelperToolError(
      409,
      'ILLUSTRATION_SOURCE_CHANGED',
      `expectedSourceHash mismatch (currentSourceHash="${source.hash}").`
    );
  const { offset: requestedOffset, limit } = page(args);
  const maxChars =
    args.maxBlockChars === undefined ? undefined : number(args.maxBlockChars, 'block characters');
  const all = splitSource(source);
  const anchorIndex =
    args.anchor === undefined
      ? -1
      : all.findIndex((block) => block.anchor === text(args.anchor, 'anchor', 150));
  if (args.anchor !== undefined && anchorIndex < 0)
    throw new HelperToolError(
      404,
      'ILLUSTRATION_ANCHOR_NOT_FOUND',
      `anchor "${String(args.anchor)}" not found in scene ${source.id} (${all.length} blocks).`
    );
  if (args.anchor !== undefined && args.offset !== undefined)
    throw new HttpError(400, 'Specify anchor or offset, not both');
  const offset =
    anchorIndex < 0 ? requestedOffset : Math.max(0, anchorIndex - Math.floor(limit / 2));
  const cuts = listIllustrationCuts(store, chatId, { sourceId: source.id, limit: SCENE_CUTS_MAX });
  return {
    chatId,
    sourceId: source.id,
    sourceHash: source.hash,
    editRevision: source.editRevision ?? 0,
    presentationRevision: illustrationPresentation(store, source.id)?.revision ?? 0,
    cuts: cuts.cuts.map((cut) => ({
      targetId: cut.targetId,
      latestJobId: cut.latestJobId,
      status: cut.status,
      stale: cut.stale,
      ...('endAnchor' in cut ? { startAnchor: cut.startAnchor, endAnchor: cut.endAnchor } : {}),
      ...('focus' in cut ? { focus: cut.focus } : {}),
      imageIds: cut.images.map((image) => image.imageId),
    })),
    ...(cuts.nextOffset !== null ? { cutsTotal: cuts.total } : {}),
    offset,
    blocks: all.slice(offset, offset + limit).map((block) =>
      maxChars && block.text.length > maxChars
        ? {
            ...block,
            text: block.text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/u, ''),
            textTruncated: true,
          }
        : block
    ),
    total: all.length,
    nextOffset: offset + limit < all.length ? offset + limit : null,
  };
}

export function listIllustrationCuts(store: Store, chatId: string, args: Args) {
  fields(args, ['sourceId', 'offset', 'limit']);
  const { offset, limit } = page(args);
  const chat = store.chat(chatId);
  const selected =
    args.sourceId === undefined
      ? undefined
      : helperSceneSource(store, chatId, text(args.sourceId, 'source ID', 100));
  const scenes = store.db
    .prepare(`WITH RECURSIVE chain(id) AS (
    SELECT ? UNION SELECT s.parent_revision FROM sources s JOIN chain ON s.id=chain.id WHERE s.parent_revision IS NOT NULL
  )
  SELECT j.source_revision AS sourceId, COUNT(DISTINCT COALESCE(json_extract(j.input,'$.target.id'),j.id)) AS count
  FROM illustration_jobs j JOIN chain ON j.source_revision=chain.id JOIN sources s ON s.id=chain.id
  WHERE j.chat_id=? AND COALESCE(json_extract(j.input,'$.task'),'render')='render'
  ${selected ? 'AND j.source_revision=?' : ''}
  GROUP BY j.source_revision ORDER BY s.rowid`)
    .all(chat.headRevision, chatId, ...(selected ? [selected.id] : [])) as {
    sourceId: string;
    count: number;
  }[];
  let total = 0;
  const cuts = scenes.flatMap(({ sourceId, count }) => {
    const first = total;
    total += count;
    if (total <= offset || first >= offset + limit) return [];
    const source = selected ?? store.source(sourceId);
    const raw = illustrationPresentation(store, sourceId);
    const anchors = new Map(splitSource(source).map((block) => [block.anchor, block.index]));
    const group = cutsFor(illustrationsForSources(store, [sourceId]), source.hash);
    const position = (cut: (typeof group)[number]) => {
      if (!cut.stale && cut.job.display?.hero) return -1;
      if (!cut.stale && cut.job.target) return anchors.get(cut.job.target.endAnchor) ?? Infinity;
      return Infinity;
    };
    return group
      .sort((a, b) => position(a) - position(b))
      .slice(Math.max(0, offset - first), offset + limit - first)
      .map(({ job, picture, stale }) => ({
        sourceId,
        currentSourceHash: source.hash,
        sourceHash: job.sourceHash,
        editRevision: source.editRevision ?? 0,
        presentationRevision: raw?.revision ?? 0,
        targetId: job.target?.id ?? null,
        latestJobId: job.id,
        status: job.status,
        displayedJobId: picture?.id ?? null,
        stale,
        hero: !stale && (job.display?.hero ?? false),
        ...(job.target
          ? {
              startAnchor: job.target.startAnchor,
              endAnchor: job.target.endAnchor,
              focus: job.target.focus,
            }
          : job.unplacedMoment
            ? { focus: job.unplacedMoment.focus }
            : {}),
        images: (picture?.images ?? []).map(({ id, caption, position }) => ({
          imageId: id,
          position,
          caption,
        })),
      }));
  });
  return { chatId, cuts, total, nextOffset: offset + limit < total ? offset + limit : null };
}
export function resolveIllustrationCutImage(store: Store, chatId: string, imageId: string) {
  const image = store.db
    .prepare(`SELECT i.id AS imageId,i.job_id AS jobId,j.source_revision AS sourceId,
    j.source_hash AS sourceHash,i.position,i.hash,i.mime,COALESCE(json_extract(i.body,'$.caption'),'') AS caption
    FROM illustration_images i JOIN illustration_jobs j ON j.id=i.job_id
    WHERE i.id=? AND i.chat_id=? AND j.chat_id=i.chat_id AND j.status='completed'`)
    .get(imageId, chatId) as
    | {
        imageId: string;
        jobId: string;
        sourceId: string;
        sourceHash: string;
        position: number;
        hash: string;
        mime: string;
        caption: string;
      }
    | undefined;
  if (!image) throw new HelperToolError(404, 'ILLUSTRATION_IMAGE_NOT_FOUND');
  return image;
}

export function inspectIllustrationCut(store: Store, chatId: string, args: Args) {
  fields(args, ['imageId', 'includeImage', 'includePrompt', 'mode']);
  for (const key of ['includeImage', 'includePrompt']) {
    if (args[key] !== undefined && typeof args[key] !== 'boolean')
      throw new HttpError(400, 'Invalid ' + key);
  }
  const image = resolveIllustrationCutImage(store, chatId, text(args.imageId, 'image ID', 100));
  const row = illustrationJob(store, image.jobId);
  const presentation = illustrationPresentation(store, image.sourceId);
  const projected = projectIllustration(store, row, presentation);
  const key = row.input.target?.id ?? row.id;
  const placement = presentation?.targets[key] ?? presentation?.detached?.[key];
  const currentTarget = placement?.placedTarget ?? row.input.target;
  const generator: string = row.input.generator;
  const hasRecipe = generator !== 'none';
  const variant = projected.images.find((item) => item.id === image.imageId)!;
  return {
    ...image,
    chatId,
    targetId: row.input.target?.id ?? null,
    latestJobId: placement?.latestRequestedJobId ?? row.id,
    presentationRevision: presentation?.revision ?? 0,
    generatedSourceHash: hasRecipe ? image.sourceHash : null,
    sourceHash: projected.sourceHash,
    currentSourceHash: store.source(image.sourceId).hash,
    generator,
    preset: row.input.preset ?? null,
    hasStoredPrompt: !!projected.hasStoredPrompt,
    directingMode: row.input.directingMode ?? 'standard',
    seed: row.diagnostic?.compiled?.seed ?? row.diagnostic?.novelai?.seed ?? null,
    target: projected.target
      ? { ...projected.target, visualBrief: currentTarget?.visualBrief ?? null }
      : null,
    ...(projected.unplacedMoment ? { unplacedMoment: projected.unplacedMoment } : {}),
    generatedFocus: hasRecipe ? (row.input.target?.focus ?? null) : null,
    generatedVisualBrief: hasRecipe ? (row.input.target?.visualBrief ?? null) : null,
    ...(args.includePrompt === true
      ? {
          prompt: variant.prompt ?? row.diagnostic?.prompt?.prompt ?? null,
          revisedPrompt: variant.revisedPrompt ?? null,
          negativePrompt: row.diagnostic?.prompt?.negativePrompt ?? null,
        }
      : {}),
  };
}
export async function readIllustrationCutImage(
  store: Store,
  chatId: string,
  args: Args,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const { mode: _mode, ...metadataArgs } = args;
  const mode = readMode(args);
  const metadata = inspectIllustrationCut(store, chatId, metadataArgs);
  return prepareHelperImage(
    store,
    metadata.hash,
    metadata.caption || 'Illustration',
    metadata,
    signal,
    mode
  );
}

export function redrawIllustrationCut(store: Store, chatId: string, args: Args, testMode = false) {
  const {
    imageId,
    expectedSourceHash,
    expectedPresentationRevision,
    expectedLatestJobId,
    changeRequest,
    ...options
  } = args;
  const reroll = parseInput(illustrationRerollOptionsInput, options);
  const image = resolveIllustrationCutImage(store, chatId, text(imageId, 'image ID', 100));
  const expectedHash = text(expectedSourceHash, 'source hash', 64);
  const presentationRevision = number(expectedPresentationRevision, 'presentation revision', 0);
  const latestId =
    expectedLatestJobId === undefined ? undefined : text(expectedLatestJobId, 'latest job ID', 100);
  const changes =
    changeRequest === undefined ? undefined : text(changeRequest, 'change request', 8000, true);
  return store.transaction(() => {
    const source = helperSceneSource(store, chatId, image.sourceId);
    if (source.hash !== expectedHash)
      throw new HelperToolError(
        409,
        'ILLUSTRATION_SOURCE_CHANGED',
        `expectedSourceHash mismatch (currentSourceHash="${source.hash}").`
      );
    const job = projectIllustration(store, illustrationJob(store, image.jobId));
    if (job.sourceHash !== source.hash)
      throw new HelperToolError(
        409,
        'ILLUSTRATION_SOURCE_CHANGED',
        `cut belongs to an older scene revision (currentSourceHash="${source.hash}").`
      );
    if (!job.target || !job.display)
      throw new HelperToolError(
        409,
        'ILLUSTRATION_TARGET_UNAVAILABLE',
        'cut has no active target or display slot.'
      );
    if (
      job.display.revision !== presentationRevision ||
      job.display.displayedJobId !== job.id ||
      (latestId && job.display.latestRequestedJobId !== latestId)
    )
      throw new HelperToolError(
        409,
        'ILLUSTRATION_CUT_CHANGED',
        `currentPresentationRevision=${job.display.revision}, displayedJobId="${job.display.displayedJobId ?? ''}", latestJobId="${job.display.latestRequestedJobId}".`
      );
    const next = regenerateIllustration(store, job.id, testMode, changes, image.imageId, reroll);
    return {
      chatId,
      sourceId: source.id,
      sourceHash: source.hash,
      editRevision: source.editRevision ?? 0,
      jobId: next.id,
      targetId: job.target.id,
      focus: job.target.focus,
      status: next.status,
    };
  });
}

function currentCut(store: Store, chatId: string, args: Args, permitStale = false) {
  const job = illustrationJob(store, text(args.expectedLatestJobId, 'latest job ID', 100));
  if (job.chatId !== chatId || job.input.task !== 'render' || !job.input.target)
    throw new HelperToolError(404, 'ILLUSTRATION_TARGET_UNAVAILABLE');
  const source = helperSceneSource(store, chatId, job.sourceRevision);
  if (
    source.hash !== text(args.expectedSourceHash, 'source hash', 64) ||
    (!permitStale && source.hash !== job.sourceHash)
  )
    throw new HelperToolError(
      409,
      'ILLUSTRATION_SOURCE_CHANGED',
      `expectedSourceHash mismatch (currentSourceHash="${source.hash}").`
    );
  const presentation = illustrationPresentation(store, source.id);
  if (!permitStale && presentation?.sourceHash !== source.hash)
    throw new HelperToolError(
      409,
      'ILLUSTRATION_SOURCE_CHANGED',
      `presentation is out of sync with current scene (currentSourceHash="${source.hash}").`
    );
  if (
    !presentation ||
    presentation.revision !== number(args.expectedPresentationRevision, 'presentation revision', 0)
  )
    throw new HelperToolError(
      409,
      'ILLUSTRATION_PRESENTATION_CHANGED',
      `expectedPresentationRevision mismatch (currentPresentationRevision=${presentation?.revision ?? 0}).`
    );
  const entry =
    presentation.targets[job.input.target.id] ??
    (permitStale ? presentation.detached?.[job.input.target.id] : undefined);
  if (!entry || entry.latestRequestedJobId !== job.id)
    throw new HelperToolError(
      409,
      'ILLUSTRATION_CUT_CHANGED',
      `expectedLatestJobId mismatch (currentLatestJobId="${entry?.latestRequestedJobId ?? ''}").`
    );
  return { job, source, presentation, entry };
}

export function reviseFailedIllustrationCut(
  store: Store,
  chatId: string,
  args: Args,
  testMode = false
) {
  fields(args, [
    'targetId',
    'expectedLatestJobId',
    'expectedSourceHash',
    'expectedPresentationRevision',
    'startAnchor',
    'endAnchor',
    'focus',
    'visualBrief',
    'changeRequest',
  ]);
  return store.transaction(() => {
    const { job, source, presentation, entry } = currentCut(store, chatId, args);
    if (text(args.targetId, 'target ID', 100) !== job.input.target!.id)
      throw new HelperToolError(409, 'ILLUSTRATION_CUT_CHANGED');
    if (!['failed', 'cancelled', 'interrupted'].includes(job.status) || entry.displayedJobId)
      throw new HelperToolError(409, 'ILLUSTRATION_TARGET_UNAVAILABLE');
    const before = entry.placedTarget ?? job.input.target!;
    const startAnchor =
      args.startAnchor === undefined
        ? before.startAnchor
        : text(args.startAnchor, 'start anchor', 100);
    const endAnchor =
      args.endAnchor === undefined ? before.endAnchor : text(args.endAnchor, 'end anchor', 100);
    const blocks = splitSource(source);
    const index = new Map(blocks.map(({ anchor, index }) => [anchor, index]));
    if (
      index.get(startAnchor) === undefined ||
      index.get(endAnchor) === undefined ||
      index.get(startAnchor)! > index.get(endAnchor)!
    )
      throw new HelperToolError(400, 'ILLUSTRATION_TARGET_UNAVAILABLE');
    if (
      Object.keys(presentation.targets).some(
        (other) =>
          other !== before.id &&
          (presentation.targets[other].placedTarget?.endAnchor ??
            illustrationJob(store, presentation.targets[other].latestRequestedJobId).input.target
              ?.endAnchor) === endAnchor
      )
    )
      throw new HelperToolError(409, 'ILLUSTRATION_TARGET_CONFLICT');
    const focus = args.focus === undefined ? before.focus : text(args.focus, 'focus', 8000);
    const visualBrief =
      args.visualBrief === undefined
        ? args.focus === undefined
          ? before.visualBrief
          : focus
        : text(args.visualBrief, 'visual brief', 8000);
    entry.placedTarget = { ...before, startAnchor, endAnchor, focus, visualBrief };
    if (
      presentation.translation &&
      (startAnchor !== before.startAnchor ||
        endAnchor !== before.endAnchor ||
        focus !== before.focus)
    )
      delete presentation.translation.afterByTarget[before.id];
    saveIllustrationPresentation(store, source.id, presentation);
    const newJob = regenerateIllustration(
      store,
      job.id,
      testMode,
      args.changeRequest === undefined
        ? undefined
        : text(args.changeRequest, 'change request', 8000, true)
    );
    return {
      chatId,
      sourceId: source.id,
      editRevision: source.editRevision ?? 0,
      targetId: before.id,
      jobId: newJob.id,
      status: newJob.status,
      focus,
    };
  });
}

export function deleteIllustrationCut(
  store: Store,
  chatId: string,
  args: Args,
  options: { schedulePlacement?: boolean } = {}
) {
  fields(args, ['expectedLatestJobId', 'expectedSourceHash', 'expectedPresentationRevision']);
  return store.transaction(() => {
    const { job, source } = currentCut(store, chatId, args, true);
    const targetId = job.input.target!.id;
    removeIllustration(store, job.id, options);
    return {
      deleted: true,
      chatId,
      sourceId: source.id,
      editRevision: source.editRevision ?? 0,
      targetId,
    };
  });
}
