import { replaceEqualDeep } from '@tanstack/react-query';
import type { SceneContext } from '../../../core/scene-context.js';
import type { ReaderDetail, Source } from '../../../core/types.js';

const MAX_READER_CACHE_ENTRIES = 24;
const PREFETCH_FRESH_MS = 30_000;

type Page = { detail: ReaderDetail; limit: number; cachedAt: number };
type PageRequest = { chatId: string; source: string; limit: number };

function reuseList<T>(previous: T[], next: T[]) {
  return previous.length === next.length && next.every((item, i) => previous[i] === item)
    ? previous
    : next;
}

/** Each list in the response replaces all rows for the indicated scenes, even on deletion. */
export function mergeReaderPage(cached: ReaderDetail | null, update: ReaderDetail): ReaderDetail {
  if (!cached || cached.chat.id !== update.chat.id) return update;
  const { order, navigationUnchanged, illustrationSourceIds } = update.reader;
  const visible = new Set(order);
  const changed = new Set(update.sources.map((source) => source.id));
  const available = new Map(
    [...cached.sources, ...update.sources].map((source) => [source.id, source])
  );
  function mergeRows<T extends { sourceRevision: string }>(
    previous: T[],
    incoming: T[],
    replaced: Set<string>
  ) {
    return reuseList(previous, [
      ...previous.filter(
        (row) => visible.has(row.sourceRevision) && !replaced.has(row.sourceRevision)
      ),
      ...incoming,
    ]);
  }
  return {
    ...update,
    // The server sends fresh metadata alongside every illustration update. Preserve
    // unchanged rows without traversing manuscript text, jobs or image payloads.
    runs: replaceEqualDeep(cached.runs, update.runs),
    profile: replaceEqualDeep(cached.profile, update.profile),
    reader: {
      ...update.reader,
      navigation: navigationUnchanged ? cached.reader.navigation : update.reader.navigation,
      branchTree: replaceEqualDeep(cached.reader.branchTree, update.reader.branchTree),
      responseActivity: replaceEqualDeep(
        cached.reader.responseActivity,
        update.reader.responseActivity
      ),
      presentationRevisions: replaceEqualDeep(
        cached.reader.presentationRevisions,
        update.reader.presentationRevisions
      ),
    },
    assets: update.assets ?? cached.assets ?? [],
    sources: reuseList(cached.sources, order.map((id) => available.get(id)!).filter(Boolean)),
    jobs: mergeRows(cached.jobs, update.jobs, changed),
    illustrations: mergeRows(
      cached.illustrations ?? [],
      update.illustrations ?? [],
      illustrationSourceIds ? new Set(illustrationSourceIds) : changed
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
