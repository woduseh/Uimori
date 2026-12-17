import { promptCacheIsolateDynamicLoreEnabled } from './chat-settings.js';
import { dynamicPinnedLoreIds } from './dynamic-cbs.js';
import {
  CARD_NAMED_IMAGES_GUIDANCE,
  FACTORED_IMAGE_NAMES_GUIDANCE,
  IMAGE_NAME_TREE_GUIDANCE,
  IMAGE_PLACEMENT_INLINE_MAX_CHARS,
  ON_DEMAND_ASSETS_GUIDANCE,
  cardDefinesImageNames,
  compressImageNames,
  type FactoredImageNameCatalog,
  type ImageNameTree,
} from './image-names.js';
import { packageImages } from './package-images.js';
import { NATIVE_HOST_CONTEXT_ID, NATIVE_STATIC_HOST_CONTEXT_ID } from './provider-messages.js';
import {
  SEMANTIC_DYNAMIC_HOST_CONTEXT_ID,
  SEMANTIC_STATIC_HOST_CONTEXT_ID,
} from './semantic-prompt-ir.js';
import { ASSET_SEARCH_TOOL_NAME } from './read-tools.js';
import {
  nativeIconImageIds,
  nativePackageUsesCardImageSyntax,
  nativeRisuLore,
  type RisuContentSource,
} from './risu-native.js';
import type { LogicalMessage } from './risu-prompt.js';
import type { RunSnapshot } from './types.js';

export type InlineBotAssetEntry = {
  title?: string;
  description?: string;
  name?: string;
  tag?: string;
};

export type WriterImagePlacement = {
  owner: 'writer';
  catalog?: InlineBotAssetEntry[];
  cardNamedImages?: { count: number; guidance: string };
  factoredNames?: {
    guidance: string;
    cardSyntax?: FactoredImageNameCatalog;
    tag?: string;
    appSyntax?: FactoredImageNameCatalog;
  };
  nameTrees?: {
    guidance: string;
    cardSyntax?: ImageNameTree;
    tag?: string;
    appSyntax?: ImageNameTree;
  };
  onDemand?: {
    total: number;
    tool: typeof ASSET_SEARCH_TOOL_NAME;
    cardSyntaxCount?: number;
    appSyntaxCount?: number;
    customCount?: number;
    tag?: string;
    guidance: string;
  };
};

export function collectInlineBotAssets(
  profile?: RunSnapshot['profile'],
  narrative?: Pick<
    NonNullable<RunSnapshot['narrative']>,
    'inlineBotAssets' | 'storyUiAssetUrls' | 'isNativeWork' | 'workId' | 'allowedVisualImageUrls'
  >,
  options?: { excludeNativeWork?: boolean }
): InlineBotAssetEntry[] {
  const extraAssets = options?.excludeNativeWork ? [] : (narrative?.inlineBotAssets ?? []);
  const aliasedUrls = new Set(
    Object.values(narrative?.storyUiAssetUrls ?? {}).filter(
      (url): url is string => typeof url === 'string' && url.length > 0
    )
  );
  const nativeWorkOwnerId = narrative?.isNativeWork
    ? (narrative.workId ?? profile?.nativeWork?.id)
    : profile?.nativeWork?.id;
  if (!profile) return [...extraAssets];
  const iconIdsByPackage = new Map<string, Set<string>>();
  const cardSyntaxPackages = new Set<string>();
  const nativeAssets = new Map<string, Map<string, RisuContentSource['assets'][number]>>();
  for (const pkg of profile.packages ?? []) {
    if (!nativeAssets.has(pkg.id)) {
      const byImage = new Map<string, RisuContentSource['assets'][number]>();
      for (const entry of pkg.nativeRisu?.assets ?? [])
        if (!byImage.has(entry.imageId)) byImage.set(entry.imageId, entry);
      nativeAssets.set(pkg.id, byImage);
    }
    if (pkg.nativeRisu && !iconIdsByPackage.has(pkg.id)) {
      iconIdsByPackage.set(pkg.id, nativeIconImageIds(pkg.nativeRisu));
      if (nativePackageUsesCardImageSyntax(pkg.nativeRisu)) cardSyntaxPackages.add(pkg.id);
    }
  }
  const assets = packageImages(profile)
    .filter((asset) => {
      if (asset.allowedUse === 'profile') return false;
      const ownerId = asset.packageOwner?.id;
      const imageId = asset.packageOwner?.imageId;
      if (
        ownerId &&
        imageId &&
        (profile.packages?.find((pkg) => pkg.id === ownerId)?.portraitImageId === imageId ||
          iconIdsByPackage.get(ownerId)?.has(imageId))
      )
        return false;
      return true;
    })
    .map((asset) => ({
      ref: asset.id,
      alt: asset.title,
      caption: asset.description,
      url: asset.url,
    }));
  if (!assets.length) return [...extraAssets];
  const seenNativeNames = new Set<string>();
  const catalog: InlineBotAssetEntry[] = [];
  for (const asset of assets) {
    const owner = /^package:([^:]+):(bot|persona|module):([^:]+)$/u.exec(asset.ref);
    const pkgId = owner?.[1];
    const native = pkgId ? nativeAssets.get(pkgId)?.get(owner[3]) : undefined;
    if (native) {
      const usesCardSyntax = cardSyntaxPackages.has(pkgId!);
      const dedupeKey = `${usesCardSyntax ? 'card' : 'app'}\0${native.name}`;
      if (seenNativeNames.has(dedupeKey)) continue;
      seenNativeNames.add(dedupeKey);
      catalog.push({
        ...(asset.alt && asset.alt.trim().toLowerCase() !== native.name.trim().toLowerCase()
          ? { title: asset.alt }
          : {}),
        ...(asset.caption.trim() ? { description: asset.caption } : {}),
        name: native.name,
        ...(!usesCardSyntax ? { tag: `{{img::${native.name}}}` } : {}),
      });
    } else if (nativeWorkOwnerId && pkgId === nativeWorkOwnerId) {
      // Native Work images are projected exclusively through buildNativeVisualCatalog() with
      // visibility gates and work default {{img::...}} aliases — never leak raw blob URLs!
      continue;
    } else if (!aliasedUrls.has(asset.url)) {
      catalog.push({
        ...(asset.alt ? { title: asset.alt } : {}),
        ...(asset.caption ? { description: asset.caption } : {}),
        tag: `![](${asset.url})`,
      });
    }
  }
  if (extraAssets.length) {
    const seenTags = new Set(
      catalog.flatMap((entry) => [
        ...(entry.name ? [`name:${entry.name.toLowerCase()}`] : []),
        ...(entry.tag ? [`tag:${entry.tag.toLowerCase()}`] : []),
      ])
    );
    for (const entry of extraAssets) {
      const nameKey = entry.name ? `name:${entry.name.toLowerCase()}` : null;
      const tagKey = entry.tag ? `tag:${entry.tag.toLowerCase()}` : null;
      if ((nameKey && seenTags.has(nameKey)) || (tagKey && seenTags.has(tagKey))) continue;
      if (nameKey) seenTags.add(nameKey);
      if (tagKey) seenTags.add(tagKey);
      catalog.push(entry);
    }
  }
  return catalog;
}

