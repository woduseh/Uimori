import { readImportReceipt, saveImportReceipt } from './import-operations.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Store } from '../store.js';
import type { ReferenceSource } from './product-store.js';
import { comparePromptCombinationDisplayOrder } from '../../core/prompt-combinations.js';
import {
  contentImages,
  contentModuleRefs,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
} from '../../core/content-model.js';
import {
  remapNativeWorkEntityIds,
  usesNativeWorkV4Fields,
  usesNativeWorkV5Fields,
  usesNativeWorkV6Fields,
  usesNativeWorkV7Fields,
  usesNativeWorkV9Fields,
} from '../../core/native-work.js';
import type {
  PackageAudioMime,
  PackageFontMime,
  PackageMediaKind,
} from '../../core/package-media.js';
import { remapPortableNarrativeGraphIds } from '../../core/narrative-entities.js';
import { isNativePromptProgram } from '../../core/creative-preset.js';
import {
  NATIVE_TRANSFER_FORMAT,
  NATIVE_TRANSFER_VERSION,
  NATIVE_TRANSFER_VERSION_V2,
  NATIVE_TRANSFER_VERSION_V3,
  NATIVE_TRANSFER_VERSION_V4,
  NATIVE_TRANSFER_VERSION_V5,
  NATIVE_TRANSFER_VERSION_V6,
  NATIVE_TRANSFER_VERSION_V7,
  NATIVE_TRANSFER_VERSION_V8,
  NATIVE_TRANSFER_VERSION_V9,
  type NativeTransferPrepare,
  type NativeTransferReceipt,
} from '../../core/native-transfer.js';
import {
  exportPortableNarrativeGraph,
  importNarrativeGraphInTransaction,
} from './narrative-graph-store.js';
import {
  validateNativeTransfer,
  validatePreparedNativeTransfer,
  type PreparedNativeTransferFile,
  type ValidatedPreparedNativeTransfer,
} from '../../core/native-transfer-validation.js';
import { readFileSync } from 'node:fs';
import { storeImage, storeImageMetadata } from '../illustration/image-storage.js';
import { validateImageBlob, putValidatedImageBlob } from '../illustration/package-images.js';
import {
  storeMediaBlob,
  validatePackageMediaBytes,
  validateTransferMediaBlob,
} from './package-media.js';
import { normalizeTransferImages } from './transfer-images.js';
import { independentTextMedia } from '../chat/chat-media.js';
import { AppError } from '../app-errors.js';
import type { ApplyNativeTransfer } from '#contracts/operations';

type BundleCommand = Pick<ApplyNativeTransfer, 'idempotencyKey'>;

export const bundleDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function prepareBundle(value: unknown) {
  const checked = validateNativeTransfer(value);
  for (const image of checked.file.images) validateImageBlob(image);
  for (const mediaItem of checked.file.media ?? []) validateTransferMediaBlob(mediaItem);
  const preview: NativeTransferPrepare = {
    digest: bundleDigest(checked.file),
    entries: checked.entries,
    warnings: checked.warnings,
    summary: {
      contents: checked.file.contents.length,
      prompts: checked.file.prompts.length,
      combinations: checked.file.prompts.reduce((sum, item) => sum + item.combinations.length, 0),
      images: checked.file.images.length,
      imageBytes: checked.file.images.reduce(
        (sum, item) => sum + Buffer.byteLength(item.base64, 'base64'),
        0
      ),
    },
  };
  return { checked, preview };
}

export function inspectBundle(value: unknown): NativeTransferPrepare {
  return prepareBundle(value).preview;
}

