import {
  assertRisuContentSource,
  nativeRisuAssetNameResolver,
  nativeRisuSources,
  type RisuContentSource,
} from '../../core/risu-native.js';
import { declaredToggleVariables } from '../../core/risu-effective-controls.js';
import {
  isLegacyRisuContent,
  isNativeWorkContent,
  type Content,
  type NativeWorkContent,
} from '../../core/product.js';
import { compileReadingMarkdown, filterReadingImageAliases } from '../../core/reading-markdown.js';
import type { RisuContent } from '../../core/risu-content.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { ValidationError } from '../../core/validation-error.js';
import { asAppError, validationAppError } from '../app-errors.js';
import type { Store } from '../store.js';
import { HttpError, fields, number, record, text } from '../request-validation.js';
import { createNativeRisuCbs } from './risu-native-cbs.js';
import { executeRisuNative } from './risu-native-runtime.js';
import { renderNativeRisuMessage } from './risu-native-render.js';
import { readDisplayViewport } from '../display-viewport.js';
import { importRisuVariableDefaults } from './risu-variable-defaults.js';
import { compileStoryUiBlocks, maskStoryUiForRisuDisplay } from '../story/story-ui.js';
import { resolveNativeVisualCue } from '../../core/native-visuals.js';
import { defaultWorkValues } from '../../core/work-fields.js';
import { runWorkScriptRenderOpening } from '../work-scripts/work-script-runtime.js';
import { indexRisuAssetUrls, projectNativeWorkVisualCatalog } from '../story/story-ui-assets.js';

type PreviewRequest = {
  revision?: unknown;
  userName?: unknown;
  viewportWidth?: unknown;
  viewportHeight?: unknown;
};

const EVALUATION_MESSAGE_MAX_CHARS = 500;

function savedPackage(store: Store, id: string, revision: unknown) {
  const content = store.product.stored('content', id, number(Number(revision), 'content revision'));
  if (!isLegacyRisuContent(content) || !content.package?.nativeRisu)
    throw new HttpError(400, 'Native Risu content required');
  return { content, pkg: content.package as RisuContent };
}

export type NativeRisuPreviewOptions = { toggleValues?: Record<string, string> };

async function renderStart(
  content: Content,
  pkg: RisuContent,
  native: RisuContentSource,
  variables: Record<string, string>,
  start: string,
  query: PreviewRequest,
  signal?: AbortSignal,
  options: NativeRisuPreviewOptions = {}
) {
  const assetNames = nativeRisuAssetNameResolver(native);
  const blobHashes = new Map<string, string>();
  for (const image of pkg.images ?? [])
    if (!blobHashes.has(image.id)) blobHashes.set(image.id, image.blobHash);
  const name = native.card.name;
  const userName = query.userName ? text(query.userName, 'user name', 200) : '사용자';
  const viewport = readDisplayViewport(query);
  try {
    const context = {
      viewport,
      native,
      now: Date.now(),
      variables,
      globalVariables: declaredToggleVariables(
        nativeRisuSources(native).toggles.text,
        options.toggleValues ?? {}
      ),
      messages: [],
      charName: typeof name === 'string' && name.trim() ? name : content.title,
      userName,
      assetUrls: Object.fromEntries(
        native.assets.flatMap((asset) => {
          const blobHash = blobHashes.get(asset.imageId);
          const url = blobHash !== undefined && `/api/package-image-blobs/${blobHash}`;
          return url ? assetNames(asset).map((name) => [name, url]) : [];
        })
      ),
    };
    let storyUiSource = start;
    if (start.includes('<a2ui>')) {
      const storyAssetUrls = indexRisuAssetUrls([{ pkg, native }]);
      let cbs: ReturnType<typeof createNativeRisuCbs> | undefined;
      storyUiSource = compileStoryUiBlocks(start, {
        resolveImage: (assetName) =>
          storyAssetUrls.get(assetName.trim().toLowerCase()) ?? undefined,
        resolveCbs: (value) => {
          cbs ??= createNativeRisuCbs({
            ...context,
            variables: { ...variables },
            messageIndex: -1,
          });
          return cbs.parse(value, 'assistant');
        },
      }).text;
    }
    const masked = maskStoryUiForRisuDisplay(storyUiSource);
    const edited = await executeRisuNative(
      { ...context, event: 'editDisplay', text: masked.masked, meta: { index: -1 } },
      { signal }
    );
    signal?.throwIfAborted();
    const rendered = await renderNativeRisuMessage(
      {
        native,
        text: edited.text ?? masked.masked,
        ...(masked.tokenPrefix ? { storyUiTokenPrefix: masked.tokenPrefix } : {}),
        context: { ...context, variables: edited.variables, messageIndex: -1, displaying: true },
      },
      signal
    );
    return {
      ...rendered,
      issues: [...new Set([...edited.warnings, ...rendered.issues])],
      ...(masked.count > 0 ? { storyUiText: storyUiSource } : {}),
    };
  } catch (error) {
    if (error instanceof HttpError || signal?.aborted) throw error;
    const cause = asAppError(error);
    const message = cause instanceof Error ? cause.message : String(cause);
    return { failure: message.slice(0, EVALUATION_MESSAGE_MAX_CHARS) };
  }
}

