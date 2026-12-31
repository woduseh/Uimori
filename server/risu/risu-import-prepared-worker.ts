import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCharacterCardPath } from './character-card-file.js';
import { analyzeNativeRisuImport } from './risu-native-import.js';
import { IMAGE_PROCESSING_SLOTS, processImage } from '../illustration/image-processing.js';
import { asRecord, asString } from './risu-import-types.js';
import type { PreparedRisuAsset } from './risu-import-assets.js';
import {
  RISU_IMPORT_MAX_ASSETS,
  RISU_IMPORT_MAX_PREPARED_BYTES,
  type RisuImportKind,
} from '../../core/risu-import.js';
import { HttpError } from '../request-validation.js';
import { bundleDigest, type PreparedBundleImage } from '../library/resource-bundle.js';
import type { PreparedRisuImport } from './risu-import-prepared.js';
import { AppError, asAppError } from '../app-errors.js';

export async function risuWorkerOutcome(input: Parameters<typeof prepareRisuInWorker>[0]) {
  try {
    await prepareRisuInWorker(input);
    return { ok: true };
  } catch (thrown) {
    const error = asAppError(thrown);
    if (error instanceof AppError)
      return { ok: false, code: error.code, statusCode: error.statusCode, params: error.params };
    const failure = error as { code?: unknown; message?: unknown; statusCode?: number };
    return {
      ok: false,
      code: typeof failure?.code === 'string' ? failure.code : String(failure?.message),
      statusCode: failure?.statusCode || 400,
    };
  }
}

async function prepareRisuInWorker(input: {
  path: string;
  name: string;
  kind?: RisuImportKind;
  directory: string;
  id: string;
  reproject?: boolean;
}): Promise<void> {
  if (input.reproject) {
    const cached = JSON.parse(readFileSync(join(input.directory, 'input.json'), 'utf8'));
    const previous = JSON.parse(
      readFileSync(join(input.directory, 'manifest.json'), 'utf8')
    ) as PreparedRisuImport;
    const card = {
      ...cached.card,
      kind: input.kind ?? (cached.card.format.startsWith('risu-module-') ? 'module' : 'bot'),
      members: new Map(cached.memberKeys.map((key: string) => [key, () => Buffer.alloc(0)])),
    };
    const analyzed = analyzeNativeRisuImport(card, new Map(cached.assets));
    writeFileSync(
      join(input.directory, 'manifest.next.json'),
      JSON.stringify({
        ...previous,
        id: input.id,
        requestedKind: input.kind,
        createdAt: Date.now(),
        file: analyzed.file,
        preview: { ...analyzed.preview, preparedId: input.id },
        images: previous.images,
        transferDigest: bundleDigest(analyzed.file),
      }),
      { flag: 'w' }
    );
    return;
  }
  const card = await readCharacterCardPath(input.path, input.name, input.kind, input.directory);
  if ((card.card.assets?.length ?? 0) > RISU_IMPORT_MAX_ASSETS)
    throw new AppError(400, 'RISU_IMPORT_INVALID_FILE');
  const entries: { uri: string; read: () => Buffer }[] = [];
  const uris = new Set<string>();
  for (const raw of card.card.assets ?? []) {
    const uri = asString(asRecord(raw).uri);
    if (uris.has(uri)) continue;
    const path = uri.replace(/^(?:embeded|embedded):\/\//iu, '');
    const read = /^(?:embeded|embedded):\/\//iu.test(uri) ? card.members.get(path) : undefined;
    if (!read) continue;
    uris.add(uri);
    entries.push({ uri, read });
  }
  const stored = new Map<string, PreparedBundleImage>();
  let total = 0;
  const prepareImage = async (bytes: Buffer): Promise<PreparedRisuAsset | null> => {
    try {
      const supported =
        bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        (bytes[0] === 255 && bytes[1] === 216) ||
        bytes.toString('ascii', 0, 4) === 'RIFF' ||
        bytes.toString('ascii', 4, 8) === 'ftyp' ||
        ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
      if (!supported) throw new HttpError(400, 'Unsupported image');
      const image = await processImage(bytes);
      if (image.bytes.length > 64 * 1024 * 1024)
        throw new HttpError(400, 'Prepared image too large');
      const descriptor: PreparedRisuAsset = { hash: image.hash, mime: image.mime };
      if (!stored.has(image.hash)) {
        total += image.bytes.length;
        if (total > RISU_IMPORT_MAX_PREPARED_BYTES)
          throw new AppError(413, 'RISU_IMPORT_IMAGES_TOO_LARGE', {
            maxBytes: RISU_IMPORT_MAX_PREPARED_BYTES,
          });
        const path = join(input.directory, `${image.hash}.image`);
        writeFileSync(path, image.bytes, { flag: 'wx' });
        stored.set(image.hash, {
          ...descriptor,
          path,
          bytes: image.bytes.length,
          ...(image.generationMeta ? { generationMeta: image.generationMeta } : {}),
        });
      }
      return descriptor;
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode === 413) throw error;
      return null;
    }
  };
  const bySource = new Map<string, Promise<PreparedRisuAsset | null>>();
  const results: (PreparedRisuAsset | null)[] = new Array(entries.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: Math.min(IMAGE_PROCESSING_SLOTS, entries.length) }, async () => {
      while (!failure && next < entries.length) {
        const index = next++;
        try {
          const bytes = entries[index].read();
          const hash = createHash('sha256').update(bytes).digest('hex');
          let pending = bySource.get(hash);
          if (!pending) {
            pending = prepareImage(bytes);
            bySource.set(hash, pending);
          }
          results[index] = await pending;
        } catch (error) {
          failure ??= { error };
        }
      }
    })
  );
  if (failure) throw failure.error;
  const preparedAssets = new Map(entries.map((entry, index) => [entry.uri, results[index]]));
  const images = new Map<string, PreparedBundleImage>();
  for (const descriptor of results)
    if (descriptor && !images.has(descriptor.hash))
      images.set(descriptor.hash, stored.get(descriptor.hash)!);
  const analyzed = analyzeNativeRisuImport(card, preparedAssets);
  const { members, ...cardMetadata } = card;
  writeFileSync(
    join(input.directory, 'input.json'),
    JSON.stringify({
      card: cardMetadata,
      memberKeys: [...members.keys()],
      assets: [...preparedAssets],
    }),
    { flag: 'wx' }
  );
  const manifest: PreparedRisuImport = {
    version: 2,
    requestedKind: input.kind,
    id: input.id,
    createdAt: Date.now(),
    sourceName: input.name,
    sourceHash: card.hash,
    file: analyzed.file,
    preview: { ...analyzed.preview, preparedId: input.id },
    images: [...images.values()],
    transferDigest: bundleDigest(analyzed.file),
  };
  writeFileSync(join(input.directory, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx' });
  for (const entry of readdirSync(input.directory)) {
    if (entry === 'manifest.json' || entry === 'input.json' || /^[a-f0-9]{64}\.image$/u.test(entry))
      continue;
    const path = join(input.directory, entry);
    if (statSync(path).isFile()) rmSync(path);
  }
}
