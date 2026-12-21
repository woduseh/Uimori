import type { ComponentProps, ReactNode } from 'react';
import type { BotChatImportDialog as BotChatImportDialogPanel } from './BotChatImportDialog.js';
import type { ChatContextDialog as ChatContextDialogPanel } from '../story/ChatContextDialog.js';
import type { ChatModelPicker as ChatModelPickerPanel } from '../story/ChatModelPicker.js';
import type { IllustrationPresetPicker as IllustrationPresetPickerPanel } from '../illustration/IllustrationPresetPicker.js';
import type { ChatPromptOptions as ChatPromptOptionsPanel } from '../story/ChatPromptOptions.js';
import type { CommandPalette as CommandPalettePanel } from './CommandPalette.js';
import { deferredPanel } from '../../ui/deferredPanel.js';
import { DestinationHeader } from '../../ui/DestinationHeader.js';
import { Dialog } from '../../ui/Dialog.js';
import type { ManuscriptExportDialog as ManuscriptExportDialogPanel } from '../story/ManuscriptExportDialog.js';
import type { ManuscriptSearchPanel as ManuscriptSearchPanelComponent } from '../story/ManuscriptSearch.js';
import type { OnboardingGuideDialog as OnboardingGuideDialogPanel } from './OnboardingGuideDialog.js';
import type { OnboardingWelcome as OnboardingWelcomePanel } from './OnboardingWelcome.js';
import type { DirectingPanel as DirectingPanelComponent } from '../story/DirectingPanel.js';
import type { IllustrationGallery as IllustrationGalleryComponent } from '../illustration/IllustrationGallery.js';
import type { RequestPreviewDialog as RequestPreviewDialogPanel } from '../story/RequestPreviewDialog.js';
import type { ReadingSettingsContent as ReadingSettingsContentComponent } from './ReadingSettingsContent.js';
import type { SceneDeleteDialog as SceneDeleteDialogPanel } from '../reader/SceneDeleteAction.js';
import type { ContentPicker as ContentPickerComponent } from '../library/ContentPicker.js';
import type { PackageStartPicker as PackageStartPickerPanel } from '../library/PackageStartPicker.js';

export function destinationFallback(title: string, navigation: ReactNode, content: ReactNode) {
  return (
    <section className="destination-page is-loading" aria-label={title}>
      <DestinationHeader title={title} leading={navigation} />
      <div className="destination-page-fallback">{content}</div>
    </section>
  );
}

export const LibraryPanel = deferredPanel(
  '서재',
  async () => ({
    default: (await import('../library/LibraryPanel.js')).LibraryPanel,
  }),
  (content, props) => destinationFallback('서재', props.headerLeading, content)
);

export const PromptLibrary = deferredPanel(
  '프롬프트',
  async () => ({
    default: (await import('../library/PromptLibrary.js')).PromptLibrary,
  }),
  (content, props) => destinationFallback('프롬프트', props.headerLeading, content)
);

export const ChatSettingsPanel = deferredPanel(
  '채팅 설정',
  async () => ({
    default: (await import('../story/ChatSettingsPanel.js')).ChatSettingsPanel,
  }),
  (content, props) => (
    <Dialog open title={'채팅 설정'} onClose={props.onClose} wide page className="settings-dialog">
      {content}
    </Dialog>
  )
);

export const NewStory = deferredPanel('새 채팅', async () => ({
  default: (await import('../story/NewStory.js')).NewStory,
}));

export const AppSettingsPanel = deferredPanel(
  '설정',
  async () => ({
    default: (await import('../settings/AppSettingsPanel.js')).AppSettingsPanel,
  }),
  (content, props) => (
    <Dialog open title={'설정'} onClose={props.onClose} wide page className="settings-dialog">
      {content}
    </Dialog>
  )
);

export const HelperPanel = deferredPanel(
  '도우미',
  async () => ({
    default: (await import('../helper/HelperPanel.js')).HelperPanel,
  }),
  (content, props) => (props.open ? <aside className="helper-panel">{content}</aside> : null)
);

export const TasksPanel = deferredPanel('작업 현황', async () => ({
  default: (await import('../story/TasksPanel.js')).TasksPanel,
}));

export const BotChatImportDialog = deferredPanel<ComponentProps<typeof BotChatImportDialogPanel>>(
  '이 봇으로 본문 가져오기',
  async () => ({ default: (await import('./BotChatImportDialog.js')).BotChatImportDialog }),
  (content, props) => (
    <Dialog open title={'이 봇으로 본문 가져오기'} onClose={props.onClose}>
      {content}
    </Dialog>
  )
);

export const RequestPreviewDialog = deferredPanel<ComponentProps<typeof RequestPreviewDialogPanel>>(
  '다음 요청 미리보기',
  async () => ({
    default: (await import('../story/RequestPreviewDialog.js')).RequestPreviewDialog,
  }),
  (content, props) => (
    <Dialog open={props.open} title={'다음 요청 미리보기'} onClose={props.onClose}>
      {content}
    </Dialog>
  )
);

export const SceneDeleteDialog = deferredPanel<ComponentProps<typeof SceneDeleteDialogPanel>>(
  '장면 삭제 범위',
  async () => ({ default: (await import('../reader/SceneDeleteAction.js')).SceneDeleteDialog }),
  (content, props) =>
    props.visible ? (
      <Dialog
        open
        title={'장면 삭제 범위'}
        role="alertdialog"
        variant="confirmation"
        onClose={props.onClose}
      >
        {content}
      </Dialog>
    ) : null
);

export const ManuscriptExportDialog = deferredPanel<
  ComponentProps<typeof ManuscriptExportDialogPanel>
