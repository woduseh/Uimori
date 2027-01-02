import { expect, test } from 'vitest';
import sharp from 'sharp';
import { crc32 } from 'node:zlib';
import type { Store } from '../server/store.js';
import type { Content, LegacyRisuContent, PromptPreset } from '../core/product.js';
import { asLegacyContent } from './fixtures/native-content.js';
import Fastify from 'fastify';
import {
  exportRisuContent,
  exportRisuPrompt,
  risuExportRoutes,
} from '../server/risu/risu-export.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import {
  exportJson,
  writeEmbeddedRisuModule,
  writeRisuZip,
} from '../server/risu/risu-export-codec.js';
import { analyzeNativeRisuImport } from '../server/risu/risu-native-import.js';
import { cardZip, readCharacterCard } from '../server/risu/character-card-file.js';
import { readRisuPresetFile } from '../server/risu/risu-preset-file.js';
import { putImageBlob, putValidatedImageBlob } from '../server/illustration/package-images.js';
import { decodeRPack, encodeRPack } from '../server/risu/compat/rpack.js';
import { prepareRisuImport, applyRisuImport } from '../server/risu/risu-import.js';
import { prepareStoredRisuImport } from '../server/risu/risu-import-prepared.js';
import { readImage } from '../server/illustration/image-storage.js';
import {
  addNativeRisuImage,
  removeNativeRisuImage,
  replaceNativeRisuImage,
} from '../core/risu-native-assets.js';
import { createTestStore } from './fixtures/story.js';
import {
  maxPackageImages,
  remainingPackageImages,
} from '../web/features/library/package-image-upload.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJr0AAAAASUVORK5CYII=',
  'base64'
);
const source = (bytes: Buffer, name = 'source.charx') => ({
  name,
  base64: bytes.toString('base64'),
});
function pngTextChunk(key: string, value: string) {
  const data = Buffer.from(`${key}\0${value}`),
    header = Buffer.alloc(8),
    footer = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  header.write('tEXt', 4);
  footer.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])));
  return Buffer.concat([header, data, footer]);
}
const card = () => ({
  name: '원본 카드',
  description: '{{char}} ORIGINAL',
  first_mes: 'Original greeting',
  alternate_greetings: ['Alternate {{user}}'],
  creator_notes: 'Creator note',
  personality: 'legacy personality',
  scenario: 'legacy scenario',
  system_prompt: 'legacy system',
  post_history_instructions: 'Global {{original}}',
  mes_example: '{{user}}: example',
  assets: [
    {
      name: 'main',
      type: 'icon',
      uri: 'embeded://assets/원본.png',
      ext: 'png',
      custom: 'retained',
    },
  ],
  character_book: { entries: [{ name: 'inline', content: 'stale inline', constant: true }] },
  extensions: {
    risuai: {
      lowLevelAccess: true,
      defaultVariables: 'stage=first',
      customScripts: [],
      triggerscript: [],
      license: 'legacy',
    },
    active: { preserved: true },
  },
  unknown_active: { nested: ['retained', true, null] },
});
function imported(store: Store, data = card(), module?: Record<string, unknown>) {
  const files = new Map([
    ['card.json', exportJson({ spec: 'chara_card_v3', spec_version: '3.0', data })],
    ['assets/원본.png', png],
  ]);
  if (module)
    files.set(
      'module.risum',
      writeEmbeddedRisuModule(
        module,
        Array.isArray(module.assets) ? module.assets.map(() => png) : []
      )
    );
  const result = analyzeNativeRisuImport(readCharacterCard(source(writeRisuZip(files))));
  for (const image of result.file.images) putValidatedImageBlob(store.product, image);
  const { id: _id, revision: _revision, ...body } = result.file.contents[0].source;
  return store.product.content(body) as import('../core/product.js').LegacyRisuContent;
}

test.each([
  ['json', 'bot', true],
  ['charx', 'bot', true],
  ['json', 'persona', false],
  ['charx', 'persona', false],
] as const)(
  'preserves raw onboarding through %s import as %s, edits and CHARX export',
  async (format, role, enabled) => {
    const store = createTestStore();
    const onboarding = {
      enabled,
      mode: 'html',
      html: '  <p>{{getvar::route}}</p>\n',
      floatingButtonHTML: '<b>시작</b>',
      questions: [{ type: 'text', varName: 'route', custom: { future: [null, false] } }],
      unknownField: 'keep me',
    };
    const json = exportJson({
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: { name: '시작 설정', description: '설명', extensions: { risuai: { onboarding } } },
    });
    const input =
      format === 'json'
        ? source(json, 'bot.json')
        : source(writeRisuZip(new Map([['card.json', json]])));
    const preview = prepareRisuImport({ source: input, kind: role });
    const result = await applyRisuImport(store, {
      source: input,
      kind: role,
      digest: preview.digest,
      allowPartial: false,
      createChat: false,
      idempotencyKey: 'onboarding-' + format,
    });
    const saved = asLegacyContent(store.product.stored('content', result.receipt.items[0].id));
    const { id, revision, kind, description, text, loading, relatedIds } = saved;
    const edited = store.product.content(
      {
        kind,
        title: '수정한 제목',
        description,
        text,
        loading,
        relatedIds,
        expectedRevision: revision,
        package: saved.package,
      },
      id
    );
    const output = exportRisuContent(store.product, edited);
    const data = JSON.parse(cardZip(output.bytes).get('card.json')!().toString()).data;
    expect(data.extensions.risuai.onboarding).toEqual(onboarding);
  }
);

