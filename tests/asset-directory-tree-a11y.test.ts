import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { buildAssetDirectoryTree } from '../core/asset-tree.js';
import type { RisuContent } from '../core/risu-content.js';
import {
  AssetDirectoryTreeRail,
  OTHER_FOLDER_ID,
} from '../web/features/library/AssetDirectoryTreeRail.js';
import { NativeRisuAssetsEditor } from '../web/features/library/NativeRisuAssetsEditor.js';
import { nativeContent } from './fixtures/native-content.js';

function makeAssetNames(): string[] {
  const names: string[] = [];
  for (const character of ['alice', 'bob', 'carol']) {
    for (const outfit of ['casual', 'formal', 'winter']) {
      for (const mood of ['happy', 'sad', 'angry', 'calm']) {
        names.push(`${character}_${outfit}_${mood}.webp`);
      }
    }
  }
  names.push('standalone_banner.webp');
  return names;
}

function makeRisuContent(names: string[]): RisuContent {
  const pkg = nativeContent(
    {
      name: '테스트 Risu 봇',
      assets: names.map((name, index) => ({
        type: 'x-risu-asset',
        name,
        uri: `embeded://assets/${index}.webp`,
        ext: 'webp',
      })),
    },
    {
      id: 'test-risu-bot',
      images: names.map((name, index) => ({
        id: `img-${index}`,
        title: name,
        description: '',
        blobHash: `${index}`.padStart(64, 'a'),
        mime: 'image/webp',
        allowedUse: 'both',
      })),
    }
  );
  pkg.nativeRisu.assets = names.map((name, index) => ({
    name,
    uri: `embeded://assets/${index}.webp`,
    imageId: `img-${index}`,
  }));
  return pkg;
}

describe('AssetDirectoryTreeRail ARIA tree semantics', () => {
  test('renders valid treeitem/group nesting, level/setsize/posinset, non-focusable toggle, roving tabIndex, and note footer', () => {
    const names = makeAssetNames();
    const tree = buildAssetDirectoryTree(names);
    expect(tree.hasTree).toBe(true);
    expect(tree.root.children.length).toBeGreaterThanOrEqual(2);
    expect(tree.ungroupedCount).toBe(1);

    const firstFolder = tree.root.children[0]!;
    const html = renderToStaticMarkup(
      createElement(AssetDirectoryTreeRail, {
        tree,
        totalImages: names.length,
        folderId: '',
        expanded: new Set([firstFolder.id]),
        treeFilter: '',
        estimatedCompressedTokens: 42,
        onTreeFilterChange: () => {},
        onSelectFolder: () => {},
        onToggleFolder: () => {},
      })
    );

    const treeStart = html.indexOf('role="tree"');
    const footerStart = html.indexOf('class="native-tree-footer"');
    expect(treeStart).toBeGreaterThan(-1);
    expect(footerStart).toBeGreaterThan(treeStart);
    const treeSlice = html.slice(treeStart, footerStart);

    // No focusable <button> elements inside role="tree"
    expect(treeSlice).not.toContain('<button');
    // Toggle chevron is a non-focusable span with aria-hidden="true"
    expect(treeSlice).toMatch(/<span class="native-tree-toggle" aria-hidden="true">/u);

    // Footer has role="note" with Korean aria-label
    expect(html).toContain(
      '<div class="native-tree-footer" role="note" aria-label="프롬프트 목록 압축 요약">'
    );

    // Exactly one treeitem has tabindex="0"; all others have tabindex="-1"
    const tabZeroMatches = treeSlice.match(/role="treeitem"[^>]*tabindex="0"/gu) ?? [];
    const tabMinusOneMatches = treeSlice.match(/role="treeitem"[^>]*tabindex="-1"/gu) ?? [];
    expect(tabZeroMatches).toHaveLength(1);
    expect(tabMinusOneMatches.length).toBeGreaterThan(0);

    // Root items: 전체 에셋 + top-level folders + 기타 단독 에셋
    const expectedRootSetSize = 1 + tree.root.children.length + 1;
    expect(treeSlice).toContain(
      `role="treeitem" tabindex="0" data-folder-id="" aria-level="1" aria-setsize="${expectedRootSetSize}" aria-posinset="1"`
    );
    expect(treeSlice).toContain(
      `role="treeitem" tabindex="-1" data-folder-id="${OTHER_FOLDER_ID}" aria-level="1" aria-setsize="${expectedRootSetSize}" aria-posinset="${expectedRootSetSize}"`
    );

    // Expanded parent owns its child role="group" and children have level 2
    expect(treeSlice).toContain(
      `data-folder-id="${firstFolder.id}" aria-level="1" aria-setsize="${expectedRootSetSize}" aria-posinset="2"`
    );
    expect(treeSlice).toContain('aria-expanded="true"');
    expect(treeSlice).toContain('<div role="group" class="native-tree-children">');
    if (firstFolder.children.length > 0) {
      const firstChild = firstFolder.children[0]!;
      expect(treeSlice).toContain(
        `data-folder-id="${firstChild.id}" aria-level="2" aria-setsize="${firstFolder.children.length}" aria-posinset="1"`
      );
    }
  });

  test('falls back roving tabindex="0" to first visible treeitem when treeFilter hides selected folder', () => {
    const names = makeAssetNames();
    const tree = buildAssetDirectoryTree(names);
    const aliceFolder = tree.root.children.find((n) => n.id.toLowerCase().includes('alice'))!;
    const bobFolder = tree.root.children.find((n) => n.id.toLowerCase().includes('bob'))!;
    expect(aliceFolder).toBeDefined();
    expect(bobFolder).toBeDefined();

    const html = renderToStaticMarkup(
      createElement(AssetDirectoryTreeRail, {
        tree,
        totalImages: names.length,
        folderId: aliceFolder.id,
        expanded: new Set<string>(),
        treeFilter: 'bob',
        estimatedCompressedTokens: 42,
        onTreeFilterChange: () => {},
        onSelectFolder: () => {},
        onToggleFolder: () => {},
      })
    );

    const tabZeroMatches = html.match(/role="treeitem"[^>]*tabindex="0"/gu) ?? [];
    expect(tabZeroMatches).toHaveLength(1);
    expect(html).toContain(
      `role="treeitem" tabindex="0" data-folder-id="${bobFolder.id}" aria-level="1" aria-setsize="1" aria-posinset="1"`
    );
    // Filtered branch is expanded automatically
    expect(html).toContain('aria-expanded="true"');
  });
});

describe('NativeRisuAssetsEditor list and breadcrumb semantics', () => {
  test('renders role="list" on grid, role="listitem" on tiles, and aria-current="location" on active breadcrumb', () => {
    const content = makeRisuContent(makeAssetNames());
    const html = renderToStaticMarkup(
      createElement(NativeRisuAssetsEditor, {
        value: content,
        onChange: () => {},
      })
    );

    expect(html).toContain(
      '<div class="native-assets-grid" role="list" aria-label="Risu 이미지 목록">'
    );
    const listItemMatches = html.match(/role="listitem" class="native-assets-tile/gu) ?? [];
    expect(listItemMatches).toHaveLength(content.images!.length);
    expect(html).toContain(
      '<span class="native-assets-crumb-current" aria-current="location">전체 에셋</span>'
    );
  });
});
