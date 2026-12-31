import { describe, expect, test, vi } from 'vitest';
import type { StoryState } from '../web/features/story/useStory.js';
import { buildPaletteEntries } from '../web/features/workspace/WorkspaceDialogs.js';

function stubStoryState(): StoryState {
  return {
    destination: 'story',
    selected: 'chat-1',
    chats: [],
    detail: null,
    library: null,
    setError: vi.fn(),
  } as unknown as StoryState;
}

describe('PR 5 command palette shortcut entries', () => {
  test('populates shortcut badges for app settings, sidebar toggle, and right panel toggle', () => {
    const onOpenAppSettings = vi.fn();
    const onToggleSidebar = vi.fn();
    const onToggleRightPanel = vi.fn();
    const entries = buildPaletteEntries({
      story: stubStoryState(),
      helperWorkspaceOpen: false,
      helperOpen: false,
      workspacePanelOpen: false,
      sidebarHidden: false,
      compact: false,
      focus: false,
      sessionRequired: false,
      onNewStory: vi.fn(),
      onShowLibrary: vi.fn(),
      onShowGallery: vi.fn(),
      onOpenHelper: vi.fn(),
      onOpenDirecting: vi.fn(),
      onOpenChatSettings: vi.fn(),
      onOpenReadingSettings: vi.fn(),
      onOpenTasks: vi.fn(),
      onOpenModulePicker: vi.fn(),
      onOpenIllustrationPresetPicker: vi.fn(),
      onToggleFocus: vi.fn(),
      onToggleSidebar,
      onToggleRightPanel,
      onOpenAppSettings,
      onFocusComposerChat: vi.fn(),
      onSelectChat: vi.fn(),
      onOpenResource: vi.fn(async () => {}),
      onOpenSettingsTab: vi.fn(),
      onOpenGuide: vi.fn(),
    });

    const settingsEntry = entries.find((entry) => entry.id === 'app-settings');
    const sidebarEntry = entries.find((entry) => entry.id === 'toggle-sidebar');
    const panelEntry = entries.find((entry) => entry.id === 'toggle-right-panel');

    expect(settingsEntry?.shortcut).toBe('settings.open');
    expect(sidebarEntry?.shortcut).toBe('navigation.toggle');
    expect(sidebarEntry?.label).toBe('사이드바 접기');
    expect(panelEntry?.shortcut).toBe('rightPanel.toggle');
    expect(panelEntry?.label).toBe('우측 패널 열기');

    settingsEntry?.run();
    sidebarEntry?.run();
    panelEntry?.run();
    expect(onOpenAppSettings).toHaveBeenCalledTimes(1);
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
    expect(onToggleRightPanel).toHaveBeenCalledTimes(1);
  });

  test('omits desktop sidebar toggle on compact viewports and reflects open panel state', () => {
    const entries = buildPaletteEntries({
      story: stubStoryState(),
      helperWorkspaceOpen: false,
      helperOpen: false,
      workspacePanelOpen: true,
      sidebarHidden: true,
      compact: true,
      focus: false,
      sessionRequired: false,
      onNewStory: vi.fn(),
      onShowLibrary: vi.fn(),
      onShowGallery: vi.fn(),
      onOpenHelper: vi.fn(),
      onOpenDirecting: vi.fn(),
      onOpenChatSettings: vi.fn(),
      onOpenReadingSettings: vi.fn(),
      onOpenTasks: vi.fn(),
      onOpenModulePicker: vi.fn(),
      onOpenIllustrationPresetPicker: vi.fn(),
      onToggleFocus: vi.fn(),
      onToggleSidebar: vi.fn(),
      onToggleRightPanel: vi.fn(),
      onOpenAppSettings: vi.fn(),
      onFocusComposerChat: vi.fn(),
      onSelectChat: vi.fn(),
      onOpenResource: vi.fn(async () => {}),
      onOpenSettingsTab: vi.fn(),
      onOpenGuide: vi.fn(),
    });

    expect(entries.find((entry) => entry.id === 'toggle-sidebar')).toBeUndefined();
    expect(entries.find((entry) => entry.id === 'toggle-right-panel')?.label).toBe(
      '우측 패널 닫기'
    );
  });
});
