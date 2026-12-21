import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, type FC } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { parseStoryUi } from '#story-ui';
import { StoryUiSurface } from '../web/features/reader/story-ui-catalog.js';
import { NavigationModeTabs } from '../web/features/workspace/NavigationModeTabs.js';
import { IconButton } from '../web/ui/IconButton.js';
import { PageTabs } from '../web/ui/PageTabs.js';
import { SegmentedControl, SegmentedTabs } from '../web/ui/SegmentedControl.js';
import { SidePanelHost } from '../web/ui/SidePanelHost.js';
import { SidePanelTabs, sidePanelTabId } from '../web/ui/SidePanelTabs.js';
import { CloseIcon } from '../web/ui/ui-icons.js';

const root = fileURLToPath(new URL('../', import.meta.url));

describe('Tab, side panel, Story-UI, and tooltip accessibility hardening', () => {
  test('PageTabs and SegmentedTabs only emit aria-controls when a mounted panel ID is provided', () => {
    const pageTabsHtml = renderToStaticMarkup(
      createElement(PageTabs, {
        label: '테스트 탭',
        value: 'a',
        onChange: () => {},
        tabs: [
          { value: 'a', label: '탭 A', id: 'tab-a', controls: 'panel-a' },
          { value: 'b', label: '탭 B', id: 'tab-b', controls: undefined },
          { value: 'c', label: '탭 C', id: 'tab-c', controls: '' },
        ],
      })
    );
    expect(pageTabsHtml).toContain('id="tab-a" aria-controls="panel-a" aria-selected="true"');
    expect(pageTabsHtml).toContain('id="tab-b" aria-selected="false"');
    expect(pageTabsHtml).toContain('id="tab-c" aria-selected="false"');

    const segmentedHtml = renderToStaticMarkup(
      createElement(SegmentedTabs, {
        label: '세그먼트 탭',
        value: 'one',
        onChange: () => {},
        tabs: [
          { value: 'one', label: '하나', id: 'seg-1', controls: 'seg-panel-1' },
          { value: 'two', label: '둘', id: 'seg-2', controls: '' },
        ],
      })
    );
    expect(segmentedHtml).toContain('id="seg-1" aria-selected="true" aria-controls="seg-panel-1"');
    expect(segmentedHtml).toContain('id="seg-2" aria-selected="false"');
    expect(segmentedHtml).not.toContain('aria-controls=""');
  });

  test('NavigationModeTabs sets aria-controls only on the active tab', () => {
    const html = renderToStaticMarkup(
      createElement(NavigationModeTabs, {
        label: '사이드바 보기 방식',
        panelId: 'nav-panel',
        active: 'helper',
        onSelect: () => {},
        tabs: [
          { value: 'bots', label: '봇' },
          { value: 'activity', label: '활동' },
          { value: 'helper', label: '도우미' },
        ],
      })
    );
    expect(html).toContain('id="nav-panel-bots" aria-selected="false"');
    expect(html).not.toContain('id="nav-panel-bots" aria-selected="false" aria-controls=');
    expect(html).toContain('id="nav-panel-helper" aria-selected="true" aria-controls="nav-panel"');
  });

  test('SidePanelTabs scopes deterministic IDs per host and SidePanelHost uses aria-labelledby when docked', () => {
    const directingTabsHtml = renderToStaticMarkup(
      createElement(SidePanelTabs, {
        host: 'directing',
        tabs: ['helper', 'directing', 'options'],
        active: 'directing',
        closeLabel: '디렉팅 보드 닫기',
        onSelect: () => {},
        onClose: () => {},
      })
    );
    const hiddenOptionsTabsHtml = renderToStaticMarkup(
      createElement(SidePanelTabs, {
        host: 'options',
        tabs: ['helper', 'directing', 'options'],
        active: 'directing',
        closeLabel: '창작 옵션 닫기',
        onSelect: () => {},
        onClose: () => {},
      })
    );

    expect(directingTabsHtml).toContain(
      `id="${sidePanelTabId('directing', 'directing')}" aria-controls="directing-panel" aria-selected="true"`
    );
    expect(directingTabsHtml).not.toContain('aria-controls="helper-panel"');
    expect(directingTabsHtml).not.toContain('aria-controls="chat-prompt-options"');

    // Hidden host uses distinct tab IDs and emits no aria-controls
    expect(hiddenOptionsTabsHtml).toContain(`id="${sidePanelTabId('options', 'directing')}"`);
    expect(hiddenOptionsTabsHtml).not.toContain('aria-controls=');

    const renderHost = (
      props: Omit<Parameters<typeof SidePanelHost>[0], 'children'>,
      text: string
    ) =>
      renderToStaticMarkup(
        createElement(
          SidePanelHost as FC<Omit<Parameters<typeof SidePanelHost>[0], 'children'>>,
          props,
          text
        )
      );

    const dockedHostHtml = renderHost(
      {
        id: 'directing-panel',
        open: true,
        role: 'tabpanel',
        label: '디렉팅 보드',
        labelledBy: sidePanelTabId('directing', 'directing'),
        onClose: () => {},
      },
      '내용'
    );
    expect(dockedHostHtml).toContain('role="tabpanel"');
    expect(dockedHostHtml).toContain(
      `aria-labelledby="${sidePanelTabId('directing', 'directing')}"`
    );
    expect(dockedHostHtml).not.toContain('aria-label="디렉팅 보드"');

    const modalHostHtml = renderHost(
      {
        id: 'directing-panel',
        open: true,
        modal: true,
        role: 'dialog',
        label: '디렉팅 보드',
        onClose: () => {},
      },
      '내용'
    );
    expect(modalHostHtml).toContain('role="dialog"');
    expect(modalHostHtml).toContain('aria-modal="true"');
    expect(modalHostHtml).toContain('aria-label="디렉팅 보드"');
    expect(modalHostHtml).not.toContain('aria-labelledby=');
  });

  test('IconButton and SegmentedControl link aria-describedby only for supplementary tooltips', () => {
    const identicalIconHtml = renderToStaticMarkup(
      createElement(IconButton, {
        label: '닫기',
        icon: CloseIcon,
      })
    );
    expect(identicalIconHtml).toContain('aria-label="닫기"');
    expect(identicalIconHtml).not.toContain('aria-describedby=');

    const supplementaryIconHtml = renderToStaticMarkup(
      createElement(IconButton, {
        label: '닫기',
        title: 'Esc 키로 패널 닫기',
        icon: CloseIcon,
      })
    );
    const describedMatch = /aria-describedby="([^"]+)"/u.exec(supplementaryIconHtml);
    expect(describedMatch).not.toBeNull();
    expect(supplementaryIconHtml).toContain(`id="${describedMatch![1]}" class="ui-tooltip"`);

    const segmentedHtml = renderToStaticMarkup(
      createElement(SegmentedControl, {
        label: '보기',
        value: 'a',
        onChange: () => {},
        options: [
          { value: 'a', label: '기본', tooltip: '기본' },
          { value: 'b', label: '상세', tooltip: '모든 세부 항목을 함께 표시해요' },
        ],
      })
    );
    const segDescribedMatches = [...segmentedHtml.matchAll(/aria-describedby="([^"]+)"/gu)];
    expect(segDescribedMatches).toHaveLength(1);
    expect(segmentedHtml).toContain(`id="${segDescribedMatches[0]![1]}" class="ui-tooltip"`);
  });

  test('StoryUiTabs links active tab aria-controls to mounted tabpanel and provides tablist label', () => {
    const segments = parseStoryUi(
      '<story-ui><Tabs title="인물 정보"><Tab title="개요"><Text>요약</Text></Tab><Tab title="기록"><Text>상세</Text></Tab></Tabs></story-ui>'
    );
    const uiSeg = segments.find((segment) => segment.kind === 'ui');
    expect(uiSeg).toBeDefined();
    const html = renderToStaticMarkup(
      createElement(StoryUiSurface, {
        doc: uiSeg!.doc,
        onAction: () => {},
        fieldValues: {},
        setFieldValue: () => {},
        uiState: new Map(),
        setUiState: () => {},
      })
    );
    expect(html).toContain('role="tablist" class="story-ui-tabs" aria-label="인물 정보"');
    const controlsMatches = [...html.matchAll(/aria-controls="([^"]+)"/gu)];
    expect(controlsMatches).toHaveLength(1);
    const panelId = controlsMatches[0]![1]!;
    expect(html).toContain(`role="tabpanel" id="${panelId}"`);
    const labelledByMatch = /role="tabpanel" id="[^"]+" aria-labelledby="([^"]+)"/u.exec(html);
    expect(labelledByMatch).not.toBeNull();
    expect(html).toContain(`id="${labelledByMatch![1]}"`);
  });

  test('Tooltip and scene preview stylesheets keep popups hoverable and Escape-dismissible', () => {
    const tooltipCss = readFileSync(join(root, 'web/ui/tooltip.css'), 'utf8');
    expect(tooltipCss).toContain('.ui-tooltip::before');
    expect(tooltipCss).toContain(':has(> .ui-tooltip:hover)');
    expect(tooltipCss).toContain('[data-tooltip-dismissed] > .ui-tooltip');

    const navCss = readFileSync(join(root, 'web/features/reader/scene-navigator.css'), 'utf8');
    expect(navCss).toContain('.scene-preview::before');
    expect(navCss).toContain('.scene-mark .scene-preview:hover');
    expect(navCss).toContain('.scene-mark[data-preview-dismissed] .scene-preview');
    expect(navCss).not.toMatch(/\.scene-preview\s*\{[^}]*pointer-events:\s*none/su);

    const progressCss = readFileSync(join(root, 'web/features/reader/scene-progress.css'), 'utf8');
    expect(progressCss).toContain('.scene-progress-rail .scene-progress-preview::before');
    expect(progressCss).toContain('.scene-progress-rail .scene-progress-preview:hover');
    expect(progressCss).toContain('.scene-progress-rail[data-preview-dismissed]');
  });
});
