import { resolveCreativePolicy } from '../../core/creative-policy.js';
import { selectActiveCast } from '../../core/cast-selection.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import {
  isLegacyRisuContent,
  isNativeWorkContent,
  type NativeWorkContent,
} from '../../core/content-model.js';
import { projectVisibleStoryUiAssets } from '../../core/entity-projection.js';
import { replayNarrativeLedger } from '../../core/narrative-ledger.js';
import {
  evaluateNarrativeVisibility,
  type VisibilityAudience,
} from '../../core/narrative-visibility.js';
import { extractNativeMediaTokens } from '../../core/native-media.js';
import {
  compileSceneVisualState,
  selectVisualScene,
  type SceneVisualReceipt,
} from '../../core/native-visual-scene.js';
import {
  buildNativeVisualCatalog,
  collectArchivedOnlyImageIds,
  resolveNativeVisualCue,
  type NativeVisualCatalog,
} from '../../core/native-visuals.js';
import type { NativeVisualDefinition } from '../../core/native-work.js';
import { packageIdentityFromProfile } from '../../core/package-identity.js';
import { packageImages } from '../../core/package-images.js';
import { sha256Hex } from '../../core/sha256.js';
import type { ChatProfile } from '../../core/product.js';
import { filterReadingImageAliases, isSafeReadingImageUrl } from '../../core/reading-markdown.js';
import type { Chat, RunSnapshot } from '../../core/types.js';
import { resolvePackageModules } from '../library/package-features.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import { AppError } from '../app-errors.js';
import { openingCbsBlocks, resolveOpeningCbs } from '../risu/risu-opening-cbs.js';
import { withRisuFailureCode } from '../risu/risu-failure-code.js';
import {
  indexRisuAssetUrls,
  nativeRisuContext,
  nativeRisuPackages,
} from '../risu/risu-native-context.js';
import { readSourceRunSnapshot } from '../execution/run-projections.js';
import { scanStoryUi } from '#story-ui/scan';
import type { Store } from '../store.js';
import { compileStoryUiBlocks } from './story-ui.js';

export { indexRisuAssetUrls };

export function isNativeWorkOnlySnapshot(snapshot: RunSnapshot): boolean {
  return (
    Boolean(snapshot.profile?.nativeWork || snapshot.narrative?.isNativeWork) &&
    nativeRisuPackages(snapshot).length === 0
  );
}

export function resolveChatNativeWorkState(
  store: Store,
  chatId: string,
  chat?: Pick<Chat, 'id' | 'botId'>,
  profile?: ChatProfile
): {
  nativeWork: NativeWorkContent | null;
  hasLegacyRisuAttachment: boolean;
  isNativeWorkOnly: boolean;
} {
  const resolvedChat = chat ?? store.chat(chatId);
  const resolvedProfile = profile ?? store.profiles.get(chatId);
  let nativeWork: NativeWorkContent | null = null;
  const tryLoadNativeWork = (id: string | undefined): NativeWorkContent | null => {
    if (!id) return null;
    try {
      const content = store.product.stored('content', id);
      return isNativeWorkContent(content) ? content : null;
    } catch {
      return null;
    }
  };
  nativeWork = tryLoadNativeWork(resolvedChat.botId);
  if (!nativeWork) {
    const botAttachment = resolvedProfile.packageAttachments?.find((item) => item.role === 'bot');
    nativeWork = tryLoadNativeWork(botAttachment?.id);
  }
  let hasLegacyRisuAttachment = false;
  if (nativeWork && resolvedProfile.packageAttachments?.length) {
    const extraRoots = [
      ...(nativeWork.work.modules ?? []).map((mod) => ({ ...mod, role: 'module' as const })),
      ...resolvedProfile.packageAttachments.filter(
        (attachment) => !(attachment.role === 'bot' && attachment.id === nativeWork.id)
      ),
    ];
    if (extraRoots.length > 0) {
      try {
        const resolved = resolvePackageModules(store.product, extraRoots, { latest: true });
        hasLegacyRisuAttachment = resolved.packages.some((pkg) => Boolean(pkg.nativeRisu));
      } catch {
        for (const attachment of extraRoots) {
          try {
            const content = store.product.stored('content', attachment.id);
            if (isLegacyRisuContent(content)) {
              hasLegacyRisuAttachment = true;
              break;
            }
          } catch {}
        }
      }
    }
  }
  return {
    nativeWork,
    hasLegacyRisuAttachment,
    isNativeWorkOnly: Boolean(nativeWork) && !hasLegacyRisuAttachment,
  };
}