// https://github.com/kwaroran/character-card-spec-v3/blob/f3a86af019fbd99f788f7a1155f399655b34ab35/SPEC_V3.md#assets (2026-11-20):
// assets is an array or undefined; only when it is undefined MUST an app behave as if it were
// [{ type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' }].
test.each([false, true])(
  'PNG cover survives preparation, storage and CHARX export with explicit empty assets=%s',
  async (emptyAssets) => {
    const store = createTestStore();
    const cover = await sharp({
      create: { width: 2, height: 2, channels: 4, background: '#aa7799' },
    })
      .png()
      .toBuffer();
    const data = {
      name: 'PNG cover',
      description: 'Authored description',
      ...(emptyAssets ? { assets: [] } : {}),
    };
    const metadata = pngTextChunk(
      'ccv3',
      Buffer.from(JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data })).toString(
        'base64'
      )
    );
    const input = source(
      Buffer.concat([cover.subarray(0, -12), metadata, cover.subarray(-12)]),
      'cover.png'
    );
    const preview = await prepareStoredRisuImport(store.path, { source: input });
    expect(preview.summary.images).toBe(emptyAssets ? 0 : 1);
    const result = await applyRisuImport(store, {
      source: input,
      preparedId: preview.preparedId,
      digest: preview.digest,
      allowPartial: false,
      createChat: false,
      idempotencyKey: 'png-default-cover',
    });
    const saved = store.product.stored(
      'content',
      result.receipt.items[0].id
    ) as import('../core/product.js').LegacyRisuContent;
    const files = cardZip(exportRisuContent(store.product, saved).bytes);
    const exported = JSON.parse(files.get('card.json')!().toString()).data;
    expect(exported.description).toBe(data.description);
    if (emptyAssets) {
      expect(saved.package.portraitImageId).toBeUndefined();
      expect(exported.assets).toEqual([]);
    } else {
      const portrait = saved.package.images!.find(
        (image) => image.id === saved.package.portraitImageId
      )!;
      expect(portrait).toBeDefined();
      expect(exported.assets).toEqual([
        { type: 'icon', name: 'main', ext: 'png', uri: 'embeded://__png_cover__.png' },
      ]);
      expect(files.get('__png_cover__.png')!()).toEqual(
        readImage(store.db, portrait.blobHash).bytes
      );
    }
  }
);

// https://github.com/kwaroran/character-card-spec-v3/blob/f3a86af019fbd99f788f7a1155f399655b34ab35/SPEC_V3.md#pngapng (2026-11-20):
// extra PNG/APNG assets are tEXt chunks named `chara-ext-asset_:{path}` holding base64 data, addressed as `__asset:{path}`.
test.each([false, true])(
  'named PNG attachment paths preserve bytes through CHARX export or reject duplicate keys=%s',
  async (duplicate) => {
    const store = createTestStore();
    const cover = await sharp({
      create: { width: 2, height: 2, channels: 4, background: '#bb7788' },
    })
      .png()
      .toBuffer();
    const attachment = await sharp({
      create: { width: 2, height: 2, channels: 4, background: '#7788bb' },
    })
      .webp()
      .toBuffer();
    const data = {
      name: 'Named PNG attachment',
      description: '{{raw::scene}}',
      assets: [
        { type: 'icon', name: 'main', ext: 'png', uri: 'ccdefault:' },
        { type: 'x-risu-asset', name: 'scene', ext: 'webp', uri: '__asset:images/scene.webp' },
      ],
    };
    const metadata = pngTextChunk(
      'ccv3',
      Buffer.from(JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data })).toString(
        'base64'
      )
    );
    const assetChunk = pngTextChunk(
      'chara-ext-asset_:images/scene.webp',
      attachment.toString('base64')
    );
    const input = source(
      Buffer.concat([
        cover.subarray(0, -12),
        metadata,
        assetChunk,
        ...(duplicate ? [assetChunk] : []),
        cover.subarray(-12),
      ]),
      'named-attachment.png'
    );
    if (duplicate) {
      await expect(prepareStoredRisuImport(store.path, { source: input })).rejects.toThrow(
        'RISU_IMPORT_INVALID_FILE'
      );
      return;
    }
    const preview = await prepareStoredRisuImport(store.path, { source: input });
    expect(preview.summary.images).toBe(2);
    const result = await applyRisuImport(store, {
      source: input,
      preparedId: preview.preparedId,
      digest: preview.digest,
      allowPartial: false,
      createChat: false,
      idempotencyKey: 'png-named-attachment',
    });
    const saved = store.product.stored(
      'content',
      result.receipt.items[0].id
    ) as import('../core/product.js').LegacyRisuContent;
    const files = cardZip(exportRisuContent(store.product, saved).bytes);
    const exported = JSON.parse(files.get('card.json')!().toString()).data;
    expect(exported.description).toBe(data.description);
    const asset = exported.assets.find((entry: { name: string }) => entry.name === 'scene');
    expect(asset).toEqual({ ...data.assets[1], uri: 'embeded://__png_asset__/1.bin' });
    expect(files.get(asset.uri.slice('embeded://'.length))!()).toEqual(attachment);
  }
);