const CARD_IMAGE_GUIDANCE_RE =
  /(?:<img\b|\{\{\s*(?:img|image|asset|emotion|raw|path)::|\b(?:image|sprite|portrait|illustration|standing|expression|cg|scene|vn)\b|이미지|에셋|표정|스탠딩|일러스트|삽화)/iu;

function staticPackageLoreTexts(
  pkg: NonNullable<NonNullable<RunSnapshot['profile']>['packages']>[number]
): string[] {
  const texts: string[] = [];
  if (pkg.body) texts.push(pkg.body);
  for (const entry of pkg.lore) if (entry.text) texts.push(entry.text);
  const native = pkg.nativeRisu;
  if (native) {
    if (
      typeof native.card.post_history_instructions === 'string' &&
      native.card.post_history_instructions
    )
      texts.push(native.card.post_history_instructions);
    for (const entry of nativeRisuLore(native)) {
      if (typeof entry.content === 'string' && entry.content) texts.push(entry.content);
    }
  }
  return texts;
}

function hasAuthoredCardImageGuidance(snapshot: RunSnapshot, leadingText: string): boolean {
  const cardSyntaxPackages = (snapshot.profile?.packages ?? []).filter(
    (pkg) => pkg.nativeRisu && nativePackageUsesCardImageSyntax(pkg.nativeRisu)
  );
  if (!cardSyntaxPackages.length) return CARD_IMAGE_GUIDANCE_RE.test(leadingText);
  return cardSyntaxPackages.some((pkg) =>
    staticPackageLoreTexts(pkg).some((text) => CARD_IMAGE_GUIDANCE_RE.test(text))
  );
}

function staticCardImageText(
  snapshot: RunSnapshot,
  pinnedSources?: readonly { id: string; text: string }[],
  leadingSystemMessages?: readonly LogicalMessage[]
): string {
  const messages = leadingSystemMessages ?? snapshot.promptCompilation?.messages ?? [];
  const leadingEnd = messages.findIndex((message) => message.role !== 'system');
  const leadingMessages = leadingEnd < 0 ? messages : messages.slice(0, leadingEnd);
  const dynamicIds = promptCacheIsolateDynamicLoreEnabled(snapshot.settings)
    ? dynamicPinnedLoreIds(snapshot)
    : undefined;
  return [
    ...leadingMessages
      .filter(
        (message) =>
          message.provenance.origin === 'prompt' &&
          message.provenance.blockId !== NATIVE_HOST_CONTEXT_ID &&
          message.provenance.blockId !== NATIVE_STATIC_HOST_CONTEXT_ID &&
          message.provenance.blockId !== SEMANTIC_STATIC_HOST_CONTEXT_ID &&
          message.provenance.blockId !== SEMANTIC_DYNAMIC_HOST_CONTEXT_ID
      )
      .flatMap((message) => message.content.map((part) => (part.type === 'text' ? part.text : ''))),
    ...(pinnedSources ?? []).filter((item) => !dynamicIds?.has(item.id)).map((item) => item.text),
    ...(snapshot.profile?.packages ?? []).flatMap((pkg) => staticPackageLoreTexts(pkg)),
  ].join('\n');
}

export function resolveWriterImagePlacement(
  snapshot: RunSnapshot,
  input: {
    imagePlacement?: { owner: 'writer'; catalog?: InlineBotAssetEntry[] };
    pinnedSources?: readonly { id: string; text: string }[];
  },
  options: { leadingMessages?: readonly LogicalMessage[] } = {}
): WriterImagePlacement | undefined {
  const placement = input.imagePlacement;
  if (!placement?.catalog) return placement;
  const bare = (entry: InlineBotAssetEntry) =>
    entry.name !== undefined && entry.title === undefined && entry.description === undefined;
  const cardSyntax = placement.catalog.filter((entry) => bare(entry) && entry.tag === undefined);
  const appSyntax = placement.catalog.filter(
    (entry) => bare(entry) && entry.tag === `{{img::${entry.name}}}`
  );
  const names = (entries: InlineBotAssetEntry[]) => entries.map((entry) => entry.name!);
  const authoredText =
    cardSyntax.length > 0
      ? staticCardImageText(snapshot, input.pinnedSources, options.leadingMessages)
      : '';
  const cardNamed =
    cardSyntax.length > 0 &&
    hasAuthoredCardImageGuidance(snapshot, authoredText) &&
    cardDefinesImageNames(names(cardSyntax), authoredText);
  const cardCompressed =
    !cardNamed && cardSyntax.length > 0 ? compressImageNames(names(cardSyntax)) : undefined;
  const appCompressed = appSyntax.length > 0 ? compressImageNames(names(appSyntax)) : undefined;
  const cardFolded = cardNamed || (cardCompressed !== undefined && cardCompressed.kind !== 'flat');
  const appFolded = appCompressed !== undefined && appCompressed.kind !== 'flat';
  let resolved: WriterImagePlacement = placement;
  if (cardFolded || appFolded) {
    const folded = new Set([...(cardFolded ? cardSyntax : []), ...(appFolded ? appSyntax : [])]);
    const catalog = placement.catalog.filter((entry) => !folded.has(entry));
    const cardFactored = cardCompressed?.kind === 'factored' ? cardCompressed.catalog : undefined;
    const appFactored = appCompressed?.kind === 'factored' ? appCompressed.catalog : undefined;
    const cardTree = cardCompressed?.kind === 'tree' ? cardCompressed.tree : undefined;
    const appTree = appCompressed?.kind === 'tree' ? appCompressed.tree : undefined;
    resolved = {
      owner: placement.owner,
      ...(catalog.length ? { catalog } : {}),
      ...(cardNamed
        ? { cardNamedImages: { count: cardSyntax.length, guidance: CARD_NAMED_IMAGES_GUIDANCE } }
        : {}),
      ...(cardFactored || appFactored
        ? {
            factoredNames: {
              guidance: FACTORED_IMAGE_NAMES_GUIDANCE,
              ...(cardFactored ? { cardSyntax: cardFactored } : {}),
              ...(appFactored ? { tag: '{{img::NAME}}', appSyntax: appFactored } : {}),
            },
          }
        : {}),
      ...(cardTree || appTree
        ? {
            nameTrees: {
              guidance: IMAGE_NAME_TREE_GUIDANCE,
              ...(cardTree ? { cardSyntax: cardTree } : {}),
              ...(appTree ? { tag: '{{img::NAME}}', appSyntax: appTree } : {}),
            },
          }
        : {}),
    };
  }
  if (JSON.stringify(resolved).length > IMAGE_PLACEMENT_INLINE_MAX_CHARS) {
    const cardSyntaxCount = placement.catalog.filter(
      (entry) => entry.name !== undefined && entry.tag === undefined
    ).length;
    const appSyntaxCount = placement.catalog.filter(
      (entry) => entry.name !== undefined && entry.tag === `{{img::${entry.name}}}`
    ).length;
    const customCount = placement.catalog.length - cardSyntaxCount - appSyntaxCount;
    return {
      owner: placement.owner,
      onDemand: {
        total: placement.catalog.length,
        tool: ASSET_SEARCH_TOOL_NAME,
        ...(cardSyntaxCount ? { cardSyntaxCount } : {}),
        ...(appSyntaxCount ? { appSyntaxCount, tag: '{{img::NAME}}' } : {}),
        ...(customCount ? { customCount } : {}),
        guidance: ON_DEMAND_ASSETS_GUIDANCE,
      },
    };
  }
  return resolved;
}
