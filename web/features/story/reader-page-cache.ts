import { replaceEqualDeep } from '@tanstack/react-query';
import type { Illustration } from '../../../core/illustration.js';
import type { SceneContext } from '../../../core/scene-context.js';
import type { Job, ReaderDetail, Source } from '../../../core/types.js';

const MAX_READER_CACHE_ENTRIES = 24;
const PREFETCH_FRESH_MS = 30_000;

type Page = { detail: ReaderDetail; limit: number; cachedAt: number };
type PageRequest = { chatId: string; source: string; limit: number };

function reuseList<T>(previous: T[], next: T[]) {
  return previous.length === next.length && next.every((item, i) => previous[i] === item)
    ? previous
    : next;
}

function equalSourceBlocks(a: Source['blocks'], b: Source['blocks']) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.anchor !== right.anchor ||
      left.index !== right.index ||
      left.start !== right.start ||
      left.end !== right.end ||
      left.text !== right.text
    )
      return false;
  }
  return true;
}

function reuseSource(previous: Source | undefined, next: Source): Source {
  if (
    previous &&
    previous.id === next.id &&
    previous.chatId === next.chatId &&
    previous.parentRevision === next.parentRevision &&
    previous.runId === next.runId &&
    previous.hash === next.hash &&
    previous.editRevision === next.editRevision &&
    previous.translationRevision === next.translationRevision &&
    previous.requestText === next.requestText &&
    previous.isOpening === next.isOpening &&
    previous.text === next.text &&
    replaceEqualDeep(previous.sceneContext, next.sceneContext) === previous.sceneContext &&
    equalSourceBlocks(previous.blocks, next.blocks)
  )
    return previous;
  return next;
}

function reuseJob(previous: Job | undefined, next: Job): Job {
  if (
    !previous ||
    previous.status !== next.status ||
    previous.attempt !== next.attempt ||
    previous.revision !== next.revision ||
    previous.sourceHash !== next.sourceHash ||
    previous.error !== next.error
  )
    return next;
  return replaceEqualDeep(previous, next);
}

function reuseIllustration(previous: Illustration | undefined, next: Illustration): Illustration {
  if (
    !previous ||
    previous.updatedAt !== next.updatedAt ||
    previous.status !== next.status ||
    previous.attempt !== next.attempt ||
    previous.sourceHash !== next.sourceHash ||
    previous.error !== next.error ||
    previous.images.length !== next.images.length
  )
    return next;
  return replaceEqualDeep(previous, next);
}

function reuseWorkPresentation(cached: ReaderDetail['reader'], update: ReaderDetail['reader']) {
  if (
    cached.workPresentation &&
    update.workPresentation &&
    cached.workPresentationHash &&
    cached.workPresentationHash === update.workPresentationHash
  )
    return cached.workPresentation;
  return replaceEqualDeep(cached.workPresentation, update.workPresentation);
}

/** Each list in the response replaces all rows for the indicated scenes, even on deletion. */
export function mergeReaderPage(cached: ReaderDetail | null, update: ReaderDetail): ReaderDetail {
  if (!cached || cached.chat.id !== update.chat.id) return update;
  const { order, navigationUnchanged, illustrationSourceIds } = update.reader;
  const visible = new Set(order);
  const changed = new Set(update.sources.map((source) => source.id));
  const previousSources = new Map(cached.sources.map((source) => [source.id, source]));
  const available = new Map<string, Source>(previousSources);
  for (const source of update.sources) {
    available.set(source.id, reuseSource(previousSources.get(source.id), source));
  }
  function mergeRows<T extends { id: string; sourceRevision: string }>(
    previous: T[],
    incoming: T[],
    replaced: Set<string>,
    reuseItem: (prev: T | undefined, next: T) => T
  ) {
    const previousById = new Map(previous.map((row) => [row.id, row]));
    return reuseList(previous, [
      ...previous.filter(
        (row) => visible.has(row.sourceRevision) && !replaced.has(row.sourceRevision)
      ),
      ...incoming.map((row) => reuseItem(previousById.get(row.id), row)),
    ]);
  }
  return {
    ...update,
    // Preserve references for unchanged scenes, jobs, illustrations and page metadata
    // so full refreshes never trigger markdown recompilation or DOM decoration teardown.
    chat: replaceEqualDeep(cached.chat, update.chat),
    runs: replaceEqualDeep(cached.runs, update.runs),
    profile: replaceEqualDeep(cached.profile, update.profile),
    reader: {
      ...update.reader,
      navigation: navigationUnchanged
        ? cached.reader.navigation
        : replaceEqualDeep(cached.reader.navigation, update.reader.navigation),
      pendingRunIds: replaceEqualDeep(cached.reader.pendingRunIds, update.reader.pendingRunIds),
      activity: replaceEqualDeep(cached.reader.activity, update.reader.activity),
      branchTree: replaceEqualDeep(cached.reader.branchTree, update.reader.branchTree),
      responseActivity: replaceEqualDeep(
        cached.reader.responseActivity,
        update.reader.responseActivity
      ),
      presentationRevisions: replaceEqualDeep(
        cached.reader.presentationRevisions,
        update.reader.presentationRevisions
      ),
      risuOnboarding: replaceEqualDeep(cached.reader.risuOnboarding, update.reader.risuOnboarding),
      workPresentation: reuseWorkPresentation(cached.reader, update.reader),
      imageAliases: replaceEqualDeep(cached.reader.imageAliases, update.reader.imageAliases),
    },
    assets: update.assets
      ? replaceEqualDeep(cached.assets ?? [], update.assets)
      : (cached.assets ?? []),
    sources: reuseList(cached.sources, order.map((id) => available.get(id)!).filter(Boolean)),
    jobs: mergeRows(cached.jobs, update.jobs, changed, reuseJob),
    illustrations: mergeRows(
      cached.illustrations ?? [],
      update.illustrations ?? [],
      illustrationSourceIds ? new Set(illustrationSourceIds) : changed,
      reuseIllustration
    ),
  };
}

