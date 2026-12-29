import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { ChatOptionState } from '../core/chat-options.js';
import { createEmptyNativeCreativeProgram } from '../core/native-creative-program.js';
import {
  initialProviderEditorState,
  providerEditorReducer,
} from '../web/features/providers/provider-editor-state.js';
import { initialModel } from '../web/features/providers/provider-model-draft.js';
import { optionDraftValues, reviewOptionDraft } from '../web/features/story/chat-option-draft.js';
import {
  createInitialWorkspaceNavState,
  workspaceNavReducer,
} from '../web/features/workspace/workspace-nav-reducer.js';
import { queryKeys } from '../web/lib/query-client.js';

describe('editor navigation and drafts', () => {
  it('keeps a pinned opening on the saved revision when the live work advanced after listing', async () => {
    const client = new QueryClient();
    const listedRevision = 1;
    const current = { id: 'work', revision: 2, openings: ['개정 첫 장면'] };
    const pinned = { id: 'work', revision: 1, openings: ['기존 첫 장면'] };
    await client.fetchQuery({
      queryKey: queryKeys.contentRevision('work', listedRevision),
      queryFn: async () => current,
      staleTime: 5 * 60_000,
    });
    const choice = await client.fetchQuery({
      queryKey: queryKeys.contentSnapshot('work', pinned.revision),
      queryFn: async () => pinned,
      staleTime: Number.POSITIVE_INFINITY,
    });
    expect(choice).toEqual(pinned);
    expect(client.getQueryData(queryKeys.contentRevision('work', listedRevision))).toEqual(current);
  });

  it('retains Back cancellation and the original destination after a failed save', () => {
    const proceed = () => {};
    const cancel = () => {};
    const pending = workspaceNavReducer(createInitialWorkspaceNavState('closed'), {
      type: 'SET_PENDING_NAVIGATION',
      proceed,
      cancel,
    });
    const saving = workspaceNavReducer(pending, { type: 'START_PENDING_NAVIGATION_WORK' });
    const failed = workspaceNavReducer(saving, { type: 'FAIL_PENDING_NAVIGATION', error: null });
    expect(failed.pendingNavigation).toEqual({
      status: 'confirming',
      proceed,
      cancel,
      error: null,
    });
    const staying = workspaceNavReducer(failed, { type: 'CANCEL_PENDING_NAVIGATION' });
    expect(staying.pendingNavigation).toEqual({ status: 'idle' });
  });

  it('preserves a suspended new chat while the guide from model settings is visible', () => {
    const composing = workspaceNavReducer(createInitialWorkspaceNavState('closed'), {
      type: 'OPEN_NEW_STORY',
      quickStart: false,
    });
    const settings = workspaceNavReducer(composing, {
      type: 'OPEN_SETTINGS',
      fromNewStory: true,
    });
    const leaving = workspaceNavReducer(settings, { type: 'CLOSE_SETTINGS' });
    const guide = workspaceNavReducer(leaving, { type: 'OPEN_GUIDE' });
    expect(guide.guide.open).toBe(true);
    expect(workspaceNavReducer(guide, { type: 'CLOSE_GUIDE' }).modal).toEqual(composing.modal);
  });

  it('keeps explicit role assignment for edits but never transfers it to a different model', () => {
    const opened = providerEditorReducer(initialProviderEditorState(), {
      type: 'model.open',
      value: initialModel(),
    });
    for (const checked of [false, true]) {
      const assigned = providerEditorReducer(opened, { type: 'model.assignRoles', checked });
      const edited = providerEditorReducer(assigned, {
        type: 'model.change',
        update: (draft) => ({ ...draft, title: '편집 중' }),
      });
      expect(edited.model.assignRoles).toBe(checked);
      const copy = providerEditorReducer(edited, {
        type: 'model.open',
        value: initialModel(),
        copy: true,
      });
      expect(copy.model.assignRoles).toBeUndefined();
    }
  });

  it('keeps invalidated options out of fixed and one-off payloads and preserves the original inputs', () => {
    const base: ChatOptionState = {
      chatId: 'chat',
      revision: 1,
      workspaceRevision: 1,
      binding: { owner: 'preset:current', definitionHash: 'old' },
      program: createEmptyNativeCreativeProgram(),
      controls: [
        { id: 'note', label: '메모', type: 'text', default: '' },
        { id: 'tone', label: '말투', type: 'text', default: '' },
        { id: 'mode', label: '장르', type: 'text', default: '' },
      ],
      fixedValues: { mode: '추리' },
      globalValues: {},
      pending: [],
      conflicts: [],
    };
    const draft = {
      note: { value: '첫 줄\n둘째 줄' },
      tone: { value: '존댓말' },
      mode: { inherit: true as const },
    };
    const saved = {
      ...base,
      revision: 2,
      binding: { ...base.binding, definitionHash: 'new' },
      controls: base.controls?.filter((item) => item.id === 'tone'),
      fixedValues: {},
    };
    const review = reviewOptionDraft(base, draft, saved);
    expect(review.discarded).toContainEqual(
      expect.objectContaining({ label: '메모', value: draft.note.value })
    );
    expect(review.discarded).toContainEqual(
      expect.objectContaining({ label: '장르', unset: true })
    );
    expect(optionDraftValues(saved, review.draft)).toEqual({
      fixed: { tone: '존댓말' },
      oneoff: { tone: '존댓말' },
    });
    const switched = reviewOptionDraft(base, draft, {
      ...base,
      binding: { ...base.binding, owner: 'preset:other' },
    });
    expect(switched.discarded).toHaveLength(3);
    expect(switched.draft).toEqual({});
  });
});