export function captureResourceBundle(
  store: Store,
  selection: { kind: 'content' | 'prompt-preset'; id: string }[],
  roots: ReferenceSource
): PreparedNativeTransferFile {
  const file: PreparedNativeTransferFile = {
    format: NATIVE_TRANSFER_FORMAT,
    version: NATIVE_TRANSFER_VERSION,
    roots: [],
    contents: [],
    prompts: [],
    images: [],
  };
  const captured = new Map<string, string>();
  const capturing = new Set<string>();
  const capture = (id: string): string => {
    if (capturing.has(id)) throw new AppError(400, 'RESOURCE_BUNDLE_MODULE_CYCLE');
    const previous = captured.get(id);
    if (previous) return previous;
    capturing.add(id);
    const {
      coverImage: _cover,
      hasPackage: _hasPackage,
      ...source
    } = store.product.reference(roots, 'content', id);
    const key = `content-${captured.size + 1}`;
    captured.set(id, key);
    const graph = exportPortableNarrativeGraph(store.db, id);
    const entry: PreparedNativeTransferFile['contents'][number] = {
      key,
      source: structuredClone(source),
      modules: [] as string[],
      ...(graph ? { narrativeGraph: graph } : {}),
    };
    file.contents.push(entry);
    const moduleRefs = contentModuleRefs(entry.source);
    for (const module of moduleRefs) {
      entry.modules.push(capture(module.id));
      const latest = file.contents.find((item) => item.key === captured.get(module.id))!.source;
      module.revision = latest.revision;
    }
    capturing.delete(id);
    return key;
  };
  for (const item of selection) {
    if (item.kind === 'content') {
      store.product.reference(roots, 'content', item.id);
      file.roots.push({ kind: item.kind, key: capture(item.id) });
    } else {
      const source = store.product.reference(roots, 'prompt-preset', item.id);
      const key = `prompt-${file.prompts.length + 1}`;
      const combinations = store.product
        .all('prompt-combination')
        .filter(
          (combination) => combination.owner.kind === 'preset' && combination.owner.id === item.id
        )
        .sort(comparePromptCombinationDisplayOrder)
        .map(({ displayOrder: _displayOrder, ...combination }) => combination);
      file.prompts.push({ key, source, combinations });
      file.roots.push({ kind: item.kind, key });
    }
  }
  const needsV9 = file.contents.some(
    (entry) => isNativeWorkContent(entry.source) && usesNativeWorkV9Fields(entry.source.work)
  );
  const needsV8 = file.contents.some(
    (entry) => isNativePersonaContent(entry.source) || isNativeModuleContent(entry.source)
  );
  const needsV7 = file.contents.some(
    (entry) => isNativeWorkContent(entry.source) && usesNativeWorkV7Fields(entry.source.work)
  );
  const needsV6 = file.contents.some(
    (entry) => isNativeWorkContent(entry.source) && usesNativeWorkV6Fields(entry.source.work)
  );
  const needsV5 = file.contents.some(
    (entry) => isNativeWorkContent(entry.source) && usesNativeWorkV5Fields(entry.source.work)
  );
  const needsV4 = file.contents.some(
    (entry) => isNativeWorkContent(entry.source) && usesNativeWorkV4Fields(entry.source.work)
  );
  const needsV3 = file.prompts.some((entry) => isNativePromptProgram(entry.source.program));
  const needsV2 = file.contents.some(
    (entry) => isNativeWorkContent(entry.source) || entry.narrativeGraph !== undefined
  );
  file.version = needsV9
    ? NATIVE_TRANSFER_VERSION_V9
    : needsV8
      ? NATIVE_TRANSFER_VERSION_V8
      : needsV7
        ? NATIVE_TRANSFER_VERSION_V7
        : needsV6
          ? NATIVE_TRANSFER_VERSION_V6
          : needsV5
            ? NATIVE_TRANSFER_VERSION_V5
            : needsV4
              ? NATIVE_TRANSFER_VERSION_V4
              : needsV3
                ? NATIVE_TRANSFER_VERSION_V3
                : needsV2
                  ? NATIVE_TRANSFER_VERSION_V2
                  : NATIVE_TRANSFER_VERSION;
  const blobExists = store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?');
  const mediaRowStmt = store.db.prepare('SELECT kind, mime FROM media_blobs WHERE hash=?');
  const hashes = new Set<string>();
  const mediaHashes = new Set<string>();
  const addBlobUrls = (value: unknown) => {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    if (!raw) return;
    for (const match of raw.matchAll(/\/api\/package-image-blobs\/([a-f0-9]{64})/gu)) {
      const hash = match[1]!;
      if (blobExists.get(hash)) hashes.add(hash);
    }
    for (const match of raw.matchAll(/\/api\/package-media-blobs\/([a-f0-9]{64})/gu)) {
      const hash = match[1]!;
      if (mediaRowStmt.get(hash)) mediaHashes.add(hash);
    }
  };
  for (const entry of file.contents) {
    const imgs = contentImages(entry.source);
    for (const image of imgs) hashes.add(image.blobHash);
    if (isNativePersonaContent(entry.source)) {
      entry.source.persona.profileMd = independentTextMedia(store, entry.source.persona.profileMd);
      addBlobUrls(entry.source.persona.profileMd);
      if (entry.source.persona.documents?.length) {
        entry.source.persona.documents = entry.source.persona.documents.map((doc) => {
          const promotedText = independentTextMedia(store, doc.textMd);
          addBlobUrls(promotedText);
          return { ...doc, textMd: promotedText };
        });
      }
    } else if (isNativeModuleContent(entry.source)) {
      if (entry.source.module.documents.length) {
        entry.source.module.documents = entry.source.module.documents.map((doc) => {
          const promotedText = independentTextMedia(store, doc.textMd);
          addBlobUrls(promotedText);
          return { ...doc, textMd: promotedText };
        });
      }
    } else if (isNativeWorkContent(entry.source)) {
      entry.source.work.premiseMd = independentTextMedia(store, entry.source.work.premiseMd);
      entry.source.work.worldMd = independentTextMedia(store, entry.source.work.worldMd);
      entry.source.work.openings = entry.source.work.openings.map((opening) => ({
        ...opening,
        textMd: independentTextMedia(store, opening.textMd),
      }));
      addBlobUrls(entry.source.work.premiseMd);
      addBlobUrls(entry.source.work.worldMd);
      for (const opening of entry.source.work.openings) addBlobUrls(opening.textMd);
      if (entry.source.work.documents?.length) {
        entry.source.work.documents = entry.source.work.documents.map((doc) => {
          const promotedText = independentTextMedia(store, doc.textMd);
          addBlobUrls(promotedText);
          return { ...doc, textMd: promotedText };
        });
      }
      if (entry.source.work.visuals?.guideMd !== undefined) {
        entry.source.work.visuals.guideMd = independentTextMedia(
          store,
          entry.source.work.visuals.guideMd
        );
        addBlobUrls(entry.source.work.visuals.guideMd);
      }
      if (entry.source.work.audio?.guideMd !== undefined) {
        entry.source.work.audio.guideMd = independentTextMedia(
          store,
          entry.source.work.audio.guideMd
        );
        addBlobUrls(entry.source.work.audio.guideMd);
      }
      for (const font of entry.source.work.fonts ?? []) {
        mediaHashes.add(font.blobHash);
      }
      for (const track of entry.source.work.audio?.tracks ?? []) {
        mediaHashes.add(track.blobHash);
      }
      if (entry.source.work.views?.length) {
        addBlobUrls(entry.source.work.views);
      }
      if (entry.source.work.presentation?.css) {
        addBlobUrls(entry.source.work.presentation.css);
      }
    }
    if (entry.narrativeGraph) {
      for (const entity of entry.narrativeGraph.entities) {
        entity.summaryMd = independentTextMedia(store, entity.summaryMd);
        entity.sceneBriefMd = independentTextMedia(store, entity.sceneBriefMd);
        entity.canonDetailMd = independentTextMedia(store, entity.canonDetailMd);
        if (entity.voiceProfile.baselineMd !== undefined)
          entity.voiceProfile.baselineMd = independentTextMedia(
            store,
            entity.voiceProfile.baselineMd
          );
        if (entity.voiceProfile.interiorityMd !== undefined)
          entity.voiceProfile.interiorityMd = independentTextMedia(
            store,
            entity.voiceProfile.interiorityMd
          );
        if (entity.voiceProfile.addressFormsMd !== undefined)
          entity.voiceProfile.addressFormsMd = independentTextMedia(
            store,
            entity.voiceProfile.addressFormsMd
          );
        if (entity.voiceProfile.avoidanceMd !== undefined)
          entity.voiceProfile.avoidanceMd = independentTextMedia(
            store,
            entity.voiceProfile.avoidanceMd
          );
        if (entity.projection.translation?.note !== undefined)
          entity.projection.translation.note = independentTextMedia(
            store,
            entity.projection.translation.note
          );
        if (entity.projection.translation?.registerMd !== undefined)
          entity.projection.translation.registerMd = independentTextMedia(
            store,
            entity.projection.translation.registerMd
          );
        if (entity.projection.illustration?.appearanceMd !== undefined)
          entity.projection.illustration.appearanceMd = independentTextMedia(
            store,
            entity.projection.illustration.appearanceMd
          );
        if (entity.projection.illustration?.outfits) {
          entity.projection.illustration.outfits = entity.projection.illustration.outfits.map(
            (outfit) => ({
              ...outfit,
              promptMd: independentTextMedia(store, outfit.promptMd),
            })
          );
        }
      }
      for (const rel of entry.narrativeGraph.relations) {
        rel.summaryMd = independentTextMedia(store, rel.summaryMd);
        rel.voiceHintMd = independentTextMedia(store, rel.voiceHintMd);
      }
      for (const seed of entry.narrativeGraph.voiceSeeds) {
        seed.textMd = independentTextMedia(store, seed.textMd);
      }
      for (const ep of entry.narrativeGraph.epistemics) {
        ep.truthMd = independentTextMedia(store, ep.truthMd);
        ep.revealConditionMd = independentTextMedia(store, ep.revealConditionMd);
        for (const holder of ep.holders) {
          holder.perceivedMd = independentTextMedia(store, holder.perceivedMd);
          holder.observableBehaviorMd = independentTextMedia(store, holder.observableBehaviorMd);
          holder.coverStoryMd = independentTextMedia(store, holder.coverStoryMd);
          holder.permittedCluesMd = independentTextMedia(store, holder.permittedCluesMd);
        }
      }
      addBlobUrls(entry.narrativeGraph);
    }
  }
  file.images = [...hashes].map((hash) => ({
    id: hash,
    hash,
    revision: 1,
    mime: store.db.prepare('SELECT mime FROM image_blobs WHERE hash=?').get(hash)
      ?.mime as PreparedNativeTransferFile['images'][number]['mime'],
  }));
  if (mediaHashes.size > 0) {
    if (file.version < NATIVE_TRANSFER_VERSION_V6) {
      file.version = NATIVE_TRANSFER_VERSION_V6;
    }
    file.media = [...mediaHashes].map((hash) => {
      const row = mediaRowStmt.get(hash) as { kind: PackageMediaKind; mime: string } | undefined;
      if (!row) throw new AppError(400, 'NATIVE_TRANSFER_FILE_INVALID');
      return {
        id: hash,
        hash,
        revision: 1 as const,
        kind: row.kind,
        mime: row.mime as PackageFontMime | PackageAudioMime,
      };
    });
  }
  validatePreparedNativeTransfer(file);
  return file;
}