test('CHARX icon/main takes precedence over other main assets on either side', async () => {
  const store = createTestStore();
  const image = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#7788aa' },
  })
    .png()
    .toBuffer();
  const assets = ['background', 'icon', 'x-risu-asset'].map((type) => ({
    type,
    name: 'main',
    ext: 'png',
    uri: `embeded://assets/${type}.png`,
  }));
  const input = source(
    writeRisuZip(
      new Map([
        [
          'card.json',
          exportJson({
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: { name: 'Asset roles', description: 'Preserve roles', assets },
          }),
        ],
        ...assets.map((asset) => [asset.uri.slice('embeded://'.length), image] as const),
      ])
    )
  );
  const preview = prepareRisuImport({ source: input });
  const result = await applyRisuImport(store, {
    source: input,
    digest: preview.digest,
    allowPartial: false,
    createChat: false,
    idempotencyKey: 'charx-icon-role',
  });
  const saved = asLegacyContent(store.product.stored('content', result.receipt.items[0].id));
  expect(
    saved.package.nativeRisu.assets.find((asset) => asset.imageId === saved.package.portraitImageId)
      ?.uri
  ).toBe('embeded://assets/icon.png');
  const exported = JSON.parse(
    cardZip(exportRisuContent(store.product, saved).bytes).get('card.json')!().toString()
  ).data;
  expect(exported.assets).toEqual(assets);
});

test('new saved image and changed representative image export with portable asset names', () => {
  const store = createTestStore(),
    saved = imported(store);
  const blob = putImageBlob(store.product, {
    mime: 'image/png',
    base64: Buffer.concat([png, Buffer.from('portrait')]).toString('base64'),
  });
  const portraitBytes = Buffer.from(blob.base64, 'base64');
  saved.package.images!.push({
    id: 'new-image',
    title: '새 이미지',
    description: '',
    blobHash: blob.hash,
    mime: blob.mime,
    allowedUse: 'both',
  });
  saved.package.portraitImageId = 'new-image';
  const output = exportRisuContent(store.product, saved);
  const read = readCharacterCard(source(output.bytes));
  const assets = (read.nativeCard as Record<string, unknown>).assets as {
    name: string;
    uri: string;
    type: string;
    ext: string;
  }[];
  expect(assets.filter((entry) => entry.name === 'main')).toEqual([
    { type: 'icon', name: 'main', uri: 'embeded://assets/icon/image/main.png', ext: 'png' },
  ]);
  expect(assets[0]).toEqual({
    type: 'icon',
    name: 'main',
    uri: 'embeded://assets/icon/image/main.png',
    ext: 'png',
  });
  expect(assets.find((entry) => entry.name === '새 이미지')).toEqual({
    type: 'x-risu-asset',
    name: '새 이미지',
    uri: 'embeded://assets/uimori/new-image.png',
    ext: 'png',
  });
  const archive = cardZip(output.bytes);
  expect(archive.has('assets/원본.png')).toBe(false);
  expect(archive.get('assets/icon/image/main.png')!()).toEqual(portraitBytes);
  expect(archive.get('assets/uimori/new-image.png')!()).toEqual(portraitBytes);
});

test('changing portraitImageId to an existing card asset replaces standard icon/main cleanly and roundtrips', async () => {
  const store = createTestStore();
  const oldIcon = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#aa2233' },
  })
    .png()
    .toBuffer();
  const newPortrait = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#22aa77' },
  })
    .webp()
    .toBuffer();
  const files = new Map([
    [
      'card.json',
      exportJson({
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
          name: 'Portrait switch',
          description: 'Switch main icon to an existing x-risu-asset',
          assets: [
            {
              type: 'icon',
              name: 'main',
              ext: 'png',
              uri: 'embeded://assets/icon/image/main.png',
            },
            {
              type: 'x-risu-asset',
              name: 'scene_portrait',
              ext: 'webp',
              uri: 'embeded://assets/other/image/scene_portrait.webp',
            },
          ],
        },
      }),
    ],
    ['assets/icon/image/main.png', oldIcon],
    ['assets/other/image/scene_portrait.webp', newPortrait],
  ]);
  const importedResult = analyzeNativeRisuImport(readCharacterCard(source(writeRisuZip(files))));
  for (const image of importedResult.file.images) putValidatedImageBlob(store.product, image);
  const { id: _id, revision: _revision, ...body } = importedResult.file.contents[0].source;
  const saved = store.product.content(body) as LegacyRisuContent;

  const sceneImage = saved.package.images!.find((image) => image.title === 'scene_portrait')!;
  saved.package.portraitImageId = sceneImage.id;

  const output = exportRisuContent(store.product, saved);
  const archive = cardZip(output.bytes);
  const exportedAssets = JSON.parse(archive.get('card.json')!().toString()).data.assets as {
    type: string;
    name: string;
    ext: string;
    uri: string;
  }[];

  expect(exportedAssets.filter((entry) => entry.name === 'main')).toEqual([
    {
      type: 'icon',
      name: 'main',
      ext: 'webp',
      uri: 'embeded://assets/icon/image/main.webp',
    },
  ]);
  expect(exportedAssets[0]).toEqual({
    type: 'icon',
    name: 'main',
    ext: 'webp',
    uri: 'embeded://assets/icon/image/main.webp',
  });
  expect(exportedAssets[1]).toEqual({
    type: 'x-risu-asset',
    name: 'scene_portrait',
    ext: 'webp',
    uri: 'embeded://assets/other/image/scene_portrait.webp',
  });
  expect(archive.has('assets/icon/image/main.png')).toBe(false);
  expect([...archive.keys()].filter((key) => key.startsWith('assets/icon/image/main.'))).toEqual([
    'assets/icon/image/main.webp',
  ]);
  expect(archive.get('assets/icon/image/main.webp')!()).toEqual(newPortrait);
  expect(archive.get('assets/other/image/scene_portrait.webp')!()).toEqual(newPortrait);

  const reimported = analyzeNativeRisuImport(readCharacterCard(source(output.bytes)));
  const reimportedPkg = asLegacyContent(reimported.file.contents[0].source).package!;
  const reimportedPortrait = reimportedPkg.images!.find(
    (image) => image.id === reimportedPkg.portraitImageId
  )!;
  expect(reimportedPortrait.blobHash).toBe(sceneImage.blobHash);
  expect(reimportedPkg.images!.some((image) => image.title === 'scene_portrait')).toBe(true);
});

