import { describe, expect, test } from 'vitest';
import {
  createInitialHelperPanelState,
  getScopeState,
  helperPanelReducer,
} from '../web/features/helper/helper-panel-reducer.js';

describe('helperPanelReducer', () => {
  test('isolates drafts, grants, and errors per conversation scope', () => {
    let state = createInitialHelperPanelState();
    state = helperPanelReducer(state, {
      type: 'SET_DRAFT',
      scopeKey: 'conv-1',
      text: '첫 대화 초안',
    });
    state = helperPanelReducer(state, {
      type: 'ADD_GRANT',
      scopeKey: 'conv-1',
      grant: { id: 'g-1', operation: '로어북 수정', text: '승인해요' },
    });
    state = helperPanelReducer(state, {
      type: 'SET_ERROR',
      scopeKey: 'conv-2',
      error: '요청을 보내지 못했어요.',
    });

    expect(getScopeState(state, 'conv-1').draft).toBe('첫 대화 초안');
    expect(getScopeState(state, 'conv-1').grants).toHaveLength(1);
    expect(getScopeState(state, 'conv-2').error).toBe('요청을 보내지 못했어요.');
    expect(getScopeState(state, 'conv-2').draft).toBeUndefined();
  });

  test('preserves newer user edits on SEND_ACCEPTED while consuming matched grants', () => {
    let state = createInitialHelperPanelState();
    const sentText = '장면 정합성을 점검해 줘';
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
      type: 'SET_DRAFT',
      scopeKey: 'conv-1',
      text: '전송 중 새로 작성한 후속 초안',
    });
    state = helperPanelReducer(state, {
      type: 'SEND_ACCEPTED',
      scopeKey: 'conv-1',
      request: { confirmations: ['g-1'] },
      sentText,
      clearDraftIfSame: true,
      currentStoredDraft: '',
      currentStoredSelection: null,
      currentStoredOutline: null,
    });

    const scope = getScopeState(state, 'conv-1');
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

    state = helperPanelReducer(state, { type: 'OPEN_MODEL_PICKER' });
    expect(state.dialog.kind).toBe('model-picker');
    state = helperPanelReducer(state, {
      type: 'SYNC_PANEL_CONTEXT',
      open: false,
      scopeKey: 'conv-2',
    });
    expect(state.dialog).toEqual({ kind: 'none' });
  });
});
