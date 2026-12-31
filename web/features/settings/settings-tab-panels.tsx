import type { ComponentProps } from 'react';
import { ReadingSettingsContent } from '../workspace/deferred-panels.js';
import { deferredPanel } from '../../ui/DeferredPanel.js';
import type { IllustrationSettingsEditor as IllustrationSettingsEditorPanel } from '../illustration/IllustrationSettingsEditor.js';
import type { PromptWorkspaceEditor as PromptWorkspaceEditorPanel } from '../library/PromptWorkspaceEditor.js';
import type { ModelWorkspaceEditor as ModelWorkspaceEditorPanel } from '../providers/ModelWorkspaceEditor.js';
import type { ProviderManagement as ProviderManagementPanel } from '../providers/ProviderManagement.js';
import type { SystemDiagnosticsSection as SystemDiagnosticsPanel } from '../providers/SystemDiagnosticsSection.js';
import type { UsagePanel as UsagePanelComponent } from '../providers/UsagePanel.js';
import type { InputSuggestionSettingsPanel as InputSuggestionSettingsPanelComponent } from '../story/InputSuggestionSettingsPanel.js';
import type { LoreContextDefaultsEditor as LoreContextDefaultsEditorPanel } from '../story/LoreContextDefaultsEditor.js';
import type { AgentsAndSubscriptionsSettings as AgentsAndSubscriptionsSettingsPanel } from './AgentsAndSubscriptionsSettings.js';
import type { AppAbout as AppAboutPanel } from './AppAbout.js';
import type { BackupAndRestorePanel as BackupAndRestorePanelComponent } from './BackupAndRestorePanel.js';
import type { GeneralSettingsTab as GeneralSettingsTabPanel } from './GeneralSettingsTab.js';
import type { ThemeSettings as ThemeSettingsPanel } from './ThemeSettings.js';

export const GeneralSettingsTab = deferredPanel<ComponentProps<typeof GeneralSettingsTabPanel>>(
  '일반',
  async () => ({ default: (await import('./GeneralSettingsTab.js')).GeneralSettingsTab })
);

export const ReadingSettingsTab = ReadingSettingsContent;

export const GenerationSettingsTab = deferredPanel<Record<string, never>>(
  '생성 기본값',
  async () => ({
    default: (await import('../story/ChatGenerationDefaults.js')).ChatGenerationDefaults,
  })
);

export const ShortcutSettingsTab = deferredPanel<Record<string, never>>(
  '단축키 변경',
  async () => ({
    default: (await import('./ShortcutSettings.js')).ShortcutSettings,
  })
);

export const ThemeSettingsTab = deferredPanel<ComponentProps<typeof ThemeSettingsPanel>>(
  '테마와 색상',
  async () => ({ default: (await import('./ThemeSettings.js')).ThemeSettings })
);

export const ModelSettingsTab = deferredPanel<ComponentProps<typeof ModelWorkspaceEditorPanel>>(
  '역할별 모델',
  async () => ({
    default: (await import('../providers/ModelWorkspaceEditor.js')).ModelWorkspaceEditor,
  })
);

export const PromptSettingsTab = deferredPanel<ComponentProps<typeof PromptWorkspaceEditorPanel>>(
  '기본 프롬프트',
  async () => ({
    default: (await import('../library/PromptWorkspaceEditor.js')).PromptWorkspaceEditor,
  })
);

export const ConnectionSettingsTab = deferredPanel<ComponentProps<typeof ProviderManagementPanel>>(
  '프로바이더와 모델',
  async () => ({
    default: (await import('../providers/ProviderManagement.js')).ProviderManagement,
  })
);

export const LoreSettingsTab = deferredPanel<ComponentProps<typeof LoreContextDefaultsEditorPanel>>(
  '로어 컨텍스트',
  async () => ({
    default: (await import('../story/LoreContextDefaultsEditor.js')).LoreContextDefaultsEditor,
  })
);

export const AgentsAndSubscriptionsSettingsTab = deferredPanel<
  ComponentProps<typeof AgentsAndSubscriptionsSettingsPanel>
>('에이전트와 구독', async () => ({
  default: (await import('./AgentsAndSubscriptionsSettings.js')).AgentsAndSubscriptionsSettings,
}));

export const IllustrationSettingsTab = deferredPanel<
  ComponentProps<typeof IllustrationSettingsEditorPanel>
>('삽화', async () => ({
  default: (await import('../illustration/IllustrationSettingsEditor.js'))
    .IllustrationSettingsEditor,
}));

export const InputSuggestionSettingsTab = deferredPanel<
  ComponentProps<typeof InputSuggestionSettingsPanelComponent>
>('다음 입력 제안', async () => ({
  default: (await import('../story/InputSuggestionSettingsPanel.js')).InputSuggestionSettingsPanel,
}));

export const UsageSettingsTab = deferredPanel<ComponentProps<typeof UsagePanelComponent>>(
  '사용량',
  async () => ({ default: (await import('../providers/UsagePanel.js')).UsagePanel })
);

export const DiagnosticsSettingsTab = deferredPanel<ComponentProps<typeof SystemDiagnosticsPanel>>(
  '서버 진단',
  async () => ({
    default: (await import('../providers/SystemDiagnosticsSection.js')).SystemDiagnosticsSection,
  })
);

export const DataSettingsTab = deferredPanel<ComponentProps<typeof BackupAndRestorePanelComponent>>(
  '백업과 복원',
  async () => ({ default: (await import('./BackupAndRestorePanel.js')).BackupAndRestorePanel })
);

export const AboutSettingsTab = deferredPanel<NonNullable<ComponentProps<typeof AppAboutPanel>>>(
  '앱 정보',
  async () => ({ default: (await import('./AppAbout.js')).AppAbout })
);

const tabPreloaders: Record<string, () => void> = {
  general: () => GeneralSettingsTab.preload(),
  reading: () => ReadingSettingsTab.preload(),
  themes: () => ThemeSettingsTab.preload(),
  models: () => ModelSettingsTab.preload(),
  prompts: () => PromptSettingsTab.preload(),
  connections: () => ConnectionSettingsTab.preload(),
  generation: () => GenerationSettingsTab.preload(),
  lore: () => LoreSettingsTab.preload(),
  'agent-permissions': () => AgentsAndSubscriptionsSettingsTab.preload(),
  illustrations: () => IllustrationSettingsTab.preload(),
  'input-suggestions': () => InputSuggestionSettingsTab.preload(),
  usage: () => UsageSettingsTab.preload(),
  diagnostics: () => DiagnosticsSettingsTab.preload(),
  data: () => DataSettingsTab.preload(),
  about: () => AboutSettingsTab.preload(),
};

export function preloadSettingsTab(key: string, detail?: 'providers' | 'shortcuts') {
  tabPreloaders[key]?.();
  if (detail === 'shortcuts') ShortcutSettingsTab.preload();
}