export function projectNativeWorkVisualCatalog(
  store: Pick<Store, 'db'> & Partial<Pick<Store, 'narrativeLedger' | 'history' | 'historyMeta'>>,
  work: NativeWorkContent,
  allowBotAssets: boolean,
  options: {
    existingRisuUrls?: ReadonlyMap<string, string | null>;
    chatId?: string;
    throughSourceId?: string | null;
    audience?: VisibilityAudience;
  } = {}
): {
  catalog: NativeVisualCatalog;
  urlMap: Map<string, string | null>;
  allowedImageUrls: string[];
} {
  const existingRisuUrls = options.existingRisuUrls ?? new Map<string, string | null>();
  const graph = readNarrativeGraph(store.db, work.id);
  const ancestry =
    options.chatId && options.throughSourceId
      ? store.historyMeta
        ? store.historyMeta(options.throughSourceId).map((entry) => ({
            revision: entry.revision,
            contentHash: entry.contentHash,
          }))
        : store.history
          ? store.history(options.throughSourceId).map((entry) => ({
              revision: entry.revision,
              contentHash: entry.contentHash ?? sha256Hex(entry.text),
            }))
          : []
      : [];
  const events =
    options.chatId && store.narrativeLedger
      ? store.narrativeLedger.listAncestryEvents(
          options.chatId,
          options.throughSourceId ?? null,
          ancestry.map((entry) => entry.revision)
        )
      : [];
  const replayed = replayNarrativeLedger(
    {
      epistemics: graph.epistemics,
      ...(work.work.defaultLocationId !== undefined
        ? { defaultLocationId: work.work.defaultLocationId }
        : {}),
    },
    ancestry,
    events
  );
  const audience = options.audience ?? (options.chatId ? 'reader' : 'translator');
  const policy = resolveCreativePolicy(undefined, work.work.policy);
  const focalEntityId = policy.perspective.focalEntityId;
  const narration =
    policy.perspective.distance === 'omniscient'
      ? 'omniscient'
      : policy.perspective.distance === 'objective'
        ? 'objective'
        : 'limited';
  const visible = evaluateNarrativeVisibility(
    graph,
    replayed,
    {
      ...(focalEntityId ? { focalEntityId } : {}),
      audience,
      narration,
      epistemicMode: policy.context.epistemicMode,
      authorizedSecretIds: [],
      branchHead: options.throughSourceId ?? null,
    },
    [],
    undefined,
    work.work.defaultLocationId
  );
  const { archivedEntityIds, archivedOnlyImageIds } = collectArchivedOnlyImageIds(graph.entities);
  const projected = projectVisibleStoryUiAssets(
    visible,
    work.id,
    work.work.images,
    existingRisuUrls,
    allowBotAssets,
    {
      visuals: work.work.visuals,
      portraitImageId: work.work.portraitImageId,
      archivedEntityIds,
      archivedOnlyImageIds,
      audience: 'reader',
    }
  );
  return {
    catalog: projected.catalog,
    urlMap: projected.urlMap,
    allowedImageUrls: projected.allowedImageUrls,
  };
}

