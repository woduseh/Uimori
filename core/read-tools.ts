import { botAssetsEnabled } from './chat-settings.js';
import { WEB_SEARCH_TOOL_NAME } from './helper-web-search.js';
import {
  buildNativeVisualCatalog,
  expressionSearchTermsForCatalog,
  normalizeVisualToken,
  outfitSearchTerms,
} from './native-visuals.js';
import type { NativeVisualDefinition, NativeVisualRole } from './native-work.js';
import { STORY_READ_TOOLS } from './story-read-tools.js';
import type { ProviderTool } from './transport.js';
import type { RunSnapshot } from './types.js';

export const KNOWLEDGE_ITEM_TOKENS = 6_000;
export const KNOWLEDGE_ITEM_MAX_TOKENS = 16_000;
export const KNOWLEDGE_READ_MAX_CHARS = 32_768;

const resultPage = (maximum: number) => ({
  offset: {
    type: 'integer',
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    description: 'Result offset (pass nextOffset for next page).',
  },
  limit: { type: 'integer', minimum: 1, maximum, description: 'Max results per page.' },
});
const textPage = (maximum: number) => ({
  offset: {
    type: 'integer',
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    description: 'UTF-16 start offset (pass nextOffset to continue).',
  },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum,
    description: 'Optional UTF-16 char cap (normally use tokenLimit).',
  },
  tokenLimit: {
    type: 'integer',
    minimum: 1,
    maximum: KNOWLEDGE_ITEM_MAX_TOKENS,
    description: `Token budget per entry (default ${KNOWLEDGE_ITEM_TOKENS}).`,
  },
});

export const KNOWLEDGE_SKILL_TOOLS: ProviderTool[] = [
  {
    name: 'knowledge.search',
    description:
      'Search or browse unread lore and references for this run. Modes: search (all terms, or empty to list), relevant (ranked partial matches), browse (packages/folders via nodeRef). Read full text with knowledge.read.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: 512,
          description:
            'Search terms (empty lists all in search; required for relevant; omit for browse).',
        },
        mode: {
          type: 'string',
          enum: ['search', 'relevant', 'browse'],
          description: 'Search mode (default: search).',
        },
        nodeRef: {
          type: 'string',
          maxLength: 100,
          description: 'browse only: package or folder ref (omit for root).',
        },
        expectedVersion: {
          type: 'string',
          maxLength: 64,
          description: 'browse only: version token from the previous page.',
        },
        ...resultPage(100),
      },
      additionalProperties: false,
    },
  },
  {
    name: 'knowledge.read',
    description:
      'Read full text for 1–16 reference ids from catalog, <entity_index>, or knowledge.search. Follow nextIndex or nextOffset if truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 200 },
          description: 'Reference ids to read.',
        },
        ...textPage(KNOWLEDGE_READ_MAX_CHARS),
      },
      required: ['ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'skills.list',
    description:
      'List or search available writing guides not already shown in catalog. Load full text with skills.load.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: 512,
          description: 'Search terms (omit to list all).',
        },
        ...resultPage(100),
      },
      additionalProperties: false,
    },
  },
  {
    name: 'skills.load',
    description:
      'Read one writing guide by id from skills.list or catalog. Follow nextOffset if truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', maxLength: 200, description: 'Guide id.' },
        ...textPage(KNOWLEDGE_READ_MAX_CHARS),
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

export const ASSET_SEARCH_TOOL_NAME = 'assets.search';
export { WEB_SEARCH_TOOL_NAME };
export const WEB_SEARCH_QUERY_MAX_CHARS = 400;
export const WEB_SEARCH_CONTEXT_MAX_CHARS = 400;

export const WEB_SEARCH_TOOL: ProviderTool = {
  name: WEB_SEARCH_TOOL_NAME,
  description:
    'Search the live web for factual details, real-world background, canon/reference specifics, or current information when helpful for the scene. Query in whichever language yields the best sources.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        minLength: 1,
        maxLength: WEB_SEARCH_QUERY_MAX_CHARS,
        description: 'Search query in the most effective language for finding reliable sources.',
      },
      context: {
        type: 'string',
        maxLength: WEB_SEARCH_CONTEXT_MAX_CHARS,
        description:
          'Optional brief disambiguation or focus (e.g. work title, era, or exact detail needed).',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

export const ASSET_SEARCH_TOOL: ProviderTool = {
  name: ASSET_SEARCH_TOOL_NAME,
  description:
    'Search available image assets (off-stage characters, locations, CGs, outfits, expressions, or omitted catalogs). Filter by keywords and paginate with offset/limit to get exact asset names or {{img::...}} tags.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        maxLength: 200,
        description:
          'Optional search terms matching asset name, role, character name/slug, outfit, expression, tags, aliases, title, or description (omit to browse).',
      },
      ...resultPage(50),
    },
    additionalProperties: false,
  },
};

