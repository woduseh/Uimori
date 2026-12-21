import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import { nonBlank, queryInt } from '#contracts/operations';
import { isNativePromptProgram } from '../../core/creative-preset.js';
import { isLegacyRisuContent, type Content, type PromptPreset } from '../../core/product.js';
import type { PackageImage } from '../../core/package-images.js';
import { validateRisuContentSource } from '../../core/risu-native.js';
import { validateNativeRisuPreset } from '../../core/risu-native-preset.js';
import {
  stripDeprecatedRisuCardFields,
  stripDeprecatedRisuModuleFields,
  stripDeprecatedRisuPresetFields,
} from '../../core/risu-deprecated-fields.js';
import {
  RISU_IMPORT_MAX_ASSETS,
  RISU_IMPORT_MAX_UPLOAD_BYTES,
  risuImportExpandedLimit,
} from '../../core/risu-import.js';
import type { ProductStore } from '../library/product-store.js';
import type { Store } from '../store.js';
import { readImage, readImageAsync } from '../illustration/image-storage.js';
import { registerRawRoute } from '../endpoint.js';
import {
  assertExportPath,
  exportJson,
  exportLimit,
  writeEmbeddedRisuModule,
  writeEmbeddedRisuModuleAsync,
  writeRisuPreset,
  writeRisuPresetAsync,
  writeRisuZip,
  writeRisuZipAsync,
} from './risu-export-codec.js';
import { AppError } from '../app-errors.js';

const MAIN_ICON_PATH = /^assets\/icon\/(?:images?\/)?main\.[^/]+$/iu;
const isMainIconAsset = (asset: Record<string, unknown>) =>
  asset.type === 'icon' && asset.name === 'main';
const extension = (image: PackageImage) =>
  image.mime === 'image/jpeg' ? 'jpg' : image.mime.slice(6);
const failAsset = (): never => {
  throw new AppError(409, 'RISU_EXPORT_ASSET_UNAVAILABLE');
};
export type RisuExport = {
  bytes: Buffer;
  filename: string;
  mediaType: string;
  revision: number;
  contentKind?: Content['kind'];
};
function filename(title: string, suffix: string) {
  return `${
    Array.from(
      Buffer.from(title)
        .toString('utf8')
        .replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')
        .trim()
    )
      .slice(0, 120)
      .join('') || 'uimori'
  }.${suffix}`;
}

