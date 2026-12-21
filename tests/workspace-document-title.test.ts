import { describe, expect, test } from 'vitest';
import {
  DEFAULT_DOCUMENT_TITLE,
  resolveWorkspaceDocumentTitle,
  type WorkspaceDocumentTitleInput,
} from '../web/features/workspace/useWorkspaceDocumentTitle.js';

function baseInput(
  overrides: Partial<WorkspaceDocumentTitleInput> = {}
): WorkspaceDocumentTitleInput {
  return {
    modal: { kind: 'none' },
    searchOpen: false,
    helperWorkspaceOpen: false,
    destination: 'story',
    libraryTab: 'bot',
    selectedChatId: '',
    detailChat: null,
    chats: [],
    ...overrides,
  };
}

describe('resolveWorkspaceDocumentTitle', () => {
  test('exports Uimori as the default document title', () => {
    expect(DEFAULT_DOCUMENT_TITLE).toBe('Uimori');
  });

  test('maps Story views with active chat title or fallback', () => {
    expect(resolveWorkspaceDocumentTitle(baseInput())).toBe('이야기 - Uimori');

    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          selectedChatId: 'chat-1',
          detailChat: { id: 'chat-1', title: '달빛 여관의 밤' },
          chats: [{ id: 'chat-1', title: '오래된 제목' }],
        })
      )
    ).toBe('달빛 여관의 밤 - Uimori');

    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          selectedChatId: 'chat-2',
          detailChat: { id: 'chat-1', title: '이전 채팅' },
          chats: [{ id: 'chat-2', title: '새벽 기차' }],
        })
      )
    ).toBe('새벽 기차 - Uimori');

    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          selectedChatId: 'chat-3',
          detailChat: { id: 'chat-3', title: '   ' },
          chats: [{ id: 'chat-3', title: '' }],
        })
      )
    ).toBe('이야기 - Uimori');

    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          selectedChatId: '',
          detailChat: { id: 'chat-1', title: '남아있는 상세' },
        })
      )
    ).toBe('이야기 - Uimori');
  });

  test('maps Library tabs to Korean labels', () => {
    expect(
      resolveWorkspaceDocumentTitle(baseInput({ destination: 'library', libraryTab: 'bot' }))
    ).toBe('서재 - Uimori');
    expect(
      resolveWorkspaceDocumentTitle(baseInput({ destination: 'library', libraryTab: 'persona' }))
    ).toBe('서재 - Uimori');
    expect(
      resolveWorkspaceDocumentTitle(baseInput({ destination: 'library', libraryTab: 'module' }))
    ).toBe('서재 - Uimori');
    expect(
      resolveWorkspaceDocumentTitle(baseInput({ destination: 'library', libraryTab: 'prompts' }))
    ).toBe('프롬프트 - Uimori');
    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({ destination: 'library', libraryTab: 'illustrations' })
      )
    ).toBe('삽화 갤러리 - Uimori');
  });

  test('maps expanded Helper mode above Library and Story', () => {
    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          helperWorkspaceOpen: true,
          destination: 'library',
          libraryTab: 'illustrations',
        })
      )
    ).toBe('도우미 - Uimori');
  });

  test('maps Settings modal with optional matched category label', () => {
    expect(resolveWorkspaceDocumentTitle(baseInput({ modal: { kind: 'settings' } }))).toBe(
      '설정 - Uimori'
    );
    expect(
      resolveWorkspaceDocumentTitle(baseInput({ modal: { kind: 'settings', tab: 'models' } }))
    ).toBe('역할별 모델 - 설정 - Uimori');
    expect(
      resolveWorkspaceDocumentTitle(baseInput({ modal: { kind: 'settings', tab: 'reading' } }))
    ).toBe('읽기 설정 - 설정 - Uimori');
    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({ modal: { kind: 'settings', tab: 'unknown-category' } })
      )
    ).toBe('설정 - Uimori');
  });

  test('enforces modal and search priority order', () => {
    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          modal: { kind: 'settings', tab: 'data' },
          searchOpen: true,
          helperWorkspaceOpen: true,
        })
      )
    ).toBe('데이터 관리 - 설정 - Uimori');

    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          modal: { kind: 'tasks' },
          searchOpen: true,
          helperWorkspaceOpen: true,
        })
      )
    ).toBe('작업 현황 - Uimori');

    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          modal: { kind: 'new' },
          searchOpen: true,
          helperWorkspaceOpen: true,
        })
      )
    ).toBe('전체 채팅 검색 - Uimori');

    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          modal: { kind: 'new' },
          helperWorkspaceOpen: true,
        })
      )
    ).toBe('새 채팅 - Uimori');

    expect(
      resolveWorkspaceDocumentTitle(
        baseInput({
          modal: { kind: 'story' },
          helperWorkspaceOpen: true,
        })
      )
    ).toBe('채팅 설정 - Uimori');
  });
});
