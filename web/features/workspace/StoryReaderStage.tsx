import { BookOpen } from 'lucide-react';
import type { RefObject } from 'react';
import { libraryCategory } from '../../../core/library-organization.js';
import { canDismissReaderRun } from '../../../core/reader-conversation.js';
import type { ReaderTarget } from '../../../core/reader-target.js';
import { CancelledRun } from '../../CancelledRun.js';
import { contentPortraitUrl } from '../../content-portrait.js';
import { ContentAvatar } from '../../ContentAvatar.js';
import { OnboardingWelcome } from './deferred-panels.js';
import type { ResponseDisplayMode } from '../../presentation-settings.js';
import { ReaderGallery, ReaderPortraitButton } from '../../ReaderGallery.js';
import { ReaderLoadingState } from '../../ReaderLoadingState.js';
import { ReaderPages } from '../../ReaderPages.js';
import { RequestMessage } from '../../RequestMessage.js';
import { RetryFailure } from '../../RetryFailure.js';
import { SceneNavigator } from '../../SceneNavigator.js';
import { SourceReader } from '../../SourceReader.js';
import { ResponseDisplay } from '../../StreamingResponse.js';
import { ThemeBackground } from '../../ThemeBackground.js';
import { TurnActivity } from '../../TurnActivity.js';
import type { StoryState } from '../../useStory.js';

const runFailed = (status: string) =>
  ['failed', 'cancelled', 'interrupted', 'refused', 'partial'].includes(status);