export function exportRisuContent(product: ProductStore, content: Content): RisuExport {
  if (!isLegacyRisuContent(content)) throw new AppError(409, 'RISU_EXPORT_MODULE_UNSUPPORTED');
  const standalone =
    content.kind === 'module' && !Object.keys(content.package.nativeRisu.card).length;
  if (standalone && !content.package.nativeRisu.module)
    throw new AppError(409, 'RISU_EXPORT_MODULE_UNSUPPORTED');
  const pkg = structuredClone(content.package);
  if (!standalone && !Object.keys(pkg.nativeRisu.card).length)
    throw new AppError(409, 'RISU_EXPORT_MODULE_UNSUPPORTED');
  const native = validateRisuContentSource(pkg.nativeRisu),
    card = native.card;
  stripDeprecatedRisuCardFields(card);
  const files = new Map<string, Buffer>(),
    consumed = new Set<string>();
  let total = 0;
  const blobs = new Map<string, Buffer>();
  const imagesById = new Map(pkg.images?.map((image) => [image.id, image]));
  const nativeByUri = new Map<string, (typeof native.assets)[number]>();
  const nativeByUriName = new Map<string, Map<string, (typeof native.assets)[number]>>();
  for (const asset of native.assets) {
    if (!nativeByUri.has(asset.uri)) nativeByUri.set(asset.uri, asset);
    let names = nativeByUriName.get(asset.uri);
    if (!names) nativeByUriName.set(asset.uri, (names = new Map()));
    if (!names.has(asset.name)) names.set(asset.name, asset);
  }
  const loadImageBytes = (imageId: string) => {
    const image = imagesById.get(imageId);
    if (!image) return failAsset();
    if (!blobs.has(image.blobHash)) {
      const blob = readImage(product.db, image.blobHash);
      if (
        blob.mime !== image.mime ||
        createHash('sha256').update(blob.bytes).digest('hex') !== image.blobHash
      )
        return failAsset();
      const bytes = blob.bytes;
      exportLimit((total += bytes.length), risuImportExpandedLimit(RISU_IMPORT_MAX_UPLOAD_BYTES));
      blobs.set(image.blobHash, bytes);
    }
    return { image, bytes: blobs.get(image.blobHash)! };
  };
  const imageBytes = (imageId: string) => {
    const loaded = loadImageBytes(imageId);
    consumed.add(imageId);
    return loaded;
  };
  const add = (path: string, bytes: Buffer) => {
    assertExportPath(path);
    if (
      ['card.json', 'module.risum'].includes(path) ||
      (files.has(path) && !files.get(path)!.equals(bytes))
    )
      throw new AppError(409, 'RISU_EXPORT_ASSET_PATH');
    files.set(path, bytes);
  };
  type CardAssetEntry = {
    asset: Record<string, unknown>;
    embedded?: { exportPath: string; match: (typeof native.assets)[number] };
  };
  const cardEntries: CardAssetEntry[] = [];
  for (const entry of Array.isArray(card.assets) ? card.assets : []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return failAsset();
    const asset = entry as Record<string, unknown>;
    if (typeof asset.uri !== 'string') return failAsset();
    if (/^(?:embeded|embedded):\/\//iu.test(asset.uri)) {
      const exportPath = asset.uri.replace(/^(?:embeded|embedded):\/\//iu, '');
      assertExportPath(exportPath);
      const match =
        (typeof asset.name === 'string'
          ? nativeByUriName.get(asset.uri)?.get(asset.name)
          : undefined) ?? nativeByUri.get(asset.uri);
      if (!match) continue;
      cardEntries.push({ asset, embedded: { exportPath, match } });
    } else if (/^(?:https?:\/\/|data:)/iu.test(asset.uri)) {
      cardEntries.push({ asset });
    } else {
      return failAsset();
    }
  }
  const assets: Record<string, unknown>[] = [];
  const reservedPaths = new Set<string>();
  const allocateUimoriPath = (imageId: string, ext: string, bytes: Buffer) => {
    let path = `assets/uimori/${imageId}.${ext}`;
    for (
      let suffix = 2;
      (reservedPaths.has(path.toLowerCase()) || files.has(path)) && !files.get(path)?.equals(bytes);
      suffix++
    ) {
      path = `assets/uimori/${imageId}-${suffix}.${ext}`;
    }
    reservedPaths.add(path.toLowerCase());
    return path;
  };
  let replaceMainIcon = false;
  if (!standalone) {
    const mainIconIndices: number[] = [];
    for (const [index, entry] of cardEntries.entries()) {
      if (isMainIconAsset(entry.asset)) mainIconIndices.push(index);
    }
    const portrait = pkg.portraitImageId ? loadImageBytes(pkg.portraitImageId) : undefined;
    replaceMainIcon =
      portrait !== undefined &&
      !(
        mainIconIndices.length === 1 &&
        cardEntries[mainIconIndices[0]]!.embedded?.match.imageId === pkg.portraitImageId
      );
    const portraitExt = portrait ? extension(portrait.image) : '';
    const portraitPath = portrait ? `assets/icon/image/main.${portraitExt}` : '';
    const portraitPathLower = portraitPath.toLowerCase();
    const replacedIconPaths = new Set<string>();
    if (replaceMainIcon) {
      reservedPaths.add(portraitPathLower);
      for (const index of mainIconIndices) {
        const embedded = cardEntries[index]!.embedded;
        if (embedded) {
          replacedIconPaths.add(embedded.exportPath.toLowerCase());
          consumed.add(embedded.match.imageId);
        }
      }
    }
    const mustRelocate = (path: string) => {
      if (!replaceMainIcon) return false;
      const normalized = path.toLowerCase();
      return (
        normalized === portraitPathLower ||
        replacedIconPaths.has(normalized) ||
        MAIN_ICON_PATH.test(path)
      );
    };
    for (const entry of cardEntries) {
      if (replaceMainIcon && isMainIconAsset(entry.asset)) continue;
      if (entry.embedded && !mustRelocate(entry.embedded.exportPath)) {
        reservedPaths.add(entry.embedded.exportPath.toLowerCase());
      }
    }
    const portraitAsset = portrait
      ? {
          type: 'icon',
          name: 'main',
          uri: `embeded://${portraitPath}`,
          ext: portraitExt,
        }
      : undefined;
    if (replaceMainIcon && mainIconIndices.length === 0) {
      add(portraitPath, portrait!.bytes);
      assets.push(portraitAsset!);
    }
    for (const [index, entry] of cardEntries.entries()) {
      if (replaceMainIcon && isMainIconAsset(entry.asset)) {
        if (index === mainIconIndices[0]) {
          add(portraitPath, portrait!.bytes);
          assets.push(portraitAsset!);
        }
        continue;
      }
      if (entry.embedded) {
        const loaded = imageBytes(entry.embedded.match.imageId);
        let exportPath = entry.embedded.exportPath;
        if (mustRelocate(exportPath)) {
          const relocatedExt = extension(loaded.image);
          exportPath = allocateUimoriPath(entry.embedded.match.imageId, relocatedExt, loaded.bytes);
          entry.asset.uri = `embeded://${exportPath}`;
          entry.asset.ext = relocatedExt;
        }
        add(exportPath, loaded.bytes);
      }
      assets.push(entry.asset);
    }
  }
  if (native.module) {
    const module = native.module;
    stripDeprecatedRisuModuleFields(module);
    const metadata = module.assets === undefined ? [] : module.assets;
    if (!Array.isArray(metadata) || metadata.length > RISU_IMPORT_MAX_ASSETS) return failAsset();
    const moduleImageIds = new Set<string>();
    const consumedModuleAssets = new Set<number>();
    const moduleAssetsList = native.assets.filter(
      (asset) =>
        asset.uri.startsWith('embeded://module-assets/') ||
        asset.uri.startsWith('embeded://__risu_module__/module-assets/')
    );
    const exportedMetadata: unknown[] = [];
    const bytes: Buffer[] = [];
    for (const [entryIndex, entry] of metadata.entries()) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string')
        continue;
      const positionalPrefix = new RegExp(
        `^embeded://(?:__risu_module__/)?module-assets/${entryIndex}(?:\\.|$)`,
        'u'
      );
      let matchIdx = moduleAssetsList.findIndex(
        (asset, idx) => !consumedModuleAssets.has(idx) && positionalPrefix.test(asset.uri)
      );
      if (matchIdx < 0) {
        matchIdx = moduleAssetsList.findIndex(
          (asset, idx) => !consumedModuleAssets.has(idx) && asset.name === entry[0]
        );
      }
      if (matchIdx < 0) continue;
      consumedModuleAssets.add(matchIdx);
      const match = moduleAssetsList[matchIdx]!;
      moduleImageIds.add(match.imageId);
      exportedMetadata.push(entry);
      bytes.push(imageBytes(match.imageId).bytes);
    }
    module.assets = exportedMetadata;
    const icon = native.assets.find(
      (item) =>
        /^embeded:\/\/(?:__risu_module__\/)?module-assets\//u.test(item.uri) &&
        item.name === 'main' &&
        !moduleImageIds.has(item.imageId)
    );
    if (icon && module.icon) {
      consumed.add(icon.imageId);
      if (!pkg.portraitImageId) {
        const current = imageBytes(icon.imageId);
        module.icon = `data:${current.image.mime};base64,${current.bytes.toString('base64')}`;
      }
    }
    if ((standalone || module.icon) && pkg.portraitImageId) {
      const portrait = standalone
        ? imageBytes(pkg.portraitImageId)
        : loadImageBytes(pkg.portraitImageId);
      module.icon = `data:${portrait.image.mime};base64,${portrait.bytes.toString('base64')}`;
    }
    if (standalone) {
      const metadataNames = new Set(
        exportedMetadata.filter(Array.isArray).map((entry) => entry[0])
      );
      for (const image of pkg.images ?? []) {
        if (consumed.has(image.id) || image.allowedUse === 'profile') continue;
        if (metadataNames.has(image.title)) throw new AppError(409, 'RISU_EXPORT_MODULE_CONFLICT');
        exportedMetadata.push([image.title, '', extension(image)]);
        metadataNames.add(image.title);
        bytes.push(imageBytes(image.id).bytes);
      }
      module.assets = exportedMetadata;
      if (exportedMetadata.length > RISU_IMPORT_MAX_ASSETS)
        throw new AppError(413, 'RISU_EXPORT_TOO_LARGE');
      return {
        bytes: writeEmbeddedRisuModule(module, bytes),
        filename: filename(content.title, 'risum'),
        mediaType: 'application/octet-stream',
        revision: content.revision,
        contentKind: content.kind,
      };
    }
    if (!standalone) {
      const hasCardExtensions =
        card.extensions && typeof card.extensions === 'object' && !Array.isArray(card.extensions);
      const extensions = hasCardExtensions ? (card.extensions as Record<string, unknown>) : {};
      const hasRisu =
        extensions.risuai &&
        typeof extensions.risuai === 'object' &&
        !Array.isArray(extensions.risuai);
      const risuai = hasRisu ? (extensions.risuai as Record<string, unknown>) : {};
      let risuChanged = false;
      if (typeof risuai.toggles === 'string' && risuai.toggles) {
        if (typeof module.customModuleToggle === 'string') {
          module.customModuleToggle = risuai.toggles;
        }
      } else if (typeof module.customModuleToggle === 'string' && module.customModuleToggle) {
        risuai.toggles = module.customModuleToggle;
        risuChanged = true;
      }
      if (typeof risuai.hideChatIcon !== 'boolean' && typeof module.hideIcon === 'boolean') {
        risuai.hideChatIcon = module.hideIcon;
        risuChanged = true;
      }
      if (
        typeof risuai.moduleNamespace !== 'string' &&
        typeof module.namespace === 'string' &&
        module.namespace
      ) {
        risuai.moduleNamespace = module.namespace;
        risuChanged = true;
      }
      if (risuChanged) {
        extensions.risuai = risuai;
        card.extensions = extensions;
      }
    }
    files.set('module.risum', writeEmbeddedRisuModule(module, bytes));
  }
  for (const image of pkg.images ?? []) {
    if (consumed.has(image.id) || image.allowedUse === 'profile') continue;
    if (
      replaceMainIcon &&
      image.id === pkg.portraitImageId &&
      image.title.trim().toLowerCase() === 'main'
    )
      continue;
    const loaded = imageBytes(image.id);
    const path = allocateUimoriPath(image.id, extension(image), loaded.bytes);
    add(path, loaded.bytes);
    assets.push({
      type: 'x-risu-asset',
      name: image.title,
      uri: `embeded://${path}`,
      ext: extension(image),
    });
  }
  if (assets.length > RISU_IMPORT_MAX_ASSETS) throw new AppError(413, 'RISU_EXPORT_TOO_LARGE');
  card.assets = assets;
  files.set('card.json', exportJson({ spec: 'chara_card_v3', spec_version: '3.0', data: card }));
  return {
    bytes: writeRisuZip(files),
    filename: filename(content.title, 'charx'),
    mediaType: 'application/zip',
    revision: content.revision,
    contentKind: content.kind,
  };
}