function prepareImport(input: ApplyNativeTransfer) {
  const bundle = prepareBundle(input.file);
  if (input.digest !== bundle.preview.digest)
    throw new AppError(409, 'NATIVE_TRANSFER_DRAFT_CHANGED');
  return bundle;
}

export type ImportedGraphIdMaps = {
  entityIdMap: Map<string, string>;
  epistemicIdMap: Map<string, string>;
  relationIdMap: Map<string, string>;
};

export function importResourceBundle(
  store: Store,
  input: ApplyNativeTransfer,
  graphIdMapsOut?: Map<string, ImportedGraphIdMaps>
): NativeTransferReceipt {
  const bundle = prepareImport(input);
  return applyPreparedBundle(
    store,
    bundleReceipt(input, bundle.preview.digest),
    bundle,
    undefined,
    graphIdMapsOut
  );
}

export async function importNormalizedResourceBundle(
  store: Store,
  input: ApplyNativeTransfer
): Promise<NativeTransferReceipt> {
  const receipt = bundleReceipt(input, bundleDigest(input.file ?? null), 'transfer:');
  const prior = readImportReceipt<NativeTransferReceipt>(store, receipt.key, receipt.digest);
  if (prior) return { ...prior, created: false };
  const bundle = prepareImport(input);
  const converted = await normalizeTransferImages(bundle.checked.file);
  return applyPreparedBundle(store, receipt, prepareBundle(converted));
}

