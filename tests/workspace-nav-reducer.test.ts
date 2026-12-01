import { describe, expect, test, vi } from 'vitest';
import type { Content } from '../core/product.js';
import {
  createInitialWorkspaceNavState,
  workspaceNavReducer,
} from '../web/features/workspace/workspace-nav-reducer.js';

const sampleBot = { id: 'bot-1', kind: 'bot', title: 'Bot One', revision: 1 } as unknown as Content;

describe('workspaceNavReducer', () => {
  test('restores initial side panel state for closed, helper, and helper-workspace', () => {
    const closed = createInitialWorkspaceNavState('closed');
    expect(closed.sidePanel).toEqual({ kind: 'closed' });
    expect(closed.helper.mounted).toBe(false);

    const docked = createInitialWorkspaceNavState('helper');
    expect(docked.sidePanel).toEqual({
      kind: 'helper',
      expanded: false,
      returnToSidecar: false,
    });
    expect(docked.helper.mounted).toBe(true);

    const expanded = createInitialWorkspaceNavState('helper-workspace');
    expect(expanded.sidePanel).toEqual({
      kind: 'helper',
      expanded: true,
      returnToSidecar: false,
    });
    expect(expanded.helper.mounted).toBe(true);
  });

  test('settings opened from new-story restores exact new-story modal on close and clears on history pop', () => {
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, {
      type: 'OPEN_NEW_STORY',
      initialBot: sampleBot,
      quickStart: true,
    });
    expect(state.modal).toEqual({
      kind: 'new',
      key: 1,
      initialBot: sampleBot,
      initialFolder: undefined,
      initialPersona: undefined,
      initialModules: undefined,
      quickStart: true,
    });

    state = workspaceNavReducer(state, {
      type: 'OPEN_SETTINGS',
      tab: 'models',
      fromNewStory: true,
    });
    expect(state.modal.kind).toBe('settings');
    if (state.modal.kind === 'settings') {
      expect(state.modal.tab).toBe('models');
      expect(state.modal.returnToNew?.kind).toBe('new');
      expect(state.modal.returnToNew?.quickStart).toBe(false);
    }

    const restored = workspaceNavReducer(state, { type: 'CLOSE_SETTINGS' });
    expect(restored.modal).toEqual({
      kind: 'new',
      key: 1,
      initialBot: sampleBot,
      initialFolder: undefined,
      initialPersona: undefined,
      initialModules: undefined,
      quickStart: false,
    });

    const popped = workspaceNavReducer(state, { type: 'HISTORY_POP' });
    expect(popped.modal).toEqual({ kind: 'none' });
  });

  test('select story chat closes expanded helper workspace but keeps docked helper sidecar open', () => {
    let docked = createInitialWorkspaceNavState('helper');
    docked = workspaceNavReducer(docked, { type: 'OPEN_CHAT_SETTINGS', section: 'prompts' });
    docked = workspaceNavReducer(docked, { type: 'SELECT_STORY_CHAT' });
    expect(docked.modal).toEqual({ kind: 'none' });
    expect(docked.sidePanel).toEqual({
      kind: 'helper',
      expanded: false,
      returnToSidecar: false,
    });

    let expanded = createInitialWorkspaceNavState('helper-workspace');
    expanded = workspaceNavReducer(expanded, { type: 'SELECT_STORY_CHAT' });
    expect(expanded.sidePanel).toEqual({ kind: 'closed' });
    expect(expanded.helper.scope).toBeNull();
  });

  test('outline workspace remembers sidecar origin and restores it when room permits', () => {
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, { type: 'SHOW_SIDE_PANEL', tab: 'outline' });
    expect(state.sidePanel).toEqual({ kind: 'outline' });

    state = workspaceNavReducer(state, {
      type: 'OPEN_OUTLINE_WORKSPACE',
      nodeId: 'node-42',
      epoch: 1000,
    });
    expect(state.sidePanel).toEqual({ kind: 'closed' });
    expect(state.modal).toEqual({ kind: 'outline', returnToSidecar: true });
    expect(state.outline.target).toEqual({ nodeId: 'node-42', epoch: 1000 });

    const restored = workspaceNavReducer(state, {
      type: 'CLOSE_OUTLINE_WORKSPACE',
      restoreSidecar: true,
    });
    expect(restored.modal).toEqual({ kind: 'none' });
    expect(restored.sidePanel).toEqual({ kind: 'outline' });

    const narrow = workspaceNavReducer(state, {
      type: 'CLOSE_OUTLINE_WORKSPACE',
      restoreSidecar: false,
    });
    expect(narrow.modal).toEqual({ kind: 'none' });
    expect(narrow.sidePanel).toEqual({ kind: 'closed' });

    let withHelper = workspaceNavReducer(state, { type: 'SHOW_SIDE_PANEL', tab: 'helper' });
    withHelper = workspaceNavReducer(withHelper, {
      type: 'SET_HELPER_SCOPE',
      scope: { kind: 'chat', chatId: 'c1' },
    });
    const restoredFromHelper = workspaceNavReducer(withHelper, {
      type: 'CLOSE_OUTLINE_WORKSPACE',
      restoreSidecar: true,
    });
    expect(restoredFromHelper.modal).toEqual({ kind: 'none' });
    expect(restoredFromHelper.sidePanel).toEqual({ kind: 'outline' });
    expect(restoredFromHelper.helper.scope).toBeNull();
  });

  test('helper handoff atomically mounts helper, opens panel, sets handoff, and clears resource when requested', () => {
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, {
      type: 'ASK_HELPER_RESOURCE',
      resource: { kind: 'prompt-preset', id: 'p1', revision: 2, title: 'Preset' },
    });
    expect(state.helper.resource?.id).toBe('p1');

    state = workspaceNavReducer(state, {
      type: 'HANDOFF_TO_HELPER',
      clearResource: true,
      closeModal: true,
      handoff: {
        kind: 'draft',
        epoch: 7,
        key: 'k-1',
        text: 'Check this',
        scope: { kind: 'chat', chatId: 'c1' },
      },
    });
    expect(state.helper.mounted).toBe(true);
    expect(state.sidePanel).toEqual({ kind: 'helper', expanded: false, returnToSidecar: false });
    expect(state.helper.resource).toBeNull();
    expect(state.helper.handoff?.key).toBe('k-1');
  });

  test('library open intents and pending navigation transitions stay well-formed', () => {
    const proceed = vi.fn();
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, { type: 'SET_LIBRARY_DIRTY', dirty: true });
    state = workspaceNavReducer(state, {
      type: 'OPEN_LIBRARY_CONTENT',
      tab: 'bot',
      contentId: 'bot-1',
    });
    expect(state.library.openIntent).toEqual({ kind: 'content', id: 'bot-1' });
    state = workspaceNavReducer(state, {
      type: 'CONSUME_LIBRARY_INTENT',
      kind: 'content',
      id: 'other',
    });
    expect(state.library.openIntent).toEqual({ kind: 'content', id: 'bot-1' });
    state = workspaceNavReducer(state, {
      type: 'CONSUME_LIBRARY_INTENT',
      kind: 'content',
      id: 'bot-1',
    });
    expect(state.library.openIntent).toBeNull();

    state = workspaceNavReducer(state, { type: 'SET_PENDING_NAVIGATION', proceed });
    expect(state.pendingNavigation).toEqual({ status: 'confirming', proceed, error: null });
    state = workspaceNavReducer(state, { type: 'START_PENDING_NAVIGATION_WORK' });
    expect(state.pendingNavigation).toEqual({ status: 'working', proceed });
    state = workspaceNavReducer(state, { type: 'FAIL_PENDING_NAVIGATION', error: 'fail' });
    expect(state.pendingNavigation).toEqual({ status: 'confirming', proceed, error: 'fail' });
    state = workspaceNavReducer(state, { type: 'RESOLVE_PENDING_NAVIGATION' });
    expect(state.pendingNavigation).toEqual({ status: 'idle' });
    expect(state.library.dirty).toBe(false);
  });

  test('directing side panel and illustration gallery tab transitions work cleanly', () => {
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, { type: 'SHOW_SIDE_PANEL', tab: 'directing' });
    expect(state.sidePanel).toEqual({ kind: 'directing' });
    expect(state.lastSidePanelTab).toBe('directing');
    state = workspaceNavReducer(state, { type: 'CLOSE_SIDE_PANEL', only: 'directing' });
    expect(state.sidePanel).toEqual({ kind: 'closed' });

    state = workspaceNavReducer(state, {
      type: 'SHOW_LIBRARY',
      tab: 'illustrations',
      illustrationChatFilter: 'c1',
    });
    expect(state.library.tab).toBe('illustrations');
    expect(state.library.illustrationChatFilter).toBe('c1');
    state = workspaceNavReducer(state, { type: 'CLEAR_ILLUSTRATION_CHAT_FILTER' });
    expect(state.library.illustrationChatFilter).toBeNull();
  });

  test('chat tools track sticky mounted flags for lazy modals', () => {
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, { type: 'OPEN_CHAT_TOOL', scope: 'c1', kind: 'export' });
    expect(state.chatTool).toEqual({ scope: 'c1', kind: 'export' });
    expect(state.mountedChatTools.export).toBe(true);
    expect(state.mountedChatTools.handover).toBe(false);
    state = workspaceNavReducer(state, { type: 'CLOSE_CHAT_TOOL' });
    expect(state.chatTool).toBeNull();
    expect(state.mountedChatTools.export).toBe(true);
  });

  test('illustration preset picker opens and closes as a workspace modal', () => {
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, { type: 'OPEN_ILLUSTRATION_PRESET_PICKER' });
    expect(state.modal).toEqual({ kind: 'illustration-preset' });
    state = workspaceNavReducer(state, { type: 'CLOSE_MODAL' });
    expect(state.modal).toEqual({ kind: 'none' });
  });
});