export function exportRisuPrompt(preset: PromptPreset): RisuExport {
  if (isNativePromptProgram(preset.program)) {
    throw new AppError(400, 'NATIVE_PRESET_RISUP_UNSUPPORTED');
  }
  const native = structuredClone(preset.program.nativeRisuPreset);
  stripDeprecatedRisuPresetFields(native.preset);
  delete native.preset.openAIKey;
  delete native.preset.proxyKey;
  validateNativeRisuPreset(native);
  native.preset.name = preset.title;
  return {
    bytes: writeRisuPreset(native.preset),
    filename: filename(preset.title, 'risup'),
    mediaType: 'application/octet-stream',
    revision: preset.revision,
  };
}

export async function exportRisuContentAsync(
  product: ProductStore,
  content: Content
): Promise<RisuExport> {
  if (!isLegacyRisuContent(content)) throw new AppError(409, 'RISU_EXPORT_MODULE_UNSUPPORTED');
  const standalone =
    content.kind === 'module' && !Object.keys(content.package.nativeRisu.card).length;
  if (standalone && !content.package.nativeRisu.module)
    throw new AppError(409, 'RISU_EXPORT_MODULE_UNSUPPORTED');
  const pkg = structuredClone(content.package);
  if (!standalone && !Object.keys(pkg.nativeRisu.card).length)
    throw new AppError(409, 'RISU_EXPORT_MODULE_UNSUPPORTED');
  const native = validateRisuContentSource(pkg.nativeRisu),
    card = native.card;
  stripDeprecatedRisuCardFields(card);
  const files = new Map<string, Buffer>(),
    consumed = new Set<string>();
  let total = 0;
  const blobs = new Map<string, Buffer>();
  const imagesById = new Map(pkg.images?.map((image) => [image.id, image]));
  const nativeByUri = new Map<string, (typeof native.assets)[number]>();
  const nativeByUriName = new Map<string, Map<string, (typeof native.assets)[number]>>();
  for (const asset of native.assets) {
    if (!nativeByUri.has(asset.uri)) nativeByUri.set(asset.uri, asset);
    let names = nativeByUriName.get(asset.uri);
    if (!names) nativeByUriName.set(asset.uri, (names = new Map()));
    if (!names.has(asset.name)) names.set(asset.name, asset);
  }
  const loadImageBytesAsync = async (imageId: string) => {
    const image = imagesById.get(imageId);
    if (!image) return failAsset();
    if (!blobs.has(image.blobHash)) {
      const blob = await readImageAsync(product.db, image.blobHash);
      if (
        blob.mime !== image.mime ||
        createHash('sha256').update(blob.bytes).digest('hex') !== image.blobHash
      )
        return failAsset();
      const bytes = blob.bytes;
      exportLimit((total += bytes.length), risuImportExpandedLimit(RISU_IMPORT_MAX_UPLOAD_BYTES));
      blobs.set(image.blobHash, bytes);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return { image, bytes: blobs.get(image.blobHash)! };
  };
  const imageBytesAsync = async (imageId: string) => {
    const loaded = await loadImageBytesAsync(imageId);
    consumed.add(imageId);
    return loaded;
  };
  const add = (path: string, bytes: Buffer) => {
    assertExportPath(path);
    if (
      ['card.json', 'module.risum'].includes(path) ||
      (files.has(path) && !files.get(path)!.equals(bytes))
    )
      throw new AppError(409, 'RISU_EXPORT_ASSET_PATH');
    files.set(path, bytes);
  };
  type CardAssetEntry = {
    asset: Record<string, unknown>;
    embedded?: { exportPath: string; match: (typeof native.assets)[number] };
  };
  const cardEntries: CardAssetEntry[] = [];
  for (const entry of Array.isArray(card.assets) ? card.assets : []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return failAsset();
    const asset = entry as Record<string, unknown>;
    if (typeof asset.uri !== 'string') return failAsset();
    if (/^(?:embeded|embedded):\/\//iu.test(asset.uri)) {
      const exportPath = asset.uri.replace(/^(?:embeded|embedded):\/\//iu, '');
      assertExportPath(exportPath);
      const match =
        (typeof asset.name === 'string'
          ? nativeByUriName.get(asset.uri)?.get(asset.name)
          : undefined) ?? nativeByUri.get(asset.uri);
      if (!match) continue;
      cardEntries.push({ asset, embedded: { exportPath, match } });
    } else if (/^(?:https?:\/\/|data:)/iu.test(asset.uri)) {
      cardEntries.push({ asset });
    } else {
      return failAsset();
    }
  }
  const assets: Record<string, unknown>[] = [];
  const reservedPaths = new Set<string>();
  const allocateUimoriPath = (imageId: string, ext: string, bytes: Buffer) => {
    let path = `assets/uimori/${imageId}.${ext}`;
    for (
      let suffix = 2;
      (reservedPaths.has(path.toLowerCase()) || files.has(path)) && !files.get(path)?.equals(bytes);
      suffix++
    ) {
      path = `assets/uimori/${imageId}-${suffix}.${ext}`;
    }
    reservedPaths.add(path.toLowerCase());
    return path;
  };
  let replaceMainIcon = false;
  if (!standalone) {
    const mainIconIndices: number[] = [];
    for (const [index, entry] of cardEntries.entries()) {
      if (isMainIconAsset(entry.asset)) mainIconIndices.push(index);
    }
    const portrait = pkg.portraitImageId
      ? await loadImageBytesAsync(pkg.portraitImageId)
      : undefined;
    replaceMainIcon =
      portrait !== undefined &&
      !(
        mainIconIndices.length === 1 &&
        cardEntries[mainIconIndices[0]]!.embedded?.match.imageId === pkg.portraitImageId
      );
    const portraitExt = portrait ? extension(portrait.image) : '';
    const portraitPath = portrait ? `assets/icon/image/main.${portraitExt}` : '';
    const portraitPathLower = portraitPath.toLowerCase();
    const replacedIconPaths = new Set<string>();
    if (replaceMainIcon) {
      reservedPaths.add(portraitPathLower);
      for (const index of mainIconIndices) {
        const embedded = cardEntries[index]!.embedded;
        if (embedded) {
          replacedIconPaths.add(embedded.exportPath.toLowerCase());
          consumed.add(embedded.match.imageId);
        }
      }
    }
    const mustRelocate = (path: string) => {
      if (!replaceMainIcon) return false;
      const normalized = path.toLowerCase();
      return (
        normalized === portraitPathLower ||
        replacedIconPaths.has(normalized) ||
        MAIN_ICON_PATH.test(path)
      );
    };
    for (const entry of cardEntries) {
      if (replaceMainIcon && isMainIconAsset(entry.asset)) continue;
      if (entry.embedded && !mustRelocate(entry.embedded.exportPath)) {
        reservedPaths.add(entry.embedded.exportPath.toLowerCase());
      }
    }
    const portraitAsset = portrait
      ? {
          type: 'icon',
          name: 'main',
          uri: `embeded://${portraitPath}`,
          ext: portraitExt,
        }
      : undefined;
    if (replaceMainIcon && mainIconIndices.length === 0) {
      add(portraitPath, portrait!.bytes);
      assets.push(portraitAsset!);
    }
    for (const [index, entry] of cardEntries.entries()) {
      if (replaceMainIcon && isMainIconAsset(entry.asset)) {
        if (index === mainIconIndices[0]) {
          add(portraitPath, portrait!.bytes);
          assets.push(portraitAsset!);
        }
        continue;
      }
      if (entry.embedded) {
        const loaded = await imageBytesAsync(entry.embedded.match.imageId);
        let exportPath = entry.embedded.exportPath;
        if (mustRelocate(exportPath)) {
          const relocatedExt = extension(loaded.image);
          exportPath = allocateUimoriPath(entry.embedded.match.imageId, relocatedExt, loaded.bytes);
          entry.asset.uri = `embeded://${exportPath}`;
          entry.asset.ext = relocatedExt;
        }
        add(exportPath, loaded.bytes);
      }
      assets.push(entry.asset);
    }
  }
  if (native.module) {
    const module = native.module;
    stripDeprecatedRisuModuleFields(module);
    const metadata = module.assets === undefined ? [] : module.assets;
    if (!Array.isArray(metadata) || metadata.length > RISU_IMPORT_MAX_ASSETS) return failAsset();
    const moduleImageIds = new Set<string>();
    const consumedModuleAssets = new Set<number>();
    const moduleAssetsList = native.assets.filter(
      (asset) =>
        asset.uri.startsWith('embeded://module-assets/') ||
        asset.uri.startsWith('embeded://__risu_module__/module-assets/')
    );
    const exportedMetadata: unknown[] = [];
    const bytes: Buffer[] = [];
    for (const [entryIndex, entry] of metadata.entries()) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string')
        continue;
      const positionalPrefix = new RegExp(
        `^embeded://(?:__risu_module__/)?module-assets/${entryIndex}(?:\\.|$)`,
        'u'
      );
      let matchIdx = moduleAssetsList.findIndex(
        (asset, idx) => !consumedModuleAssets.has(idx) && positionalPrefix.test(asset.uri)
      );
      if (matchIdx < 0) {
        matchIdx = moduleAssetsList.findIndex(
          (asset, idx) => !consumedModuleAssets.has(idx) && asset.name === entry[0]
        );
      }
      if (matchIdx < 0) continue;
      consumedModuleAssets.add(matchIdx);
      const match = moduleAssetsList[matchIdx]!;
      moduleImageIds.add(match.imageId);
      exportedMetadata.push(entry);
      bytes.push((await imageBytesAsync(match.imageId)).bytes);
    }
    module.assets = exportedMetadata;
    const icon = native.assets.find(
      (item) =>
        /^embeded:\/\/(?:__risu_module__\/)?module-assets\//u.test(item.uri) &&
        item.name === 'main' &&
        !moduleImageIds.has(item.imageId)
    );
    if (icon && module.icon) {
      consumed.add(icon.imageId);
      if (!pkg.portraitImageId) {
        const current = await imageBytesAsync(icon.imageId);
        module.icon = `data:${current.image.mime};base64,${current.bytes.toString('base64')}`;
      }
    }
    if ((standalone || module.icon) && pkg.portraitImageId) {
      const portrait = standalone
        ? await imageBytesAsync(pkg.portraitImageId)
        : await loadImageBytesAsync(pkg.portraitImageId);
      module.icon = `data:${portrait.image.mime};base64,${portrait.bytes.toString('base64')}`;
    }
    if (standalone) {
      const metadataNames = new Set(
        exportedMetadata.filter(Array.isArray).map((entry) => entry[0])
      );
      for (const image of pkg.images ?? []) {
        if (consumed.has(image.id) || image.allowedUse === 'profile') continue;
        if (metadataNames.has(image.title)) throw new AppError(409, 'RISU_EXPORT_MODULE_CONFLICT');
        exportedMetadata.push([image.title, '', extension(image)]);
        metadataNames.add(image.title);
        bytes.push((await imageBytesAsync(image.id)).bytes);
      }
      module.assets = exportedMetadata;
      if (exportedMetadata.length > RISU_IMPORT_MAX_ASSETS)
        throw new AppError(413, 'RISU_EXPORT_TOO_LARGE');
      return {
        bytes: await writeEmbeddedRisuModuleAsync(module, bytes),
        filename: filename(content.title, 'risum'),
        mediaType: 'application/octet-stream',
        revision: content.revision,
        contentKind: content.kind,
      };
    }
    if (!standalone) {
      const hasCardExtensions =
        card.extensions && typeof card.extensions === 'object' && !Array.isArray(card.extensions);
      const extensions = hasCardExtensions ? (card.extensions as Record<string, unknown>) : {};
      const hasRisu =
        extensions.risuai &&
        typeof extensions.risuai === 'object' &&
        !Array.isArray(extensions.risuai);
      const risuai = hasRisu ? (extensions.risuai as Record<string, unknown>) : {};
      let risuChanged = false;
      if (typeof risuai.toggles === 'string' && risuai.toggles) {
        if (typeof module.customModuleToggle === 'string') {
          module.customModuleToggle = risuai.toggles;
        }
      } else if (typeof module.customModuleToggle === 'string' && module.customModuleToggle) {
        risuai.toggles = module.customModuleToggle;
        risuChanged = true;
      }
      if (typeof risuai.hideChatIcon !== 'boolean' && typeof module.hideIcon === 'boolean') {
        risuai.hideChatIcon = module.hideIcon;
        risuChanged = true;
      }
      if (
        typeof risuai.moduleNamespace !== 'string' &&
        typeof module.namespace === 'string' &&
        module.namespace
      ) {
        risuai.moduleNamespace = module.namespace;
        risuChanged = true;
      }
      if (risuChanged) {
        extensions.risuai = risuai;
        card.extensions = extensions;
      }
    }
    files.set('module.risum', await writeEmbeddedRisuModuleAsync(module, bytes));
  }
  for (const image of pkg.images ?? []) {
    if (consumed.has(image.id) || image.allowedUse === 'profile') continue;
    if (
      replaceMainIcon &&
      image.id === pkg.portraitImageId &&
      image.title.trim().toLowerCase() === 'main'
    )
      continue;
    const loaded = await imageBytesAsync(image.id);
    const path = allocateUimoriPath(image.id, extension(image), loaded.bytes);
    add(path, loaded.bytes);
    assets.push({
      type: 'x-risu-asset',
      name: image.title,
      uri: `embeded://${path}`,
      ext: extension(image),
    });
  }
  if (assets.length > RISU_IMPORT_MAX_ASSETS) throw new AppError(413, 'RISU_EXPORT_TOO_LARGE');
  card.assets = assets;
  files.set('card.json', exportJson({ spec: 'chara_card_v3', spec_version: '3.0', data: card }));
  return {
    bytes: await writeRisuZipAsync(files),
    filename: filename(content.title, 'charx'),
    mediaType: 'application/zip',
    revision: content.revision,
    contentKind: content.kind,
  };
}

export async function exportRisuPromptAsync(preset: PromptPreset): Promise<RisuExport> {
  if (isNativePromptProgram(preset.program)) {
    throw new AppError(400, 'NATIVE_PRESET_RISUP_UNSUPPORTED');
  }
  const native = structuredClone(preset.program.nativeRisuPreset);
  stripDeprecatedRisuPresetFields(native.preset);
  delete native.preset.openAIKey;
  delete native.preset.proxyKey;
  validateNativeRisuPreset(native);
  native.preset.name = preset.title;
  return {
    bytes: await writeRisuPresetAsync(native.preset),
    filename: filename(preset.title, 'risup'),
    mediaType: 'application/octet-stream',
    revision: preset.revision,
  };
}

const risuExportInput = z.strictObject({
  id: nonBlank(100),
  expectedRevision: queryInt(z.int().positive()).optional(),
});

export function risuExportRoutes(app: FastifyInstance, store: Store): void {
  for (const kind of ['content', 'prompt-preset'] as const) {
    const path = kind === 'content' ? 'content' : 'prompt-presets';
    registerRawRoute(
      app,
      {
        method: 'GET',
        url: `/api/${path}/:id/risu-export`,
        cache: 'no-store',
        compress: false,
        input: risuExportInput,
      },
      async ({ id, expectedRevision }, _request, reply) => {
        const item =
          expectedRevision === undefined
            ? store.product.available(kind, id)
            : store.product.editable(kind, id, expectedRevision);
        const exported =
          kind === 'content'
            ? await exportRisuContentAsync(store.product, item as Content)
            : await exportRisuPromptAsync(item as PromptPreset);
        reply
          .header('X-Content-Type-Options', 'nosniff')
          .header('X-Uimori-Revision', exported.revision);
        if (exported.contentKind) reply.header('X-Uimori-Content-Kind', exported.contentKind);
        return reply
          .header(
            'Content-Disposition',
            `attachment; filename="uimori.${exported.filename.split('.').pop()}"; filename*=UTF-8''${encodeURIComponent(exported.filename).replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`
          )
          .type(exported.mediaType)
          .send(exported.bytes);
      }
    );
  }
}