export function StoryReaderStage({
  s,
  readerContent,
  onReaderScroll,
  pendingObserver,
  compact,
  focus,
  showSceneNavigator,
  illustrationsCollapsed,
  sourceEditing,
  optionsBusy,
  responseDisplay,
  sceneDeletionChatId,
  sceneList,
  sceneListOpener,
  mainAvailable,
  onNewStory,
  onShowLibrary,
  onOpenConnectionsSettings,
  onOpenModelSettings,
  onOpenPromptLibrary,
  onOpenGuide,
  onOpenSceneDeletion,
  onNativeNotices,
  onGenerate,
  onSubmitEditedRequest,
  onAskSelectionHelper,
  onRegisterLoreSelection,
  onSourceEditing,
  onInspectRun,
  onOpenSceneTarget,
  onChooseSource,
  onChooseLatest,
  onLatestVisibilityChange,
  onSceneListOpenChange,
  onCurrentSceneLabel,
}: {
  s: StoryState;
  readerContent: RefObject<HTMLElement | null>;
  onReaderScroll: () => void;
  pendingObserver: RefObject<IntersectionObserver | null>;
  compact: boolean;
  focus: boolean;
  showSceneNavigator: boolean;
  illustrationsCollapsed: boolean;
  sourceEditing: boolean;
  optionsBusy: boolean;
  responseDisplay: ResponseDisplayMode;
  sceneDeletionChatId?: string;
  sceneList: boolean;
  sceneListOpener: RefObject<HTMLButtonElement | null>;
  mainAvailable: boolean;
  onNewStory: () => void;
  onShowLibrary: () => void;
  onOpenConnectionsSettings: () => void;
  onOpenModelSettings: () => void;
  onOpenPromptLibrary: () => void;
  onOpenGuide: () => void;
  onOpenSceneDeletion: (chatId: string, sourceId: string) => void;
  onNativeNotices: (messages: string[]) => void;
  onGenerate: StoryState['generate'];
  onSubmitEditedRequest: () => Promise<boolean>;
  onAskSelectionHelper: (sourceId: string, sourceHash: string, text: string) => void;
  onRegisterLoreSelection?: (sourceId: string, text: string) => void;
  onSourceEditing: (sourceId: string, editing: boolean) => void;
  onInspectRun: (runId: string) => void;
  onOpenSceneTarget: (target: ReaderTarget) => void;
  onChooseSource: (id: string, toEnd?: boolean) => void;
  onChooseLatest: () => void;
  onLatestVisibilityChange?: (visible: boolean) => void;
  onSceneListOpenChange: (open: boolean) => void;
  onCurrentSceneLabel: (label: string) => void;
}) {
  return (
    <div
      className={`reader-stage ${!compact && showSceneNavigator && s.detail?.reader.navigation.length ? 'has-scenes' : ''}`}
    >
      <ThemeBackground />
      {s.detail?.chat.id === s.selected && s.attachmentsReady && s.bot && (
        <ReaderGallery key={`gallery:${s.viewKey}`} bot={s.bot} persona={s.persona} />
      )}
      <div
        ref={s.reader}
        className="reader-scrollport"
        data-reader-scrollport
        onScroll={onReaderScroll}
      >
        <section
          ref={readerContent}
          className={`reader${s.selected && !s.detail ? ' reader-awaiting' : ''}`}
          aria-label={'원고'}
          aria-busy={!!s.selected && !s.detail && s.readerLoading}
        >
          {!s.selected ? (
            (() => {
              const botCount = s.library
                ? s.library.contents.filter((item) => libraryCategory(s.library!, item) === 'bot')
                    .length
                : 0;
              if (s.library !== null && s.chatsLoaded && (botCount === 0 || s.chats.length === 0)) {
                return (
                  <OnboardingWelcome
                    hasModels={s.library.models.length > 0}
                    mainReady={mainAvailable}
                    botCount={botCount}
                    chatCount={s.chats.length}
                    onOpenConnections={onOpenConnectionsSettings}
                    onOpenModels={onOpenModelSettings}
                    onShowLibrary={onShowLibrary}
                    onOpenPromptLibrary={onOpenPromptLibrary}
                    onNewStory={onNewStory}
                    onOpenGuide={onOpenGuide}
                  />
                );
              }
              return (
                <div className="empty-state">
                  <BookOpen size={32} />
                  <h2>{'어떤 채팅을 시작할까요?'}</h2>
                  <button onClick={onNewStory}>{'새 채팅'}</button>
                  <button className="secondary" onClick={onShowLibrary}>
                    {'서재 둘러보기'}
                  </button>
                  <div className="empty-state-guide-row">
                    <button
                      type="button"
                      className="ghost empty-state-guide-button"
                      data-testid="open-onboarding-guide"
                      onClick={onOpenGuide}
                    >
                      {'사용 안내 · RisuAI 빠른 시작'}
                    </button>
                  </div>
                </div>
              );
            })()
          ) : !s.detail ? (
            <ReaderLoadingState
              key={s.viewKey}
              loading={s.readerLoading}
              error={s.readerLoadError}
              onRetry={() => void s.refresh(s.selected).catch(() => {})}
            />
          ) : (
            <>
              {(s.profileAsset ||
                (s.sources.length > 0 &&
                  s.attachmentsReady &&
                  s.bot &&
                  contentPortraitUrl(s.bot))) && (
                <div className="story-context" data-fallback={s.profileAsset ? undefined : true}>
                  <ReaderPortraitButton
                    url={s.profileAsset?.url ?? contentPortraitUrl(s.bot)}
                    title={s.bot?.title ?? s.profileAsset?.title ?? '등장인물'}
                  >
                    {s.profileAsset ? (
                      <img
                        className="profile-asset"
                        data-testid="profile-asset"
                        src={s.profileAsset.url}
                        alt={s.profileAsset.description || s.profileAsset.title}
                      />
                    ) : (
                      <ContentAvatar content={s.bot} fullSize />
                    )}
                  </ReaderPortraitButton>
                  {s.bot && <strong className="reader-bot-name">{s.bot.title}</strong>}
                </div>
              )}
              {!s.connected &&
                !s.detail?.reader.activity?.some((item) =>
                  ['queued', 'running'].includes(item.status)
                ) && (
                  <p className="connection-note" role="status">
                    {'연결을 다시 확인하는 중이에요.'}
                  </p>
                )}
              {!s.sources.length && !s.visibleRuns.length && !s.active && (
                <div className="first-scene">
                  {s.bot && contentPortraitUrl(s.bot) && (
                    <ContentAvatar content={s.bot} className="first-scene-avatar" fullSize />
                  )}
                  <h2>{'첫 장면을 들려주세요.'}</h2>
                </div>
              )}
              <ReaderPages
                detail={s.detail}
                head={s.detail?.chat.headRevision ?? null}
                onSelect={s.chooseSource}
              />
              {s.conversation.map((entry) => {
                if (entry.kind === 'source') {
                  const { source, index } = entry;
                  const sourceRun = s.detail!.runs.find((run) => run.id === source.runId);
                  return (
                    <SourceReader
                      storyUiStyle={s.detail!.chat.settings.storyUiStyle}
                      portrait={
                        s.attachmentsReady && s.bot ? (
                          <ReaderGallery scene bot={s.bot} persona={s.persona} />
                        ) : undefined
                      }
                      requestPersona={
                        s.attachmentsReady && s.bot && s.persona ? (
                          <ReaderGallery requestPersona bot={s.bot} persona={s.persona} />
                        ) : undefined
                      }
                      latest={source.id === s.sources.at(-1)?.id}
                      onModelSettings={onOpenModelSettings}
                      contextSummary={sourceRun?.contextSummary}
                      packageStart={sourceRun?.packageStart}
                      opening={!!sourceRun?.opening}
                      startSelection={
                        s.detail!.reader.canChangePackageStart &&
                        source.id === s.detail!.chat.headRevision &&
                        s.detail!.profile &&
                        sourceRun?.packageStart
                          ? {
                              ...sourceRun.packageStart,
                              expectedSettingsRevision: s.detail!.chat.settingsRevision,
                              expectedProfileRevision: s.detail!.profile.revision,
                              userName: s.persona?.title,
                            }
                          : undefined
                      }
                      onStartChanged={() => s.setNotice('첫 메시지를 바꿨어요.')}
                      hasPackages={!!sourceRun?.hasPackages}
                      presentationRefreshKey={s.detail!.reader.presentationRevisions[source.id]}
                      nativeInteractionRevision={s.nativeInteractionRevision}
                      key={source.id}
                      source={source}
                      readerTarget={
                        s.readerTarget?.sourceId === source.id ? s.readerTarget : undefined
                      }
                      index={index + (s.detail?.reader?.start ?? 0)}
                      sceneNumber={
                        s.detail?.reader.navigation.find((item) => item.id === source.id)?.number
                      }
                      request={sourceRun?.request}
                      requestImages={sourceRun?.snapshot.requestImages}
                      jobs={s.detail!.jobs.filter((job) => job.sourceRevision === source.id)}
                      illustrationsCollapsed={illustrationsCollapsed}
                      illustrations={(s.detail!.illustrations ?? []).filter(
                        (item) => item.sourceRevision === source.id
                      )}
                      assets={s.detail!.assets ?? []}
                      imageOwner={s.detail!.profile?.image === true}
                      refresh={() => s.refresh(s.selected)}
                      beginStoryUiAdmission={s.beginStoryUiAdmission}
                      onError={s.setError}
                      onFork={s.fork}
                      deletionDisabled={
                        !!s.active || sourceEditing || sceneDeletionChatId === source.chatId
                      }
                      onDeleteScene={onOpenSceneDeletion}
                      onNativeNotice={onNativeNotices}
                      onRetry={
                        s.canReuseRun(source.runId)
                          ? (mode, text) => onGenerate(source.runId, text, false, mode)
                          : undefined
                      }
                      retryCanReplace={source.id === s.detail!.chat.headRevision}
                      onCheckRequest={
                        s.pendingEditedRunId === source.runId ? onSubmitEditedRequest : undefined
                      }
                      onAskHelper={(sourceId, text) =>
                        onAskSelectionHelper(sourceId, source.hash, text)
                      }
                      onRegisterLore={
                        onRegisterLoreSelection
                          ? (sourceId, text) => onRegisterLoreSelection(sourceId, text)
                          : undefined
                      }
                      memo={s.detail!.reader.sceneMemos?.[source.id] ?? ''}
                      retryDisabled={s.reuseBlocked || optionsBusy}
                      onEditingChange={onSourceEditing}
                      activity={(slots) =>
                        sourceRun && (
                          <TurnActivity
                            leading={slots.leading}
                            badges={slots.badges}
                            run={sourceRun}
                            source={source}
                            jobs={s.detail!.jobs}
                            illustrations={s.detail!.illustrations}
                            activities={s.detail!.reader.responseActivity ?? []}
                            connected={s.connected}
                            revision={s.detail!.reader.cursor}
                            refresh={() => s.refresh(s.selected)}
                            onError={s.setError}
                            onInspect={onInspectRun}
                          />
                        )
                      }
                    />
                  );
                }
                const { run } = entry;
                if (canDismissReaderRun(run))
                  return (
                    <CancelledRun
                      key={run.id}
                      run={run}
                      disabled={s.reuseBlocked || optionsBusy}
                      onRetry={s.canReuseRun(run.id) ? () => void onGenerate(run.id) : undefined}
                      onSubmit={
                        s.canReuseRun(run.id) ? (text) => onGenerate(run.id, text) : undefined
                      }
                      onConfirm={
                        s.pendingEditedRunId === run.id ? onSubmitEditedRequest : undefined
                      }
                      onDismiss={() => s.dismissCancelledRun(run.id)}
                      onHistory={() => onInspectRun(run.id)}
                    />
                  );
                return (
                  <article
                    className="pending-turn"
                    key={run.id}
                    data-testid="pending-run"
                    data-run-id={run.id}
                    ref={(node) => {
                      if (node && runFailed(run.status)) {
                        const observer = pendingObserver.current;
                        observer?.observe(node);
                        return () => observer?.unobserve(node);
                      }
                    }}
                  >
                    <RequestMessage
                      runId={run.id}
                      request={run.request}
                      images={run.snapshot.requestImages}
                      disabled={s.reuseBlocked || optionsBusy}
                      editHint={'수정한 요청을 현재 설정으로 다시 실행해요.'}
                      onSubmit={
                        s.canReuseRun(run.id) ? (text) => onGenerate(run.id, text) : undefined
                      }
                      onConfirm={
                        s.pendingEditedRunId === run.id ? onSubmitEditedRequest : undefined
                      }
                    />
                    <div className="run-outcome">
                      <TurnActivity
                        run={run}
                        jobs={[]}
                        activities={s.detail!.reader.activity ?? []}
                        connected={s.connected}
                        revision={s.detail!.reader.cursor}
                        refresh={() => s.refresh(s.selected)}
                        onError={s.setError}
                        onInspect={onInspectRun}
                      />
                      <ResponseDisplay
                        storyUiStyle={s.detail!.chat.settings.storyUiStyle}
                        mode={responseDisplay}
                        taskKind="main"
                        taskId={run.id}
                        taskStatus={run.status}
                      />
                      {runFailed(run.status) && (
                        <RetryFailure
                          onRejudge={
                            run.canRejudge && s.canReuseRun(run.id)
                              ? () => {
                                  void onGenerate(run.id, undefined, true);
                                }
                              : undefined
                          }
                          status={run.status}
                          error={run.error}
                          disabled={s.reuseBlocked || optionsBusy}
                          onRetry={
                            s.canReuseRun(run.id)
                              ? () => {
                                  void onGenerate(run.id);
                                }
                              : undefined
                          }
                          onSettings={() => {
                            if (run.error?.includes('PROMPT_')) onOpenPromptLibrary();
                            else onOpenModelSettings();
                          }}
                          onDetails={() => onInspectRun(run.id)}
                          onHistory={() => onInspectRun('')}
                        />
                      )}
                    </div>
                  </article>
                );
              })}
              <ReaderPages
                detail={s.detail}
                head={s.detail?.chat.headRevision ?? null}
                onSelect={s.chooseSource}
                end
              />
            </>
          )}
        </section>
      </div>
      {s.detail && !focus && (compact || showSceneNavigator) && (
        <SceneNavigator
          key={s.viewKey}
          detail={s.detail}
          reader={s.reader}
          target={s.readSource}
          onTarget={onOpenSceneTarget}
          onSelect={onChooseSource}
          onLatest={onChooseLatest}
          compact={compact}
          onLatestVisibilityChange={onLatestVisibilityChange}
          listOpen={sceneList}
          onListOpenChange={onSceneListOpenChange}
          onCurrentLabel={onCurrentSceneLabel}
          compactListOpener={sceneListOpener}
        />
      )}
    </div>
  );
}
