import { expect, test } from 'vitest';
import { indexNativeRisuAssets } from '../core/risu-native-assets.js';
import { buildAssetDirectoryTree } from '../core/asset-tree.js';
import {
  analyzeAssetNames,
  compressImageNames,
  expandFactoredImageNames,
} from '../core/image-names.js';

test('native image index walks aliases once and keeps their original order per image', () => {
  const images = Array.from({ length: 1_000 }, (_, i) => ({ id: 'image-' + i }));
  let visits = 0;
  const assets = images.map(({ id }, i) => ({
    get imageId() {
      visits++;
      return id;
    },
    name: 'item_' + i,
    uri: 'embeded://assets/' + i,
  }));
  const { imageNameMap, missing } = indexNativeRisuAssets(images, assets, [], []);
  expect(visits).toBe(images.length);
  expect(imageNameMap.size).toBe(images.length);
  expect(imageNameMap.get('image-999')).toEqual(['item_999']);
  expect(missing).toBe(0);
});

test('the directory keeps aliases distinct from fallback titles and missing card/module assets', () => {
  const cardUri = 'embeded://assets/a.webp';
  const moduleUri = 'embeded://__risu_module__/module-assets/b.png';
  const first = { imageId: 'a', name: '겨울', uri: cardUri };
  const { imageNameMap, missing } = indexNativeRisuAssets(
    [{ id: 'a' }, { id: 'b' }, { id: 'portrait' }],
    [
      first,
      { ...first, name: '눈' },
      first,
      { imageId: 'b', name: '눈', uri: moduleUri },
      { imageId: 'removed', name: '과거', uri: moduleUri },
    ],
    [
      { name: '겨울', uri: cardUri },
      { name: '눈', uri: cardUri },
      { name: '과거', uri: moduleUri },
    ],
    [
      ['눈', moduleUri],
      ['과거', moduleUri],
    ]
  );
  expect([...imageNameMap]).toEqual([
    ['a', ['겨울', '눈']],
    ['b', ['눈']],
  ]);
  expect(imageNameMap.has('portrait')).toBe(false);
  expect(missing).toBe(2);
});

const matrix = Array.from({ length: 3 }, (_, i) =>
  ['calm', 'surprise', 'angry'].map((m) => 'character_in_the_harbour_' + i + '_' + m)
).flat();
const scattered = Array.from({ length: 240 }, (_, i) => 'harbour_winter_snow_' + i + '.webp');
test.each([
  { names: matrix, kind: 'flat' },
  { names: scattered, kind: 'tree' },
  { names: [...matrix, ...scattered], kind: 'tree' },
  { names: [...matrix, ...matrix.slice().reverse()], kind: 'flat' },
])(
  'directory figures match prompt encoding for $kind catalogs without dropping folders',
  ({ names, kind }) => {
    const wire = compressImageNames(names);
    const directory = buildAssetDirectoryTree(names);
    const unique = [...new Set(names)].sort();
    expect(wire.kind).toBe(kind);
    expect(Object.keys(directory.items).sort()).toEqual(unique);
    const encoded =
      wire.kind === 'factored' ? wire.catalog : wire.kind === 'tree' ? wire.tree : wire.items;
    expect(directory.compression).toMatchObject({
      total: names.length,
      unique: unique.length,
      kind,
      rawChars: JSON.stringify(unique).length,
      compressedChars: JSON.stringify(encoded).length,
    });
    if (names.includes(matrix[0]!)) {
      const { factored } = analyzeAssetNames(names);
      expect(factored).not.toBeNull();
      expect(expandFactoredImageNames(factored!)).toEqual(unique);
      expect(directory.items[matrix[0]!]!.path.length).toBeGreaterThan(0);
    }
  }
);