export function buildVisualCatalogFromSnapshot(snapshot: RunSnapshot): NativeVisualCatalog | null {
  if (!botAssetsEnabled(snapshot.settings)) return null;
  const nativeWork = snapshot.profile?.nativeWork;
  if (!nativeWork) return null;

  const existingRisuUrls = indexRisuAssetUrls(nativeRisuPackages(snapshot));
  const prefilteredIds = snapshot.narrative?.allowedVisualImageIds;
  const prefilteredUrls = snapshot.narrative?.allowedVisualImageUrls;
  let images = nativeWork.work.images;
  let visuals: NativeVisualDefinition | undefined = nativeWork.work.visuals;

  if (prefilteredIds !== undefined) {
    // Visibility gate already ran in resolveNarrativeContext; restrict strictly to exact allowed image IDs.
    const allowedIdSet = new Set(prefilteredIds);
    images = images.filter(
      (img) =>
        img.allowedUse !== 'profile' &&
        allowedIdSet.has(img.id) &&
        visuals?.assets?.[img.id]?.use !== 'hidden'
    );
    if (visuals?.assets) {
      const strippedAssets: NonNullable<NativeVisualDefinition['assets']> = {};
      for (const img of images) {
        const meta = visuals.assets[img.id];
        if (!meta) continue;
        const { visibility: _alreadyVerified, ...rest } = meta;
        strippedAssets[img.id] = rest;
      }
      visuals = { ...visuals, assets: strippedAssets };
    }
  } else if (prefilteredUrls !== undefined) {
    // Visibility gate already ran in resolveNarrativeContext; restrict strictly to allowed URLs.
    const allowedSet = new Set(prefilteredUrls);
    images = images.filter(
      (img) =>
        img.allowedUse !== 'profile' &&
        allowedSet.has(`/api/package-image-blobs/${img.blobHash}`) &&
        visuals?.assets?.[img.id]?.use !== 'hidden'
    );
    if (visuals?.assets) {
      const strippedAssets: NonNullable<NativeVisualDefinition['assets']> = {};
      for (const img of images) {
        const meta = visuals.assets[img.id];
        if (!meta) continue;
        const { visibility: _alreadyVerified, ...rest } = meta;
        strippedAssets[img.id] = rest;
      }
      visuals = { ...visuals, assets: strippedAssets };
    }
  }

  return buildNativeVisualCatalog({
    images,
    visuals,
    entities: snapshot.narrative?.visualEntities,
    audience: 'reader',
    portraitImageId: nativeWork.work.portraitImageId,
    existingRisuUrls,
    botAssetsEnabled: true,
  });
}

