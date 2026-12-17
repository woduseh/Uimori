import { sha256Hex } from '../../core/sha256.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { isAuthoredOpening } from '../chat/authored-opening.js';
import { invalidRisuContent } from '../../core/risu-content.js';
import type { RunSnapshot } from '../../core/types.js';
import { maskStoryUiForRisuDisplay } from '../story/story-ui.js';
import {
  isNativeWorkOnlySnapshot,
  resolveNativeWorkPresentationImages,
} from '../story/story-ui-assets.js';
import { nativeRisuContext, nativeRisuSessionKey } from '../risu/risu-native-context.js';
import { executeRisuNative } from '../risu/risu-native-runtime.js';
import type { NativeRisuRenderInput, NativeRisuRenderResult } from '../risu/risu-native-render.js';
import { createNativeRisuWorkerSession } from '../risu/risu-native-worker.js';
import type { NativeRisuCbsContext } from '../risu/risu-native-cbs.js';
import { ByteBoundedCache } from '../byte-bounded-cache.js';
import { trackNativeRisuEntropy } from '../risu/risu-native-entropy.js';

export type PackagePresentationSource = {
  id: string;
  chatId: string;
  hash: string;
  text: string;
  translation?: { text: string; sourceRevision: string; sourceHash: string };
};
const PRESENTATION_RENDER_TIMEOUT_MS = 10_000;
export const PACKAGE_PRESENTATION_RENDERER_VERSION = 9;
type DisplayPart = NativeRisuRenderResult & { text: string; changed: true; applied: string[] };
const displayParts = new ByteBoundedCache<DisplayPart>({
  maxBytes: 128 * 1024 * 1024,
  maxEntries: 4000,
});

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
    let renderer:
      | ReturnType<
          typeof createNativeRisuWorkerSession<NativeRisuRenderInput, NativeRisuRenderResult>
        >
      | undefined;
    const contextDigest = sha256Hex(
      JSON.stringify([
        PACKAGE_PRESENTATION_RENDERER_VERSION,
        source.chatId,
        source.id,
        disableAssets ? 1 : 0,
        options.viewport ?? null,
        options.snapshotDigest ?? native,
      ])
    );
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
        renderer ??= createNativeRisuWorkerSession<NativeRisuRenderInput, NativeRisuRenderResult>(
          new URL('../risu/risu-native-render.js', import.meta.url),
          'renderNativeRisuMessageInWorker',
          PRESENTATION_RENDER_TIMEOUT_MS
        );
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
        const key = sha256Hex(
          JSON.stringify([
            contextDigest,
            value,
            index,
            canonical === undefined ? 0 : canonical === value ? 1 : 2,
            translation ? 1 : 0,
          ])
        );
        const cached = displayParts.get(key);
        if (cached) return cached;
        const { value: part, entropyUsed } = await trackNativeRisuEntropy(() =>
          render(value, index, canonical, translation)
        );
        if (!entropyUsed)
          displayParts.set(key, part, (part.text.length + part.html.length + part.css.length) * 2);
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
      await renderer?.close();
    }
  }
  const { imageAliases, allowedImageUrls, botAssetsDisabled } = resolveNativeWorkPresentationImages(
    snapshot,
    [source.text, ...(source.translation ? [source.translation.text] : [])]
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
    ...(Object.keys(imageAliases).length > 0 ? { imageAliases } : {}),
    ...(allowedImageUrls.length > 0 ? { allowedImageUrls } : {}),
    ...(botAssetsDisabled ? { botAssetsDisabled: true } : {}),
  };
}
