import { memo, useMemo } from 'react';
import type { Illustration } from '../../../core/illustration.js';
import { canAcceptPartialRunAtHead } from '../../../core/partial-run-recovery.js';
import { canDismissReaderRun } from '../../../core/reader-conversation.js';
import type { ReaderNavigationTarget } from '../reader/reader-navigation.js';
import type {
  Job,
  ReaderActivity,
  ReaderRun,
  SceneBranchInfo,
  Source,
} from '../../../core/types.js';
import { CancelledRun } from '../story/CancelledRun.js';
import { ReaderPages } from '../reader/ReaderPages.js';
import { RequestMessage } from '../story/RequestMessage.js';
import { RetryFailure } from '../story/RetryFailure.js';
import type { SceneHeaderSlots } from '../reader/SceneHeader.js';
import { SourceReader } from '../reader/SourceReader.js';
import { ResponseDisplay } from '../reader/StreamingResponse.js';
import { TurnActivity } from '../story/TurnActivity.js';
import { RegionErrorBoundary } from '../../ui/DeferredPanel.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import type { StoryState } from '../story/useStory.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading } from './FocusReadingContext.js';
import { presentationRefreshKey, type useReaderSceneIndex } from './useReaderSceneIndex.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceActions } from './WorkspaceNavContext.js';

const EMPTY_JOBS: Job[] = [];
const EMPTY_ILLUSTRATIONS: Illustration[] = [];
const EMPTY_ACTIVITIES: ReaderActivity[] = [];

const runFailed = (status: string) =>
  ['failed', 'cancelled', 'interrupted', 'refused', 'partial'].includes(status);

const StoryReaderSceneRow = memo(function StoryReaderSceneRow({
  source,
  focusReading,
  index,
  sceneNumber,
  jobs,
  illustrations,
  activities,
  readerTarget,
  branchInfo,
  run,
  canChangePackageStart,
  isHead,
  settingsRevision,
  profileRevision,
  personaTitle,
  presentationRefreshKey,
  canReuse,
  isPendingEdited,
  connected,
  generate,
  onCheckPendingRequest,
  onRefresh,
  onError,
  onInspect,
}: {
  source: Source;
  focusReading: boolean;
  index: number;
  sceneNumber?: number;
  jobs: Job[];
  illustrations: Illustration[];
  activities: ReaderActivity[];
  readerTarget?: ReaderNavigationTarget;
  branchInfo?: SceneBranchInfo;
  run?: ReaderRun;
  canChangePackageStart: boolean;
  isHead: boolean;
  settingsRevision: number;
  profileRevision?: number;
  personaTitle?: string;
  presentationRefreshKey?: string | number;
  canReuse: boolean;
  isPendingEdited: boolean;
  connected: boolean;
  generate: StoryState['generate'];
  onCheckPendingRequest: () => Promise<boolean>;
  onRefresh: () => Promise<void>;
  onError: (value: string | Error | null) => void;
  onInspect: (runId: string) => void;
}) {
  const startSelection = useMemo(
    () =>
      canChangePackageStart && isHead && profileRevision !== undefined && run?.packageStart
        ? {
            ...run.packageStart,
            expectedSettingsRevision: settingsRevision,
            expectedProfileRevision: profileRevision,
            userName: personaTitle,
          }
        : undefined,
    [
      canChangePackageStart,
      isHead,
      profileRevision,
      run?.packageStart,
      settingsRevision,
      personaTitle,
    ]
  );

  const onRetry = useMemo(
    () =>
      canReuse && source.runId
        ? (mode?: 'replace' | 'copy', text?: string) =>
            generate(source.runId ?? undefined, text, false, mode)
        : undefined,
    [canReuse, generate, source.runId]
  );

  const onCheckRequest = isPendingEdited ? onCheckPendingRequest : undefined;

  const sceneRevision = useMemo(() => {
    const jobStamp = jobs.map((job) => `${job.id}:${job.status}:${job.revision ?? 0}`).join(',');
    const illusStamp = illustrations
      .map((item) => `${item.id}:${item.status}:${item.updatedAt}`)
      .join(',');
    const activityStamp = activities.map((item) => `${item.id}:${item.status}`).join(',');
    return `${run?.status ?? ''}:${run?.phase ?? ''}:${source.editRevision ?? 0}:${jobStamp}:${illusStamp}:${activityStamp}`;
  }, [run?.status, run?.phase, source.editRevision, jobs, illustrations, activities]);

  const activity = useMemo(
    () =>
      run
        ? (slots: SceneHeaderSlots) => (
            <TurnActivity
              leading={slots.leading}
              badges={slots.badges}
              renderHeader={slots.renderHeader}
              run={run}
              source={source}
              jobs={jobs}
              illustrations={illustrations}
              activities={activities}
              connected={connected}
              revision={sceneRevision}
              refresh={onRefresh}
              onError={onError}
              onInspect={onInspect}
            />
          )
        : undefined,
    [
      run,
      source,
      jobs,
      illustrations,
      activities,
      connected,
      sceneRevision,
      onRefresh,
      onError,
      onInspect,
    ]
  );

  return (
    <SourceReader
      source={source}
      focusReading={focusReading}
      index={index}
      sceneNumber={sceneNumber}
      jobs={jobs}
      illustrations={illustrations}
      latest={isHead}
      readerTarget={readerTarget}
      branchInfo={branchInfo}
      run={run}
      startSelection={startSelection}
      presentationRefreshKey={presentationRefreshKey}
      onRetry={onRetry}
      retryCanReplace={isHead}
      onCheckRequest={onCheckRequest}
      activity={activity}
    />
  );
});

