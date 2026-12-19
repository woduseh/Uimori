import { describe, expect, test } from 'vitest';
import {
  chatSettingsEntries,
  getSettingsCategories,
  settingsEntries,
} from '../web/features/settings/settings-categories.js';
import { settingFields, settingParents } from '../web/features/settings/setting-fields.js';
import { hasSettingsSearch, searchSettings } from '../web/features/settings/settings-search.js';

const app = settingsEntries(getSettingsCategories(false));
const chat = chatSettingsEntries;

describe('settings search', () => {
  test('all displayed field names remain searchable, including compact Korean labels', () => {
    const registered = new Set([...app, ...chat].map((item) => item.target));
    expect(
      Object.keys(settingFields).filter(
        (name) => !registered.has(name as keyof typeof settingFields)
      )
    ).toEqual([]);
    for (const items of [app, chat]) {
      for (const item of items) {
        for (const q of [item.label, item.label.replaceAll(' ', '')]) {
          const found = searchSettings(items, q);
          expect(found[0]?.label, q).toBe(item.label);
          expect(found, q).toContain(item);
        }
        const parent = settingParents[item.target as keyof typeof settingParents];
        if (parent)
          expect(items.some((other) => other.key === item.key && other.target === parent)).toBe(
            true
          );
      }
    }
  });
  test('orders exact labels, aliases and partial matches with stable ties', () => {
    for (const [query, expected] of [
      ['삽화', '삽화'],
      ['글씨크기', '본문 크기'],
      ['크기 글자', '본문 크기'],
      ['일반 / 읽기 설정 · 글씨 크기', '본문 크기'],
      ['폰트 크기', '본문 크기'],
      ['스트리밍', '응답 표시 방식'],
      ['거절 재시도', '거절되면 자동으로 다시 생성'],
      ['다크모드', '화면 테마'],
      ['ＡＰＩ키', '프로바이더와 모델'],
      ['aPi-Key', '프로바이더와 모델'],
      ['ㅂㅁㅋㄱ', '본문 크기'],
      ['ㄱㅆㅋㄱ', '본문 크기'],
      ['프로바이더 추가', '프로바이더 추가'],
    ])
      expect(searchSettings(app, query)[0]?.label, query).toBe(expected);
    expect(searchSettings(chat, 'ㅈㄱㄴㅌ')[0]?.target).toBe('note');
    expect(searchSettings(chat, '작노')[0]?.target).toBe('note');
    expect(searchSettings(chat, '캐시')[0]?.target).toBe('cache');
  });
  test('keeps separate fields, scopes and session-only actions separate', () => {
    expect(hasSettingsSearch(' / · - ')).toBe(false);
    for (const q of ['캐시 제목', '장면 간격', '작가 노트', '로그아웃', '/·-'])
      expect(searchSettings(app, q)).toEqual([]);
    expect(searchSettings(settingsEntries(getSettingsCategories(true)), '로그아웃')[0].target).toBe(
      'session'
    );
    expect(searchSettings(chat, '자동 제목 언어')).toEqual([]);
    expect(searchSettings(app, '일반').map((item) => item.label)).toEqual(['일반']);
  });
});
