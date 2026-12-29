import type { Store } from '../store.js';
import type {
  IllustrationDisplay,
  IllustrationPresentation,
  PinnedIllustrationPlacement,
} from '../../core/illustration-storyboard.js';
import type { IllustrationJobInput } from '../../core/illustration.js';
import { AppError } from '../app-errors.js';

export function illustrationPresentation(
  store: Store,
  sourceId: string,
  sourceHash?: string
): IllustrationPresentation | null {
  const row = store.db
    .prepare('SELECT body FROM illustration_presentations WHERE source_id=?')
    .get(sourceId);
  if (!row) return null;
  const value = JSON.parse(String(row.body)) as IllustrationPresentation;
  if (!sourceHash || value.sourceHash === sourceHash) return value;
  if (
    Object.values(value.detached ?? {}).some((entry) => entry.sourceHash === sourceHash) &&
    store.source(sourceId).hash === sourceHash
  )
    return newIllustrationPresentation(sourceHash, value);
  return null;
}
export function saveIllustrationPresentation(
  store: Store,
  sourceId: string,
  value: IllustrationPresentation
): void {
  value.revision++;
  store.db
    .prepare(
      'INSERT INTO illustration_presentations(source_id,body) VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET body=excluded.body'
    )
    .run(sourceId, JSON.stringify(value));
  store.event(store.source(sourceId).chatId, 'illustration-layout.updated', sourceId);
}
export function newIllustrationPresentation(
  sourceHash: string,
  previous?: IllustrationPresentation | null
): IllustrationPresentation {
  const value: IllustrationPresentation = {
    version: 1,
    revision: previous?.revision ?? 0,
    sourceHash,
    heroTargetId: null,
    targets: {},
  };
  const detached = { ...previous?.detached };
  if (previous)
    for (const [id, entry] of Object.entries(previous.targets)) {
      if (entry.placedTarget)
        detached[id] = {
          ...entry,
          placedTarget: entry.placedTarget,
          sourceHash: previous.sourceHash,
        };
    }
  for (const [id, entry] of Object.entries(detached)) {
    if (entry.sourceHash === sourceHash) {
      const { sourceHash: _hash, ...target } = entry;
      value.targets[id] = target;
    } else (value.detached ??= {})[id] = entry;
  }
  return value;
}
export function illustrationDisplay(
  presentation: IllustrationPresentation | null,
  id?: string
): IllustrationDisplay | undefined {
  if (!id || !presentation) return;
  const target = presentation.targets[id] ?? presentation.detached?.[id];
  if (!target) return;
  return {
    latestRequestedJobId: target.latestRequestedJobId,
    displayedJobId: target.displayedJobId,
    revision: presentation.revision,
    hero: presentation.heroTargetId === id,
    ...(presentation.translation && Object.hasOwn(presentation.translation.afterByTarget, id)
      ? {
          translation: {
            textHash: presentation.translation.target.textHash,
            afterAnchor: presentation.translation.afterByTarget[id],
          },
        }
      : {}),
    ...(target.pinned && (target.pinned.original || target.pinned.translation)
      ? { pinned: target.pinned }
      : {}),
  };
}
export function selectCompletedIllustration(
  store: Store,
  sourceId: string,
  sourceHash: string,
  input: IllustrationJobInput,
  jobId: string
): void {
  const presentation = illustrationPresentation(store, sourceId, sourceHash);
  const target = input.target && presentation?.targets[input.target.id];
  if (!presentation || !target || target.latestRequestedJobId !== jobId) return;
  target.displayedJobId = jobId;
  saveIllustrationPresentation(store, sourceId, presentation);
}
export function selectRequestedIllustration(
  store: Store,
  sourceId: string,
  sourceHash: string,
  input: IllustrationJobInput,
  jobId: string
): void {
  const presentation = illustrationPresentation(store, sourceId, sourceHash);
  const target = input.target && presentation?.targets[input.target.id];
  if (!presentation || !target) return;
  target.latestRequestedJobId = jobId;
  saveIllustrationPresentation(store, sourceId, presentation);
}
export function changeIllustrationHero(
  store: Store,
  sourceId: string,
  expectedHash: string,
  expectedRevision: number | undefined,
  targetId: string | null
): IllustrationPresentation {
  return store.transaction(() => {
    const source = store.source(sourceId);
    const value = illustrationPresentation(store, sourceId, expectedHash);
    if (source.hash !== expectedHash || !value)
      throw new AppError(409, 'ILLUSTRATION_SOURCE_CHANGED');
    if (expectedRevision !== undefined && value.revision !== expectedRevision)
      throw new AppError(409, 'ILLUSTRATION_PRESENTATION_CHANGED');
    if (targetId !== null && !value.targets[targetId])
      throw new AppError(400, 'ILLUSTRATION_TARGET_UNAVAILABLE');
    value.heroTargetId = targetId;
    saveIllustrationPresentation(store, sourceId, value);
    return value;
  });
}
export function pinIllustrationTarget(
  store: Store,
  sourceId: string,
  expectedHash: string,
  expectedRevision: number | undefined,
  targetId: string,
  mode: 'original' | 'translation',
  placement: PinnedIllustrationPlacement | null
): IllustrationPresentation {
  return store.transaction(() => {
    const source = store.source(sourceId);
    const value = illustrationPresentation(store, sourceId, expectedHash);
    if (source.hash !== expectedHash || !value)
      throw new AppError(409, 'ILLUSTRATION_SOURCE_CHANGED');
    if (expectedRevision !== undefined && value.revision !== expectedRevision)
      throw new AppError(409, 'ILLUSTRATION_PRESENTATION_CHANGED');
    const target = value.targets[targetId];
    if (!target) throw new AppError(400, 'ILLUSTRATION_TARGET_UNAVAILABLE');
    if (placement === null) {
      if (target.pinned) {
        delete target.pinned[mode];
        if (!target.pinned.original && !target.pinned.translation) delete target.pinned;
      }
    } else {
      target.pinned ??= {};
      target.pinned[mode] = placement;
      if (value.heroTargetId === targetId) value.heroTargetId = null;
    }
    saveIllustrationPresentation(store, sourceId, value);
    return value;
  });
}
export function forgetIllustrationTarget(
  store: Store,
  sourceId: string,
  targetId: string,
  remainingSetHash?: string
): void {
  const value = illustrationPresentation(store, sourceId);
  if (!value || (!value.targets[targetId] && !value.detached?.[targetId])) return;
  delete value.targets[targetId];
  if (value.detached) delete value.detached[targetId];
  if (value.heroTargetId === targetId) value.heroTargetId = null;
  if (value.translation) {
    delete value.translation.afterByTarget[targetId];
    if (remainingSetHash !== undefined) value.translation.targetSetHash = remainingSetHash;
  }
  saveIllustrationPresentation(store, sourceId, value);
}
