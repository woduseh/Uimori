import { sha256Hex } from '../../core/sha256.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import {
  compileSceneVisualState,
  resolveWorkVisualPresentation,
  revalidateSceneVisualReceipt,
  selectVisualScene,
  type PresentationVisualScene,
  type SceneVisualReceipt,
} from '../../core/native-visual-scene.js';
import { normalizeWorkValues } from '../../core/work-fields.js';
import { isAuthoredOpening } from '../chat/authored-opening.js';
import { invalidRisuContent } from '../../core/risu-content.js';
import type { RunSnapshot } from '../../core/types.js';
import { maskStoryUiForRisuDisplay } from '../story/story-ui.js';
import {
  buildVisualCatalogFromSnapshot,
  isNativeWorkOnlySnapshot,
  resolveNativeWorkPresentationImages,
} from '../story/story-ui-assets.js';
import { nativeRisuContext, nativeRisuSessionKey } from '../risu/risu-native-context.js';
import { executeRisuNative } from '../risu/risu-native-runtime.js';
import type { NativeRisuRenderInput, NativeRisuRenderResult } from '../risu/risu-native-render.js';
import { createNativeRisuWorkerSession } from '../risu/risu-native-worker.js';
import type { NativeRisuCbsContext } from '../risu/risu-native-cbs.js';
import type { ViewportDependency } from '#contracts';
import { ByteBoundedCache } from '../byte-bounded-cache.js';
import { trackNativeRisuEntropy } from '../risu/risu-native-entropy.js';
import {
  recordNativeRisuViewportDependency,
  trackNativeRisuViewportDependency,
} from '../risu/risu-native-viewport.js';

export type PackagePresentationSource = {
  id: string;
  chatId: string;
  hash: string;
  text: string;
  translation?: { text: string; sourceRevision: string; sourceHash: string };
};
const PRESENTATION_RENDER_TIMEOUT_MS = 10_000;
export const PACKAGE_PRESENTATION_RENDERER_VERSION = 13;
export type NativeRisuRenderSession = ReturnType<
  typeof createNativeRisuWorkerSession<NativeRisuRenderInput, NativeRisuRenderResult>
>;
export function createNativeRisuRenderSession(): NativeRisuRenderSession {
  return createNativeRisuWorkerSession<NativeRisuRenderInput, NativeRisuRenderResult>(
    new URL('../risu/risu-native-render.js', import.meta.url),
    'renderNativeRisuMessageInWorker',
    PRESENTATION_RENDER_TIMEOUT_MS
  );
}
type DisplayPart = NativeRisuRenderResult & { text: string; changed: true; applied: string[] };
type CachedDisplayPart = { part: DisplayPart; viewportDependency: ViewportDependency };
const displayParts = new ByteBoundedCache<CachedDisplayPart>({
  maxBytes: 128 * 1024 * 1024,
  maxEntries: 4000,
});

export function viewportCacheBucket(
  viewport: NativeRisuCbsContext['viewport'],
  dependency: ViewportDependency
): string {
  if (dependency === 'none') return 'none';
  if (dependency === 'mobile') {
    if (!viewport) return 'mobile:none';
    return viewport.width <= 760 ? 'mobile:1' : 'mobile:0';
  }
  return viewport ? `exact:${viewport.width}x${viewport.height}` : 'exact:none';
}

