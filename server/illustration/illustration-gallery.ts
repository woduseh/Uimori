import type {
  IllustrationGalleryFacets,
  IllustrationGalleryItem,
  IllustrationGalleryResponse,
} from '../../core/illustration-gallery.js';
import { resolveSceneTreesForChats } from '../chat/scene-tree.js';
import type { Store } from '../store.js';

export type IllustrationGalleryQuery = {
  view?: 'albums' | 'scenes';
  chatId?: string;
  botId?: string;
  generator?: string;
  presetId?: string;
  q?: string;
  limit?: number;
  cursor?: string;
};

type RawGalleryRow = {
  jobId: string;
  imageId: string;
  imageHash: string;
  position: number;
  mime: string;
  imageBody: string;
  chatId: string;
  chatTitle: string;
  botId: string;
  botTitle: string | null;
  sourceId: string;
  sceneTitle: string | null;
  generator: string | null;
  targetId: string | null;
  targetOrder: number | null;
  targetFocus: string | null;
  presetId: string | null;
  presetTitle: string | null;
  createdAt: string;
};

function parseJsonSafe(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

type GalleryCursor = {
  createdAt: string;
  id: string;
  position: number | null;
  imageId: string | null;
  sceneOrder: number;
  cutOrder: number;
};

type BaseGalleryItem = IllustrationGalleryItem & {
  rawCutOrder: number;
  searchHaystack: string;
};

type IndexedImage = IllustrationGalleryItem & { sceneOrder: number; cutOrder: number };

type CachedSceneItem = BaseGalleryItem & { sceneOrder: number; cutOrder: number };

type CachedScenesPool = {
  sceneTreeEpoch: number;
  items: readonly CachedSceneItem[];
};

type CachedGalleryIndex = {
  epoch: number;
  items: readonly BaseGalleryItem[];
  itemsByChat: ReadonlyMap<string, readonly BaseGalleryItem[]>;
  facets: IllustrationGalleryFacets;
  scenesPoolByChat: Map<string, CachedScenesPool>;
};

const galleryCacheByStore = new WeakMap<Store, CachedGalleryIndex>();

function parseCursor(cursor?: string): GalleryCursor | null {
  if (!cursor) return null;
  const parts = cursor.split('|');
  if (![2, 4, 6].includes(parts.length)) return null;
  const [createdAt, id, position, imageId, scene = '0', cut = '0'] = parts;
  if (!createdAt || !id || (parts.length > 2 && !imageId)) return null;
  const sceneOrder = Number(scene);
  const cutOrder = Number(cut);
  const pos = position === undefined ? null : Number(position);
  if (![sceneOrder, cutOrder, pos ?? 0].every(Number.isFinite)) return null;
  return { createdAt, id, position: pos, imageId: imageId ?? null, sceneOrder, cutOrder };
}

function compareImages(item: IndexedImage, other: GalleryCursor): number {
  if (item.sceneOrder !== other.sceneOrder) return item.sceneOrder - other.sceneOrder;
  if (item.cutOrder !== other.cutOrder) return item.cutOrder - other.cutOrder;
  if (item.createdAt !== other.createdAt) return item.createdAt < other.createdAt ? 1 : -1;
  if (item.id !== other.id) return item.id < other.id ? 1 : -1;
  if (other.position !== null && item.position !== other.position)
    return item.position - other.position;
  if (other.imageId === null || item.imageId === other.imageId) return 0;
  return item.imageId < other.imageId ? 1 : -1;
}

function mapGalleryRow(row: RawGalleryRow): BaseGalleryItem {
  const imageBody = parseJsonSafe(row.imageBody);
  const promptObj =
    imageBody.prompt && typeof imageBody.prompt === 'object'
      ? (imageBody.prompt as Record<string, unknown>)
      : null;
  const promptText =
    typeof imageBody.prompt === 'string'
      ? imageBody.prompt
      : typeof promptObj?.prompt === 'string'
        ? promptObj.prompt
        : typeof promptObj?.positive === 'string'
          ? promptObj.positive
          : '';
  const rawSeed = imageBody.seed ?? promptObj?.seed;
  const seed = typeof rawSeed === 'number' && Number.isFinite(rawSeed) ? rawSeed : null;
  const chatTitle = row.chatTitle || '채팅';
  const botTitle = row.botTitle || '봇';
  const sceneTitle = row.sceneTitle || '';
  const focus = typeof row.targetFocus === 'string' ? row.targetFocus : '';
  const caption = typeof imageBody.caption === 'string' ? imageBody.caption : '';
  const presetId = typeof row.presetId === 'string' && row.presetId ? row.presetId : null;
  const presetTitle =
    typeof row.presetTitle === 'string' && row.presetTitle ? row.presetTitle : null;

  return {
    id: row.jobId,
    imageId: row.imageId,
    hash: row.imageHash,
    position: Number(row.position) || 0,
    url: `/api/illustration-images/${encodeURIComponent(row.imageId)}`,
    width: typeof imageBody.width === 'number' && imageBody.width > 0 ? imageBody.width : 1024,
    height: typeof imageBody.height === 'number' && imageBody.height > 0 ? imageBody.height : 1024,
    mimeType: row.mime || 'image/png',
    chatId: row.chatId,
    chatTitle,
    botId: row.botId,
    botTitle,
    sourceId: row.sourceId,
    cutId: typeof row.targetId === 'string' && row.targetId ? row.targetId : row.jobId,
    cutSize: 1,
    rawCutOrder:
      typeof row.targetOrder === 'number' && Number.isFinite(row.targetOrder) ? row.targetOrder : 0,
    branchHeadRevision: null,
    sceneTitle,
    focus,
    caption,
    prompt: promptText,
    generator: typeof row.generator === 'string' && row.generator ? row.generator : 'unknown',
    presetId,
    presetTitle,
    seed,
    createdAt: row.createdAt,
    searchHaystack: [sceneTitle, focus, caption, promptText, chatTitle, botTitle, presetTitle ?? '']
      .join('\n')
      .toLowerCase(),
  };
}

const BASE_SELECT = `
  SELECT
    j.id AS jobId,
    i.id AS imageId,
    i.hash AS imageHash,
    i.position AS position,
    i.mime AS mime,
    i.body AS imageBody,
    j.chat_id AS chatId,
    c.title AS chatTitle,
    COALESCE(o.bot_id, '') AS botId,
    COALESCE(v.title, json_extract(v.body, '$.title')) AS botTitle,
    j.source_revision AS sourceId,
    st.title AS sceneTitle,
    CASE WHEN json_valid(j.input) THEN json_extract(j.input, '$.generator') END AS generator,
    CASE WHEN json_valid(j.input) THEN json_extract(j.input, '$.target.id') END AS targetId,
    CASE WHEN json_valid(j.input) THEN json_extract(j.input, '$.target.order') END AS targetOrder,
    CASE WHEN json_valid(j.input) THEN json_extract(j.input, '$.target.focus') END AS targetFocus,
    CASE WHEN json_valid(j.input) THEN json_extract(j.input, '$.preset.id') END AS presetId,
    CASE WHEN json_valid(j.input) THEN json_extract(j.input, '$.preset.title') END AS presetTitle,
    j.created_at AS createdAt
  FROM illustration_jobs j INDEXED BY illustration_jobs_completed_created
  JOIN illustration_images i ON i.job_id = j.id
  JOIN chats c ON c.id = j.chat_id
  LEFT JOIN chat_organization o ON o.chat_id = c.id
  LEFT JOIN versions v ON v.kind = 'content' AND v.id = o.bot_id
  LEFT JOIN scene_titles st ON st.source_id = j.source_revision
  WHERE j.status = 'completed'
`;

export const GALLERY_INDEX_SQL = `${BASE_SELECT} ORDER BY j.created_at DESC, j.id DESC`;

function sortPerJobImageTies(items: BaseGalleryItem[]): void {
  // SQLite streams jobs in (created_at DESC, id DESC) via illustration_jobs_completed_created
  // and images per job in (position ASC) via illustration_images_job. Preserve exact
  // (position ASC, imageId DESC) tie-breaking within each contiguous jobId run.
  for (let start = 0; start < items.length; ) {
    let end = start + 1;
    const jobId = items[start]!.id;
    while (end < items.length && items[end]!.id === jobId) end++;
    if (end - start > 1) {
      let sorted = true;
      for (let k = start + 1; k < end; k++) {
        const prev = items[k - 1]!;
        const curr = items[k]!;
        if (
          prev.position > curr.position ||
          (prev.position === curr.position && prev.imageId < curr.imageId)
        ) {
          sorted = false;
          break;
        }
      }
      if (!sorted) {
        const slice = items
          .slice(start, end)
          .sort((a, b) =>
            a.position !== b.position
              ? a.position - b.position
              : a.imageId < b.imageId
                ? 1
                : a.imageId > b.imageId
                  ? -1
                  : 0
          );
        for (let k = 0; k < slice.length; k++) items[start + k] = slice[k]!;
      }
    }
    start = end;
  }
}

function loadGalleryIndex(store: Store): {
  items: readonly BaseGalleryItem[];
  itemsByChat: ReadonlyMap<string, readonly BaseGalleryItem[]>;
  facets: IllustrationGalleryFacets;
  scenesPoolByChat: Map<string, CachedScenesPool> | null;
} {
  const epoch = store.db.isTransaction ? -1 : store.galleryEpoch();
  if (epoch >= 0) {
    const cached = galleryCacheByStore.get(store);
    if (cached && cached.epoch === epoch) {
      return {
        items: cached.items,
        itemsByChat: cached.itemsByChat,
        facets: cached.facets,
        scenesPoolByChat: cached.scenesPoolByChat,
      };
    }
  }

  const allRows = store.stmt(GALLERY_INDEX_SQL).all() as RawGalleryRow[];

  const allItems = allRows.map(mapGalleryRow);
  sortPerJobImageTies(allItems);

  const chatCounts = new Map<string, { id: string; title: string; botId: string; count: number }>();
  const itemsByChat = new Map<string, BaseGalleryItem[]>();
  const botCounts = new Map<string, { id: string; title: string; count: number }>();
  const genCounts = new Map<string, { id: string; count: number }>();
  const presetCounts = new Map<string, { id: string; title: string; count: number }>();
  const cutSizes = new Map<string, number>();
  const cutKey = (item: IllustrationGalleryItem) => `${item.sourceId}\0${item.cutId}`;

  for (const item of allItems) {
    const key = cutKey(item);
    cutSizes.set(key, (cutSizes.get(key) ?? 0) + 1);
    const chatList = itemsByChat.get(item.chatId);
    if (chatList) chatList.push(item);
    else itemsByChat.set(item.chatId, [item]);
    const c = chatCounts.get(item.chatId) ?? {
      id: item.chatId,
      title: item.chatTitle,
      botId: item.botId,
      count: 0,
    };
    c.count++;
    chatCounts.set(item.chatId, c);

    if (item.botId) {
      const b = botCounts.get(item.botId) ?? { id: item.botId, title: item.botTitle, count: 0 };
      b.count++;
      botCounts.set(item.botId, b);
    }

    const g = genCounts.get(item.generator) ?? { id: item.generator, count: 0 };
    g.count++;
    genCounts.set(item.generator, g);

    if (item.presetId && item.presetTitle) {
      const p = presetCounts.get(item.presetId) ?? {
        id: item.presetId,
        title: item.presetTitle,
        count: 0,
      };
      p.count++;
      presetCounts.set(item.presetId, p);
    }
  }

  for (const item of allItems) {
    item.cutSize = cutSizes.get(cutKey(item)) ?? 1;
  }

  const facets: IllustrationGalleryFacets = {
    chats: [...chatCounts.values()].sort(
      (a, b) => b.count - a.count || a.title.localeCompare(b.title)
    ),
    bots: [...botCounts.values()].sort(
      (a, b) => b.count - a.count || a.title.localeCompare(b.title)
    ),
    generators: [...genCounts.values()].sort(
      (a, b) => b.count - a.count || a.id.localeCompare(b.id)
    ),
    presets: [...presetCounts.values()].sort(
      (a, b) => b.count - a.count || a.title.localeCompare(b.title)
    ),
  };

  if (epoch >= 0) {
    const scenesPoolByChat = new Map<string, CachedScenesPool>();
    galleryCacheByStore.set(store, {
      epoch,
      items: allItems,
      itemsByChat,
      facets,
      scenesPoolByChat,
    });
    return { items: allItems, itemsByChat, facets, scenesPoolByChat };
  }
  return { items: allItems, itemsByChat, facets, scenesPoolByChat: null };
}

function matchesGalleryFilters(
  item: BaseGalleryItem,
  query: IllustrationGalleryQuery,
  needle: string
): boolean {
  if (query.chatId && item.chatId !== query.chatId) return false;
  if (query.botId && item.botId !== query.botId) return false;
  if (query.generator && item.generator !== query.generator) return false;
  if (query.presetId && item.presetId !== query.presetId) return false;
  if (needle && !item.searchHaystack.includes(needle)) return false;
  return true;
}

function stripBaseFields({
  rawCutOrder: _cutOrder,
  searchHaystack: _hay,
  ...item
}: BaseGalleryItem): IllustrationGalleryItem {
  return item;
}

export function listIllustrationGallery(
  store: Store,
  query: IllustrationGalleryQuery = {}
): IllustrationGalleryResponse {
  const limit = Math.max(1, Math.min(120, Number(query.limit) || 48));
  const cursor = parseCursor(query.cursor);
  const needle = query.q?.trim().toLowerCase() ?? '';
  const scenes = query.view === 'scenes';

  const { items: allItems, itemsByChat, facets, scenesPoolByChat } = loadGalleryIndex(store);

  let pool: IndexedImage[];
  let preResolved: ReturnType<typeof resolveSceneTreesForChats> | null = null;

  if (scenes && query.chatId) {
    const chatItems = itemsByChat.get(query.chatId) ?? [];
    if (chatItems.length === 0) {
      pool = [];
    } else {
      preResolved = resolveSceneTreesForChats(store, [query.chatId]);
      const sceneTreeEpoch = preResolved.getEpoch(query.chatId);
      let sortedChatItems: readonly CachedSceneItem[];
      const cachedScenes =
        scenesPoolByChat && sceneTreeEpoch >= 0 ? scenesPoolByChat.get(query.chatId) : undefined;
      if (cachedScenes && cachedScenes.sceneTreeEpoch === sceneTreeEpoch) {
        sortedChatItems = cachedScenes.items;
      } else {
        const resolve = preResolved.getResolver(query.chatId);
        const computed: CachedSceneItem[] = chatItems.map((item) => ({
          ...item,
          sceneOrder: resolve(item.sourceId).readingOrder,
          cutOrder: item.rawCutOrder,
        }));
        computed.sort(compareImages);
        if (scenesPoolByChat && sceneTreeEpoch >= 0) {
          scenesPoolByChat.set(query.chatId, { sceneTreeEpoch, items: computed });
        }
        sortedChatItems = computed;
      }

      const hasExtraFilters = Boolean(query.botId || query.generator || query.presetId || needle);
      const filteredScenes = hasExtraFilters
        ? sortedChatItems.filter((item) => matchesGalleryFilters(item, query, needle))
        : sortedChatItems;
      pool = filteredScenes.map(
        ({ rawCutOrder: _cutOrder, searchHaystack: _hay, ...item }) => item
      );
    }
  } else {
    const sourceItems = query.chatId ? (itemsByChat.get(query.chatId) ?? []) : allItems;
    const filtered = sourceItems.filter((item) => matchesGalleryFilters(item, query, needle));

    if (query.view === 'albums') {
      const albums = new Map<string, IndexedImage>();
      for (const base of filtered) {
        const cover = albums.get(base.chatId);
        if (cover) cover.albumSize = (cover.albumSize ?? 1) + 1;
        else
          albums.set(base.chatId, {
            ...stripBaseFields(base),
            sceneOrder: 0,
            cutOrder: 0,
            albumSize: 1,
          });
      }
      pool = [...albums.values()];
    } else if (scenes) {
      preResolved = resolveSceneTreesForChats(
        store,
        filtered.map((item) => item.chatId)
      );
      pool = filtered.map((base) => ({
        ...stripBaseFields(base),
        sceneOrder: preResolved!.getResolver(base.chatId)(base.sourceId).readingOrder,
        cutOrder: base.rawCutOrder,
      }));
      pool.sort(compareImages);
    } else {
      pool = filtered.map((base) => ({
        ...stripBaseFields(base),
        sceneOrder: 0,
        cutOrder: 0,
      }));
    }
  }

  const pagedPool = cursor ? pool.filter((item) => compareImages(item, cursor) > 0) : pool;
  const window = pagedPool.slice(0, limit);
  const windowResolvers =
    preResolved ??
    resolveSceneTreesForChats(
      store,
      window.map((item) => item.chatId)
    );
  const page = window.map(({ sceneOrder: _scene, cutOrder: _cut, ...item }) => {
    const branch = windowResolvers.getResolver(item.chatId)(item.sourceId);
    return branch.activeBranch ? item : { ...item, branchHeadRevision: branch.leafRevision };
  });

  const last = window.at(-1);
  const nextCursor =
    pagedPool.length > limit && last
      ? [
          last.createdAt,
          last.id,
          last.position,
          last.imageId,
          ...(scenes ? [last.sceneOrder, last.cutOrder] : []),
        ].join('|')
      : null;

  return {
    items: page,
    total: pool.length,
    nextCursor,
    facets,
  };
}