export function captureRunVisualReceipt(
  store: Pick<Store, 'db' | 'narrativeLedger' | 'history'>,
  snapshot: RunSnapshot,
  source: { chatId: string; text: string; hash: string }
): SceneVisualReceipt | undefined {
  if (!botAssetsEnabled(snapshot.settings)) return undefined;
  const nativeWork = snapshot.profile?.nativeWork;
  if (!nativeWork && !snapshot.narrative?.isNativeWork) return undefined;

  if (snapshot.narrative?.visualScene) {
    const catalog = buildVisualCatalogFromSnapshot(snapshot);
    if (!catalog) return undefined;
    return compileSceneVisualState({
      catalog,
      initial: snapshot.narrative.visualScene.initial,
      activeOutfitByEntity: snapshot.narrative.visualScene.activeOutfitByEntity,
      text: source.text,
      sourceHash: source.hash,
    });
  }

  if (snapshot.packageStart?.mode === 'authored' && nativeWork) {
    const existingRisuUrls = indexRisuAssetUrls(nativeRisuPackages(snapshot));
    const graph = readNarrativeGraph(store.db, nativeWork.id);
    const replayed = replayNarrativeLedger(
      {
        epistemics: graph.epistemics,
        ...(nativeWork.work.defaultLocationId !== undefined
          ? { defaultLocationId: nativeWork.work.defaultLocationId }
          : {}),
      },
      [],
      store.narrativeLedger ? store.narrativeLedger.listAncestryEvents(source.chatId, null) : []
    );
    const policy = resolveCreativePolicy(undefined, nativeWork.work.policy);
    const focalEntityId = policy.perspective.focalEntityId;
    const narration =
      policy.perspective.distance === 'omniscient'
        ? 'omniscient'
        : policy.perspective.distance === 'objective'
          ? 'objective'
          : 'limited';
    const visible = evaluateNarrativeVisibility(
      graph,
      replayed,
      {
        ...(focalEntityId ? { focalEntityId } : {}),
        audience: 'reader',
        narration,
        epistemicMode: policy.context.epistemicMode,
        authorizedSecretIds: [],
        branchHead: null,
      },
      [],
      undefined,
      nativeWork.work.defaultLocationId
    );
    const { archivedEntityIds, archivedOnlyImageIds } = collectArchivedOnlyImageIds(graph.entities);
    const projected = projectVisibleStoryUiAssets(
      visible,
      nativeWork.id,
      nativeWork.work.images,
      existingRisuUrls,
      true,
      {
        visuals: nativeWork.work.visuals,
        portraitImageId: nativeWork.work.portraitImageId,
        archivedEntityIds,
        archivedOnlyImageIds,
        audience: 'reader',
      }
    );
    const opening = nativeWork.work.openings.find(
      (item) => item.id === snapshot.packageStart?.startId
    );
    const openingStaging = snapshot.packageStart.staging ?? opening?.staging ?? null;
    const openingPresetId = snapshot.packageStart.visualPresetId ?? opening?.visualPresetId ?? null;
    const castResult = selectActiveCast(visible, {
      openingStaging,
      request: '',
      history: [],
      work: nativeWork.work,
      autoInfer: true,
    });
    const selected = selectVisualScene({
      catalog: projected.catalog,
      visuals: nativeWork.work.visuals,
      entities: visible.entities,
      cast: castResult.cast,
      candidates: castResult.candidates,
      activeLocationId: castResult.activeLocationId,
      openingPresetId,
      openingStaging,
      selfTextOutfitHint: source.text,
      defaultLocationId: nativeWork.work.defaultLocationId,
    });
    return compileSceneVisualState({
      catalog: projected.catalog,
      initial: selected.initial,
      activeOutfitByEntity: selected.activeOutfitByEntity,
      text: source.text,
      sourceHash: source.hash,
    });
  }

  return undefined;
}

