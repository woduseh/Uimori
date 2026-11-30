import { describe, expect, test } from 'vitest';
import {
  createInitialHelperPanelState,
  getScopeState,
  type HelperOutbox,
  helperPanelReducer,
  parseHelperOutbox,
} from '../web/features/helper/helper-panel-reducer.js';

function makeOutbox(overrides: Partial<HelperOutbox> = {}): HelperOutbox {
  return {
    requestKey: 'req-1',
    text: '장면 정합성을 점검해 줘',
    scope: 'conv-1',
    targetConversationId: 'conv-1',
    ...overrides,
  };
}

describe('helperPanelReducer', () => {
  test('isolates drafts, outbox hydration, grants, and errors per conversation scope', () => {
    let state = createInitialHelperPanelState();
    state = helperPanelReducer(state, {
      type: 'SET_DRAFT',
      scopeKey: 'conv-1',
      text: '첫 대화 초안',
    });
    state = helperPanelReducer(state, {
      type: 'HYDRATE_OUTBOX_SUCCESS',
      scopeKey: 'conv-1',
      outbox: makeOutbox(),
    });
    state = helperPanelReducer(state, {
      type: 'ADD_GRANT',
      scopeKey: 'conv-1',
      grant: { id: 'g-1', operation: '로어북 수정', text: '승인해요' },
    });
    state = helperPanelReducer(state, {
      type: 'HYDRATE_OUTBOX_FAILED',
      scopeKey: 'conv-2',
    });

    expect(getScopeState(state, 'conv-1').draft).toBe('첫 대화 초안');
    expect(getScopeState(state, 'conv-1').outbox?.requestKey).toBe('req-1');
    expect(getScopeState(state, 'conv-1').hydrated).toBe(true);
    expect(getScopeState(state, 'conv-1').grants).toHaveLength(1);
    expect(getScopeState(state, 'conv-2').recoveryReadFailed).toBe(true);
    expect(getScopeState(state, 'conv-2').draft).toBeUndefined();
  });

  test('preserves newer user edits on SEND_ACCEPTED while consuming matched grants and outbox', () => {
    let state = createInitialHelperPanelState();
    const request = makeOutbox({ confirmations: ['g-1'] });
    state = helperPanelReducer(state, {
      type: 'ADD_GRANT',
      scopeKey: 'conv-1',
      grant: { id: 'g-1', operation: '문서 저장', text: '승인' },
    });
    state = helperPanelReducer(state, {
      type: 'ADD_GRANT',
      scopeKey: 'conv-1',
      grant: { id: 'g-2', operation: '다른 작업', text: '승인2' },
    });
    state = helperPanelReducer(state, {
      type: 'PREPARE_SEND',
      scopeKey: 'conv-1',
      outbox: request,
    });
    state = helperPanelReducer(state, {
      type: 'SET_DRAFT',
      scopeKey: 'conv-1',
      text: '전송 중 새로 작성한 후속 초안',
    });
    state = helperPanelReducer(state, {
      type: 'SEND_ACCEPTED',
      scopeKey: 'conv-1',
      request,
      sentText: request.text,
      clearDraftIfSame: true,
      currentStoredDraft: '',
      currentStoredSelection: null,
      currentStoredOutline: null,
    });

    const scope = getScopeState(state, 'conv-1');
    expect(scope.outbox).toBeNull();
    expect(scope.draft).toBe('전송 중 새로 작성한 후속 초안');
    expect(scope.grants?.map((g) => g.id)).toEqual(['g-2']);
  });

  test('transitions dialog states cleanly across settings discard and panel scope changes', () => {
    let state = createInitialHelperPanelState();
    state = helperPanelReducer(state, { type: 'OPEN_SETTINGS', scopeKey: 'conv-1' });
    expect(state.dialog).toEqual({
      kind: 'settings',
      scopeKey: 'conv-1',
      saving: false,
      confirmDiscard: false,
    });

    state = helperPanelReducer(state, { type: 'SET_SAVING_PERSONA', saving: true });
    state = helperPanelReducer(state, { type: 'REQUEST_DISCARD_SETTINGS' });
    expect(state.dialog).toEqual({
      kind: 'settings',
      scopeKey: 'conv-1',
      saving: true,
      confirmDiscard: false,
    });

    state = helperPanelReducer(state, { type: 'SET_SAVING_PERSONA', saving: false });
    state = helperPanelReducer(state, { type: 'REQUEST_DISCARD_SETTINGS' });
    expect(state.dialog).toEqual({
      kind: 'settings',
      scopeKey: 'conv-1',
      saving: false,
      confirmDiscard: true,
    });

    state = helperPanelReducer(state, {
      type: 'SYNC_PANEL_CONTEXT',
      open: true,
      scopeKey: 'conv-2',
    });
    expect(state.dialog).toEqual({ kind: 'none' });

    state = helperPanelReducer(state, {
      type: 'OPEN_OUTBOX_DECISION',
      outbox: makeOutbox({ scope: 'conv-2' }),
    });
    expect(state.dialog.kind).toBe('outbox-decision');
    state = helperPanelReducer(state, {
      type: 'SYNC_PANEL_CONTEXT',
      open: false,
      scopeKey: 'conv-2',
    });
    expect(state.dialog).toEqual({ kind: 'none' });
  });

  test('parseHelperOutbox validates scope and required fields', () => {
    const valid = makeOutbox();
    expect(parseHelperOutbox('conv-1', JSON.stringify(valid))).toEqual(valid);
    expect(parseHelperOutbox('conv-2', JSON.stringify(valid))).toBeNull();
    expect(parseHelperOutbox('conv-1', '{broken')).toBeNull();
  });
});
