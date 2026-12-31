import type { NativeWorkContent } from '../../core/content-model.js';
import type { NarrativeEntity } from '../../core/narrative-entities.js';
import type { NativeWork } from '../../core/native-work.js';
import { resolveOpeningCoverImage } from '../../core/opening-gallery.js';
import { filterReadingImageAliases } from '../../core/reading-markdown.js';
import {
  WORK_SCRIPT_HOST_API_VERSION,
  type WorkScriptAudioSummary,
  type WorkScriptEntitySummary,
  type WorkScriptImageEntry,
  type WorkScriptMeta,
  type WorkScriptOpeningSummary,
} from '../../core/work-script-types.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import type { Store } from '../store.js';
import { projectNativeWorkVisualCatalog } from '../story/story-ui-assets.js';

export function buildWorkOpeningSummaries(
  work: NativeWork,
  allowBotAssets = true
): WorkScriptOpeningSummary[] {
  return work.openings.map((opening) => {
    const cover = allowBotAssets ? resolveOpeningCoverImage(work, opening) : null;
    return {
      id: opening.id,
      title: opening.title,
      ...(opening.card?.routeId ? { routeId: opening.card.routeId } : {}),
      ...(opening.card?.language ? { language: opening.card.language } : {}),
      ...(opening.card?.group ? { group: opening.card.group } : {}),
      ...(opening.card?.summary ? { summary: opening.card.summary } : {}),
      ...(opening.card?.tags?.length ? { tags: [...opening.card.tags] } : {}),
      ...(opening.card?.recommended !== undefined ? { recommended: opening.card.recommended } : {}),
      ...(cover?.thumbnailUrl ? { coverUrl: cover.thumbnailUrl } : {}),
      ...(opening.hidden ? { hidden: true } : {}),
    };
  });
}

export function buildWorkAudioSummary(work: NativeWork): WorkScriptAudioSummary {
  const tracks = (work.audio?.tracks ?? []).map((t) => ({
    id: t.id,
    kind: t.kind,
    title: t.title,
    ...(t.subtitle ? { subtitle: t.subtitle } : {}),
    ...(t.aliases?.length ? { aliases: [...t.aliases] } : {}),
    ...(t.tags?.length ? { tags: [...t.tags] } : {}),
  }));
  const themes: WorkScriptAudioSummary['themes'] = {};
  for (const [id, theme] of Object.entries(work.audio?.themes ?? {})) {
    themes[id] = { label: theme.label, trackIds: [...theme.trackIds] };
  }
  return { tracks, themes };
}

export function buildWorkScriptCatalogSnapshots(
  store: Store,
  content: NativeWorkContent,
  options: {
    chatId?: string;
    sourceId?: string | null;
    allowBotAssets: boolean;
    audience?: 'writer' | 'reader';
  }
): {
  imageAliases: Record<string, string>;
  images: WorkScriptImageEntry[];
  entities: WorkScriptEntitySummary[];
} {
  const audience = options.audience ?? 'reader';
  const projected = projectNativeWorkVisualCatalog(store, content, options.allowBotAssets, {
    ...(options.chatId ? { chatId: options.chatId } : {}),
    ...(options.sourceId !== undefined ? { throughSourceId: options.sourceId } : {}),
    audience,
  });
  const imageAliases = options.allowBotAssets
    ? filterReadingImageAliases(Object.fromEntries(projected.urlMap.entries()))
    : {};
  const graph = readNarrativeGraph(store.db, content.id);
  const entityById = new Map(graph.entities.map((e) => [e.id, e] as const));
  const images: WorkScriptImageEntry[] = options.allowBotAssets
    ? projected.catalog.items.map((item) => {
        const entity = item.entityId ? entityById.get(item.entityId) : undefined;
        return {
          id: item.imageId,
          title: item.title,
          url: item.url,
          ...(item.role ? { role: item.role } : {}),
          ...(entity ? { entitySlug: entity.slug } : {}),
          ...(item.expression ? { expression: item.expression } : {}),
          ...(item.outfitId ? { outfitId: item.outfitId } : {}),
          ...(item.event ? { event: item.event } : {}),
          ...(item.tags?.length ? { tags: [...item.tags] } : {}),
          ...(item.aliases?.length ? { aliases: [...item.aliases] } : {}),
        };
      })
    : [];

  // Expose ONLY non-archived entity identity/outfit metadata (zero secret truth/withheld notes).
  const entities: WorkScriptEntitySummary[] = graph.entities
    .filter((e: NarrativeEntity) => !e.archived)
    .map((e) => ({
      id: e.id,
      slug: e.slug,
      kind: e.kind,
      name: e.name,
      aliases: [...e.aliases],
      ...(e.projection.illustration?.outfits?.length
        ? {
            outfits: e.projection.illustration.outfits.map((o) => ({
              id: o.id,
              name: o.name,
            })),
          }
        : {}),
    }));

  return { imageAliases, images, entities };
}

export function buildWorkScriptRuntimeContext(
  store: Store,
  params: {
    content: NativeWorkContent;
    chatId?: string;
    sourceId?: string | null;
    canChangeOpening?: boolean;
    openingId?: string | null;
    openingTitle?: string | null;
    userName?: string;
    sceneCount?: number;
    turnNumber?: number;
    bgm?: string | null;
    allowBotAssets?: boolean;
    audience?: 'writer' | 'reader';
  }
): {
  work: { id: string; title: string; openingIds: string[]; openings: WorkScriptOpeningSummary[] };
  meta: WorkScriptMeta;
  imageAliases: Record<string, string>;
  images: WorkScriptImageEntry[];
  audio: WorkScriptAudioSummary;
  entities: WorkScriptEntitySummary[];
} {
  const allowBotAssets = params.allowBotAssets !== false;
  const audience = params.audience ?? 'reader';
  const work = params.content.work;
  const openings = buildWorkOpeningSummaries(work, allowBotAssets);
  const { imageAliases, images, entities } = buildWorkScriptCatalogSnapshots(
    store,
    params.content,
    {
      chatId: params.chatId,
      sourceId: params.sourceId,
      allowBotAssets,
      audience,
    }
  );

  return {
    work: {
      id: params.content.id,
      title: params.content.title,
      openingIds: work.openings.map((o) => o.id),
      openings,
    },
    meta: {
      hostApi: WORK_SCRIPT_HOST_API_VERSION,
      ...(params.chatId ? { chatId: params.chatId } : {}),
      ...(params.sourceId !== undefined ? { sourceId: params.sourceId } : {}),
      canChangeOpening: Boolean(params.canChangeOpening),
      openingId: params.openingId ?? null,
      openingTitle: params.openingTitle ?? null,
      userName: params.userName || 'User',
      sceneCount: params.sceneCount ?? 0,
      turnNumber: params.turnNumber ?? 0,
      bgm: params.bgm ?? null,
      openings,
    },
    imageAliases,
    images,
    audio: buildWorkAudioSummary(work),
    entities,
  };
}
