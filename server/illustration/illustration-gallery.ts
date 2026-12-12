import type {
  IllustrationGalleryFacets,
  IllustrationGalleryItem,
  IllustrationGalleryResponse,
} from '../../core/illustration-gallery.js';
import { buildSceneTreeResolver } from '../chat/scene-tree.js';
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
  jobInput: string;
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

type IndexedImage = IllustrationGalleryItem & { sceneOrder: number; cutOrder: number };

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

function mapGalleryRow(row: RawGalleryRow, scenes: boolean): IndexedImage {
  const imageBody = parseJsonSafe(row.imageBody);
  const jobInput = parseJsonSafe(row.jobInput);
  const target =
    jobInput.target && typeof jobInput.target === 'object'
      ? (jobInput.target as Record<string, unknown>)
      : {};
  const preset =
    jobInput.preset && typeof jobInput.preset === 'object'
      ? (jobInput.preset as Record<string, unknown>)
      : {};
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
    chatTitle: row.chatTitle || '채팅',
    botId: row.botId,
    botTitle: row.botTitle || '봇',
    sourceId: row.sourceId,
    cutId: typeof target.id === 'string' ? target.id : row.jobId,
    cutSize: 1,
    sceneOrder: 0,
    cutOrder: scenes && typeof target.order === 'number' ? target.order : 0,
    branchHeadRevision: null,
    sceneTitle: row.sceneTitle || '',
    focus: typeof target.focus === 'string' ? target.focus : '',
    caption: typeof imageBody.caption === 'string' ? imageBody.caption : '',
    prompt: promptText,
    generator: typeof jobInput.generator === 'string' ? jobInput.generator : 'unknown',
    presetId: typeof preset.id === 'string' && preset.id ? preset.id : null,
    presetTitle: typeof preset.title === 'string' && preset.title ? preset.title : null,
    seed,
    createdAt: row.createdAt,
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
    j.input AS jobInput,
    j.created_at AS createdAt
  FROM illustration_jobs j
  JOIN illustration_images i ON i.job_id = j.id
  JOIN chats c ON c.id = j.chat_id
  LEFT JOIN chat_organization o ON o.chat_id = c.id
  LEFT JOIN versions v ON v.kind = 'content' AND v.id = o.bot_id
  LEFT JOIN scene_titles st ON st.source_id = j.source_revision
  WHERE j.status = 'completed'
`;

export function listIllustrationGallery(
  store: Store,
  query: IllustrationGalleryQuery = {}
): IllustrationGalleryResponse {
  const limit = Math.max(1, Math.min(120, Number(query.limit) || 48));
  const cursor = parseCursor(query.cursor);
  const needle = query.q?.trim().toLowerCase() ?? '';

  const allRows = store.db
    .prepare(`${BASE_SELECT} ORDER BY j.created_at DESC, j.id DESC, i.position ASC, i.id DESC`)
    .all() as RawGalleryRow[];

  const scenes = query.view === 'scenes';
  const allItems = allRows.map((row) => mapGalleryRow(row, scenes));

  const chatCounts = new Map<string, { id: string; title: string; botId: string; count: number }>();
  const botCounts = new Map<string, { id: string; title: string; count: number }>();
  const genCounts = new Map<string, { id: string; count: number }>();
  const presetCounts = new Map<string, { id: string; title: string; count: number }>();
  const cutSizes = new Map<string, number>();
  const cutKey = (item: IllustrationGalleryItem) => JSON.stringify([item.sourceId, item.cutId]);

  for (const item of allItems) {
    const key = cutKey(item);
    cutSizes.set(key, (cutSizes.get(key) ?? 0) + 1);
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

  const filtered = allItems.filter((item) => {
    if (query.chatId && item.chatId !== query.chatId) return false;
    if (query.botId && item.botId !== query.botId) return false;
    if (query.generator && item.generator !== query.generator) return false;
    if (query.presetId && item.presetId !== query.presetId) return false;
    if (needle) {
      const hay = [
        item.sceneTitle,
        item.focus,
        item.caption,
        item.prompt,
        item.chatTitle,
        item.botTitle,
        item.presetTitle ?? '',
      ]
        .join('\n')
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });

  const resolvers = new Map<string, ReturnType<typeof buildSceneTreeResolver>>();
  function branchFor(item: IllustrationGalleryItem) {
    let resolve = resolvers.get(item.chatId);
    if (!resolve) {
      resolve = buildSceneTreeResolver(store, item.chatId);
      resolvers.set(item.chatId, resolve);
    }
    return resolve(item.sourceId);
  }

  let pool = filtered;
  if (query.view === 'albums') {
    const albums = new Map<string, IndexedImage>();
    for (const item of filtered) {
      const cover = albums.get(item.chatId);
      if (cover) cover.albumSize = (cover.albumSize ?? 1) + 1;
      else albums.set(item.chatId, { ...item, albumSize: 1 });
    }
    pool = [...albums.values()];
  } else if (scenes) {
    for (const item of pool) item.sceneOrder = branchFor(item).readingOrder;
    pool.sort(compareImages);
  }

  const pagedPool = cursor ? pool.filter((item) => compareImages(item, cursor) > 0) : pool;
  const window = pagedPool.slice(0, limit);
  const page = window.map(({ sceneOrder: _scene, cutOrder: _cut, ...item }) => {
    const branch = branchFor(item);
    item.cutSize = cutSizes.get(cutKey(item)) ?? 1;
    if (!branch.activeBranch) item.branchHeadRevision = branch.leafRevision;
    return item;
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
