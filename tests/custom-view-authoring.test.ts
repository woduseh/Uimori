import { expect, test } from 'vitest';
import {
  customViewIncludedInPrompt,
  extractCustomViewTranslatables,
  extractStandaloneCustomViewTag,
  renderNativeWorkCustomViewsGuide,
  scanCustomViewTags,
  validateNativeCustomViews,
} from '../core/custom-views.js';

test('view prompt defaults and explicit opening frame choices survive validation', () => {
  const views = validateNativeCustomViews([
    { tag: 'panel', title: '상시', placement: 'stage' },
    { tag: 'opt-in', title: '고정', placement: 'stage', includeInPrompt: true },
    { tag: 'default', title: '기본' },
    { tag: 'launch', title: '시작', includeInPrompt: false },
    { tag: 'framed', title: '액자', includeInPrompt: false, frameless: false },
    { tag: 'wide', title: '넓게', frameless: true },
  ]);
  expect(views.map(customViewIncludedInPrompt)).toEqual([false, true, true, false, false, true]);
  const guide = renderNativeWorkCustomViewsGuide(views);
  expect(guide).not.toContain('<ui:panel>');
  expect(guide).toContain('<ui:opt-in>');
  expect(extractStandaloneCustomViewTag('<ui:launch />', views)).toBe('launch');
  expect(extractStandaloneCustomViewTag('<ui:framed />', views)).toBeNull();
  expect(extractStandaloneCustomViewTag('시작\n<ui:wide />', views)).toBe('wide');
});

test('the writer receives usable enum and slot examples while translation skips protected slot text', () => {
  const views = validateNativeCustomViews([
    {
      tag: 'mission',
      title: '임무',
      props: [
        { name: 'rank', type: 'enum', enumValues: [' "A" ', 'S'] },
        { name: 'level', type: 'enum' },
      ],
      slots: [{ name: 'title' }, { name: 'code', translatable: false }],
    },
  ]);
  const guide = renderNativeWorkCustomViewsGuide(views);
  expect(guide).toContain('rank="&quot;A&quot;|S" level="string"');
  expect(guide).toContain('<slot:title>...</slot:title><slot:code>...</slot:code></ui:mission>');
  const [parsed] = scanCustomViewTags(
    '<ui:mission rank="S"><slot:title>Secret</slot:title><slot:code>S_1</slot:code></ui:mission>'
  );
  const translated = extractCustomViewTranslatables(parsed!, views[0]);
  expect(translated.texts).toEqual(['Secret']);
  expect(translated.rebuild(['비밀'])).toBe(
    '<ui:mission rank="S"><slot:title>비밀</slot:title><slot:code>S_1</slot:code></ui:mission>'
  );
});
