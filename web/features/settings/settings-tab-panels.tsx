import type { ComponentProps } from 'react';
import { ReadingSettingsContent } from '../workspace/deferred-panels.js';
import { deferredPanel } from '../../ui/deferredPanel.js';
import type { IllustrationSettingsEditor as IllustrationSettingsEditorPanel } from '../illustration/IllustrationSettingsEditor.js';
import type { PromptWorkspaceEditor as PromptWorkspaceEditorPanel } from '../library/PromptWorkspaceEditor.js';
import type { ModelWorkspaceEditor as ModelWorkspaceEditorPanel } from '../providers/ModelWorkspaceEditor.js';
import type { ConnectionEditor as ConnectionEditorPanel } from '../providers/ProviderManagement.js';
import type { SystemDiagnosticsSection as SystemDiagnosticsPanel } from '../providers/SystemDiagnosticsSection.js';
import type { UsagePanel as UsagePanelComponent } from '../providers/UsagePanel.js';
import type { InputSuggestionSettingsPanel as InputSuggestionSettingsPanelComponent } from '../story/InputSuggestionSettingsPanel.js';
import type { LoreContextDefaultsEditor as LoreContextDefaultsEditorPanel } from '../story/LoreContextDefaultsEditor.js';
import type { AgentPermissionSettings as AgentPermissionSettingsPanel } from './AgentPermissionSettings.js';
import type { AppAbout as AppAboutPanel } from './AppAbout.js';
import type { ArchivePanel as ArchivePanelComponent } from './ArchivePanel.js';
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

export const ConnectionSettingsTab = deferredPanel<ComponentProps<typeof ConnectionEditorPanel>>(
  '프로바이더와 모델',
  async () => ({
    default: (await import('../providers/ProviderManagement.js')).ConnectionEditor,
  })
);

export const LoreSettingsTab = deferredPanel<ComponentProps<typeof LoreContextDefaultsEditorPanel>>(
  '로어 컨텍스트',
  async () => ({
    default: (await import('../story/LoreContextDefaultsEditor.js')).LoreContextDefaultsEditor,
  })
);

export const AgentPermissionSettingsTab = deferredPanel<
  ComponentProps<typeof AgentPermissionSettingsPanel>
>('에이전트와 구독', async () => ({
  default: (await import('./AgentPermissionSettings.js')).AgentPermissionSettings,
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

export const DataSettingsTab = deferredPanel<ComponentProps<typeof ArchivePanelComponent>>(
  '백업과 복원',
  async () => ({ default: (await import('./ArchivePanel.js')).ArchivePanel })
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
  'agent-permissions': () => AgentPermissionSettingsTab.preload(),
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