function PendingReaderTurn({
  run,
  effectiveBotAssetsEnabled,
}: {
  run: ReaderRun;
  effectiveBotAssetsEnabled: boolean;
}) {
  const { story, optionsBusy, generate, pendingObserver } = useStoryContext();
  const { responseDisplay } = usePresentation();
  const actions = useWorkspaceActions();
  const detail = story.detail;
  if (!detail) return null;
  const canReuse = story.canReuseRun(run.id);
  const dismissible = canDismissReaderRun(run);
  const disabled = story.reuseBlocked || optionsBusy;
  const onRetry = canReuse ? () => void generate(run.id) : undefined;
  const onSubmit = canReuse ? (text: string) => generate(run.id, text) : undefined;
  const onConfirm =
    story.pendingEditedRunId === run.id ? () => actions.submitRequest(true) : undefined;
  const onAcceptPartial =
    run.canAcceptPartial &&
    canReuse &&
    canAcceptPartialRunAtHead(run, {
      headRevision: detail.chat.headRevision,
      headSourceHash: detail.reader.headSourceHash,
      hasActiveRun: dismissible && Boolean(story.active),
    })
      ? () => void story.acceptPartialRun(run.id)
      : undefined;

  if (dismissible)
    return (
      <CancelledRun
        run={run}
        disabled={disabled}
        onAcceptPartial={onAcceptPartial}
        onRetry={onRetry}
        onSubmit={onSubmit}
        onConfirm={onConfirm}
        onDismiss={() => story.dismissCancelledRun(run.id)}
        onHistory={() => actions.inspectRun(run.id)}
      />
    );
  return (
    <article
      className="pending-turn"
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
        disabled={disabled}
        editHint={'수정한 요청을 현재 설정으로 다시 실행해요.'}
        onSubmit={onSubmit}
        onConfirm={onConfirm}
      />
      <div className="run-outcome">
        <TurnActivity
          run={run}
          jobs={[]}
          activities={detail.reader.activity ?? []}
          connected={story.connected}
          revision={detail.reader.cursor}
          refresh={() => story.refresh(story.selected)}
          onError={story.setError}
          onInspect={actions.inspectRun}
        />
        <ResponseDisplay
          storyUiStyle={detail.chat.settings.storyUiStyle}
          isNativeWork={Boolean(detail.reader.isNativeWork)}
          imageAliases={
            !effectiveBotAssetsEnabled
              ? undefined
              : detail.reader.isNativeWork
                ? run.imageAliases
                : detail.reader.imageAliases
          }
          botAssetsEnabled={effectiveBotAssetsEnabled}
          mode={responseDisplay}
          taskKind="main"
          taskId={run.id}
          taskStatus={run.status}
          executionMode={run.executionMode}
          executionProtocol={run.executionProtocol}
        />
        {runFailed(run.status) && (
          <RetryFailure
            onAcceptPartial={onAcceptPartial}
            partialText={run.partialText}
            onRejudge={
              run.canRejudge && canReuse
                ? () => {
                    void generate(run.id, undefined, true);
                  }
                : undefined
            }
            status={run.status}
            error={run.error}
            rejection={run.rejection}
            disabled={disabled}
            onRetry={onRetry}
            onSettings={(target) => {
              if (target.scope === 'app') actions.openSettingsTab(target.tab);
              else actions.openChatSettings(target.section);
            }}
            onDetails={() => actions.inspectRun(run.id)}
            onHistory={() => actions.inspectRun('')}
          />
        )}
      </div>
    </article>
  );
}