>(
  '원고 내보내기',
  async () => ({
    default: (await import('../story/ManuscriptExportDialog.js')).ManuscriptExportDialog,
  }),
  (content, props) => (
    <Dialog open={props.open} title={'원고 내보내기'} onClose={props.onClose}>
      {content}
    </Dialog>
  )
);

export const ChatContextDialog = deferredPanel<ComponentProps<typeof ChatContextDialogPanel>>(
  '마지막 장면의 로어',
  async () => ({ default: (await import('../story/ChatContextDialog.js')).ChatContextDialog }),
  (content, props) => (
    <Dialog open={!!props.mode} title={'마지막 장면의 로어'} onClose={props.onClose}>
      {content}
    </Dialog>
  )
);

export const DirectingPanel = deferredPanel<ComponentProps<typeof DirectingPanelComponent>>(
  '디렉팅 보드',
  async () => ({ default: (await import('../story/DirectingPanel.js')).DirectingPanel }),
  (content, props) => (props.open ? <aside className="directing-panel">{content}</aside> : null)
);

export const IllustrationGallery = deferredPanel<
  ComponentProps<typeof IllustrationGalleryComponent>
>(
  '삽화 갤러리',
  async () => ({
    default: (await import('../illustration/IllustrationGallery.js')).IllustrationGallery,
  }),
  (content, props) => destinationFallback('삽화 갤러리', props.headerLeading, content)
);

export const OnboardingWelcome = deferredPanel<ComponentProps<typeof OnboardingWelcomePanel>>(
  '빠른 시작',
  async () => ({
    default: (await import('./OnboardingWelcome.js')).OnboardingWelcome,
  })
);

export const OnboardingGuideDialog = deferredPanel<
  ComponentProps<typeof OnboardingGuideDialogPanel>
>(
  'RisuAI 빠른 시작 안내',
  async () => ({
    default: (await import('./OnboardingGuideDialog.js')).OnboardingGuideDialog,
  }),
  (content, props) =>
    props.open ? (
      <Dialog
        open
        title={'RisuAI 빠른 시작 안내'}
        onClose={props.onClose}
        wide
        className="onboarding-guide-dialog"
      >
        {content}
      </Dialog>
    ) : null
);

export const ChatPromptOptions = deferredPanel<ComponentProps<typeof ChatPromptOptionsPanel>>(
  '창작 옵션',
  async () => ({
    default: (await import('../story/ChatPromptOptions.js')).ChatPromptOptions,
  }),
  (content, props) => (props.open ? <aside className="chat-prompt-options">{content}</aside> : null)
);

export const ManuscriptSearchPanel = deferredPanel<
  ComponentProps<typeof ManuscriptSearchPanelComponent>
>('채팅 검색', async () => ({
  default: (await import('../story/ManuscriptSearch.js')).ManuscriptSearchPanel,
}));

export const CommandPalette = deferredPanel<ComponentProps<typeof CommandPalettePanel>>(
  '명령 팔레트',
  async () => ({
    default: (await import('./CommandPalette.js')).CommandPalette,
  }),
  () => null
);

export const ChatModelPicker = deferredPanel<ComponentProps<typeof ChatModelPickerPanel>>(
  '본문 모델 선택',
  async () => ({
    default: (await import('../story/ChatModelPicker.js')).ChatModelPicker,
  }),
  (content, props) =>
    props.open ? (
      <Dialog open title={'본문 모델 선택'} sheet onClose={props.onClose}>
        {content}
      </Dialog>
    ) : null
);

export const IllustrationPresetPicker = deferredPanel<
  ComponentProps<typeof IllustrationPresetPickerPanel>
>(
  '삽화 프리셋 선택',
  async () => ({
    default: (await import('../illustration/IllustrationPresetPicker.js')).IllustrationPresetPicker,
  }),
  (content, props) =>
    props.open ? (
      <Dialog open title={'삽화 프리셋 선택'} sheet onClose={props.onClose}>
        {content}
      </Dialog>
    ) : null
);

export const ReadingSettingsContent = deferredPanel<
  ComponentProps<typeof ReadingSettingsContentComponent>
>('읽기 설정', async () => ({
  default: (await import('./ReadingSettingsContent.js')).ReadingSettingsContent,
}));

export const StoryWorkspaceHeader = deferredPanel<Record<string, never>>(
  '이야기 헤더',
  async () => ({
    default: (await import('./StoryWorkspaceHeader.js')).StoryWorkspaceHeader,
  }),
  (content) => <header className="workspace-header">{content}</header>
);

export const StoryReaderStage = deferredPanel<Record<string, never>>(
  '이야기 본문',
  async () => ({
    default: (await import('./StoryReaderStage.js')).StoryReaderStage,
  }),
  (content) => <div className="reader-stage">{content}</div>
);

export const StoryComposerDock = deferredPanel<Record<string, never>>(
  '입력창',
  async () => ({
    default: (await import('./StoryComposerDock.js')).StoryComposerDock,
  }),
  (content) => <div className="composer-dock">{content}</div>
);

export const ContentPicker = deferredPanel<ComponentProps<typeof ContentPickerComponent>>(
  '페르소나 선택',
  async () => ({
    default: (await import('../library/ContentPicker.js')).ContentPicker,
  })
);

export const PackageStartPicker = deferredPanel<ComponentProps<typeof PackageStartPickerPanel>>(
  '첫 메시지 바꾸기',
  async () => ({
    default: (await import('../library/PackageStartPicker.js')).PackageStartPicker,
  }),
  (content, props) =>
    props.open ? (
      <Dialog
        open
        title={'첫 메시지 바꾸기'}
        onClose={props.onClose}
        className="package-start-picker-dialog"
      >
        {content}
      </Dialog>
    ) : null
);