test('portrait-only upload named main and shared old icon path export without duplicate main or stale icon files', async () => {
  const store = createTestStore();
  const oldIconWebp = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#993355' },
  })
    .webp()
    .toBuffer();
  const uploadedPortrait = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#3366aa' },
  })
    .webp()
    .toBuffer();

  const sharedFiles = new Map([
    [
      'card.json',
      exportJson({
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
          name: 'Shared icon slot',
          description: 'Old icon bytes are also referenced by cover_art',
          assets: [
            {
              type: 'icon',
              name: 'main',
              ext: 'png',
              uri: 'embeded://assets/icon/image/main.png',
            },
            {
              type: 'x-risu-asset',
              name: 'cover_art',
              ext: 'png',
              uri: 'embeded://assets/Icon/Image/Main.png',
            },
          ],
        },
      }),
    ],
    ['assets/icon/image/main.png', oldIconWebp],
    ['assets/Icon/Image/Main.png', oldIconWebp],
  ]);
  const sharedImport = analyzeNativeRisuImport(
    readCharacterCard(source(writeRisuZip(sharedFiles)))
  );
  for (const image of sharedImport.file.images) putValidatedImageBlob(store.product, image);
  const { id: _id, revision: _revision, ...sharedBody } = sharedImport.file.contents[0].source;
  const saved = store.product.content(sharedBody) as LegacyRisuContent;

  const uploadedBlob = putImageBlob(store.product, {
    mime: 'image/webp',
    base64: uploadedPortrait.toString('base64'),
  });
  saved.package.images!.push({
    id: 'profile-upload',
    title: 'main',
    description: '',
    blobHash: uploadedBlob.hash,
    mime: uploadedBlob.mime,
    allowedUse: 'profile',
  });
  saved.package.portraitImageId = 'profile-upload';

  const output = exportRisuContent(store.product, saved);
  const archive = cardZip(output.bytes);
  const exportedAssets = JSON.parse(archive.get('card.json')!().toString()).data.assets as {
    type: string;
    name: string;
    ext: string;
    uri: string;
  }[];

  expect(exportedAssets.filter((entry) => entry.name === 'main')).toEqual([
    {
      type: 'icon',
      name: 'main',
      ext: 'webp',
      uri: 'embeded://assets/icon/image/main.webp',
    },
  ]);
  expect(archive.has('assets/icon/image/main.png')).toBe(false);
  expect(archive.has('assets/Icon/Image/Main.png')).toBe(false);
  expect(archive.get('assets/icon/image/main.webp')!()).toEqual(uploadedPortrait);

  const coverArt = exportedAssets.find((entry) => entry.name === 'cover_art')!;
  expect(coverArt.type).toBe('x-risu-asset');
  expect(coverArt.ext).toBe('webp');
  expect(coverArt.uri).toMatch(/^embeded:\/\/assets\/uimori\/.+\.webp$/u);
  expect(archive.get(coverArt.uri.slice('embeded://'.length))!()).toEqual(oldIconWebp);

  const noIconFiles = new Map([
    [
      'card.json',
      exportJson({
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
          name: 'No initial icon',
          description: 'Card without an initial icon/main entry',
          assets: [
            {
              type: 'x-risu-asset',
              name: 'bg',
              ext: 'png',
              uri: 'embeded://assets/bg.png',
            },
          ],
        },
      }),
    ],
    ['assets/bg.png', oldIconWebp],
  ]);
  const noIconImport = analyzeNativeRisuImport(
    readCharacterCard(source(writeRisuZip(noIconFiles)))
  );
  for (const image of noIconImport.file.images) putValidatedImageBlob(store.product, image);
  const { id: _id2, revision: _revision2, ...noIconBody } = noIconImport.file.contents[0].source;
  const noIconSaved = store.product.content(noIconBody) as LegacyRisuContent;
  noIconSaved.package.images!.push({
    id: 'added-portrait',
    title: 'cover',
    description: '',
    blobHash: uploadedBlob.hash,
    mime: uploadedBlob.mime,
    allowedUse: 'profile',
  });
  noIconSaved.package.portraitImageId = 'added-portrait';

  const noIconExport = exportRisuContent(store.product, noIconSaved);
  const noIconArchive = cardZip(noIconExport.bytes);
  const noIconAssets = JSON.parse(noIconArchive.get('card.json')!().toString()).data.assets as {
    type: string;
    name: string;
    ext: string;
    uri: string;
  }[];
  expect(noIconAssets).toEqual([
    {
      type: 'icon',
      name: 'main',
      ext: 'webp',
      uri: 'embeded://assets/icon/image/main.webp',
    },
    {
      type: 'x-risu-asset',
      name: 'bg',
      ext: 'png',
      uri: 'embeded://assets/bg.png',
    },
  ]);
  expect(noIconArchive.get('assets/icon/image/main.webp')!()).toEqual(uploadedPortrait);
  const reimportedNoIcon = analyzeNativeRisuImport(readCharacterCard(source(noIconExport.bytes)));
  const reimportedNoIconPkg = asLegacyContent(reimportedNoIcon.file.contents[0].source).package!;
  expect(
    reimportedNoIconPkg.images!.find((image) => image.id === reimportedNoIconPkg.portraitImageId)
      ?.blobHash
  ).toBe(uploadedBlob.hash);
});

