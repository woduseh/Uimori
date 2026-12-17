import { botAssetsEnabled } from '../../core/chat-settings.js';
import {
  isLegacyRisuContent,
  isNativeWorkContent,
  type NativeWorkContent,
} from '../../core/content-model.js';
import { projectVisibleStoryUiAssets } from '../../core/entity-projection.js';
import { replayNarrativeLedger } from '../../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../../core/narrative-visibility.js';
import { packageIdentityFromProfile } from '../../core/package-identity.js';
import { packageImages } from '../../core/package-images.js';
import type { ChatProfile } from '../../core/product.js';
import { filterReadingImageAliases, isSafeReadingImageUrl } from '../../core/reading-markdown.js';
import {
  nativeRisuBackground,
  nativeRisuModuleBackground,
  nativeRisuRegex,
  nativeRisuSources,
  nativeRisuTriggers,
  type RisuContentSource,
} from '../../core/risu-native.js';
import type { Chat, RunSnapshot } from '../../core/types.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import { createNativeRisuCbs } from '../risu/risu-native-cbs.js';
import {
  indexRisuAssetUrls,
  nativeRisuContext,
  nativeRisuPackages,
} from '../risu/risu-native-context.js';
import { readRunSnapshot } from '../execution/run-projections.js';
import { scanStoryUi, type StoryUiMessage } from '#story-ui/scan';
import type { Store } from '../store.js';
import { compileStoryUiBlocks } from './story-ui.js';

export { indexRisuAssetUrls };

function hasLegacyRisuRuntimeHooks(native: RisuContentSource): boolean {
  if (native.module) return true;
  if (nativeRisuRegex(native).length > 0) return true;
  if (nativeRisuTriggers(native).length > 0) return true;
  if (nativeRisuBackground(native).trim().length > 0) return true;
  if (nativeRisuModuleBackground(native).trim().length > 0) return true;
  const sources = nativeRisuSources(native);
  if (sources.lowLevelAccess) return true;
  if (sources.defaultVariables.text.trim().length > 0) return true;
  if (sources.toggles.text.trim().length > 0) return true;
  return false;
}

function isLegacyRisuRuntimeAttachment(
  role: 'bot' | 'persona' | 'module',
  native: RisuContentSource | undefined
): boolean {
  if (!native) return false;
  if (role === 'persona') return hasLegacyRisuRuntimeHooks(native);
  return true;
}

