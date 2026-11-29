import { BookOpen } from 'lucide-react';
import { memo, useMemo } from 'react';
import { libraryCategory } from '../../../core/library-organization.js';
import { canDismissReaderRun } from '../../../core/reader-conversation.js';
import { CancelledRun } from '../../CancelledRun.js';
import { contentPortraitUrl } from '../../content-portrait.js';
import { ContentAvatar } from '../../ContentAvatar.js';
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
import { type SourceReaderEnv, SourceReaderEnvContext } from '../reader/SourceReaderEnvContext.js';
import { OnboardingWelcome } from './deferred-panels.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading, useScenePosition } from './SceneNavContext.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceActions } from './WorkspaceNavContext.js';

const runFailed = (status: string) =>
  ['failed', 'cancelled', 'interrupted', 'refused', 'partial'].includes(status);

function SceneNavigatorHost() {
  const { s, chooseSource, chooseLatest } = useStoryContext();
  const { compact, sceneNavigatorEnabled } = usePresentation();
  const { focus } = useFocusReading();
  const { sceneList, setSceneList, sceneListOpener, updateScenePosition, updateLatestPosition } =
    useScenePosition();
  const { openSceneTarget } = useWorkspaceActions();
  const showSceneNavigator = sceneNavigatorEnabled && !focus;

  if (!s.detail || focus || (!compact && !showSceneNavigator)) return null;
  return (
    <SceneNavigator
      key={s.viewKey}
      detail={s.detail}
      reader={s.reader}
      target={s.readSource}
      onTarget={openSceneTarget}
      onSelect={chooseSource}
      onLatest={chooseLatest}
      compact={compact}
      onLatestVisibilityChange={compact ? updateLatestPosition : undefined}
      listOpen={sceneList}
      onListOpenChange={setSceneList}
      onCurrentLabel={updateScenePosition}
      compactListOpener={sceneListOpener}
    />
  );
}

