import { BookOpen, ListRestart } from 'lucide-react';
import { useMemo, useState } from 'react';
import { canUseContentAs } from '../../../core/product.js';
import { libraryCategory } from '../../../core/library-organization.js';
import { contentPortraitUrl } from '../library/content-portrait.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import { PackageStartPicker, type PackageStartSelection } from '../library/PackageStartPicker.js';
import { WorkStartSummaryCard } from '../story/WorkStartSummaryCard.js';
import { OnboardingWelcome } from './deferred-panels.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceActions } from './WorkspaceNavContext.js';
import { EmptyState } from '../../ui/EmptyState.js';

export function ReaderWelcome() {
  const { story, mainAvailable } = useStoryContext();
  const actions = useWorkspaceActions();
  const { library } = story;
  const botCount = library
    ? library.contents.filter(
        (item) => canUseContentAs(item, 'bot') && libraryCategory(library, item) === 'bot'
      ).length
    : 0;
  if (library !== null && story.chatsLoaded && (botCount === 0 || story.chats.length === 0)) {
    return (
      <OnboardingWelcome
        hasModels={library.models.length > 0}
        mainReady={mainAvailable}
        botCount={botCount}
        chatCount={story.chats.length}
        onOpenConnections={() => actions.openSettingsTab('connections', 'providers')}
        onOpenModels={actions.openModelSettings}
        onCreateNativeWork={actions.openNewNativeWork}
        onInstallStarterWork={() => actions.installStarterWork()}
        onShowLibrary={() => actions.showLibrary()}
        onImportRisu={actions.openRisuImport}
        onOpenPromptLibrary={() => actions.showLibrary('prompts')}
        onNewStory={() => actions.newStory()}
        onOpenGuide={actions.openOnboardingGuide}
      />
    );
  }
  return (
    <EmptyState
      size="page"
      className="reader-empty"
      icon={BookOpen}
      title={'어떤 채팅을 시작할까요?'}
      actions={
        <>
          <button type="button" onClick={() => actions.newStory()}>
            {'새 채팅'}
          </button>
          <button type="button" className="secondary" onClick={() => actions.showLibrary()}>
            {'서재 둘러보기'}
          </button>
          <div className="reader-empty-guide">
            <button
              type="button"
              className="ghost"
              data-testid="open-onboarding-guide"
              onClick={actions.openOnboardingGuide}
            >
              {'우이모리 시작 안내'}
            </button>
          </div>
        </>
      }
    />
  );
}

export function ReaderFirstScene({ refresh }: { refresh: () => Promise<void> }) {
  const { story } = useStoryContext();
  const actions = useWorkspaceActions();
  const [emptyStartPickerOpen, setEmptyStartPickerOpen] = useState(false);
  const emptyStartSelection = useMemo<PackageStartSelection | undefined>(() => {
    const detail = story.detail;
    if (
      !detail ||
      !detail.reader.canChangePackageStart ||
      detail.chat.headRevision !== null ||
      detail.profile?.revision === undefined
    )
      return undefined;
    const botAttachment = detail.profile.packageAttachments?.find(
      (item) => item.role === 'bot' && item.id === detail.chat.botId
    );
    if (!botAttachment) return undefined;
    return {
      packageId: botAttachment.id,
      packageRevision: botAttachment.revision,
      startId: null,
      expectedSettingsRevision: detail.chat.settingsRevision,
      expectedProfileRevision: detail.profile.revision,
      userName: story.persona?.title,
    };
  }, [story.detail, story.persona?.title]);

  if (!story.detail) return null;
  return (
    <div className="first-scene">
      {story.bot && contentPortraitUrl(story.bot) && (
        <ContentAvatar content={story.bot} className="first-scene-avatar" fullSize />
      )}
      <h2>{'첫 장면을 들려주세요.'}</h2>
      {story.detail?.profile?.workSession?.fields.length ? (
        <WorkStartSummaryCard
          chatId={story.detail.chat.id}
          workSession={story.detail.profile.workSession}
          onEditWorkControls={() => actions.showSidePanel('directing', 'work')}
        />
      ) : null}
      {emptyStartSelection && (
        <>
          <button
            type="button"
            className="secondary first-scene-start-button"
            onClick={() => setEmptyStartPickerOpen(true)}
          >
            <ListRestart size={16} aria-hidden="true" />
            {'첫 메시지 고르기'}
          </button>
          <PackageStartPicker
            open={emptyStartPickerOpen}
            onClose={() => setEmptyStartPickerOpen(false)}
            chatId={story.detail.chat.id}
            selection={emptyStartSelection}
            refresh={refresh}
            onError={story.setError}
          />
        </>
      )}
    </div>
  );
}