const NATIVE_WORK_PREVIEW_CSS =
  '.prose-embedded-image { display: block; max-inline-size: 100%; max-block-size: 80vh; block-size: auto; object-fit: contain; margin-block: 0.6rem; }';

function renderNativeWorkStartPreview(store: Store, content: NativeWorkContent, startText: string) {
  const { catalog, urlMap, allowedImageUrls } = projectNativeWorkVisualCatalog(
    store,
    content,
    true,
    {
      audience: 'translator',
    }
  );
  const imageAliases = filterReadingImageAliases(Object.fromEntries(urlMap.entries()));
  const resolveImage = (assetName: string) => {
    const key = assetName.trim().toLowerCase();
    if (Object.hasOwn(imageAliases, key)) return imageAliases[key];
    if (urlMap.get(key) === null) return undefined;
    return resolveNativeVisualCue(catalog, assetName)?.url;
  };
  let storyUiSource = startText;
  if (startText.includes('<a2ui>')) {
    storyUiSource = compileStoryUiBlocks(startText, {
      resolveImage,
      allowRegex: false,
    }).text;
  }
  const masked = maskStoryUiForRisuDisplay(storyUiSource);
  let html = compileReadingMarkdown(masked.masked, [], allowedImageUrls, [], {
    imageAliases,
    resolveImageAlias: resolveImage,
  }).html;
  if (masked.tokenPrefix) {
    const escaped = masked.tokenPrefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    html = html
      .replace(
        new RegExp(`<p\\b[^>]*>\\s*${escaped}(\\d+)END\\s*<\\/p>`, 'gu'),
        (_tag, ordinal: string) => `<div data-uimori-story-ui="${ordinal}"></div>`
      )
      .replace(
        new RegExp(`${escaped}(\\d+)END`, 'gu'),
        (_tag, ordinal: string) => `<div data-uimori-story-ui="${ordinal}"></div>`
      );
  }
  return {
    html,
    css: NATIVE_WORK_PREVIEW_CSS,
    issues: [] as string[],
    ...(masked.count > 0 ? { storyUiText: storyUiSource } : {}),
  };
}

export async function nativeRisuStartPreview(
  store: Store,
  id: string,
  query: PreviewRequest & { startId?: string },
  signal?: AbortSignal,
  options: NativeRisuPreviewOptions = {}
) {
  const rawRevision =
    query.revision === undefined ? undefined : number(Number(query.revision), 'content revision');
  const rawContent = store.product.stored('content', id, rawRevision);
  if (isNativeWorkContent(rawContent)) {
    const startId = text(query.startId, 'start ID', 64);
    const opening = rawContent.work.openings.find((item) => item.id === startId);
    if (!opening) throw new HttpError(404, 'Authored start not found');
    const rendered = await runWorkScriptRenderOpening(store, {
      content: rawContent,
      opening,
      mode: 'preview',
      userName:
        typeof query.userName === 'string' && query.userName.trim()
          ? query.userName.trim()
          : 'User',
      workControls: rawContent.work.controls ? defaultWorkValues(rawContent.work.controls) : null,
      workState: null,
      allowBotAssets: true,
    });
    return renderNativeWorkStartPreview(store, rawContent, rendered.textMd);
  }
  const { content, pkg } = savedPackage(store, id, query.revision);
  const start = pkg.starts?.find((item) => item.id === text(query.startId, 'start ID', 64));
  if (!start || start.mode !== 'authored') throw new HttpError(404, 'Authored start not found');
  return renderStart(
    content,
    pkg,
    structuredClone(pkg.nativeRisu),
    structuredClone(pkg.variableDefaults?.values ?? {}),
    start.text,
    query,
    signal,
    options
  );
}

export async function nativeRisuPreview(
  store: Store,
  id: string,
  query: PreviewRequest & { startId?: string }
) {
  const result = await nativeRisuStartPreview(store, id, query);
  if ('failure' in result) throw new HttpError(422, 'RISU_PREVIEW_EVALUATION_FAILED');
  return result;
}

export async function nativeRisuDraftPreview(
  store: Store,
  id: string,
  body: unknown,
  signal?: AbortSignal,
  options: NativeRisuPreviewOptions = {}
) {
  const input = record(body);
  fields(input, ['revision', 'nativeRisu', 'text', 'userName', 'viewportWidth', 'viewportHeight']);
  const { content, pkg } = savedPackage(store, id, input.revision);
  const start = text(input.text, 'start text', SOURCE_TEXT_MAX_CHARS, true);
  try {
    assertRisuContentSource(input.nativeRisu);
  } catch (error) {
    if (error instanceof ValidationError) throw validationAppError(error);
    throw new HttpError(
      400,
      error instanceof Error ? error.message : 'PACKAGE_NATIVE_RISU_INVALID'
    );
  }
  const native = structuredClone(input.nativeRisu);
  let variables: Record<string, string> = {};
  try {
    variables = { ...importRisuVariableDefaults(nativeRisuSources(native).defaultVariables.text) };
  } catch {
    throw new HttpError(400, 'RISU_VARIABLE_DEFAULTS_INVALID');
  }
  return renderStart(content, pkg, native, variables, start, input, signal, options);
}