export const StoryReaderStage = memo(function StoryReaderStage() {
  const {
    s,
    readerContent,
    onReaderScroll,
    pendingObserver,
    sourceEditing,
    onSourceEditing,
    optionsBusy,
    sceneDeletion,
    mainAvailable,
    openSceneDeletion,
    pushNativeNotices,
    generate,
  } = useStoryContext();
  const { compact, sceneNavigatorEnabled, illustrationsCollapsed, responseDisplay } =
    usePresentation();
  const { focus } = useFocusReading();
  const actions = useWorkspaceActions();
  const showSceneNavigator = sceneNavigatorEnabled && !focus;
  const sceneDeletionChatId = sceneDeletion?.chatId;

  const sourceReaderEnv = useMemo<SourceReaderEnv>(() => {
    const portrait =
      s.attachmentsReady && s.bot ? (
        <ReaderGallery scene bot={s.bot} persona={s.persona} />
      ) : undefined;
    const requestPersona =
      s.attachmentsReady && s.bot && s.persona ? (
        <ReaderGallery requestPersona bot={s.bot} persona={s.persona} />
      ) : undefined;
    return {
      portrait,
      requestPersona,
      illustrationsCollapsed,
      assets: s.detail?.assets ?? [],
      imageOwner: s.detail?.profile?.image === true,
      refresh: () => s.refresh(s.selected),
      onError: s.setError,
      onNativeNotice: pushNativeNotices,
      onFork: s.fork,
      onDeleteScene: openSceneDeletion,
      deletionDisabled: !!s.active || sourceEditing || sceneDeletionChatId === s.selected,
      onModelSettings: actions.openModelSettings,
      retryDisabled: s.reuseBlocked || optionsBusy,
      onEditingChange: onSourceEditing,
      onAskHelper: actions.askSelectionHelper,
      onRegisterLore: actions.registerLoreSelection,
      onStartChanged: () => s.setNotice('첫 메시지를 바꿨어요.'),
      nativeInteractionRevision: s.nativeInteractionRevision,
      beginStoryUiAdmission: s.beginStoryUiAdmission,
      storyUiStyle: s.detail?.chat.settings.storyUiStyle,
    };
  }, [
    s.attachmentsReady,
    s.bot,
    s.persona,
    illustrationsCollapsed,
    s.detail?.assets,
    s.detail?.profile?.image,
    s.detail?.chat.settings.storyUiStyle,
    s.refresh,
    s.selected,
    s.setError,
    s.setNotice,
    pushNativeNotices,
    s.fork,
    openSceneDeletion,
    s.active,
    sourceEditing,
    sceneDeletionChatId,
    actions,
    s.reuseBlocked,
    optionsBusy,
    onSourceEditing,
    s.nativeInteractionRevision,
    s.beginStoryUiAdmission,
  ]);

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
                    onOpenConnections={actions.openConnectionsSettings}
                    onOpenModels={actions.openModelSettings}
                    onShowLibrary={() => actions.showLibrary()}
                    onOpenPromptLibrary={() => actions.showLibrary('prompts')}
                    onNewStory={() => actions.newStory()}
                    onOpenGuide={actions.openOnboardingGuide}
                  />
                );
              }
              return (
                <div className="empty-state">
                  <BookOpen size={32} />
                  <h2>{'어떤 채팅을 시작할까요?'}</h2>
                  <button onClick={() => actions.newStory()}>{'새 채팅'}</button>
                  <button className="secondary" onClick={() => actions.showLibrary()}>
                    {'서재 둘러보기'}
                  </button>
                  <div className="empty-state-guide-row">
                    <button
                      type="button"
                      className="ghost empty-state-guide-button"
                      data-testid="open-onboarding-guide"
                      onClick={actions.openOnboardingGuide}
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
            <SourceReaderEnvContext value={sourceReaderEnv}>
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
                      key={source.id}
                      source={source}
                      index={index + (s.detail?.reader?.start ?? 0)}
                      sceneNumber={
                        s.detail?.reader.navigation.find((item) => item.id === source.id)?.number
                      }
                      jobs={s.detail!.jobs.filter((job) => job.sourceRevision === source.id)}
                      illustrations={(s.detail!.illustrations ?? []).filter(
                        (item) => item.sourceRevision === source.id
                      )}
                      latest={source.id === s.sources.at(-1)?.id}
                      readerTarget={
                        s.readerTarget?.sourceId === source.id ? s.readerTarget : undefined
                      }
                      memo={s.detail!.reader.sceneMemos?.[source.id] ?? ''}
                      run={sourceRun}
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
                      presentationRefreshKey={s.detail!.reader.presentationRevisions[source.id]}
                      onRetry={
                        s.canReuseRun(source.runId)
                          ? (mode, text) => generate(source.runId, text, false, mode)
                          : undefined
                      }
                      retryCanReplace={source.id === s.detail!.chat.headRevision}
                      onCheckRequest={
                        s.pendingEditedRunId === source.runId
                          ? () => actions.submitRequest(true)
                          : undefined
                      }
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
                            onInspect={actions.inspectRun}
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
                      onRetry={s.canReuseRun(run.id) ? () => void generate(run.id) : undefined}
                      onSubmit={
                        s.canReuseRun(run.id) ? (text) => generate(run.id, text) : undefined
                      }
                      onConfirm={
                        s.pendingEditedRunId === run.id
                          ? () => actions.submitRequest(true)
                          : undefined
                      }
                      onDismiss={() => s.dismissCancelledRun(run.id)}
                      onHistory={() => actions.inspectRun(run.id)}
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
                        s.canReuseRun(run.id) ? (text) => generate(run.id, text) : undefined
                      }
                      onConfirm={
                        s.pendingEditedRunId === run.id
                          ? () => actions.submitRequest(true)
                          : undefined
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
                        onInspect={actions.inspectRun}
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
                                  void generate(run.id, undefined, true);
                                }
                              : undefined
                          }
                          status={run.status}
                          error={run.error}
                          disabled={s.reuseBlocked || optionsBusy}
                          onRetry={
                            s.canReuseRun(run.id)
                              ? () => {
                                  void generate(run.id);
                                }
                              : undefined
                          }
                          onSettings={() => {
                            if (run.error?.includes('PROMPT_')) actions.showLibrary('prompts');
                            else actions.openModelSettings();
                          }}
                          onDetails={() => actions.inspectRun(run.id)}
                          onHistory={() => actions.inspectRun('')}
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
            </SourceReaderEnvContext>
          )}
        </section>
      </div>
      <SceneNavigatorHost />
    </div>
  );
});