type BundleReceipt = { key: string; digest: string };

function bundleReceipt(input: BundleCommand, fileDigest: string, prefix = ''): BundleReceipt {
  return {
    key: `${prefix}${input.idempotencyKey}`,
    digest: bundleDigest({ file: fileDigest, bindings: [] }),
  };
}

function applyPreparedBundle(
  store: Store,
  { key, digest: commandDigest }: BundleReceipt,
  bundle: CheckedBundle,
  putImages?: () => void,
  graphIdMapsOut?: Map<string, ImportedGraphIdMaps>
): NativeTransferReceipt {
  return store.transaction(() => {
    const prior = readImportReceipt<NativeTransferReceipt>(store, key, commandDigest);
    if (prior) return { ...prior, created: false };
    const receipt = persistBundle(store, bundle, putImages, graphIdMapsOut);
    saveImportReceipt(store, key, commandDigest, receipt);
    return receipt;
  });
}

type CheckedBundle = { checked: ValidatedPreparedNativeTransfer; preview: NativeTransferPrepare };

function persistBundle(
  store: Store,
  { checked, preview: prepared }: CheckedBundle,
  putImages?: () => void,
  graphIdMapsOut?: Map<string, ImportedGraphIdMaps>
): NativeTransferReceipt {
  const ids = new Map(checked.entries.map((entry) => [entry.key, randomUUID()]));
  const contentIds = new Map(
    checked.file.contents.map((entry) => [entry.source.id, ids.get(entry.key)!])
  );
  if (putImages) putImages();
  else {
    for (const image of checked.file.images) {
      if (!('base64' in image) || typeof image.base64 !== 'string')
        throw new Error('Unprepared transfer image without payload');
      putValidatedImageBlob(store.product, { ...image, base64: image.base64 });
    }
    for (const mediaItem of checked.file.media ?? []) {
      if (!('base64' in mediaItem) || typeof mediaItem.base64 !== 'string')
        throw new Error('Unprepared transfer media without payload');
      const validated = validateTransferMediaBlob(mediaItem);
      storeMediaBlob(store.db, {
        hash: validated.hash,
        kind: validated.kind,
        mime: validated.mime,
        bytes: validated.bytes,
      });
    }
  }
  for (const key of checked.persistOrder) {
    const entry = checked.file.contents.find((item) => item.key === key)!;
    const newContentId = ids.get(key)!;
    const remapped = entry.narrativeGraph
      ? remapPortableNarrativeGraphIds(entry.narrativeGraph, randomUUID)
      : null;
    if (isNativeWorkContent(entry.source)) {
      const { id: _id, revision: _revision, ...source } = structuredClone(entry.source);
      if (remapped) {
        source.work = remapNativeWorkEntityIds(
          source.work,
          remapped.entityIdMap,
          remapped.epistemicIdMap
        );
      }
      if (entry.modules.length > 0) {
        source.work.modules = entry.modules.map((modKey) => ({
          id: ids.get(modKey)!,
          revision: 1,
        }));
      } else {
        delete source.work.modules;
      }
      store.product.content(source, undefined, true, newContentId);
    } else if (isNativePersonaContent(entry.source)) {
      const { id: _id, revision: _revision, ...source } = structuredClone(entry.source);
      if (entry.modules.length > 0) {
        source.persona.modules = entry.modules.map((modKey) => ({
          id: ids.get(modKey)!,
          revision: 1,
        }));
      } else {
        delete source.persona.modules;
      }
      store.product.content(source, undefined, true, newContentId);
    } else if (isNativeModuleContent(entry.source)) {
      const { id: _id, revision: _revision, ...source } = structuredClone(entry.source);
      if (entry.modules.length > 0) {
        source.module.modules = entry.modules.map((modKey) => ({
          id: ids.get(modKey)!,
          revision: 1,
        }));
      } else {
        delete source.module.modules;
      }
      store.product.content(source, undefined, true, newContentId);
    } else {
      const { id: _id, revision: _revision, ...source } = structuredClone(entry.source);
      source.relatedIds = source.relatedIds.flatMap((id) =>
        contentIds.has(id) ? [contentIds.get(id)!] : []
      );
      source.package.modules = entry.modules.map((modKey) => ({
        id: ids.get(modKey)!,
        revision: 1,
      }));
      store.product.content(source, undefined, true, newContentId);
    }
    if (remapped) {
      importNarrativeGraphInTransaction(store.db, newContentId, remapped.graph);
      graphIdMapsOut?.set(key, {
        entityIdMap: remapped.entityIdMap,
        epistemicIdMap: remapped.epistemicIdMap,
        relationIdMap: remapped.relationIdMap,
      });
    }
  }
  for (const entry of checked.file.prompts) {
    const { id: _id, revision: _revision, ...source } = structuredClone(entry.source);
    const saved = store.product.promptPreset(source, undefined, true, ids.get(entry.key)!);
    entry.combinations.forEach((combination, index) => {
      const { id: _old, revision: _oldRevision, ...data } = combination;
      store.product.saveInTransaction('prompt-combination', {
        ...data,
        owner: { kind: 'preset', id: saved.id },
        displayOrder: index,
      });
    });
  }
  return {
    id: randomUUID(),
    created: true,
    digest: prepared.digest,
    importedAt: new Date().toISOString(),
    summary: prepared.summary,
    items: checked.entries.map((entry) => ({ ...entry, id: ids.get(entry.key)!, revision: 1 })),
  };
}

