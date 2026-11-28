import type { ComponentProps, ReactNode } from 'react';
import type { BotChatImportDialog as BotChatImportDialogPanel } from '../../BotChatImportDialog.js';
import type { ChatContextDialog as ChatContextDialogPanel } from '../../ChatContextDialog.js';
import { deferredPanel } from '../../deferredPanel.js';
import { Dialog } from '../../Dialog.js';
import type { ManuscriptExportDialog as ManuscriptExportDialogPanel } from '../../ManuscriptExportDialog.js';
import type { RequestPreviewDialog as RequestPreviewDialogPanel } from '../../RequestPreviewDialog.js';

export function workspaceFallback(title: string, navigation: ReactNode, content: ReactNode) {
  return (
    <>
      <header className="workspace-header">
        {navigation}
        <div className="header-title">
          <h1>{title}</h1>
        </div>
      </header>
      <div className="workspace-fallback-body">{content}</div>
    </>
  );
}

export const LibraryPanel = deferredPanel(
  '서재',
  async () => ({
    default: (await import('../../LibraryPanel.js')).LibraryPanel,
  }),
  (content, props) => workspaceFallback('서재', props.headerLeading, content)
);

export const PromptLibrary = deferredPanel(
  '프롬프트',
  async () => ({
    default: (await import('../../PromptLibrary.js')).PromptLibrary,
  }),
  (content, props) => workspaceFallback('프롬프트', props.headerLeading, content)
);

export const ChatSettingsPanel = deferredPanel(
  '채팅 설정',
  async () => ({
    default: (await import('../../ChatSettingsPanel.js')).ChatSettingsPanel,
  }),
  (content, props) => (
    <Dialog open title={'채팅 설정'} onClose={props.onClose} wide className="settings-dialog">
      {content}
    </Dialog>
  )
);

export const NewStory = deferredPanel('새 채팅', async () => ({
  default: (await import('../../NewStory.js')).NewStory,
}));

export const AppSettingsPanel = deferredPanel(
  '설정',
  async () => ({
    default: (await import('../../WorkspacePanels.js')).AppSettingsPanel,
  }),
  (content, props) => (
    <Dialog open title={'설정'} onClose={props.onClose} wide className="settings-dialog">
      {content}
    </Dialog>
  )
);

export const HelperPanel = deferredPanel(
  '도우미',
  async () => ({
    default: (await import('../../HelperPanel.js')).HelperPanel,
  }),
  (content, props) => (props.open ? <aside className="helper-panel">{content}</aside> : null)
);

export const TasksPanel = deferredPanel('작업 현황', async () => ({
  default: (await import('../../WorkspacePanels.js')).TasksPanel,
}));

export const OutlinePanel = deferredPanel('플롯', async () => ({
  default: (await import('../../OutlinePanel.js')).OutlinePanel,
}));

export const BotChatImportDialog = deferredPanel<ComponentProps<typeof BotChatImportDialogPanel>>(
  '이 봇으로 본문 가져오기',
  async () => ({ default: (await import('../../BotChatImportDialog.js')).BotChatImportDialog }),
  (content, props) => (
    <Dialog open title={'이 봇으로 본문 가져오기'} onClose={props.onClose}>
      {content}
    </Dialog>
  )
);

export const RequestPreviewDialog = deferredPanel<ComponentProps<typeof RequestPreviewDialogPanel>>(
  '다음 요청 미리보기',
  async () => ({ default: (await import('../../RequestPreviewDialog.js')).RequestPreviewDialog }),
  (content, props) => (
    <Dialog open={props.open} title={'다음 요청 미리보기'} onClose={props.onClose}>
      {content}
    </Dialog>
  )
);

export const ManuscriptExportDialog = deferredPanel<
  ComponentProps<typeof ManuscriptExportDialogPanel>
>(
  '원고 내보내기',
  async () => ({
    default: (await import('../../ManuscriptExportDialog.js')).ManuscriptExportDialog,
  }),
  (content, props) => (
    <Dialog open={props.open} title={'원고 내보내기'} onClose={props.onClose}>
      {content}
    </Dialog>
  )
);

export const ChatContextDialog = deferredPanel<ComponentProps<typeof ChatContextDialogPanel>>(
  '마지막 장면의 로어',
  async () => ({ default: (await import('../../ChatContextDialog.js')).ChatContextDialog }),
  (content, props) => (
    <Dialog
      open={!!props.mode}
      title={props.mode === 'compact' ? '컨텍스트 압축' : '마지막 장면의 로어'}
      onClose={props.onClose}
    >
      {content}
    </Dialog>
  )
);
