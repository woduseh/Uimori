import { describe, expect, it } from 'vitest';
import {
  createInitialWorkspaceNavState,
  workspaceNavReducer,
} from '../web/features/workspace/workspace-nav-reducer.js';

describe('workspaceNavReducer library content shortcut and return-to-chat lifecycle', () => {
  it('closes active modals and stores returnToChat when opening content from a chat', () => {
    const initial = workspaceNavReducer(createInitialWorkspaceNavState('closed'), {
      type: 'OPEN_NAVIGATION',
    });
    expect(initial.modal).toEqual({ kind: 'navigation' });

    const opened = workspaceNavReducer(initial, {
      type: 'OPEN_LIBRARY_CONTENT',
      tab: 'bot',
      contentId: 'bot-1',
      returnToChatId: 'chat-1',
    });

    expect(opened.modal).toEqual({ kind: 'none' });
    expect(opened.library.tab).toBe('bot');
    expect(opened.library.openIntent).toEqual({ kind: 'content', id: 'bot-1' });
    expect(opened.library.returnToChat).toEqual({ chatId: 'chat-1', contentId: 'bot-1' });
  });

  it('clears returnToChat when closing the editor, switching library destinations, or returning to chat', () => {
    const opened = workspaceNavReducer(createInitialWorkspaceNavState('closed'), {
      type: 'OPEN_LIBRARY_CONTENT',
      tab: 'bot',
      contentId: 'bot-1',
      returnToChatId: 'chat-1',
    });

    // Initial mount of LibraryPanel reports editorOpen=false before initialContentId finishes loading.
    const initialMountReport = workspaceNavReducer(opened, {
      type: 'SET_LIBRARY_EDITOR_OPEN',
      open: false,
    });
    expect(initialMountReport.library.returnToChat).toEqual({
      chatId: 'chat-1',
      contentId: 'bot-1',
    });

    const stillOpen = workspaceNavReducer(initialMountReport, {
      type: 'SET_LIBRARY_EDITOR_OPEN',
      open: true,
    });
    expect(stillOpen.library.returnToChat).toEqual({ chatId: 'chat-1', contentId: 'bot-1' });

    const closedEditor = workspaceNavReducer(stillOpen, {
      type: 'SET_LIBRARY_EDITOR_OPEN',
      open: false,
    });
    expect(closedEditor.library.returnToChat).toBeNull();

    const clearedByList = workspaceNavReducer(stillOpen, {
      type: 'SHOW_LIBRARY',
      tab: 'bot',
    });
    expect(clearedByList.library.returnToChat).toBeNull();

    const clearedByTab = workspaceNavReducer(stillOpen, {
      type: 'SET_LIBRARY_TAB',
      tab: 'persona',
    });
    expect(clearedByTab.library.returnToChat).toBeNull();

    const clearedByPrompt = workspaceNavReducer(stillOpen, {
      type: 'OPEN_LIBRARY_PROMPT',
      presetId: 'preset-1',
    });
    expect(clearedByPrompt.library.returnToChat).toBeNull();

    const clearedByNewWork = workspaceNavReducer(stillOpen, {
      type: 'OPEN_NEW_NATIVE_WORK',
    });
    expect(clearedByNewWork.library.returnToChat).toBeNull();

    const clearedBySelectChat = workspaceNavReducer(stillOpen, {
      type: 'SELECT_STORY_CHAT',
    });
    expect(clearedBySelectChat.library.returnToChat).toBeNull();

    const clearedByChatWorkspace = workspaceNavReducer(stillOpen, {
      type: 'OPEN_CHAT_WORKSPACE',
    });
    expect(clearedByChatWorkspace.library.returnToChat).toBeNull();

    const clearedExplicitly = workspaceNavReducer(stillOpen, {
      type: 'CLEAR_LIBRARY_RETURN_CHAT',
    });
    expect(clearedExplicitly.library.returnToChat).toBeNull();
  });

  it('replaces returnToChat with null when opening another content without a chat return target', () => {
    const fromChat = workspaceNavReducer(createInitialWorkspaceNavState('closed'), {
      type: 'OPEN_LIBRARY_CONTENT',
      tab: 'bot',
      contentId: 'bot-1',
      returnToChatId: 'chat-1',
    });

    const fromLibrary = workspaceNavReducer(fromChat, {
      type: 'OPEN_LIBRARY_CONTENT',
      tab: 'persona',
      contentId: 'persona-1',
    });

    expect(fromLibrary.library.returnToChat).toBeNull();
    expect(fromLibrary.library.openIntent).toEqual({ kind: 'content', id: 'persona-1' });
  });
});