export function resolveNativeWorkPresentationImages(
  snapshot: RunSnapshot,
  texts: readonly string[] = [],
  options: {
    activeOutfitByEntity?: Readonly<Record<string, string>>;
    catalog?: NativeVisualCatalog | null;
    resolvedBeats?: readonly Pick<
      import('../../core/native-visual-scene.js').SceneVisualBeat,
      'raw' | 'url'
    >[];
  } = {}
): {
  imageAliases: Record<string, string>;
  allowedImageUrls: string[];
  botAssetsDisabled: boolean;
} {
  if (!botAssetsEnabled(snapshot.settings)) {
    return { imageAliases: {}, allowedImageUrls: [], botAssetsDisabled: true };
  }
  const imageAliases = filterReadingImageAliases(snapshot.narrative?.storyUiAssetUrls);
  const allowedSet = new Set<string>(Object.values(imageAliases));
  const catalog =
    options.catalog !== undefined ? options.catalog : buildVisualCatalogFromSnapshot(snapshot);
  const nativeWorkOwnerId = snapshot.narrative?.isNativeWork
    ? (snapshot.narrative.workId ?? snapshot.profile?.nativeWork?.id)
    : snapshot.profile?.nativeWork?.id;

  if (snapshot.narrative?.allowedVisualImageUrls !== undefined) {
    for (const url of snapshot.narrative.allowedVisualImageUrls) {
      if (isSafeReadingImageUrl(url)) allowedSet.add(url);
    }
  }

  if (options.resolvedBeats?.length) {
    for (const beat of options.resolvedBeats) {
      if (!isSafeReadingImageUrl(beat.url)) continue;
      const tokens = extractNativeMediaTokens(beat.raw, { kinds: ['image'] });
      const key = tokens[0]?.alias.trim().toLowerCase();
      if (
        key &&
        !Object.hasOwn(imageAliases, key) &&
        snapshot.narrative?.storyUiAssetUrls?.[key] !== null
      ) {
        imageAliases[key] = beat.url;
      }
      allowedSet.add(beat.url);
    }
  }

  if (catalog) {
    for (const url of catalog.allowedUrls) {
      if (isSafeReadingImageUrl(url)) allowedSet.add(url);
    }
    for (const [key, url] of catalog.urlMap.entries()) {
      if (url && !Object.hasOwn(imageAliases, key) && isSafeReadingImageUrl(url)) {
        imageAliases[key] = url;
      }
    }
    const baseOutfits: Record<string, string> = {
      ...(snapshot.visualReceipt?.activeOutfitByEntity ??
        snapshot.narrative?.visualScene?.activeOutfitByEntity ??
        {}),
      ...(options.activeOutfitByEntity ?? {}),
    };
    for (const text of texts) {
      const runningOutfits: Record<string, string> = { ...baseOutfits };
      for (const token of extractNativeMediaTokens(text, { kinds: ['image'] })) {
        const key = token.alias.trim().toLowerCase();
        if (!key) continue;
        // Never override explicit ambiguous collision recorded as null
        if (snapshot.narrative?.storyUiAssetUrls?.[key] === null) continue;
        const resolved = resolveNativeVisualCue(catalog, token.alias, {
          activeOutfitByEntityId: runningOutfits,
        });
        if (resolved && isSafeReadingImageUrl(resolved.url)) {
          if (!Object.hasOwn(imageAliases, key)) {
            imageAliases[key] = resolved.url;
          }
          allowedSet.add(resolved.url);
          if (
            (resolved.role === 'cutout' || resolved.role === 'portrait') &&
            resolved.item.entityId &&
            resolved.item.outfitId
          ) {
            runningOutfits[resolved.item.entityId] = resolved.item.outfitId;
          }
        }
      }
    }
  }

  if (snapshot.profile) {
    try {
      for (const asset of packageImages(snapshot.profile)) {
        // NEVER blindly leak hidden/secret/archived Native Work images via packageImages!
        if (nativeWorkOwnerId && asset.packageOwner?.id === nativeWorkOwnerId) continue;
        if (asset.allowedUse !== 'profile' && isSafeReadingImageUrl(asset.url)) {
          allowedSet.add(asset.url);
        }
      }
    } catch {}
  }

  return {
    imageAliases,
    allowedImageUrls: [...allowedSet],
    botAssetsDisabled: false,
  };
}

const STORY_UI_PACKAGE_BLOB_URL_RE = /^\/api\/package-image-blobs\/[a-f0-9]{64}$/u;

export function storyUiImageUrlGuard(getSnapshot: () => RunSnapshot): (url: string) => boolean {
  let initialized = false;
  let disableBotAssets = false;
  let allowedPackageUrls: Set<string> | undefined;
  return (url: string) => {
    if (!initialized) {
      initialized = true;
      const snapshot = getSnapshot();
      disableBotAssets = !botAssetsEnabled(snapshot.settings);
      if (!disableBotAssets && (snapshot.profile?.nativeWork || snapshot.narrative?.isNativeWork)) {
        allowedPackageUrls = new Set(
          resolveNativeWorkPresentationImages(snapshot).allowedImageUrls
        );
      }
    }
    if (!STORY_UI_PACKAGE_BLOB_URL_RE.test(url)) return true;
    if (disableBotAssets) return false;
    if (allowedPackageUrls) return allowedPackageUrls.has(url);
    return true;
  };
}

export function storyUiAssetResolver(getSnapshot: () => RunSnapshot) {
  let urls: Map<string, string | null> | undefined;
  let catalog: NativeVisualCatalog | null | undefined;
  let checkedDisabled: boolean | undefined;
  return (name: string) => {
    if (checkedDisabled === undefined) {
      const snapshot = getSnapshot();
      checkedDisabled = !botAssetsEnabled(snapshot.settings);
      if (!checkedDisabled) {
        urls = indexRisuAssetUrls(nativeRisuPackages(snapshot));
        const narrativeUrls = snapshot.narrative?.storyUiAssetUrls;
        if (narrativeUrls) {
          for (const [key, value] of Object.entries(narrativeUrls)) {
            if (!urls.has(key)) urls.set(key, value);
          }
        }
        catalog = buildVisualCatalogFromSnapshot(snapshot);
      }
    }
    if (checkedDisabled) return undefined;
    const key = name.trim().toLowerCase();
    if (urls?.has(key)) {
      return urls.get(key) ?? undefined;
    }
    if (catalog) {
      return resolveNativeVisualCue(catalog, name)?.url ?? undefined;
    }
    return undefined;
  };
}

