import { helperEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { Clock3, PenLine } from 'lucide-react';
import {
  HELPER_COMPACTION_INPUT_RATIO,
  type HelperStatus,
  type HelperTaskResultTarget,
  type HelperTaskResultsView,
} from '../../../core/helper.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys, useLiveStreamDown } from '../../lib/query-client.js';
import { helperPollDelay } from '../../lib/poll-delays.js';
import { HelperQuestionCard } from './HelperQuestionCard.js';
import {
  HelperConfirmations,
  type HelperConfirmationGrant,
  type HelperConfirmationTarget,
} from './HelperConfirmations.js';
import { isStoryUiStyle } from '#story-ui/scan';
import { ContextBar, ContextLegend, ContextTable } from '../story/ContextBreakdown.js';
import { helperInputBreakdown } from './HelperContextUsage.js';
import { formatNumber } from '../../lib/format.js';
import { useAction } from '../../lib/useAction.js';
import {
  CheckIcon,
  DropdownIcon,
  IllustrationIcon,
  ImagesIcon,
  LibraryIcon,
  LoreIcon,
  MemoIcon,
  OutlineIcon,
  PromptIcon,
  SettingsIcon,
  ThemeIcon,
  TranslateIcon,
} from '../../ui/ui-icons.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { usageCompact } from '../providers/usage-display.js';
import type { ModelPricing, TokenRates } from '../../../core/pricing-types.js';
import { formatUsd, pricingRateLabels } from '../providers/pricing-display.js';
import { TraceSummary, traceUsageTotals } from '../story/TaskTrace.js';
import { StoryUiThemePreview } from '../reader/StoryUiThemePreview.js';
import { ThemeContext } from '../settings/ThemeContext.js';
import './helper-task-results.css';
import '../reader/scene-usage.css';
import '../story/run-task-details.css';
const _ko_storyUi_style: Record<string, string> = {
  auto: '자동',
  'blue-archive': '블루 아카이브',
  idol: '아이돌 스테이지',
  neon: '네온',
  horror: '호러',
  tactical: '택티컬',
  romance: '로맨스',
  default: '기본',
  'east-asian': '동양풍',
  fantasy: '서양 판타지',
  modern: '현대',
  period: '시대극',
  pop: '팝',
};

const settingsLabels: Record<string, string> = {
  'global.mainModel': '기본 본문 모델',
  'global.translationModel': '기본 번역 모델',
  'global.helperModel': '기본 도우미 모델',
  'global.contextModel': '기본 컨텍스트 모델',
  'global.scriptModel': '기본 스크립트 모델',
  'global.titleModel': '기본 제목 모델',
  'chat.mainModel': '채팅 본문 모델',
  'chat.mainPromptPreset': '채팅 프롬프트',
  'chat.maxCalls': '호출 한도',
  'chat.storyUi': '이야기 UI',
  'chat.storyUiStyle': '이야기 UI 스타일',
  'newChat.maxCalls': '작업당 모델 호출 한도',
  'newChat.storyUi': '이야기 UI',
  'newChat.storyUiStyle': '이야기 UI 스타일',
  'newChat.titleLanguage': '새 채팅: 자동 제목 언어',
  'bot.storyUiTheme': '봇의 이야기 UI 기본값',
  'chat.illustrationProfiles': '인물 외형',
  'chat.illustrationReferences': '삽화 참고',
  'model.pricing': '모델 가격',
  'judgment.pricing': '판단 프로바이더 가격',
  'vertex.location': 'Vertex 위치',
  'chat.variables': '채팅 변수',
  'chat.options': '창작 옵션',
  'chat.storyGuide': '원작 참고',
  'model.parameters': '모델 생성 설정',
  'global.mainPromptPreset': '기본 본문 프롬프트',
  'global.translationPromptPreset': '기본 번역 프롬프트',
  'global.autoTranslate': '자동 번역',
  'global.translationLanguage': '번역 결과 언어',
  'newChat.autoRefusalRetryEnabled': '새 채팅: 거절 뒤 자동 다시 생성',
  'newChat.autoRefusalMaxRetries': '새 채팅: 자동 다시 생성 횟수',
  'newChat.partialRefusalPolicy': '새 채팅: 중간 거절 시 받은 본문',
  'newChat.loreContext': '새 채팅: 로어 컨텍스트',
  'model.register': '모델 등록',
  'model.delete': '모델 삭제',
  'prompt.combination.save': '옵션 프리셋 저장',
  'prompt.combination.update': '옵션 프리셋 수정',
  'prompt.combination.delete': '옵션 프리셋 삭제',
  'prompt.combination.apply': '옵션 프리셋 적용',
  'illustrationPreset.global': '삽화 프리셋 선택',
  'bot.illustrationPreset': '삽화 프리셋 선택',
  'chat.illustrationPreset': '삽화 프리셋 선택',
  'chat.attachments': '첨부한 페르소나와 모듈',
  'chat.loreContext': '로어 컨텍스트',
  'chat.authorNote': 'Risu 작가 노트',
  'scene.context': '장면 숨김과 요청문',
  'chat.bookmark': '책갈피',
};
const targetIcons = {
  content: LibraryIcon,
  'prompt-preset': PromptIcon,
  'prompt-workspace': PromptIcon,
  theme: ThemeIcon,
  'illustration-preset': IllustrationIcon,
  illustration: ImagesIcon,
  settings: SettingsIcon,
  chat: PenLine,
  translation: TranslateIcon,
  scene: LibraryIcon,
  outline: OutlineIcon,
  notes: MemoIcon,
  'chat-lore': LoreIcon,
};
const workOutcomes: Record<string, string> = {
  'illustration.generate': '삽화 예약됨',
  'illustration.cut.redraw': '다시 그리기 예약됨',
  'illustration.cuts.place': '배치 변경됨',
  'illustration.continuity.save': '연속성 저장됨',
  'scene.request': '장면 요청됨',
  'scene.translate': '번역 요청됨',
  'scene.title': '장면 이름 저장됨',
  'scene.patch': '원문 저장됨',
  'scene.patchMany': '원문 저장됨',
  'scene.save': '원문 저장됨',
  'scene.restore': '이전 원문으로 복원됨',
  'outline.write': '플롯 저장됨',
  'notes.write': '작가 노트 저장됨',
  'chat.lore': '채팅 로어 저장됨',
  'chat.create': '새 채팅 만듦',
};
const savedTranslation = new Set(['scene.patch', 'scene.patchMany']);
const deletingOperations = new Set(['resource.delete', 'chat.delete', 'prompt.combination.delete']);
const queuedOperations = new Set([
  'illustration.generate',
  'illustration.cut.redraw',
  'scene.request',
  'scene.translate',
]);
const active = (status: HelperStatus) => status === 'running' || status === 'queued';

function useSeen<T extends Element>(eager: boolean) {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(eager);
  useEffect(() => {
    if (eager) setSeen(true);
  }, [eager]);
  useEffect(() => {
    const node = ref.current;
    if (seen || !node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { rootMargin: '50% 0px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [seen]);
  return [ref, seen || eager] as const;
}

export function useHelperTaskResults(taskId: string, status: HelperStatus, visible: boolean) {
  const streamDown = useLiveStreamDown();
  const query = useQuery<HelperTaskResultsView>({
    queryKey: queryKeys.helperTaskResults(taskId),
    queryFn: ({ signal }) =>
      callEndpoint(
        helperEndpoints.readTaskResults,
        { id: taskId },
        signal
      ) as Promise<HelperTaskResultsView>,
    enabled: visible,
    refetchInterval: (current) =>
      streamDown && active(current.state.data?.status ?? status) ? helperPollDelay.task : false,
  });
  const prevStatus = useRef(status);
  useEffect(() => {
    const previous = prevStatus.current;
    prevStatus.current = status;
    if (visible && previous !== status) void query.refetch();
  }, [visible, status, query.refetch]);
  return {
    taskId,
    data: visible ? (query.data ?? null) : null,
    reading: visible && query.isFetching,
    failed: visible && query.isError,
    retry: () => {
      void query.refetch();
    },
  };
}

function settingValue(
  value: HelperTaskResultTarget['before'],
  label?: string | null,
  setting?: string
) {
  if (label !== undefined && label !== null) return label;
  if (
    (setting === 'chat.storyUiStyle' || setting === 'newChat.storyUiStyle') &&
    (value === 'auto' || isStoryUiStyle(value))
  )
    return _ko_storyUi_style[value] ?? value;
  if (value === null) return '없음';
  if (typeof value === 'boolean') return value ? '켜짐' : '꺼짐';
  return typeof value === 'number' ? formatNumber(value) : value;
}

function receiptPricing(pricing: ModelPricing | undefined, rates: TokenRates | null | undefined) {
  return (
    pricing ??
    (rates === undefined
      ? undefined
      : rates === null
        ? { mode: 'official' as const }
        : { mode: 'manual' as const, rates })
  );
}

function pricingFields(pricing: ModelPricing) {
  const fields = new Map<string, string>();
  fields.set('요금 기준', pricing.mode === 'official' ? '모델 목록 요금' : '직접 입력 요금');
  if (pricing.mode !== 'manual') return fields;
  const addRates = (tier: string, rates: TokenRates | undefined) => {
    if (!rates) return;
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h'] as const) {
      if (rates[key] != null)
        fields.set(`${tier} ${pricingRateLabels[key]} 요금`, formatUsd(rates[key]));
    }
  };
  for (const [tier, rates, long] of [
    ['Standard', pricing.rates, pricing.longContext],
    ['Flex', pricing.flexRates, pricing.flexLongContext],
    ['Batch', pricing.batchRates, pricing.batchLongContext],
  ] as const) {
    addRates(tier, rates);
    if (long) {
      fields.set(`${tier} 장문 요금 기준 입력 토큰`, formatNumber(long.aboveInputTokens));
      addRates(`${tier} 장문`, long.rates);
    }
  }
  return fields;
}

function rateChanges(target: HelperTaskResultTarget) {
  const before = receiptPricing(target.beforePricing, target.beforeRates);
  const after = receiptPricing(target.afterPricing, target.afterRates);
  if (!before || !after) return [];
  const previous = pricingFields(before);
  const current = pricingFields(after);
  return [...new Set([...previous.keys(), ...current.keys()])]
    .filter((key) => previous.get(key) !== current.get(key))
    .map((label) => ({
      label,
      before: previous.get(label) ?? '미확인',
      after: current.get(label) ?? '미확인',
    }));
}

function ResultTarget({
  target,
  operation,
  onOpen,
}: {
  target: HelperTaskResultTarget;
  operation: string;
  onOpen?: (target: HelperTaskResultTarget) => Promise<void> | void;
}) {
  const openAction = useAction();
  const opening = openAction.busy;
  const failed = openAction.status === 'error';
  const deleted = deletingOperations.has(operation);
  const rates = rateChanges(target);
  async function open() {
    if (!onOpen) return;
    await openAction.run(() => onOpen(target));
  }
  const Icon = targetIcons[target.kind];
  const settingLabel = target.setting && settingsLabels[target.setting];
  const globalSetting = target.id === 'global' && target.kind === 'settings';
  const title = globalSetting ? settingLabel || '기본값' : target.title;
  const subtitle = target.setting?.startsWith('newChat.')
    ? '새 채팅 기본값'
    : !globalSetting && settingLabel
      ? settingLabel
      : undefined;
  const outcome =
    target.kind === 'translation' && savedTranslation.has(operation)
      ? '번역 저장됨'
      : target.kind === 'illustration' ||
          target.kind === 'chat' ||
          target.kind === 'translation' ||
          target.kind === 'scene' ||
          target.kind === 'outline' ||
          target.kind === 'notes' ||
          target.kind === 'chat-lore'
        ? workOutcomes[operation]
        : undefined;
  const queued = queuedOperations.has(operation);
  const content = (
    <>
      <Icon size={16} aria-hidden="true" />
      <span className="helper-result-identity">
        <span>{title}</span>
        {subtitle && <small>{subtitle}</small>}
      </span>
      {!deleted && rates.length > 0 ? (
        <span className="helper-result-pricing">
          {rates.map((change) => (
            <span key={change.label} className="helper-result-values">
              <strong>{change.label}</strong>
              <span>{change.before}</span>
              <span aria-hidden="true">→</span>
              <span className="sr-only">{'변경 후'}</span>
              <span>{change.after}</span>
            </span>
          ))}
        </span>
      ) : !deleted && target.before !== undefined && target.after !== undefined ? (
        <span className="helper-result-values">
          <span>{settingValue(target.before, target.beforeLabel, target.setting)}</span>
          <span aria-hidden="true">→</span>
          <span className="sr-only">{'변경 후'}</span>
          <span>{settingValue(target.after, target.afterLabel, target.setting)}</span>
        </span>
      ) : (
        <span className="helper-result-saved">
          {outcome ? (
            <>
              {queued ? (
                <Clock3 size={16} aria-hidden="true" />
              ) : (
                <CheckIcon size={16} aria-hidden="true" />
              )}
              {outcome}
            </>
          ) : deleted ? (
            '삭제됨'
          ) : (
            <>
              <CheckIcon size={16} aria-hidden="true" />
              <span className="sr-only">{'저장됨'}</span>
            </>
          )}
        </span>
      )}
    </>
  );
  return onOpen && !deleted ? (
    <>
      <button
        type="button"
        className="helper-result-target"
        aria-label={`${subtitle ? `${title} ${subtitle}` : title} 열기`}
        aria-description={outcome ? outcome : undefined}
        disabled={opening}
        aria-busy={opening}
        onClick={() => void open()}
      >
        {content}
      </button>
      {failed && <NoticeBanner tone="error">{'결과를 열지 못했어요.'}</NoticeBanner>}
    </>
  ) : (
    <div className="helper-result-target">{content}</div>
  );
}

function TaskUsage({ usage }: { usage: HelperTaskResultsView['usage'] }) {
  const totals = traceUsageTotals(usage.attempts);
  const inputEstimate = usage.latestInputEstimate;
  const lastInput = usage.latestInputTokens ?? null;
  const outputUnknown = totals.outputTokens.reported === 0 && totals.outputTokens.unknown > 0;
  const partial = [totals.inputTokens, totals.outputTokens].some(
    (amount) => amount.reported > 0 && amount.unknown > 0
  );
  return (
    <div className="helper-result-usage">
      <details className="execution-record scene-usage">
        <summary>
          <span className="ui-meta-row">
            <span className="sr-only">{'사용량'}</span>
            {(lastInput !== null || inputEstimate !== null) && (
              <span>
                {lastInput !== null
                  ? `마지막 입력 ${usageCompact(lastInput ?? inputEstimate!)}`
                  : `입력 추정 ${usageCompact(lastInput ?? inputEstimate!)}`}
              </span>
            )}
            <span>
              {outputUnknown
                ? '출력 미확인'
                : `출력 ${usageCompact(totals.outputTokens.value)} 토큰`}
            </span>
            {usage.toolExecutions > 0 && (
              <span>{`도구 ${formatNumber(usage.toolExecutions)}회`}</span>
            )}
            {partial && <span>{'일부 미확인'}</span>}
          </span>
        </summary>
        <div className="helper-usage-body">
          <HelperTaskUsageRecord usage={usage} />
        </div>
      </details>
    </div>
  );
}

function TaskContext({ usage }: { usage: HelperTaskResultsView['usage'] }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const native = usage.latestInputExecution === 'codex-native';
  const reported = usage.latestInputTokens ?? null;
  const estimate = native ? null : usage.latestInputEstimate;
  const limit = native ? null : (usage.latestInputLimit ?? null);
  const threshold = limit ? Math.floor(limit * HELPER_COMPACTION_INPUT_RATIO) : null;
  const parts = estimate === null ? null : (usage.latestInputParts ?? null);
  const { rows, segments } = helperInputBreakdown(parts, estimate);
  const unmeasured = (usage.unmeasuredFileCount ?? 0) > 0;
  if (estimate === null && reported === null && !unmeasured) return null;
  return (
    <div className="helper-usage-context">
      <p className="helper-usage-headline">
        {estimate !== null ? (
          <span>
            {limit
              ? `마지막 요청 컨텍스트 약 ${usageCompact(estimate)} / ${usageCompact(limit)}`
              : `마지막 요청 컨텍스트 약 ${usageCompact(estimate)}`}
          </span>
        ) : unmeasured ? (
          <span>{'마지막 요청 컨텍스트'}</span>
        ) : (
          <span>{`마지막 요청 입력 ${formatNumber(reported!)}`}</span>
        )}
        {estimate !== null && reported !== null && (
          <small>{`보고된 입력 ${formatNumber(reported)}`}</small>
        )}
        {unmeasured && usage.knownInputEstimate != null && (
          <small>{`${formatNumber(usage.knownInputEstimate)} 이상`}</small>
        )}
        {unmeasured && (
          <small>{`파일 ${formatNumber(Number(usage.unmeasuredFileCount!))}개 미측정`}</small>
        )}
      </p>
      {parts && estimate !== null && (
        <>
          {limit !== null && (
            <ContextBar segments={segments} total={estimate} limit={limit} threshold={threshold} />
          )}
          <div className="context-breakdown-summary">
            <ContextLegend segments={segments} />
            <button
              type="button"
              className="scene-receipt-expand"
              aria-expanded={open}
              aria-controls={`${id}-parts`}
              onClick={() => setOpen(!open)}
            >
              <DropdownIcon size={14} aria-hidden="true" />
              {open ? '구분 접기' : '구분 보기'}
            </button>
          </div>
          {open && (
            <div id={`${id}-parts`}>
              <ContextTable
                label={'마지막 요청 컨텍스트 구분'}
                rows={rows}
                total={estimate}
                limit={limit}
                threshold={threshold}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function HelperTaskUsageRecord({ usage }: { usage: HelperTaskResultsView['usage'] }) {
  return (
    <div className="helper-usage-record">
      <TaskContext usage={usage} />
      <TraceSummary calls={usage.attempts} toolExecutions={usage.toolExecutions} />
    </div>
  );
}

export function HelperTaskResultItems({
  data,
  onOpenTarget,
}: {
  data: HelperTaskResultsView;
  onOpenTarget?: (target: HelperTaskResultTarget) => Promise<void> | void;
}) {
  const rows = data.results.flatMap((result) =>
    result.targets.map((target, index) => ({ result, target, index }))
  );
  const previewAt = new Map<string, number>();
  rows.forEach(({ result, target }, position) => {
    if (target.kind !== 'theme') return;
    if (result.operation === 'resource.delete') previewAt.delete(target.id);
    else previewAt.set(target.id, position);
  });
  return (
    <ul className="helper-result-list">
      {rows.map(({ result, target, index }, position) => (
        <li key={`${result.eventSeq}:${target.kind}:${target.id}:${index}`}>
          <ResultTarget target={target} operation={result.operation} onOpen={onOpenTarget} />
          {target.kind === 'theme' && previewAt.get(target.id) === position && (
            <ChangedStoryUiTheme themeId={target.id} />
          )}
        </li>
      ))}
    </ul>
  );
}

export function HelperTaskResults({
  taskId,
  status,
  visible = true,
  eager = false,
  onOpenTarget,
  onUsage,
  confirmation,
  questionAnswer,
}: {
  taskId: string;
  status: HelperStatus;
  visible?: boolean;
  eager?: boolean;
  onOpenTarget?: (target: HelperTaskResultTarget) => Promise<void> | void;
  onUsage?: (taskId: string, usage: HelperTaskResultsView['usage']) => void;
  confirmation?: {
    nameTarget: (target: HelperConfirmationTarget) => string;
    pending: readonly string[];
    latestTaskId?: string;
    onConfirm?: (grant: HelperConfirmationGrant) => void;
  };
  questionAnswer?: {
    isLatest: boolean;
    disabled: boolean;
    onAnswer: (choice: string) => void;
  };
}) {
  const [sentinel, shown] = useSeen<HTMLSpanElement>(eager);
  const { data, reading, failed, retry } = useHelperTaskResults(taskId, status, visible && shown);
  const awaitingLaterTask = !!data?.confirmations?.some(
    (held) => held.grantable && !held.grantedBy
  );
  const laterTaskId =
    confirmation?.latestTaskId !== taskId ? confirmation?.latestTaskId : undefined;
  useEffect(() => {
    if (awaitingLaterTask && laterTaskId) retry();
  }, [awaitingLaterTask, laterTaskId, retry]);
  useEffect(() => {
    if (data) onUsage?.(taskId, data.usage);
  }, [data, taskId, onUsage]);
  return (
    <section
      className="helper-task-results"
      aria-label={'저장된 결과'}
      data-testid="helper-task-results"
    >
      {!shown && <span ref={sentinel} className="helper-results-sentinel" aria-hidden="true" />}
      {data && (
        <>
          {confirmation && (data.confirmations ?? []).length > 0 && (
            <HelperConfirmations confirmations={data.confirmations} {...confirmation} />
          )}
          {data.question && (
            <HelperQuestionCard
              question={data.question}
              open={Boolean(questionAnswer?.isLatest && !active(data.status))}
              disabled={Boolean(questionAnswer?.disabled)}
              onAnswer={questionAnswer?.onAnswer}
            />
          )}
          <HelperTaskResultItems data={data} onOpenTarget={onOpenTarget} />
          {data.unrecordedOperations > 0 && (
            <p className="helper-result-note">
              {`상세 결과가 없는 작업 ${formatNumber(Number(data.unrecordedOperations))}건`}
            </p>
          )}
          <TaskUsage usage={data.usage} />
        </>
      )}
      <LoadingState
        presentation="inline"
        loading={reading && shown}
        error={
          failed ? (data ? '결과를 새로 확인하지 못했어요.' : '결과를 불러오지 못했어요.') : null
        }
        errorLabel={'저장된 결과'}
        label={'결과를 불러오는 중이에요…'}
        onRetry={retry}
      />
    </section>
  );
}

function ChangedStoryUiTheme({ themeId }: { themeId: string }) {
  const storyUi = useContext(ThemeContext)?.catalog.themes.find(
    (theme) => theme.id === themeId
  )?.storyUi;
  if (!storyUi) return null;
  return (
    <div className="helper-story-ui-preview">
      <strong>{'미리보기'}</strong>
      <StoryUiThemePreview storyUi={storyUi} />
    </div>
  );
}