test('Risu image batches share the package cap and replacement still works at capacity', () => {
  const { package: pkg } = imported(createTestStore());
  const image = pkg.images![0]!;
  expect(maxPackageImages).toBe(12_288);
  expect(remainingPackageImages(2_000)).toBe(10_288);
  const images = Array.from({ length: maxPackageImages - 2 }, (_, i) => ({
    ...image,
    id: String(i),
  }));
  expect(remainingPackageImages(images.length)).toBe(2);
  const next = addNativeRisuImage({ ...pkg, images }, { ...image, id: 'first' });
  expect(() => addNativeRisuImage(next, { ...image, id: 'first' })).toThrow();
  const full = addNativeRisuImage(next, { ...image, id: 'second' });
  expect(remainingPackageImages(full.images!.length)).toBe(0);
  expect(() => addNativeRisuImage(full, { ...image, id: 'third' })).toThrow();
  expect(replaceNativeRisuImage(full, 'second', image).images).toHaveLength(maxPackageImages);
});

test('native asset edits export replaced bytes and a removed module asset without renumbering surviving draft URIs', () => {
  const store = createTestStore();
  const saved = imported(store, card(), {
    name: 'module',
    assets: [
      ['first', 'path-a', 'png'],
      ['second', 'path-b', 'png'],
    ],
    lorebook: [],
    regex: [],
    trigger: [],
  });
  const first = saved.package.nativeRisu.assets.find((asset) => asset.name === 'first')!;
  const second = saved.package.nativeRisu.assets.find((asset) => asset.name === 'second')!;
  const blob = putImageBlob(store.product, {
    mime: 'image/png',
    base64: Buffer.concat([png, Buffer.from('new bytes')]).toString('base64'),
  });
  const upload = {
    id: 'new',
    title: 'new',
    description: '',
    blobHash: blob.hash,
    mime: blob.mime,
    allowedUse: 'both' as const,
  };
  saved.package = removeNativeRisuImage(saved.package, first.imageId);
  saved.package = replaceNativeRisuImage(saved.package, second.imageId, upload);
  saved.package = addNativeRisuImage(saved.package, upload);
  expect(
    saved.package.nativeRisu.assets.find((asset) => asset.imageId === second.imageId)?.uri
  ).toBe(second.uri);
  const exported = exportRisuContent(store.product, saved);
  const reimported = analyzeNativeRisuImport(readCharacterCard(source(exported.bytes)));
  const native = asLegacyContent(reimported.file.contents[0].source).package!.nativeRisu;
  expect(native.module!.assets).toEqual([['second', 'path-b', 'png']]);
  expect(native.assets.some((asset) => asset.name === 'first')).toBe(false);
  expect(native.assets.some((asset) => asset.name === 'new')).toBe(true);
  expect(reimported.file.images.some((image) => image.hash === blob.hash)).toBe(true);
});

test('export rejects unsafe embedded paths while omitting unimported embedded assets', () => {
  const store = createTestStore(),
    saved = imported(store);
  for (const uri of ['embeded://../outside.png', 'C:/local.png']) {
    const edited = structuredClone(saved);
    (edited.package.nativeRisu.card.assets as { uri: string }[])[0].uri = uri;
    edited.package.nativeRisu.assets[0].uri = uri;
    expect(() => exportRisuContent(store.product, edited)).toThrow(/RISU_EXPORT_ASSET/);
  }
  const withUnimported = structuredClone(saved);
  (
    withUnimported.package.nativeRisu.card.assets as { uri: string; name: string; type: string }[]
  ).push({
    type: 'x-risu-asset',
    name: 'bgm',
    uri: 'embeded://audio/bgm.mp3',
  });
  expect(() => exportRisuContent(store.product, withUnimported)).not.toThrow();
});

test('exporting from a screen that still shows a deleted resource answers a revision conflict', async () => {
  const store = createTestStore(),
    saved = imported(store);
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) =>
    reply
      .code((error as { statusCode?: number }).statusCode ?? 500)
      .send({ code: (error as { code?: string }).code ?? (error as Error).message })
  );
  risuExportRoutes(app, store);
  deleteLibraryItem(store, 'content', saved.id, { expectedRevision: saved.revision });
  const response = await app.inject({
    method: 'GET',
    url: `/api/content/${saved.id}/risu-export?expectedRevision=${saved.revision}`,
  });
  await app.close();
  expect(response.statusCode).toBe(409);
  expect(response.json()).toEqual({ code: 'REVISION_CONFLICT' });
});

