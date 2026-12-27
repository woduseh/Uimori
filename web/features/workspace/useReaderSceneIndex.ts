import { useEffect, useMemo, useRef } from 'react';
import type { Illustration } from '../../../core/illustration.js';
import type { Job, ReaderActivity, ReaderDetail, Source } from '../../../core/types.js';

type SceneGroups = {
  jobsBySource: Map<string, Job[]>;
  illustrationsBySource: Map<string, Illustration[]>;
  activitiesBySource: Map<string, ReaderActivity[]>;
};

function append<T>(groups: Map<string, T[]>, id: string, item: T) {
  const group = groups.get(id);
  if (group) group.push(item);
  else groups.set(id, [item]);
}

// A single changed scene should not give every other memoized row a new list.
function reuseGroups<T>(previous: Map<string, T[]> | undefined, next: Map<string, T[]>) {
  if (!previous) return next;
  let unchanged = previous.size === next.size;
  for (const [id, list] of next) {
    const old = previous.get(id);
    if (old && old.length === list.length && list.every((value, index) => value === old[index]))
      next.set(id, old);
    else unchanged = false;
  }
  return unchanged ? previous : next;
}

export function presentationRefreshKey(revision: string | undefined, botAssetsEnabled: boolean) {
  return `${revision ?? ''}:${botAssetsEnabled ? 1 : 0}`;
}

export function groupReaderScenes(
  sources: readonly Source[],
  jobs: readonly Job[],
  illustrations: readonly Illustration[] | undefined,
  activities: readonly ReaderActivity[] | undefined,
  previous?: SceneGroups
): SceneGroups {
  const jobsBySource = new Map<string, Job[]>();
  for (const job of jobs) append(jobsBySource, job.sourceRevision, job);
  const illustrationsBySource = new Map<string, Illustration[]>();
  for (const item of illustrations ?? []) append(illustrationsBySource, item.sourceRevision, item);

  const activitiesBySource = new Map<string, ReaderActivity[]>();
  const mainByRun = new Map<string, ReaderActivity[]>();
  for (const item of activities ?? []) {
    if (item.kind === 'main') append(mainByRun, item.id, item);
    else if (item.sourceRevision) append(activitiesBySource, item.sourceRevision, item);
  }
  for (const source of sources) {
    const main = source.runId && mainByRun.get(source.runId);
    if (main)
      activitiesBySource.set(source.id, main.concat(activitiesBySource.get(source.id) ?? []));
  }
  return {
    jobsBySource: reuseGroups(previous?.jobsBySource, jobsBySource),
    illustrationsBySource: reuseGroups(previous?.illustrationsBySource, illustrationsBySource),
    activitiesBySource: reuseGroups(previous?.activitiesBySource, activitiesBySource),
  };
}

export function useReaderSceneIndex(detail: ReaderDetail | null, sources: Source[]) {
  const previous = useRef<SceneGroups | undefined>(undefined);
  const groups = useMemo(
    () =>
      groupReaderScenes(
        sources,
        detail?.jobs ?? [],
        detail?.illustrations,
        detail?.reader.responseActivity,
        previous.current
      ),
    [sources, detail?.jobs, detail?.illustrations, detail?.reader.responseActivity]
  );
  useEffect(() => {
    previous.current = groups;
  }, [groups]);
  const runsById = useMemo(() => new Map(detail?.runs.map((run) => [run.id, run])), [detail?.runs]);
  const navNumberById = useMemo(
    () => new Map(detail?.reader.navigation.map((item) => [item.id, item.number])),
    [detail?.reader.navigation]
  );
  return { ...groups, runsById, navNumberById };
}