export function isNativeWorkOnlySnapshot(snapshot: RunSnapshot): boolean {
  return (
    Boolean(snapshot.profile?.nativeWork || snapshot.narrative?.isNativeWork) &&
    !nativeRisuPackages(snapshot).some(({ attachment, native }) =>
      isLegacyRisuRuntimeAttachment(attachment.role, native)
    )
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
  const resolvedProfile = profile ?? store.product.profile(chatId);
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
  for (const attachment of resolvedProfile.packageAttachments ?? []) {
    try {
      const content = store.product.stored('content', attachment.id);
      if (
        isLegacyRisuContent(content) &&
        isLegacyRisuRuntimeAttachment(attachment.role, content.package?.nativeRisu)
      ) {
        hasLegacyRisuAttachment = true;
        break;
      }
    } catch {}
  }
  return {
    nativeWork,
    hasLegacyRisuAttachment,
    isNativeWorkOnly: Boolean(nativeWork) && !hasLegacyRisuAttachment,
  };
}

export function projectNativeWorkStoryUiAssetUrls(
  store: Pick<Store, 'db'>,
  work: NativeWorkContent,
  allowBotAssets: boolean,
  existingRisuUrls: ReadonlyMap<string, string | null> = new Map()
): Map<string, string | null> {
  if (!allowBotAssets) return new Map();
  const graph = readNarrativeGraph(store.db, work.id);
  const replayed = replayNarrativeLedger(
    {
      epistemics: graph.epistemics,
      ...(work.work.defaultLocationId !== undefined
        ? { defaultLocationId: work.work.defaultLocationId }
        : {}),
    },
    [],
    []
  );
  const visible = evaluateNarrativeVisibility(
    graph,
    replayed,
    {
      audience: 'translator',
      narration: 'limited',
      epistemicMode: 'strict',
      authorizedSecretIds: [],
      branchHead: null,
    },
    [],
    undefined,
    work.work.defaultLocationId
  );
  return projectVisibleStoryUiAssets(
    visible,
    work.id,
    work.work.images,
    existingRisuUrls,
    allowBotAssets
  ).urlMap;
}

export function resolveNativeWorkPresentationImages(snapshot: RunSnapshot): {
  imageAliases: Record<string, string>;
  allowedImageUrls: string[];
  botAssetsDisabled: boolean;
} {
  if (!botAssetsEnabled(snapshot.settings)) {
    return { imageAliases: {}, allowedImageUrls: [], botAssetsDisabled: true };
  }
  const imageAliases = filterReadingImageAliases(snapshot.narrative?.storyUiAssetUrls);
  const allowedSet = new Set<string>(Object.values(imageAliases));
  if (snapshot.profile) {
    try {
      for (const asset of packageImages(snapshot.profile)) {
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

export function storyUiAssetResolver(getSnapshot: () => RunSnapshot) {
  let urls: Map<string, string | null> | undefined;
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
      }
    }
    if (checkedDisabled) return undefined;
    return urls?.get(name.trim().toLowerCase()) ?? undefined;
  };
}

function storyUiOpeningCbsResolver(snapshot: RunSnapshot): ((value: string) => string) | undefined {
  if (isNativeWorkOnlySnapshot(snapshot)) return undefined;
  let evaluate: ((value: string) => string) | undefined;
  return (value: string) => {
    if (!evaluate) {
      const native = nativeRisuContext(snapshot);
      if (native) {
        const cbs = createNativeRisuCbs({
          ...native,
          variables: { ...native.variables },
          messageIndex: -1,
        });
        evaluate = (input) => cbs.parse(input, 'assistant');
      } else if (snapshot.profile) {
        const identity = packageIdentityFromProfile(snapshot.profile);
        const vars = identity.variables ?? {};
        evaluate = (input) =>
          input
            .replace(/\{\{\s*user\s*\}\}|<user>/giu, () => identity.user.name)
            .replace(/\{\{\s*(?:char|bot)\s*\}\}|<(?:char|bot)>/giu, () => identity.bot.name)
            .replace(/\{\{\s*getvar::([^{}]+?)\s*\}\}/giu, (raw, key: string) => {
              const trimmed = key.trim();
              return Object.hasOwn(vars, trimmed) ? vars[trimmed]! : raw;
            });
      } else {
        evaluate = (input) => input;
      }
    }
    return evaluate(value);
  };
}

export function compileAuthoredOpeningStoryUi(text: string, snapshot: RunSnapshot): string {
  if (!text.includes('<a2ui>')) return text;
  return compileStoryUiBlocks(text, {
    resolveImage: storyUiAssetResolver(() => snapshot),
    resolveCbs: storyUiOpeningCbsResolver(snapshot),
    allowRegex: !isNativeWorkOnlySnapshot(snapshot),
  }).text;
}

export function compileEditedSourceText(store: Store, sourceId: string, text: string) {
  const source = store.source(sourceId);
  const pinned = new Map<string, string>();
  for (const segment of scanStoryUi(source.text, (value): value is StoryUiMessage[] =>
    Array.isArray(value)
  ))
    if (segment.kind === 'ui')
      for (const [name, url] of Object.entries(segment.imageUrls ?? {}))
        pinned.set(name.trim().toLowerCase(), url);
  const runSnapshot = readRunSnapshot(store, source.runId);
  const resolve = storyUiAssetResolver(() => runSnapshot);
  return compileStoryUiBlocks(text, {
    previousText: source.text,
    resolveImage: (name) => pinned.get(name.trim().toLowerCase()) ?? resolve(name),
    allowRegex: !isNativeWorkOnlySnapshot(runSnapshot),
  });
}
