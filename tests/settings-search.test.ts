import { describe, expect, test } from 'vitest';
import {
  chatSettingsEntries,
  getSettingsCategories,
  resolveSettingsDestination,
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
      ['읽기 설정 / 기본 보기 · 글씨 크기', '본문 크기'],
      ['생성 기본값 / 거절 처리 · 폴백 모델', '거절 시 대체 모델'],
      ['새 채팅 기본값', '생성 기본값'],
      ['거절처리', '거절 처리'],
      ['기본 보기', '기본 보기'],
      ['폰트 크기', '본문 크기'],
      ['스트리밍', '응답 표시 방식'],
      ['거절 재시도', '거절되면 자동으로 다시 생성'],
      ['다크모드', '화면 테마'],
      ['ＡＰＩ키', '모델과 프로바이더'],
      ['aPi-Key', '모델과 프로바이더'],
      ['ㅂㅁㅋㄱ', '본문 크기'],
      ['ㄱㅆㅋㄱ', '본문 크기'],
      ['프로바이더 추가', '프로바이더 추가'],
      ['사용량', '사용량'],
      ['서버 진단', '서버 진단'],
    ])
      expect(searchSettings(app, query)[0]?.label, query).toBe(expected);
    expect(searchSettings(chat, 'ㅈㄱㄴㅌ')[0]?.target).toBe('note');
    expect(searchSettings(chat, '작노')[0]?.target).toBe('note');
    expect(searchSettings(chat, '캐시')[0]?.target).toBe('cache');
  });
  test('uses the same order and destinations for the sidebar, mobile strip and command palette', () => {
    expect(getSettingsCategories(false).map(({ key }) => key)).toEqual([
      'general',
      'reading',
      'themes',
      'model-workspace',
      'prompts',
      'generation',
      'lore',
      'agent-permissions',
      'illustrations',
      'monitoring',
      'data',
      'about',
    ]);
    for (const [query, key, path] of [
      ['글씨 크기', 'reading', '읽기 설정 › 기본 보기'],
      ['행간', 'reading', '읽기 설정 › 읽기 스타일'],
      ['스트리밍', 'reading', '읽기 설정 › 응답 표시'],
      ['이야기 UI 스타일', 'generation', '생성 기본값 › 새 채팅'],
      ['자동 제목 언어', 'generation', '생성 기본값 › 생성과 표시'],
      ['번역 결과 언어', 'generation', '생성 기본값 › 자동 번역'],
      ['중간 거절', 'generation', '생성 기본값 › 거절 처리'],
      ['동적 위치 로어 꼬리 격리', 'generation', '생성 기본값 › 프롬프트 캐시'],
    ])
      expect(searchSettings(app, query)[0], query).toMatchObject({ key, path });
    expect(searchSettings(chat, '이야기 UI 스타일')[0]).toMatchObject({
      key: 'prompts',
      path: '생성 설정 › 표시와 자동 번역',
    });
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
  test('maps legacy settings tab keys to their consolidated destinations', () => {
    expect(resolveSettingsDestination('connections')).toEqual({
      key: 'model-workspace',
      target: 'providerConnections',
    });
    expect(resolveSettingsDestination('connections', 'providers')).toEqual({
      key: 'model-workspace',
      target: 'providers',
    });
    expect(resolveSettingsDestination('models')).toEqual({
      key: 'model-workspace',
      target: 'modelRoles',
    });
    expect(resolveSettingsDestination('usage')).toEqual({
      key: 'monitoring',
      target: 'usage',
    });
    expect(resolveSettingsDestination('diagnostics')).toEqual({
      key: 'monitoring',
      target: 'diagnostics',
    });
    expect(resolveSettingsDestination('agents')).toEqual({
      key: 'agent-permissions',
      target: undefined,
    });
  });
});
