import {
  memo,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { scanStoryUi } from '#story-ui/scan';
import {
  hasCompleteNativeMediaToken,
  stripIncompleteStreamingMediaTail,
} from '../../../core/native-media.js';
import {
  splitCompletedParagraphBlocks,
  type ReadingImageAliases,
  type UnresolvedImagePolicy,
} from '../../../core/reading-markdown.js';
import type { ModelExecutionMode, ProviderProtocol } from '../../../core/product.js';
import type { ResponseTaskKind } from '../../../core/response-stream.js';
import { createResponseStreamStore, isResponseTaskActive } from './response-stream-store.js';
import { HelperMessageProse } from '../helper/HelperMessageProse.js';
import { LegacyStoryUi, StoryUi } from './LazyStoryUi.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { RunningIcon } from '../../ui/ui-icons.js';
import type { ResponseDisplayMode } from '../../lib/presentation-settings.js';
import { PlainProse, Prose } from './Prose.js';
import { useSourceReaderEnv } from './SourceReaderEnvContext.js';
import { useOptionalPresentation } from '../workspace/PresentationContext.js';
import { resolveEffectiveVisualDensity } from './visuals/visual-state.js';
import { useStoryUiSegments } from './story-ui-parser.js';
import './streaming-response.css';

type StoryStyle = import('#story-ui/scan').StoryUiStyleSetting;

type StreamingStoryProps = {
  text: string;
  style?: StoryStyle;
  runId?: string;
  isNativeWork?: boolean;
  imageAliases?: ReadingImageAliases;
  botAssetsEnabled?: boolean;
  unresolvedImagePolicy?: UnresolvedImagePolicy;
};

const PendingParagraph = memo(function PendingParagraph({
  text,
  imageAliases,
  disableBotAssets,
  unresolvedImagePolicy,
}: {
  text: string;
  imageAliases?: ReadingImageAliases;
  disableBotAssets?: boolean;
  unresolvedImagePolicy?: UnresolvedImagePolicy;
}) {
  const safeText = stripIncompleteStreamingMediaTail(text);
  if (!safeText) return null;
  if (hasCompleteNativeMediaToken(safeText)) {
    return (
      <div className="streaming-pending">
        <Prose
          text={safeText}
          imageAliases={imageAliases}
          disableBotAssets={disableBotAssets}
          unresolvedImagePolicy={unresolvedImagePolicy}
        />
      </div>
    );
  }
  return (
    <p className="streaming-pending">
      <PlainProse text={safeText} />
    </p>
  );
});

const StreamingProse = memo(function StreamingProse({
  text,
  finished,
  imageAliases,
  botAssetsEnabled = true,
  unresolvedImagePolicy,
}: {
  text: string;
  finished: boolean;
  imageAliases?: ReadingImageAliases;
  botAssetsEnabled?: boolean;
  unresolvedImagePolicy?: UnresolvedImagePolicy;
}) {
  const disableBotAssets = !botAssetsEnabled;
  const effectiveAliases = disableBotAssets ? undefined : imageAliases;
  if (finished) {
    return text ? (
      <Prose
        text={text}
        imageAliases={effectiveAliases}
        disableBotAssets={disableBotAssets}
        unresolvedImagePolicy={unresolvedImagePolicy}
      />
    ) : null;
  }
  const { blocks, pending } = splitCompletedParagraphBlocks(text);
  return (
    <>
      {blocks.map((block, index) => (
        <Prose
          key={index}
          text={block}
          imageAliases={effectiveAliases}
          disableBotAssets={disableBotAssets}
          unresolvedImagePolicy={unresolvedImagePolicy}
        />
      ))}
      <PendingParagraph
        text={pending}
        imageAliases={effectiveAliases}
        disableBotAssets={disableBotAssets}
        unresolvedImagePolicy={unresolvedImagePolicy}
      />
    </>
  );
});

const StreamingHelperText = memo(function StreamingHelperText({
  text,
  finished,
}: {
  text: string;
  finished: boolean;
}) {
  if (finished) return text ? <HelperMessageProse text={text} /> : null;
  const { blocks, pending } = splitCompletedParagraphBlocks(text);
  const last = pending.includes('<story-ui')
    ? scanStoryUi(pending, { streaming: true }).at(-1)
    : undefined;
  const composing = last?.kind === 'ui' && last.streaming;
  return (
    <div className="helper-prose-stream">
      {blocks.map((block, index) => (
        <HelperMessageProse key={index} text={block} />
      ))}
      <PendingParagraph text={composing ? pending.slice(0, last.start) : pending} />
      {composing && (
        <LoadingState presentation="placeholder" label={'이야기 화면을 구성하는 중이에요…'} />
      )}
    </div>
  );
});

export const StreamingStoryText = memo(function StreamingStoryText({
  text,
  style,
  isNativeWork = false,
  imageAliases,
  botAssetsEnabled = true,
  unresolvedImagePolicy,
  finished = false,
}: StreamingStoryProps & { finished?: boolean }) {
  const parts = useStoryUiSegments(text, !finished);
  const disableBotAssets = !botAssetsEnabled;
  const effectiveAliases = disableBotAssets ? undefined : imageAliases;
  const effectivePolicy = unresolvedImagePolicy ?? (isNativeWork ? 'omit' : 'literal');
  const allowedStreamingUrls = useMemo(() => {
    if (!isNativeWork) return undefined;
    if (disableBotAssets || !effectiveAliases) return [];
    return Object.values(effectiveAliases).filter(
      (url): url is string => typeof url === 'string' && url.length > 0
    );
  }, [isNativeWork, disableBotAssets, effectiveAliases]);
  return (
    <>
      {parts.map((part, index) =>
        part.kind === 'prose' ? (
          index === parts.length - 1 ? (
            <StreamingProse
              key={part.id}
              text={
                finished
                  ? part.text
                  : stripIncompleteStreamingMediaTail(
                      part.text.replace(/<(?:s(?:t(?:o(?:r(?:y(?:-(?:u(?:i)?)?)?)?)?)?)?)?$/iu, '')
                    )
              }
              finished={finished}
              imageAliases={effectiveAliases}
              botAssetsEnabled={botAssetsEnabled}
              unresolvedImagePolicy={effectivePolicy}
            />
          ) : (
            <Prose
              key={part.id}
              text={part.text}
              imageAliases={effectiveAliases}
              disableBotAssets={disableBotAssets}
              unresolvedImagePolicy={effectivePolicy}
            />
          )
        ) : part.kind === 'ui' ? (
          <StoryUi
            key={part.id}
            segment={part}
            style={style}
            allowedImageUrls={allowedStreamingUrls}
            disableBotAssets={disableBotAssets}
          />
        ) : (
          <LegacyStoryUi key={part.id} text={part.text} />
        )
      )}
    </>
  );
});

const THOUGHT_TAIL_CHARS = 600;
export function thoughtTail(thought: string) {
  const plain = thought.replaceAll('**', '').trim();
  if (plain.length <= THOUGHT_TAIL_CHARS) return plain;
  const tail = plain.slice(-THOUGHT_TAIL_CHARS);
  const start = tail.search(/\s/u);
  return '…' + tail.slice(start < 0 ? 0 : start).trimStart();
}

export function PartialResponse({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="partial-response" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{'일부 응답 보기'}</summary>
      {open && children}
    </details>
  );
}

type ResponseProps = {
  taskKind: ResponseTaskKind;
  taskId: string;
  taskStatus?: string;
  executionMode?: ModelExecutionMode;
  executionProtocol?: ProviderProtocol;
  visible?: boolean;
  storyUiStyle?: StoryStyle;
  isNativeWork?: boolean;
  imageAliases?: ReadingImageAliases;
  botAssetsEnabled?: boolean;
};

export function ResponseDisplay({
  mode,
  executionMode,
  executionProtocol,
  ...props
}: ResponseProps & { mode: ResponseDisplayMode }) {
  if (executionMode === 'batch' && isResponseTaskActive(props.taskStatus)) {
    const isDeferred = executionProtocol === 'vertex-gemini-v1';
    return (
      <div
        className="loading-state loading-state-placeholder"
        data-async-mode={isDeferred ? 'deferred' : 'scheduled'}
      >
        <div role="status">
          <RunningIcon size={20} className="activity-spinner" aria-hidden="true" />
          <p>
            {isDeferred
              ? '지연 응답으로 생성하고 있어요. 실시간 표시 없이 완료되면 저장되며, 화면을 나가도 괜찮아요.'
              : '예약 생성으로 처리하고 있어요. 실시간 표시 없이 완료되면 저장되며, 화면을 나가도 괜찮아요.'}
          </p>
        </div>
      </div>
    );
  }
  if (mode === 'stream') return <StreamingResponse {...props} />;
  if (isResponseTaskActive(props.taskStatus))
    return <LoadingState presentation="placeholder" label={'응답을 기다리고 있어요…'} />;
  if (props.taskStatus === 'completed')
    return <LoadingState presentation="placeholder" label={'결과 불러오는 중…'} />;
  return (
    <PartialResponse key={props.taskId}>
      <StreamingResponse {...props} settled />
    </PartialResponse>
  );
}

export function StreamingResponse({
  taskKind,
  taskId,
  taskStatus,
  visible = true,
  settled = false,
  storyUiStyle,
  isNativeWork,
  imageAliases,
  botAssetsEnabled,
  quietUntilText = false,
  onText,
}: ResponseProps & {
  settled?: boolean;
  quietUntilText?: boolean;
  onText?: (arrived: boolean) => void;
}) {
  const {
    isNativeWork: envNativeWork,
    imageAliases: envImageAliases,
    botAssetsEnabled: envBotAssetsEnabled,
    workVisualDefaults,
  } = useSourceReaderEnv();
  const presentation = useOptionalPresentation();
  const visualDensity = presentation?.visualDensity ?? 'work';
  const effectiveNativeWork = isNativeWork ?? Boolean(envNativeWork);
  const visualHidden =
    effectiveNativeWork &&
    resolveEffectiveVisualDensity(visualDensity, workVisualDefaults) === 'off';
  const effectiveBotAssetsEnabled =
    (botAssetsEnabled ?? envBotAssetsEnabled ?? true) && !visualHidden;
  const effectiveImageAliases = !effectiveBotAssetsEnabled
    ? undefined
    : effectiveNativeWork
      ? imageAliases
      : (imageAliases ?? envImageAliases);
  const effectiveUnresolvedPolicy: UnresolvedImagePolicy = effectiveNativeWork ? 'omit' : 'literal';
  const taskStatusRef = useRef(taskStatus);
  taskStatusRef.current = taskStatus;
  const store = useMemo(
    () =>
      createResponseStreamStore({
        taskKind,
        taskId,
        settled,
        readTaskStatus: () => taskStatusRef.current,
      }),
    [taskKind, taskId, settled]
  );
  const {
    segments: parts,
    status,
    thought,
    connectionState,
    haltReason,
    loaded,
  } = useSyncExternalStore(store.subscribe, store.getSnapshot);

  useEffect(() => {
    store.setVisible(visible);
  }, [store, visible]);

  useEffect(() => {
    store.start();
    return () => store.dispose();
  }, [store]);

  const hasText = parts.length > 0;
  const reportText = useEffectEvent((arrived: boolean) => onText?.(arrived));
  useEffect(() => {
    reportText(hasText);
  }, [hasText]);
  const thinking =
    !settled && status === 'running' && thought ? (
      <div className="streaming-thought" role="status" aria-label={'생각 요약'}>
        <small>{'생각 요약'}</small>
        <p>{thoughtTail(thought)}</p>
      </div>
    ) : null;
  if (!hasText) {
    if (quietUntilText && connectionState !== 'halted') return null;
    if (connectionState === 'halted')
      return (
        <>
          <div className="streaming-status" role="status">
            <small>
              {haltReason === 'auth'
                ? settled
                  ? '인증 확인이 필요해 일부 응답을 불러오지 못했어요.'
                  : '인증 확인이 필요해 실시간 업데이트가 멈췄어요.'
                : settled
                  ? '일부 응답을 불러오다 연결이 멈췄어요.'
                  : '연결 오류로 실시간 업데이트가 멈췄어요.'}
            </small>
            <button type="button" className="secondary" onClick={() => store.reconnect()}>
              {'다시 연결'}
            </button>
          </div>
          {!quietUntilText && thinking}
        </>
      );
    if (connectionState === 'reconnecting')
      return (
        <>
          <small role="status">
            {settled
              ? '일부 응답 연결을 다시 확인하고 있어요…'
              : '연결이 잠시 끊겨 자동으로 다시 연결하고 있어요…'}
          </small>
          {thinking}
        </>
      );
    if (thinking) return thinking;
    if (!loaded)
      return (
        <LoadingState
          presentation="placeholder"
          label={
            settled || (!isResponseTaskActive(taskStatus) && taskStatus !== 'completed')
              ? '일부 응답을 불러오는 중…'
              : taskStatus === 'completed'
                ? '결과 불러오는 중…'
                : '응답을 기다리고 있어요…'
          }
        />
      );
    if (!settled && status === 'completed')
      return <LoadingState presentation="placeholder" label={'결과 불러오는 중…'} />;
    return settled ? <small role="status">{'표시할 일부 응답이 없어요.'}</small> : null;
  }
  const shownParts = taskKind === 'translation' ? parts.slice(-1) : parts;
  return (
    <div
      className="streaming-response"
      aria-label={settled ? '일부 응답' : '생성 중인 응답'}
      data-status={status}
    >
      {connectionState === 'halted' ? (
        <div className="streaming-status" role="status">
          <small>
            {haltReason === 'auth'
              ? '인증 확인이 필요해 실시간 업데이트가 멈췄어요. 받은 내용은 유지해요.'
              : '실시간 업데이트가 멈췄어요. 받은 내용은 유지해요.'}
          </small>
          <button type="button" className="secondary" onClick={() => store.reconnect()}>
            {'다시 연결'}
          </button>
        </div>
      ) : connectionState === 'reconnecting' ? (
        <small role="status">{'연결을 다시 확인하고 있어요. 받은 내용은 유지해요.'}</small>
      ) : (
        (settled || (status !== 'running' && status !== 'completed')) && (
          <small>{'받은 응답 일부'}</small>
        )
      )}
      {shownParts.map(([key, value], index) => {
        const finished = status !== 'running' || index < shownParts.length - 1;
        return taskKind === 'translation' ? (
          <div className="streaming-text prose translated" key={key}>
            <StreamingProse
              text={value}
              finished={finished}
              imageAliases={effectiveImageAliases}
              botAssetsEnabled={effectiveBotAssetsEnabled}
              unresolvedImagePolicy={effectiveUnresolvedPolicy}
            />
          </div>
        ) : taskKind === 'main' ? (
          <div className="streaming-text prose" key={key}>
            <StreamingStoryText
              text={value}
              style={storyUiStyle}
              runId={taskId}
              isNativeWork={effectiveNativeWork}
              imageAliases={effectiveImageAliases}
              botAssetsEnabled={effectiveBotAssetsEnabled}
              unresolvedImagePolicy={effectiveUnresolvedPolicy}
              finished={finished}
            />
          </div>
        ) : (
          <div className="streaming-text" key={key}>
            <StreamingHelperText text={value} finished={finished} />
          </div>
        );
      })}
      {thinking}
    </div>
  );
}