test('export rejects changed stored image bytes before returning an archive', () => {
  const store = createTestStore(),
    saved = imported(store);
  const hash = saved.package.images![0].blobHash;
  store.db
    .prepare('UPDATE image_blobs SET bytes=? WHERE hash=?')
    .run(Buffer.concat([png, Buffer.from('unexpected change')]), hash);
  expect(() => exportRisuContent(store.product, saved)).toThrow('RISU_EXPORT_ASSET_UNAVAILABLE');
});

test('large imported images export and reimport within the same ZIP and module budgets', async () => {
  const store = createTestStore();
  const small = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#123456' } })
    .webp()
    .toBuffer();
  // https://developers.google.com/speed/webp/docs/riff_container#unknown_chunks (2026-11-20):
  // readers SHOULD ignore unknown chunks and writers SHOULD preserve them in their original order.
  const images = [1, 2].map((fill) => {
    const chunk = Buffer.alloc(8),
      padding = Buffer.alloc(33 * 1024 * 1024, fill);
    chunk.write('JUNK');
    chunk.writeUInt32LE(padding.length, 4);
    const bytes = Buffer.concat([small, chunk, padding]);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    return bytes;
  });
  const data = {
    name: 'Large image material',
    description: '',
    assets: images.map((_, index) => ({
      name: index === 0 ? 'main' : `image-${index}`,
      uri: `embeded://assets/${index}.webp`,
      type: index === 0 ? 'icon' : 'other',
      ext: 'webp',
    })),
  };
  const files = new Map([
    ['card.json', exportJson({ spec: 'chara_card_v3', data })],
    ...images.map((bytes, index): [string, Buffer] => [`assets/${index}.webp`, bytes]),
  ]);
  const container = writeRisuZip(files);
  const input = { name: 'large.charx', uploadId: 'large-memory-fixture' };
  const preview = prepareRisuImport({ source: input }, () => container);
  const applied = await applyRisuImport(
    store,
    {
      source: input,
      digest: preview.digest,
      allowPartial: false,
      idempotencyKey: 'large-roundtrip',
    },
    () => container
  );
  const saved = asLegacyContent(store.product.stored('content', applied.receipt.items[0].id));
  const exported = exportRisuContent(store.product, saved);
  const read = readCharacterCard(
    { name: exported.filename, uploadId: 'exported-memory-fixture' },
    undefined,
    () => exported.bytes
  );
  const reimported = analyzeNativeRisuImport(read);
  expect(reimported.preview.summary.images).toBe(2);
  expect(reimported.file.images.map((image) => image.hash)).toEqual(
    saved.package.images!.map((image) => image.blobHash)
  );
  const members = cardZip(exported.bytes);
  for (const [index, image] of images.entries())
    expect(members.get(`assets/${index}.webp`)?.().equals(image)).toBe(true);
  const module = writeEmbeddedRisuModule(
    {
      name: 'Large standalone module',
      assets: images.map((_, index) => [`image-${index}`, '', 'webp']),
    },
    images
  );
  const moduleInput = readCharacterCard(
    { name: 'large.risum', uploadId: 'module-memory-fixture' },
    undefined,
    () => module
  );
  expect(analyzeNativeRisuImport(moduleInput).preview.summary.images).toBe(2);
});

function importedModule(store: Store, name: string, extra: Record<string, unknown> = {}) {
  const input = writeEmbeddedRisuModule(
    { name, description: '', lorebook: [], regex: [], trigger: [], ...extra },
    Array.isArray(extra.assets) ? extra.assets.map(() => png) : []
  );
  const result = analyzeNativeRisuImport(readCharacterCard(source(input, `${name}.risum`)));
  for (const image of result.file.images) putValidatedImageBlob(store.product, image);
  const { id: _id, revision: _revision, ...body } = result.file.contents[0].source;
  return store.product.content(body) as import('../core/product.js').LegacyRisuContent;
}

test('standalone RISUM preserves authored fields, scripts and asset bytes through binary import', () => {
  const store = createTestStore();
  const saved = importedModule(store, 'module', {
    assets: [['scene', '', 'png']],
    namespace: 'scope',
    lowLevelAccess: true,
    trigger: [{ type: 'start', effect: [] }],
    customModuleToggle: 'x=X',
  });
  const before = structuredClone(saved);
  const output = exportRisuContent(store.product, saved);
  expect(output.filename).toBe('module.risum');
  const read = readCharacterCard(source(output.bytes, output.filename));
  expect(read.nativeModule).toMatchObject(before.package.nativeRisu.module!);
  expect(analyzeNativeRisuImport(read).file.images[0].base64).toBe(png.toString('base64'));
  expect(saved).toEqual(before);
});