export type PreparedBundleImage = {
  hash: string;
  mime: 'image/webp' | 'image/png' | 'image/jpeg' | 'image/avif' | 'image/gif';
  path: string;
  bytes: number;
  generationMeta?: import('../illustration/image-metadata.js').ImageMetadataReport;
};

export type PreparedBundleMedia = {
  hash: string;
  kind: PackageMediaKind;
  mime: PackageFontMime | PackageAudioMime;
  path: string;
  bytes: number;
};

function persistStagedImages(store: Store, images: PreparedBundleImage[]) {
  const exists = store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?');
  for (const image of images) {
    if (exists.get(image.hash)) {
      if (image.generationMeta) storeImageMetadata(store.db, image.hash, image.generationMeta);
      continue;
    }
    storeImage(store.db, {
      hash: image.hash,
      mime: image.mime,
      bytes: readFileSync(image.path),
      ...(image.generationMeta ? { generationMeta: image.generationMeta } : {}),
    });
  }
}

function persistStagedMedia(store: Store, media: PreparedBundleMedia[]) {
  for (const item of media) {
    const validated = validatePackageMediaBytes(item.kind, item.mime, readFileSync(item.path));
    if (validated.hash !== item.hash) {
      throw new AppError(400, 'NATIVE_TRANSFER_FILE_INVALID');
    }
    storeMediaBlob(store.db, validated);
  }
}

