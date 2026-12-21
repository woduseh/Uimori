import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { createTabLinkage } from '../web/ui/tab-linkage.js';
import { sidePanelSurfaceIds, sidePanelTabId } from '../web/ui/SidePanelTabs.js';
import { distinctTooltipText } from '../web/ui/useHoverPopup.js';
import { sourceFiles } from './fixtures/source-imports.js';

const root = fileURLToPath(new URL('../', import.meta.url));

describe('createTabLinkage', () => {
  test('emits deterministic IDs and mounted-only aria-controls in per-tab mode', () => {
    const linkage = createTabLinkage<'pinned' | 'work' | 'narrative' | 'notes'>({
      prefix: 'directing',
      active: 'pinned',
      mode: 'per-tab',
      isMounted: (value) => value === 'pinned' || value === 'work',
    });

    expect(linkage.tabProps('pinned')).toEqual({
      id: 'directing-tab-pinned',
      controls: 'directing-panel-pinned',
    });
    expect(linkage.tabProps('work')).toEqual({
      id: 'directing-tab-work',
      controls: 'directing-panel-work',
    });
    expect(linkage.tabProps('narrative')).toEqual({
      id: 'directing-tab-narrative',
      controls: undefined,
    });
    expect(linkage.tabProps('notes')).toEqual({
      id: 'directing-tab-notes',
      controls: undefined,
    });

    expect(linkage.panelProps('pinned')).toEqual({
      id: 'directing-panel-pinned',
      role: 'tabpanel',
      'aria-labelledby': 'directing-tab-pinned',
    });
    expect(linkage.panelProps('work')).toEqual({
      id: 'directing-panel-work',
      role: 'tabpanel',
      'aria-labelledby': 'directing-tab-work',
    });
  });

  test('defaults per-tab mode to linking only the active panel', () => {
    const linkage = createTabLinkage<'a' | 'b'>({
      prefix: 'demo',
      active: 'b',
    });

    expect(linkage.tabProps('a').controls).toBeUndefined();
    expect(linkage.tabProps('b').controls).toBe('demo-panel-b');
    expect(linkage.panelProps()).toEqual({
      id: 'demo-panel-b',
      role: 'tabpanel',
      'aria-labelledby': 'demo-tab-b',
    });
  });

  test('links all tabs to a shared panel in single mode', () => {
    const linkage = createTabLinkage<'bots' | 'activity' | 'helper'>({
      prefix: 'nav',
      active: 'helper',
      mode: 'single',
      panelId: 'sidebar-mode-panel',
      tabId: (value) => `sidebar-mode-panel-${value}`,
    });

    expect(linkage.tabProps('bots')).toEqual({
      id: 'sidebar-mode-panel-bots',
      controls: 'sidebar-mode-panel',
    });
    expect(linkage.tabProps('helper')).toEqual({
      id: 'sidebar-mode-panel-helper',
      controls: 'sidebar-mode-panel',
    });
    expect(linkage.panelProps()).toEqual({
      id: 'sidebar-mode-panel',
      role: 'tabpanel',
      'aria-labelledby': 'sidebar-mode-panel-helper',
    });
  });
});

describe('sidePanelTabId', () => {
  test('generates unique tab IDs per side panel surface to avoid duplicate DOM IDs', () => {
    const owners = ['helper', 'directing', 'options'] as const;
    const ids = new Set<string>();
    for (const owner of owners) {
      for (const tab of owners) {
        const id = sidePanelTabId(owner, tab);
        expect(id).toBe(`${sidePanelSurfaceIds[owner]}-tab-${tab}`);
        expect(ids.has(id)).toBe(false);
        ids.add(id);
      }
    }
    expect(ids.size).toBe(9);
  });
});

describe('distinctTooltipText', () => {
  test('returns undefined when tooltip is empty or identical to label', () => {
    expect(distinctTooltipText(undefined, '닫기')).toBeUndefined();
    expect(distinctTooltipText('', '닫기')).toBeUndefined();
    expect(distinctTooltipText('   ', '닫기')).toBeUndefined();
    expect(distinctTooltipText('닫기', '닫기')).toBeUndefined();
    expect(distinctTooltipText(' 닫기 ', '닫기')).toBeUndefined();
  });

  test('returns trimmed tooltip text when it adds distinct information beyond label', () => {
    expect(distinctTooltipText('디렉팅 보드: 2장 밤', '디렉팅')).toBe('디렉팅 보드: 2장 밤');
    expect(distinctTooltipText('  자세한 설명  ', '설정')).toBe('자세한 설명');
  });
});

describe('web/ tooltip primitives avoid Chromium-only interestfor and popover="hint"', () => {
  test('no web source file relies on interestfor or popover="hint"', () => {
    const files = sourceFiles(root, 'web').filter((file) => !/\.test\.[jt]sx?$/u.test(file));
    const offenders: string[] = [];
    for (const file of files) {
      const content = readFileSync(join(root, file), 'utf8');
      if (/\binterestfor\b|popover="hint"/u.test(content)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