test('standalone RISUM exports portraitImageId into module.icon without leaking profile-only uploads into module assets', async () => {
  const store = createTestStore();
  const saved = importedModule(store, 'iconless', {
    assets: [['scene', '', 'png']],
  });
  const abandoned = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#774422' },
  })
    .webp()
    .toBuffer();
  const activePortrait = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#2277bb' },
  })
    .webp()
    .toBuffer();
  const abandonedBlob = putImageBlob(store.product, {
    mime: 'image/webp',
    base64: abandoned.toString('base64'),
  });
  const activeBlob = putImageBlob(store.product, {
    mime: 'image/webp',
    base64: activePortrait.toString('base64'),
  });
  saved.package.images!.push(
    {
      id: 'abandoned-profile',
      title: 'scene',
      description: '',
      blobHash: abandonedBlob.hash,
      mime: abandonedBlob.mime,
      allowedUse: 'profile',
    },
    {
      id: 'active-profile',
      title: 'cover',
      description: '',
      blobHash: activeBlob.hash,
      mime: activeBlob.mime,
      allowedUse: 'profile',
    }
  );
  saved.package.portraitImageId = 'active-profile';

  const output = exportRisuContent(store.product, saved);
  const read = readCharacterCard(source(output.bytes, output.filename));
  expect(read.nativeModule?.assets).toEqual([['scene', '', 'png']]);
  expect(read.nativeModule?.icon).toBe(
    `data:image/webp;base64,${activePortrait.toString('base64')}`
  );

  const reimported = analyzeNativeRisuImport(read);
  const reimportedPkg = asLegacyContent(reimported.file.contents[0].source).package!;
  expect(
    reimportedPkg.images!.find((image) => image.id === reimportedPkg.portraitImageId)?.blobHash
  ).toBe(activeBlob.hash);
  expect(reimportedPkg.images!.some((image) => image.blobHash === abandonedBlob.hash)).toBe(false);
});

test('an edited module background stays where RisuAI reads it through export and reimport', () => {
  const store = createTestStore();
  const saved = importedModule(store, 'styled', { backgroundEmbedding: '<style>.a{}</style>' });
  const { id, revision, kind, title, description, text, loading, relatedIds } = saved;
  const module = { ...saved.package.nativeRisu.module, backgroundEmbedding: '<b>{{char}}</b>' };
  const edited = store.product.content(
    {
      kind,
      title,
      description,
      text,
      loading,
      relatedIds,
      expectedRevision: revision,
      package: { ...saved.package, nativeRisu: { ...saved.package.nativeRisu, module } },
    },
    id
  ) as Content;
  const output = exportRisuContent(store.product, edited);
  const read = readCharacterCard(source(output.bytes, output.filename));
  expect(read.nativeModule?.backgroundEmbedding).toBe('<b>{{char}}</b>');
  expect(read.nativeCard).toEqual({});
  const reimported = asLegacyContent(analyzeNativeRisuImport(read).file.contents[0].source);
  expect(reimported.package?.nativeRisu.module).toMatchObject(module);
});

test.each([false, true])(
  'individual Risu export preserves own source and linked data without bundling standalone=%s',
  (standalone) => {
    const store = createTestStore();
    const saved = standalone
      ? importedModule(store, 'own', { lorebook: [{ key: 'own', content: 'own module lore' }] })
      : imported(store, card(), { lorebook: [{ key: 'own', content: 'own embedded lore' }] });
    const dependency = importedModule(store, 'dependency', {
      namespace: 'separate-scope',
      assets: [['main', '', 'png']],
      lorebook: [{ key: 'linked', content: 'LINKED_ONLY' }],
      trigger: [{ type: 'start', effect: [] }],
      lowLevelAccess: false,
    });
    saved.package.modules = [{ id: dependency.id, revision: dependency.revision }];
    const before = structuredClone(saved);
    const linkedBefore = store.product.stored('content', dependency.id);
    const exported = exportRisuContent(store.product, saved);
    const read = readCharacterCard(source(exported.bytes, exported.filename));
    expect(read.nativeModule).toMatchObject(before.package.nativeRisu.module!);
    expect(JSON.stringify(read.nativeModule)).not.toContain('LINKED_ONLY');
    if (!standalone) {
      expect((read.nativeCard as Record<string, unknown>).description).toBe(
        before.package.nativeRisu.card.description
      );
      expect(cardZip(exported.bytes).size).toBe(3);
    }
    expect(saved).toEqual(before);
    expect(store.product.stored('content', dependency.id)).toEqual(linkedBefore);
    saved.package.modules = [{ id: 'missing-linked-resource', revision: 1 }];
    expect(exportRisuContent(store.product, saved).bytes).toEqual(exported.bytes);
  }
);

test('saving and exporting a historical RISUP silently removes retired execution data without changing its input', () => {
  const store = createTestStore();
  const preset = {
    promptTemplate: [
      { type: 'jailbreak', text: 'RETIRED_JAILBREAK' },
      { type: 'plain', role: 'system', text: 'ACTIVE' },
      { type: 'cot', text: 'RETIRED_COT' },
      { type: 'chat' },
    ],
    jailbreakToggle: true,
    chainOfThought: true,
    promptSettings: {
      utilOverride: false,
      sendName: true,
      sendChatAsSystem: true,
      postEndInnerFormat: 'RETIRED_POST_END',
      assistantPrefill: 'RETIRED_PREFILL',
    },
  };
  const body = {
    title: 'Historical preset',
    role: 'main',
    program: {
      version: 1,
      nativeRisuPreset: { version: 1, preset },
    },
  };
  const before = structuredClone(body);
  const saved = store.product.promptPreset(body) as PromptPreset;
  if ('kind' in saved.program) throw new Error('expected RisuPrompt');
  expect(saved.program.nativeRisuPreset.preset).toEqual(preset);
  const historical = structuredClone(saved);
  if ('kind' in historical.program) throw new Error('expected RisuPrompt');
  historical.program.nativeRisuPreset.preset = structuredClone({
    ...preset,
    openAIKey: 'secret-key',
    proxyKey: 'proxy-secret',
  });
  const output = exportRisuPrompt(historical);
  const exportedPreset = readRisuPresetFile(source(output.bytes, output.filename)).preset;
  expect(exportedPreset).toEqual({
    ...preset,
    name: 'Historical preset',
  });
  expect(exportedPreset).not.toHaveProperty('openAIKey');
  expect(exportedPreset).not.toHaveProperty('proxyKey');
  expect(body).toEqual(before);
});

