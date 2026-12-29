import { DEFAULT_ILLUSTRATION_MAX_PER_SOURCE, ILLUSTRATION_MAX_PER_SOURCE } from '#contracts';
import type { Illustration } from './illustration.js';

export { DEFAULT_ILLUSTRATION_MAX_PER_SOURCE, ILLUSTRATION_MAX_PER_SOURCE };

export type Cut = {
  key: string;
  job: Illustration;
  picture?: Illustration;
  stale: boolean;
  imageCount?: number;
  imageIds?: string[];
};

export function countUsedIllustrationSlots(
  items: readonly Illustration[],
  sourceHash: string
): number {
  const targets = new Set<string>();
  for (const item of items) {
    if (item.sourceHash !== sourceHash || item.task !== 'render' || item.unplacedMoment) continue;
    if (
      item.status === 'queued' ||
      item.status === 'running' ||
      (item.status === 'completed' && item.images.length > 0)
    ) {
      targets.add(item.target?.id ?? item.id);
    }
  }
  return targets.size;
}

export function cutsFor(items: Illustration[], sourceHash: string): Cut[] {
  const groups = new Map<string, Illustration[]>();
  for (const item of items) {
    if (item.task !== 'render') continue;
    const key = item.target?.id ?? item.id;
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return [...groups].map(([key, attempts]) => {
    const last = attempts.at(-1)!;
    const display = last.display ?? attempts.find((item) => item.display)?.display;
    const job = attempts.find((item) => item.id === display?.latestRequestedJobId) ?? last;
    const picture = display
      ? attempts.find((item) => item.id === display.displayedJobId && item.images.length > 0)
      : attempts.findLast((item) => item.status === 'completed' && item.images.length > 0);
    const imageIds = attempts.flatMap((attempt) => attempt.images?.map((image) => image.id) ?? []);
    return {
      key,
      job,
      picture,
      stale: !!job.unplacedMoment || job.sourceHash !== sourceHash,
      imageCount: imageIds.length,
      imageIds,
    };
  });
}