export function importPreparedResourceBundle(
  store: Store,
  file: PreparedNativeTransferFile,
  images: PreparedBundleImage[],
  command: BundleCommand,
  graphIdMapsOut?: Map<string, ImportedGraphIdMaps>,
  media: PreparedBundleMedia[] = []
): NativeTransferReceipt {
  const bundle = prepareStagedBundle(file, images, media);
  return applyPreparedBundle(
    store,
    bundleReceipt(command, bundle.preview.digest),
    bundle,
    () => {
      persistStagedImages(store, images);
      persistStagedMedia(store, media);
    },
    graphIdMapsOut
  );
}

function prepareStagedBundle(
  file: PreparedNativeTransferFile,
  images: PreparedBundleImage[],
  media: PreparedBundleMedia[] = []
) {
  const checked = validatePreparedNativeTransfer(file);
  const supplied = new Map(images.map((image) => [image.hash, image]));
  if (
    supplied.size !== images.length ||
    supplied.size !== checked.file.images.length ||
    checked.file.images.some((image) => supplied.get(image.hash)?.mime !== image.mime)
  )
    throw new AppError(400, 'NATIVE_TRANSFER_FILE_INVALID');
  const expectedMediaList = checked.file.media ?? [];
  const suppliedMedia = new Map(media.map((item) => [item.hash, item]));
  if (
    suppliedMedia.size !== media.length ||
    suppliedMedia.size !== expectedMediaList.length ||
    expectedMediaList.some((item) => {
      const staged = suppliedMedia.get(item.hash);
      return !staged || staged.kind !== item.kind || staged.mime !== item.mime;
    })
  )
    throw new AppError(400, 'NATIVE_TRANSFER_FILE_INVALID');
  const preview: NativeTransferPrepare = {
    digest: bundleDigest(checked.file),
    entries: checked.entries,
    warnings: checked.warnings,
    summary: {
      contents: file.contents.length,
      prompts: file.prompts.length,
      combinations: file.prompts.reduce((sum, item) => sum + item.combinations.length, 0),
      images: images.length,
      imageBytes: images.reduce((sum, item) => sum + item.bytes, 0),
    },
  };
  return { checked, preview };
}

export function persistRisuBundle(
  store: Store,
  bundle: CheckedBundle,
  images?: PreparedBundleImage[]
) {
  if (!store.db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
  return persistBundle(store, bundle, images && (() => persistStagedImages(store, images)));
}

export function prepareRisuBundle(
  file: PreparedNativeTransferFile,
  stagedImages?: PreparedBundleImage[]
) {
  return {
    bundle: stagedImages ? prepareStagedBundle(file, stagedImages) : prepareBundle(file),
    images: stagedImages,
  };
}