test('encoder is the inverse of the pinned Risu RPack codec for every byte', () => {
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
  expect(decodeRPack(encodeRPack(bytes))).toEqual(bytes);
});

test('RISUP text uses the preset import budget instead of the smaller card JSON budget', () => {
  const text = 'a'.repeat(9 * 1024 * 1024);
  const output = exportRisuPrompt({
    id: 'large-preset',
    revision: 1,
    title: 'Large preset',
    role: 'main',
    program: {
      version: 1,
      nativeRisuPreset: {
        version: 1,
        preset: {
          promptTemplate: [{ type: 'plain', role: 'system', text }],
        },
      },
    },
  });
  const read = readRisuPresetFile(source(output.bytes, output.filename));
  expect((read.preset.promptTemplate as { text: string }[])[0].text).toBe(text);
});

test('content risu-export route emits X-Uimori-Content-Kind for bot, persona, and module', async () => {
  const store = createTestStore();
  const personaSource = imported(store);
  const persona = store.product.content({
    kind: 'persona',
    title: 'Seo Yuhan',
    description: 'Persona summary',
    text: 'Persona body',
    loading: 'pinned',
    relatedIds: [],
    package: personaSource.package,
  }) as Content;

  const app = Fastify();
  risuExportRoutes(app, store);
  try {
    const res = await app.inject({
      method: 'GET',
      url: `/api/content/${persona.id}/risu-export`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-uimori-revision']).toBe(String(persona.revision));
    expect(res.headers['x-uimori-content-kind']).toBe('persona');
  } finally {
    await app.close();
  }
});

test('CHARX export promotes embedded module toggles to card.extensions.risuai without escalating lowLevelAccess and keeps edited card toggles authoritative', async () => {
  const store = createTestStore();
  const { nativeRisuSources } = await import('../core/risu-native.js');
  const legacyCard = card();
  delete (legacyCard.extensions.risuai as Record<string, unknown>).lowLevelAccess;
  const saved = imported(store, legacyCard, {
    name: 'Legacy Module',
    namespace: 'legacy-ns',
    lowLevelAccess: true,
    hideIcon: true,
    customModuleToggle: 'mk_hud=HUD=select=On,Off',
  });

  expect(nativeRisuSources(saved.package.nativeRisu).lowLevelAccess).toBe(false);
  expect(nativeRisuSources(saved.package.nativeRisu).toggles.text).toBe('mk_hud=HUD=select=On,Off');

  const exported = exportRisuContent(store.product, saved);
  const exportedCard = JSON.parse(cardZip(exported.bytes).get('card.json')!().toString()).data;
  expect(exportedCard.extensions.risuai.toggles).toBe('mk_hud=HUD=select=On,Off');
  expect(exportedCard.extensions.risuai.lowLevelAccess).toBeUndefined();
  expect(exportedCard.extensions.risuai.hideChatIcon).toBe(true);
  expect(exportedCard.extensions.risuai.moduleNamespace).toBe('legacy-ns');

  // Editing card.extensions.risuai.toggles must win over stale embedded module.customModuleToggle.
  const edited = structuredClone(saved);
  (
    edited.package.nativeRisu.card.extensions as Record<string, Record<string, unknown>>
  ).risuai.toggles = 'mk_hud=HUD=select=Minimal,Hidden';
  expect(nativeRisuSources(edited.package.nativeRisu).toggles.text).toBe(
    'mk_hud=HUD=select=Minimal,Hidden'
  );
  const reExported = exportRisuContent(store.product, edited);
  const reRead = readCharacterCard(source(reExported.bytes, reExported.filename));
  const reReadCard = reRead.nativeCard as { extensions?: { risuai?: { toggles?: string } } };
  expect(reReadCard.extensions?.risuai?.toggles).toBe('mk_hud=HUD=select=Minimal,Hidden');
  expect(reRead.nativeModule?.customModuleToggle).toBe('mk_hud=HUD=select=Minimal,Hidden');

  // RisuAI default empty card.extensions.risuai.toggles ("") must not hide legacy module.customModuleToggle.
  const withEmptyCardToggle = structuredClone(saved);
  (
    withEmptyCardToggle.package.nativeRisu.card.extensions as Record<
      string,
      Record<string, unknown>
    >
  ).risuai.toggles = '';
  expect(nativeRisuSources(withEmptyCardToggle.package.nativeRisu).toggles.text).toBe(
    'mk_hud=HUD=select=On,Off'
  );
  const promotedExport = exportRisuContent(store.product, withEmptyCardToggle);
  const promotedCard = JSON.parse(
    cardZip(promotedExport.bytes).get('card.json')!().toString()
  ).data;
  expect(promotedCard.extensions.risuai.toggles).toBe('mk_hud=HUD=select=On,Off');
});
