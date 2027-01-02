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
      ['읽기 설정 / 기본 보기 · 글씨 크기', '본문 크기'],
      ['생성 기본값 / 거절 처리 · 폴백 모델', '거절 시 대체 모델'],
      ['새 채팅 기본값', '생성 기본값'],
      ['거절처리', '거절 처리'],
      ['기본 보기', '기본 보기'],
      ['새 원고의 기본 보기', '원고의 기본 보기'],
      ['폰트 크기', '본문 크기'],
      ['스트리밍', '응답 표시 방식'],
      ['거절 재시도', '거절되면 자동으로 다시 생성'],
      ['다크모드', '화면 모드'],
      ['화면 테마', '화면 모드'],
      ['모델 추가', '모델 추가'],
      ['글꼴 추가', '글꼴 등록과 관리'],
      ['배경 이미지', '본문 바깥 배경'],
      ['번역 프롬프트', '번역 프롬프트'],
      ['삽화 프리셋', '삽화 프리셋'],
      ['ＡＰＩ키', 'API 키와 연결'],
      ['aPi-Key', 'API 키와 연결'],
      ['데이터 관리', '백업과 복원'],
      ['ㅂㅁㅋㄱ', '본문 크기'],
      ['ㄱㅆㅋㄱ', '본문 크기'],
      ['프로바이더 추가', '프로바이더 추가'],
      ['Verbosity', '프로바이더와 모델'],
      ['응답 상세도', '프로바이더와 모델'],
    ])
      expect(searchSettings(app, query)[0]?.label, query).toBe(expected);
    expect(searchSettings(app, '선택 문장 수정 모델')).toEqual([]);
    expect(searchSettings(app, '후보 이미지 전송')).toEqual([]);
    expect(searchSettings(app, '고정 상한')).toEqual([]);
    expect(searchSettings(app, '최소 컷 수')[0]?.target).toBe('minCuts');
    expect(searchSettings(app, '최대 컷 수')[0]?.target).toBe('maxCuts');
    expect(searchSettings(chat, '중간 거절')).toEqual([]);
    expect(searchSettings(chat, '거절 재시도').map((item) => item.target)).toEqual(['chatRetry']);
    expect(searchSettings(chat, '거절 시 자동 재생성')[0]).toMatchObject({
      target: 'chatRetry',
      path: '생성 설정 › 고급 실행 설정',
    });
    expect(searchSettings(app, '자동 재생성 최대 횟수')[0]?.target).toBe('retries');
    expect(searchSettings(chat, '이미지 관리')).toEqual([]);
    expect(searchSettings(chat, '에셋 지침 로어')).toEqual([]);
    for (const query of ['JEV', 'TypeSafe', 'TypeSafe AI']) {
      expect(searchSettings(app, query)[0]?.target, query).toBe('judge');
    }
    for (const query of ['TypeSafe AI 연결', 'JEV 연결']) {
      expect(searchSettings(app, query)[0]?.target, query).toBe('providers');
    }
    for (const query of [
      '보조 모델',
      '작품 스크립트',
      'askAux',
      '인물 프로필 추출',
      '채팅 제목 모델',
      '도구 결과 정리 모델',
    ]) {
      expect(searchSettings(app, query)[0]?.target, query).toBe('auxiliary');
    }
    expect(searchSettings(app, '채팅 제목 자동 생성')[0]?.target).toBe('autoTitle');
    expect(searchSettings(chat, 'ㅈㄱㄴㅌ')[0]?.target).toBe('note');
    expect(searchSettings(chat, '작노')[0]?.target).toBe('note');
    expect(searchSettings(chat, '기억과 메모')[0]?.key).toBe('story');
    expect(searchSettings(chat, '모듈')[0]?.key).toBe('characters');
    expect(searchSettings(chat, 'ㅁㄷ').some((item) => item.key === 'characters')).toBe(true);
  });
  test('uses the same order and destinations for the sidebar, mobile strip and command palette', () => {
    expect(searchSettings(app, '서버 진단')).toEqual([]);
    expect(getSettingsCategories(false).map(({ key }) => key)).toEqual([
      'general',
      'reading',
      'themes',
      'connections',
      'models',
      'agent-permissions',
      'prompts',
      'generation',
      'lore',
      'illustrations',
      'input-suggestions',
      'usage',
      'data',
      'about',
    ]);
    for (const [query, key, path] of [
      ['글씨 크기', 'reading', '읽기 설정 › 기본 보기'],
      ['행간', 'reading', '읽기 설정 › 읽기 스타일'],
      ['스트리밍', 'reading', '읽기 설정 › 응답 표시'],
      ['이야기 UI 스타일', 'generation', '생성 기본값 › 새 채팅'],
      ['자동 제목 언어', 'generation', '생성 기본값 › 생성과 표시'],
      ['번역 결과 언어', 'generation', '생성 기본값 › 번역 정책'],
      ['번역 참고 범위', 'generation', '생성 기본값 › 번역 정책'],
      ['본문 거절 감지', 'generation', '생성 기본값 › 거절 처리'],
      ['중간 거절', 'generation', '생성 기본값 › 거절 처리'],
      ['모델 추가', 'connections', '프로바이더와 모델'],
      ['API 키', 'connections', '프로바이더와 모델'],
      ['글꼴 추가', 'themes', '테마와 색상'],
      ['배경 이미지', 'themes', '테마와 색상'],
      ['번역 프롬프트', 'prompts', '기본 프롬프트'],
      ['삽화 프리셋', 'illustrations', '삽화'],
      ['다음 입력 제안 모델', 'models', '역할별 모델 › 보조 작업'],
      ['응답 시간 제한', 'input-suggestions', '다음 입력 제안'],
      ['말투 참고 범위', 'input-suggestions', '다음 입력 제안'],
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
});