export async function buildPackagePresentation(
  snapshot: RunSnapshot,
  source: PackagePresentationSource,
  options: {
    viewport?: NativeRisuCbsContext['viewport'];
    now?: number;
    snapshotDigest?: string;
    nativeMessageIndex?: number;
    nativeDisplayText?: string;
    nativeTranslationText?: string;
    nativeMessages?: {
      text: string;
      index: number;
      role: 'user' | 'assistant';
      primary: boolean;
    }[];
    renderer?: NativeRisuRenderSession;
  } = {}
) {
  if (source.chatId !== snapshot.chatId || sha256Hex(source.text) !== source.hash)
    throw invalidRisuContent('PACKAGE_PRESENTATION_SOURCE_MISMATCH');
  if (
    source.translation &&
    (source.translation.sourceRevision !== source.id ||
      source.translation.sourceHash !== source.hash)
  )
    throw invalidRisuContent('PACKAGE_PRESENTATION_TRANSLATION_MISMATCH');
  const native = isNativeWorkOnlySnapshot(snapshot) ? undefined : nativeRisuContext(snapshot);
  const disableAssets = !botAssetsEnabled(snapshot.settings);
  if (native) {
    let ownedRenderer: NativeRisuRenderSession | undefined;
    const contextDigestFor = (dependency: ViewportDependency) =>
      sha256Hex(
        JSON.stringify([
          PACKAGE_PRESENTATION_RENDERER_VERSION,
          source.chatId,
          source.id,
          disableAssets ? 1 : 0,
          viewportCacheBucket(options.viewport, dependency),
          options.snapshotDigest ?? native,
        ])
      );
    const contextDigests = {
      none: contextDigestFor('none'),
      mobile: contextDigestFor('mobile'),
      exact: contextDigestFor('exact'),
    };
    const displaySessionKey = `${nativeRisuSessionKey(snapshot)}:display`;
    try {
      const displayNow = options.now ?? Date.now();
      const index =
        options.nativeMessageIndex ?? (isAuthoredOpening(snapshot) ? -1 : native.messages.length);
      const render = async (
        value: string,
        index: number,
        canonical?: string,
        translation = false
      ) => {
        const masked =
          canonical === undefined
            ? { masked: value, tokenPrefix: undefined, count: 0 }
            : maskStoryUiForRisuDisplay(value);
        const storyUiTokenPrefix = masked.tokenPrefix;
        const maskedInput = masked.masked;
        const edited = await executeRisuNative(
          {
            ...native,
            now: displayNow,
            viewport: options.viewport,
            event: 'editDisplay',
            text: maskedInput,
            meta: { index },
          },
          { sessionKey: displaySessionKey }
        );
        const displayText = edited.text ?? maskedInput;
        const renderer = options.renderer ?? (ownedRenderer ??= createNativeRisuRenderSession());
        const result = await renderer.run({
          native: native.native,
          text: displayText,
          ...(storyUiTokenPrefix ? { storyUiTokenPrefix } : {}),
          ...(translation ? { translation: true } : {}),
          ...(disableAssets ? { disableAssets: true } : {}),
          context: {
            ...native,
            now: displayNow,
            viewport: options.viewport,
            variables: edited.variables,
            messageIndex: index,
            displaying: true,
          },
        });
        return {
          text: value,
          changed: true as const,
          applied: [] as string[],
          ...result,
          issues: [...new Set([...result.issues, ...edited.warnings])],
        };
      };
      const display = async (
        value: string,
        index: number,
        canonical?: string,
        translation = false
      ) => {
        const keyFor = (dependency: ViewportDependency) =>
          sha256Hex(
            JSON.stringify([
              contextDigests[dependency],
              value,
              index,
              canonical === undefined ? 0 : canonical === value ? 1 : 2,
              translation ? 1 : 0,
            ])
          );
        const noneKey = keyFor('none');
        const mobileKey = keyFor('mobile');
        const exactKey = keyFor('exact');
        const cached =
          displayParts.get(noneKey) ?? displayParts.get(mobileKey) ?? displayParts.get(exactKey);
        if (cached) {
          recordNativeRisuViewportDependency(cached.viewportDependency);
          return cached.part;
        }
        const {
          value: { value: part, viewportDependency },
          entropyUsed,
        } = await trackNativeRisuEntropy(() =>
          trackNativeRisuViewportDependency(() => render(value, index, canonical, translation))
        );
        if (!entropyUsed) {
          const storeKey =
            viewportDependency === 'none'
              ? noneKey
              : viewportDependency === 'mobile'
                ? mobileKey
                : exactKey;
          displayParts.set(
            storeKey,
            { part, viewportDependency },
            (part.text.length + part.html.length + part.css.length) * 2
          );
        }
        return part;
      };
      const messages = options.nativeMessages ?? [
        {
          text: options.nativeDisplayText ?? source.text,
          index,
          role: 'assistant' as const,
          primary: true,
        },
      ];
      const parts: Awaited<ReturnType<typeof display>>[] = [];
      for (const message of messages)
        parts.push(
          await display(message.text, message.index, message.primary ? source.text : undefined)
        );
      const combine = (values: typeof parts) =>
        values.length === 1
          ? values[0]!
          : {
              text: values.map((value) => value.text).join('\n\n'),
              changed: true,
              applied: [] as string[],
              html: values
                .map(
                  (value, at) =>
                    `<section data-risu-message-index="${messages[at]!.index}" data-risu-message-role="${messages[at]!.role}">${value.html}</section>`
                )
                .join('\n'),
              css: values.map((value) => value.css).join('\n'),
              issues: [...new Set(values.flatMap((value) => value.issues))],
            };
      const original = combine(parts);
      const primary = messages.findIndex((message) => message.primary);
      let translation: ReturnType<typeof combine> | undefined;
      if (source.translation && primary !== -1) {
        const translated = [...parts];
        translated[primary] = await display(
          options.nativeTranslationText ?? source.translation.text,
          messages[primary]!.index,
          source.translation.text,
          true
        );
        translation = combine(translated);
      }
      return {
        sourceRevision: source.id,
        sourceHash: source.hash,
        format: 'risu-html' as const,
        displayHints: {
          ...(native.charName ? { charName: native.charName } : {}),
          ...(native.userName ? { userName: native.userName } : {}),
        },
        original,
        ...(translation ? { translation } : {}),
        issues: [...original.issues, ...(translation?.issues ?? [])],
        request: { text: snapshot.request, changed: false, applied: [] as string[] },
      };
    } finally {
      await ownedRenderer?.close();
    }
  }
  const isNativeWork = Boolean(
    snapshot.profile?.nativeWork || snapshot.narrative?.isNativeWork || snapshot.visualReceipt
  );
  let visualScene: PresentationVisualScene | undefined;
  let presentationCatalog: ReturnType<typeof buildVisualCatalogFromSnapshot> | undefined;
  let presentationOutfits: Record<string, string> | undefined;
  let presentationBeats: PresentationVisualScene['beats'] | undefined;

  if (isNativeWork) {
    const nativeWork = snapshot.profile?.nativeWork?.work;
    let effectiveWorkValues = snapshot.workDirection?.values;
    if (!effectiveWorkValues && snapshot.profile?.workSession?.fields.length) {
      try {
        effectiveWorkValues = normalizeWorkValues(
          snapshot.profile.workSession.fields,
          snapshot.profile.workSession.initialValues
        );
      } catch {
        effectiveWorkValues = snapshot.profile.workSession.initialValues;
      }
    }
    const { workVisualDefaults, resolvedReaderPresentation } = resolveWorkVisualPresentation({
      presentation: nativeWork?.presentation,
      visuals: nativeWork?.visuals,
      workValues: effectiveWorkValues,
    });

    if (disableAssets) {
      if (workVisualDefaults || resolvedReaderPresentation) {
        visualScene = {
          version: 1,
          initial: { mode: 'none', actors: [] },
          beats: [],
          ...(workVisualDefaults ? { workVisualDefaults } : {}),
          ...(resolvedReaderPresentation ? { resolvedReaderPresentation } : {}),
        };
      }
    } else {
      presentationCatalog = buildVisualCatalogFromSnapshot(snapshot);
      let receipt: SceneVisualReceipt | undefined;
      if (presentationCatalog) {
        if (snapshot.visualReceipt) {
          receipt = revalidateSceneVisualReceipt(
            snapshot.visualReceipt,
            presentationCatalog,
            source.text,
            source.hash
          );
        } else if (snapshot.narrative?.visualScene) {
          receipt = compileSceneVisualState({
            catalog: presentationCatalog,
            initial: snapshot.narrative.visualScene.initial,
            activeOutfitByEntity: snapshot.narrative.visualScene.activeOutfitByEntity,
            text: source.text,
            sourceHash: source.hash,
          });
        } else {
          const opening = snapshot.packageStart?.startId
            ? nativeWork?.openings.find((item) => item.id === snapshot.packageStart?.startId)
            : undefined;
          const openingPresetId =
            snapshot.history.length === 0
              ? (snapshot.packageStart?.visualPresetId ?? opening?.visualPresetId ?? null)
              : null;
          const openingStaging =
            snapshot.history.length === 0
              ? (snapshot.packageStart?.staging ?? opening?.staging ?? null)
              : null;
          const selected = selectVisualScene({
            catalog: presentationCatalog,
            visuals: nativeWork?.visuals,
            entities: snapshot.narrative?.visualEntities,
            cast: snapshot.narrative?.cast,
            candidates: snapshot.narrative?.candidates,
            activeLocationId: snapshot.narrative?.activeLocationId,
            openingPresetId,
            openingStaging,
            ...(snapshot.history.length === 0 ? { selfTextOutfitHint: source.text } : {}),
            defaultLocationId: nativeWork?.defaultLocationId,
          });
          receipt = compileSceneVisualState({
            catalog: presentationCatalog,
            initial: selected.initial,
            activeOutfitByEntity: selected.activeOutfitByEntity,
            text: source.text,
            sourceHash: source.hash,
          });
        }
      }
      if (receipt) {
        presentationOutfits = receipt.activeOutfitByEntity;
        presentationBeats = receipt.beats;
      }
      visualScene = {
        version: 1,
        initial: receipt?.initial ?? { mode: 'none', actors: [] },
        beats: receipt?.beats ?? [],
        ...(receipt && Object.keys(receipt.activeOutfitByEntity).length > 0
          ? { activeOutfitByEntity: receipt.activeOutfitByEntity }
          : {}),
        ...(workVisualDefaults ? { workVisualDefaults } : {}),
        ...(resolvedReaderPresentation ? { resolvedReaderPresentation } : {}),
      };
    }
  }

  const { imageAliases, allowedImageUrls, botAssetsDisabled } = resolveNativeWorkPresentationImages(
    snapshot,
    [source.text, ...(source.translation ? [source.translation.text] : [])],
    {
      ...(presentationCatalog !== undefined ? { catalog: presentationCatalog } : {}),
      ...(presentationOutfits ? { activeOutfitByEntity: presentationOutfits } : {}),
      ...(presentationBeats ? { resolvedBeats: presentationBeats } : {}),
    }
  );
  return {
    sourceRevision: source.id,
    sourceHash: source.hash,
    format: 'plain-text' as const,
    original: { text: source.text, changed: false, applied: [] as string[] },
    ...(source.translation
      ? { translation: { text: source.translation.text, changed: false, applied: [] as string[] } }
      : {}),
    request: { text: snapshot.request, changed: false, applied: [] as string[] },
    issues: [] as string[],
    ...(isNativeWork && !botAssetsDisabled
      ? { imageAliases, allowedImageUrls }
      : {
          ...(Object.keys(imageAliases).length > 0 ? { imageAliases } : {}),
          ...(allowedImageUrls.length > 0 ? { allowedImageUrls } : {}),
        }),
    ...(botAssetsDisabled ? { botAssetsDisabled: true } : {}),
    ...(visualScene ? { visualScene } : {}),
  };
}