export function StoryReaderConversation({
  sceneIndex,
  effectiveBotAssetsEnabled,
  refreshCurrentChat,
}: {
  sceneIndex: ReturnType<typeof useReaderSceneIndex>;
  effectiveBotAssetsEnabled: boolean;
  refreshCurrentChat: () => Promise<void>;
}) {
  const { story, generate } = useStoryContext();
  const { compact } = usePresentation();
  const { focus } = useFocusReading();
  const actions = useWorkspaceActions();
  const onCheckPendingRequest = useStableHandler(() => actions.submitRequest(true));
  const { jobsBySource, illustrationsBySource, runsById, navNumberById, activitiesBySource } =
    sceneIndex;
  const detail = story.detail;
  if (!detail) return null;
  const pages = { detail, head: detail.chat.headRevision, onSelect: story.chooseSource };
  return (
    <>
      <ReaderPages {...pages} />
      {story.conversation.map((entry) => {
        if (entry.kind === 'pending')
          return (
            <PendingReaderTurn
              key={entry.run.id}
              run={entry.run}
              effectiveBotAssetsEnabled={effectiveBotAssetsEnabled}
            />
          );
        const { source, index } = entry;
        const presentationRevision = detail.reader.presentationRevisions[source.id] ?? '';
        const sourceRun = source.runId ? runsById.get(source.runId) : undefined;
        return (
          <RegionErrorBoundary
            key={source.id}
            label={'장면'}
            presentation="inline"
            resetKey={`${source.id}:${source.hash}:${presentationRevision}`}
          >
            <StoryReaderSceneRow
              source={source}
              focusReading={compact && focus}
              index={index + detail.reader.start}
              sceneNumber={navNumberById.get(source.id)}
              jobs={jobsBySource.get(source.id) ?? EMPTY_JOBS}
              illustrations={illustrationsBySource.get(source.id) ?? EMPTY_ILLUSTRATIONS}
              activities={activitiesBySource.get(source.id) ?? EMPTY_ACTIVITIES}
              readerTarget={
                story.readerTarget?.sourceId === source.id ? story.readerTarget : undefined
              }
              branchInfo={detail.reader.branchTree?.[source.id]}
              run={sourceRun}
              canChangePackageStart={!!detail.reader.canChangePackageStart}
              isHead={source.id === detail.chat.headRevision}
              settingsRevision={detail.chat.settingsRevision}
              profileRevision={detail.profile?.revision}
              personaTitle={story.persona?.title}
              presentationRefreshKey={presentationRefreshKey(
                presentationRevision,
                effectiveBotAssetsEnabled
              )}
              canReuse={source.runId ? story.canReuseRun(source.runId) : false}
              isPendingEdited={source.runId !== null && story.pendingEditedRunId === source.runId}
              connected={story.connected}
              generate={generate}
              onCheckPendingRequest={onCheckPendingRequest}
              onRefresh={refreshCurrentChat}
              onError={story.setError}
              onInspect={actions.inspectRun}
            />
          </RegionErrorBoundary>
        );
      })}
      <ReaderPages {...pages} end />
    </>
  );
}