export type PreparedOpeningCbs = {
  text: string;
  variableRevision: number;
  optionsRevision: number;
  markup: ReadonlyMap<number, string>;
};

export async function prepareOpeningCbs(
  text: string,
  snapshotForOpening: () => RunSnapshot
): Promise<PreparedOpeningCbs | undefined> {
  const blocks = openingCbsBlocks(text);
  if (!blocks.length) return;
  const snapshot = snapshotForOpening();
  if (isNativeWorkOnlySnapshot(snapshot)) return;
  const context = nativeRisuContext(snapshot);
  if (!context) return;
  const markup = await withRisuFailureCode(() => resolveOpeningCbs(blocks, context), 'action');
  return {
    text,
    variableRevision: snapshot.profile?.variableState?.revision ?? 0,
    optionsRevision: snapshot.profile?.chatOptions?.revision ?? 0,
    markup,
  };
}

function identityResolver(snapshot: RunSnapshot) {
  if (!snapshot.profile) return;
  const identity = packageIdentityFromProfile(snapshot.profile);
  const vars = identity.variables ?? {};
  return (input: string) =>
    input
      .replace(/\{\{\s*user\s*\}\}|<user>/giu, () => identity.user.name)
      .replace(/\{\{\s*(?:char|bot)\s*\}\}|<(?:char|bot)>/giu, () => identity.bot.name)
      .replace(/\{\{\s*getvar::([^{}]+?)\s*\}\}/giu, (raw, key: string) => {
        const trimmed = key.trim();
        return Object.hasOwn(vars, trimmed) ? vars[trimmed]! : raw;
      });
}

export function compileAuthoredOpeningStoryUi(
  text: string,
  snapshot: RunSnapshot,
  prepared?: PreparedOpeningCbs
): string {
  if (!text.includes('<story-ui')) return text;
  let resolveCbs: ((value: string) => string) | undefined;
  if (prepared) {
    // Variables and one-off options are versioned separately from the profile and settings.
    if (
      text !== prepared.text ||
      prepared.variableRevision !== (snapshot.profile?.variableState?.revision ?? 0) ||
      prepared.optionsRevision !== (snapshot.profile?.chatOptions?.revision ?? 0)
    )
      throw new AppError(409, 'REVISION_CONFLICT');
  } else if (!isNativeWorkOnlySnapshot(snapshot) && openingCbsBlocks(text).length) {
    if (nativeRisuContext(snapshot)) throw new AppError(409, 'REVISION_CONFLICT');
    resolveCbs = identityResolver(snapshot);
  }
  return compileStoryUiBlocks(text, {
    resolveImage: storyUiAssetResolver(() => snapshot),
    isImageUrlAllowed: storyUiImageUrlGuard(() => snapshot),
    resolvedMarkup: prepared?.markup,
    resolveCbs,
  }).text;
}

export function compileEditedSourceText(store: Store, sourceId: string, text: string) {
  const source = store.source(sourceId);
  const pinned = new Map<string, string>();
  for (const segment of scanStoryUi(source.text))
    if (segment.kind === 'ui')
      for (const [name, url] of Object.entries(segment.imageUrls ?? {}))
        pinned.set(name.trim().toLowerCase(), url);
  const runSnapshot = readSourceRunSnapshot(store, source);
  const resolve = storyUiAssetResolver(() => runSnapshot);
  const isImageUrlAllowed = storyUiImageUrlGuard(() => runSnapshot);
  return compileStoryUiBlocks(text, {
    previousText: source.text,
    resolveImage: (name) => pinned.get(name.trim().toLowerCase()) ?? resolve(name),
    isImageUrlAllowed,
  });
}
