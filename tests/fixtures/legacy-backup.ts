import type { NativeTransferFile, NativeTransferImage } from '../../core/native-transfer.js';
import type { Store } from '../../server/store.js';
import { captureResourceBundle } from '../../server/library/resource-bundle.js';
import { readImage } from '../../server/illustration/image-storage.js';
import { readMediaBlob } from '../../server/library/package-media.js';

function encodedImage(db: Store['db'], hash: string): NativeTransferImage {
  const image = readImage(db, hash);
  return { id: hash, revision: 1, hash, mime: image.mime, base64: image.bytes.toString('base64') };
}

export function legacyResourceBundleFixture(
  store: Store,
  items: { kind: 'content' | 'prompt-preset'; id: string }[]
): NativeTransferFile {
  const { media: rawMedia, ...metadata } = captureResourceBundle(store, items, 'preserve');
  return {
    ...metadata,
    images: metadata.images.map((image) => encodedImage(store.db, image.hash)),
    ...(rawMedia
      ? {
          media: rawMedia.map((m) => ({
            ...m,
            base64: readMediaBlob(store.db, m.hash).bytes.toString('base64'),
          })),
        }
      : {}),
  };
}
