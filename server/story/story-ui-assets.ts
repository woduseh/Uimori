import { nativeRisuAssetNameResolver, type RisuContentSource } from '../../core/risu-native.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import type { RisuContent } from '../../core/risu-content.js';
import { packageIdentityFromProfile } from '../../core/package-identity.js';
import type { RunSnapshot } from '../../core/types.js';
import { createNativeRisuCbs } from '../risu/risu-native-cbs.js';
import { nativeRisuContext, nativeRisuPackages } from '../risu/risu-native-context.js';
import { readRunSnapshot } from '../execution/run-projections.js';
import { scanStoryUi, type StoryUiMessage } from '#story-ui/scan';
import type { Store } from '../store.js';
import { compileStoryUiBlocks } from './story-ui.js';

export function indexRisuAssetUrls(
  entries: Iterable<{ pkg: Pick<RisuContent, 'images'>; native: RisuContentSource }>
) {
  const urls = new Map<string, string | null>();
  for (const { pkg, native } of entries) {
    const images = new Map(pkg.images?.map((image) => [image.id, image]));
    const assetNames = nativeRisuAssetNameResolver(native);
    for (const asset of native.assets) {
      const image = images.get(asset.imageId);
      if (!image || image.allowedUse === 'profile') continue;
      const url = `/api/package-image-blobs/${image.blobHash}`;
      for (const alias of assetNames(asset)) {
        const key = alias.trim().toLowerCase();
        if (!key) continue;
        const previous = urls.get(key);
        urls.set(key, previous === undefined || previous === url ? url : null);
      }
    }
  }
  return urls;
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
  const resolve = storyUiAssetResolver(() => readRunSnapshot(store, source.runId));
  return compileStoryUiBlocks(text, {
    previousText: source.text,
    resolveImage: (name) => pinned.get(name.trim().toLowerCase()) ?? resolve(name),
  });
}