function contains(page: Page, { chatId, source, limit }: PageRequest) {
  const { reader, chat } = page.detail;
  return (
    chat.id === chatId &&
    page.limit === limit &&
    (source ? reader.order.includes(source) : reader.start === 0)
  );
}

export function createReaderPageCache() {
  const pages = new Set<Page>();
  const pending = new Set<PageRequest & { loading: Promise<ReaderDetail> }>();
  function pendingRequest({ chatId, source, limit }: PageRequest) {
    for (const request of pending)
      if (request.chatId === chatId && request.source === source && request.limit === limit)
        return request;
  }
  function touch(page: Page) {
    pages.delete(page);
    pages.add(page);
    if (pages.size > MAX_READER_CACHE_ENTRIES) pages.delete(pages.values().next().value!);
    return page;
  }

  function find(request: PageRequest) {
    for (const page of pages) if (contains(page, request)) return touch(page);
    return null;
  }

  function evict(remove: (chatId: string) => boolean) {
    for (const page of pages) if (remove(page.detail.chat.id)) pages.delete(page);
    for (const request of pending) if (remove(request.chatId)) pending.delete(request);
  }

  function publish(detail: ReaderDetail, limit: number, background: boolean) {
    const next = { detail, limit, cachedAt: Date.now() };
    const replaced = [...pages].filter(
      (page) =>
        page.detail.chat.id === detail.chat.id &&
        page.limit === limit &&
        (page.detail.reader.start === detail.reader.start ||
          page.detail.reader.order.some((id) => detail.reader.order.includes(id)))
    );
    const regresses = replaced.some((page) => page.detail.reader.cursor > detail.reader.cursor);
    if (regresses) {
      if (background) return;
      // A full read can jump back after a restore. Prior pages and prefetches cannot be reused.
      evict((id) => id === detail.chat.id);
    }
    for (const page of replaced) pages.delete(page);
    if (!background)
      for (const request of pending) if (contains(next, request)) pending.delete(request);
    touch(next);
  }

  async function prefetch(request: PageRequest, load: () => Promise<ReaderDetail>) {
    const cached = find(request);
    if (cached && Date.now() - cached.cachedAt < PREFETCH_FRESH_MS) return;
    if (pendingRequest(request)) return;
    const active = { ...request, loading: load() };
    pending.add(active);
    try {
      const detail = await active.loading;
      if (pending.has(active)) publish(detail, active.limit, true);
    } finally {
      pending.delete(active);
    }
  }

  // A click following pointer entry takes ownership of that read. Only the foreground
  // navigation may publish the result, after checking the current chat and epoch.
  function takePrefetch(request: PageRequest) {
    const active = pendingRequest(request);
    if (active) pending.delete(active);
    return active?.loading;
  }

  return {
    find,
    store: (detail: ReaderDetail, limit: number) => publish(detail, limit, false),
    evict,
    prefetch,
    takePrefetch,
  };
}

export function applySceneContext(
  detail: ReaderDetail,
  source: Source,
  context: SceneContext
): ReaderDetail {
  if (detail.chat.id !== source.chatId) return detail;
  const current = detail.sources.find((item) => item.id === source.id);
  if (!current || (current.sceneContext?.revision ?? 0) >= context.revision) return detail;
  return {
    ...detail,
    sources: detail.sources.map((item) =>
      item === current ? { ...item, sceneContext: context } : item
    ),
  };
}