export type NativeVisualSearchResultItem = {
  name: string;
  tag: string;
  role: NativeVisualRole;
  character?: string;
  location?: string;
  outfit?: string;
  expression?: string;
  tags?: string[];
  title?: string;
  description?: string;
};

export type NativeVisualSearchPage = {
  total: number;
  matched: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  items: NativeVisualSearchResultItem[];
};

const ROLE_SEARCH_KEYWORDS: Readonly<Record<NativeVisualRole, string>> = {
  background: 'background bg backdrop location scene 배경 장소 풍경',
  cutout: 'cutout sprite standing character 스탠딩 캐릭터 인물',
  portrait: 'portrait face character 초상화 얼굴 인물',
  cg: 'cg event illustration cutscene 이벤트 일러스트 컷신',
  prop: 'prop item object 소품 물건',
  icon: 'icon sd chibi avatar 아이콘 아바타',
  illustration: 'illustration art 삽화 일러스트',
};

export function searchNativeVisualAssets(
  snapshot: RunSnapshot,
  params: { query: string; offset: number; limit: number }
): NativeVisualSearchPage {
  const { query, offset, limit } = params;
  const empty: NativeVisualSearchPage = {
    total: 0,
    matched: 0,
    offset,
    limit,
    nextOffset: null,
    items: [],
  };
  if (!botAssetsEnabled(snapshot.settings)) return empty;
  const nativeWork = snapshot.profile?.nativeWork;
  if (!nativeWork) return empty;

  const rawVisuals = nativeWork.work.visuals;
  let images = nativeWork.work.images;
  let visuals: NativeVisualDefinition | undefined = rawVisuals;

  // Enforce Visibility Gate FIRST: restrict strictly to pre-verified visible IDs/URLs when present,
  // or fall back to fail-closed buildNativeVisualCatalog() (blocking all non-public/hidden/profile assets).
  const prefilteredIds = snapshot.narrative?.allowedVisualImageIds;
  const prefilteredUrls = snapshot.narrative?.allowedVisualImageUrls;
  if (prefilteredIds !== undefined) {
    const allowedIdSet = new Set(prefilteredIds);
    images = images.filter(
      (img) =>
        img.allowedUse !== 'profile' &&
        allowedIdSet.has(img.id) &&
        rawVisuals?.assets?.[img.id]?.use !== 'hidden'
    );
    if (rawVisuals?.assets) {
      const strippedAssets: NonNullable<NativeVisualDefinition['assets']> = {};
      for (const img of images) {
        const meta = rawVisuals.assets[img.id];
        if (!meta) continue;
        const { visibility: _verified, ...rest } = meta;
        strippedAssets[img.id] = rest;
      }
      visuals = { ...rawVisuals, assets: strippedAssets };
    }
  } else if (prefilteredUrls !== undefined) {
    const allowedUrlSet = new Set(prefilteredUrls);
    images = images.filter(
      (img) =>
        img.allowedUse !== 'profile' &&
        allowedUrlSet.has(`/api/package-image-blobs/${img.blobHash}`) &&
        rawVisuals?.assets?.[img.id]?.use !== 'hidden'
    );
    if (rawVisuals?.assets) {
      const strippedAssets: NonNullable<NativeVisualDefinition['assets']> = {};
      for (const img of images) {
        const meta = rawVisuals.assets[img.id];
        if (!meta) continue;
        const { visibility: _verified, ...rest } = meta;
        strippedAssets[img.id] = rest;
      }
      visuals = { ...rawVisuals, assets: strippedAssets };
    }
  }

  const catalog = buildNativeVisualCatalog({
    images,
    visuals,
    entities: snapshot.narrative?.visualEntities,
    audience: 'writer',
    portraitImageId: nativeWork.work.portraitImageId,
    botAssetsEnabled: true,
  });

  const entitiesById = new Map(
    (snapshot.narrative?.visualEntities ?? []).map((entity) => [entity.id, entity])
  );

  type IndexedEntry = {
    result: NativeVisualSearchResultItem;
    searchable: string;
    primary: string;
  };
  const entries: IndexedEntry[] = [];
  const seenAliases = new Set<string>();

  for (const item of catalog.items) {
    const hasExplicitAssetMeta = Boolean(
      rawVisuals?.assets && Object.hasOwn(rawVisuals.assets, item.imageId)
    );
    if (
      !item.explicitlyAliased &&
      !hasExplicitAssetMeta &&
      (item.role === 'icon' || item.imageId === nativeWork.work.portraitImageId)
    ) {
      continue;
    }
    const aliasKey = item.canonicalAlias.toLowerCase();
    if (!aliasKey || seenAliases.has(aliasKey)) continue;
    seenAliases.add(aliasKey);

    const ownerEntity = item.entityId ? entitiesById.get(item.entityId) : undefined;
    const locationEntity = item.locationId
      ? entitiesById.get(item.locationId)
      : ownerEntity?.kind === 'location'
        ? ownerEntity
        : undefined;
    const characterEntity = ownerEntity?.kind === 'character' ? ownerEntity : undefined;

    const outfitLabel =
      item.outfitId && characterEntity
        ? characterEntity.projection.illustration?.outfits?.find(
            (outfit) => normalizeVisualToken(outfit.id) === normalizeVisualToken(item.outfitId!)
          )?.name
        : undefined;

    const exprTerms = item.expression
      ? expressionSearchTermsForCatalog(catalog, item.expression)
      : [];
    const outfitTerms = item.outfitId ? outfitSearchTerms(item.outfitId) : [];

    const primaryParts = [
      item.canonicalAlias,
      item.imageId,
      item.role,
      characterEntity?.name ?? '',
      characterEntity?.slug ?? item.entitySlug ?? '',
      ...(characterEntity?.aliases ?? []),
      locationEntity?.name ?? '',
      locationEntity?.slug ?? '',
      ...(locationEntity?.aliases ?? []),
      item.outfitId ?? '',
      outfitLabel ?? '',
      ...outfitTerms,
      item.expression ?? '',
      ...exprTerms,
      item.event ?? '',
      ...item.aliases,
      ...item.tags,
    ];
    const primary = primaryParts.join(' ').normalize('NFKC').toLocaleLowerCase('en');
    const searchable = [
      primary,
      ROLE_SEARCH_KEYWORDS[item.role],
      item.title,
      item.description,
      item.alt,
    ]
      .join(' ')
      .normalize('NFKC')
      .toLocaleLowerCase('en');

    const trimmedTitle = item.title.trim();
    const trimmedDesc = item.description.trim();
    entries.push({
      primary,
      searchable,
      result: {
        name: item.canonicalAlias,
        tag: `{{img::${item.canonicalAlias}}}`,
        role: item.role,
        ...(characterEntity ? { character: characterEntity.name } : {}),
        ...(locationEntity ? { location: locationEntity.name } : {}),
        ...(item.outfitId ? { outfit: item.outfitId } : {}),
        ...(item.expression ? { expression: item.expression } : {}),
        ...(item.tags.length > 0 ? { tags: [...item.tags] } : {}),
        ...(trimmedTitle && trimmedTitle.toLowerCase() !== aliasKey ? { title: trimmedTitle } : {}),
        ...(trimmedDesc ? { description: trimmedDesc } : {}),
      },
    });
  }

  const terms = query
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase('en')
    .split(/\s+/u)
    .filter(Boolean);

  let matchedEntries: IndexedEntry[];
  if (!terms.length) {
    matchedEntries = entries;
  } else {
    const exact = entries
      .map((entry, index) => {
        if (!terms.every((term) => entry.searchable.includes(term))) return null;
        let primaryHits = 0;
        for (const term of terms) {
          if (entry.primary.includes(term)) primaryHits++;
        }
        return { entry, primaryHits, index };
      })
      .filter((item): item is { entry: IndexedEntry; primaryHits: number; index: number } =>
        Boolean(item)
      )
      .sort((a, b) => b.primaryHits - a.primaryHits || a.index - b.index)
      .map((item) => item.entry);

    if (exact.length > 0 || terms.length === 1) {
      matchedEntries = exact;
    } else {
      matchedEntries = entries
        .map((entry, index) => {
          let score = 0;
          for (const term of terms) {
            if (entry.primary.includes(term)) score += 2;
            else if (entry.searchable.includes(term)) score += 1;
          }
          return { entry, score, index };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .map((item) => item.entry);
    }
  }

  const pageItems = matchedEntries.slice(offset, offset + limit).map((entry) => entry.result);
  return {
    total: entries.length,
    matched: matchedEntries.length,
    offset,
    limit,
    nextOffset:
      offset + pageItems.length < matchedEntries.length ? offset + pageItems.length : null,
    items: pageItems,
  };
}

export const SKILL_TOOL_NAMES: readonly string[] = ['skills.list', 'skills.load'];
export const KNOWLEDGE_TOOL_NAMES: readonly string[] = ['knowledge.search', 'knowledge.read'];

export const MAIN_READ_TOOLS: ProviderTool[] = [
  ...KNOWLEDGE_SKILL_TOOLS,
  ...STORY_READ_TOOLS,
  ASSET_SEARCH_TOOL,
  WEB_SEARCH_TOOL,
];
