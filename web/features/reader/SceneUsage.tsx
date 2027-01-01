import { readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { formatNumber } from '../../lib/format.js';

import { LoadingState } from '../../ui/LoadingState.js';
import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import {
  MAIN_CONTEXT_PARTS,
  type MainContextPart,
  type SceneUsageDetail,
  type SceneUsageReceipt,
} from '../../../core/scene-usage.js';
import type { ReaderRun } from '../../../core/types.js';
import { toUiMessage } from '../../lib/api-errors.js';
import {
  ContextBar,
  ContextLegend,
  ContextTable,
  type ContextSegment,
  type ContextTone,
} from '../story/ContextBreakdown.js';
import { endpointRecord, queryKeys, type RecordSource } from '../../lib/query-client.js';
import { RequestLoreView } from '../providers/AttemptInspector.js';
import { ScrollStrip } from '../../ui/ScrollStrip.js';
import { DropdownIcon } from '../../ui/ui-icons.js';
import './scene-usage.css';

const CONTEXT_WARNING_RATIO = 0.85;
const amount = (value: number | null) => (value === null ? '미확인' : formatNumber(value));

function sceneContext(usage: SceneUsageReceipt) {
  const context = usage.context;
  if (!context) return null;
  const actual = usage.inputScope !== 'turn' ? usage.inputTokens : null;
  const input = actual ?? context.estimatedInputTokens;
  return { input, limit: context.inputTokenLimit, estimated: actual === null };
}

const contextParts: Record<MainContextPart, { label: () => string; tone: ContextTone }> = {
  prompt: { label: () => '프롬프트', tone: 'instructions' },
  botDescription: { label: () => '봇 설명', tone: 'description' },
  persona: { label: () => '페르소나', tone: 'persona' },
  lore: { label: () => '로어', tone: 'reference' },
  authorNote: { label: () => '작가 노트', tone: 'note' },
  storyGuide: { label: () => '원작 참고', tone: 'guide' },
  summary: { label: () => '대화 요약', tone: 'summary' },
  history: { label: () => '이전 대화', tone: 'history' },
  request: { label: () => '이번 요청', tone: 'request' },
  appInstructions: { label: () => '앱 지시문', tone: 'app' },
  tools: { label: () => '도구 설명', tone: 'tools' },
  toolResults: { label: () => '도구 결과', tone: 'results' },
  other: { label: () => '기타', tone: 'other' },
};

export function sceneContextSegments(usage: SceneUsageReceipt): ContextSegment[] {
  const parts = usage.context?.parts;
  if (!parts) return [];
  return MAIN_CONTEXT_PARTS.flatMap((key) => {
    const tokens = parts[key];
    return typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0
      ? [{ key, label: contextParts[key].label(), tokens, tone: contextParts[key].tone }]
      : [];
  });
}

function SceneContextBar({ usage }: { usage: SceneUsageReceipt }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const context = sceneContext(usage);
  if (!context) return null;
  const share = context.input / context.limit;
  const segments = sceneContextSegments(usage);
  const threshold = Math.floor(context.limit * CONTEXT_WARNING_RATIO);
  const estimate = usage.context!.estimatedInputTokens;
  return (
    <div className="scene-context">
      <div className="scene-context-head">
        <p>
          {`컨텍스트 ${String(context.estimated) === 'true' ? `약 ${formatNumber(share * 100, { maximumFractionDigits: 1 })}%` : `${formatNumber(share * 100, { maximumFractionDigits: 1 })}%`} (${formatNumber(context.input)} / ${formatNumber(context.limit)})`}
        </p>
        {segments.length > 0 && (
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
        )}
      </div>
      {segments.length ? (
        <>
          <ContextBar
            segments={segments}
            total={context.input}
            limit={context.limit}
            threshold={threshold}
          />
          <ScrollStrip className="scene-context-legend-strip">
            <ContextLegend segments={segments} />
          </ScrollStrip>
          {open && (
            <div id={`${id}-parts`}>
              <ContextTable
                label={'컨텍스트 구분'}
                rows={segments}
                total={estimate}
                limit={context.limit}
                threshold={threshold}
                notes={
                  context.estimated
                    ? []
                    : [
                        {
                          key: 'reported',
                          label: '보고된 입력',
                          value: formatNumber(context.input),
                        },
                      ]
                }
              />
            </div>
          )}
        </>
      ) : (
        <div
          className="scene-context-bar"
          data-level={share >= 1 ? 'over' : share >= CONTEXT_WARNING_RATIO ? 'near' : undefined}
          title={
            '이 선을 넘으면 오래된 장면을 직접 입력에서 덜어내고 story.read 도구 조회로 전환해요'
          }
          aria-hidden="true"
          style={
            {
              '--usage-share': Math.min(share, 1),
              '--usage-threshold': CONTEXT_WARNING_RATIO,
            } as CSSProperties
          }
        >
          <span />
        </div>
      )}
      {usage.context?.tokenizerFallback && (
        <p role="status">{'선택한 토크나이저를 불러오지 못해 일반 로컬 추정치를 사용했어요.'}</p>
      )}
    </div>
  );
}

export function SceneCache({
  cache,
  inputTokens,
}: {
  cache: NonNullable<SceneUsageDetail['cache']>;
  inputTokens: number | null;
}) {
  const read = cache.readTokens;
  const write = cache.writeTokens;
  const writingCalls = cache.writingCalls ?? 1;
  const totalInput =
    cache.inputTokens !== undefined ? cache.inputTokens : writingCalls === 1 ? inputTokens : null;
  const hasValidReadRate =
    read !== null && totalInput !== null && totalInput > 0 && read <= totalInput;
  const showFirstRead =
    writingCalls > 1 &&
    cache.firstReadTokens != null &&
    cache.firstInputTokens != null &&
    cache.firstInputTokens > 0 &&
    cache.firstReadTokens <= cache.firstInputTokens &&
    ((read ?? 0) > 0 || cache.firstReadTokens > 0);
  return (
    <span className="scene-receipt-pair">
      {read !== null && (
        <span
          title={
            hasValidReadRate && writingCalls > 1
              ? `본문 ${formatNumber(writingCalls)}회 누적 ${formatNumber(read)} / ${formatNumber(totalInput!)}`
              : undefined
          }
        >
          {hasValidReadRate
            ? `읽기 ${formatNumber(read)} (${formatNumber(read / totalInput!, {
                style: 'percent',
                maximumFractionDigits: 0,
              })})`
            : `읽기 ${formatNumber(read)}`}
        </span>
      )}
      {showFirstRead && (
        <span
          title={`첫 요청 ${formatNumber(cache.firstReadTokens!)} / ${formatNumber(cache.firstInputTokens!)}`}
        >
          {`첫 요청 ${formatNumber(cache.firstReadTokens! / cache.firstInputTokens!, {
            style: 'percent',
            maximumFractionDigits: 0,
          })}`}
        </span>
      )}
      {write !== null && <span>{`쓰기 ${formatNumber(write)}`}</span>}
      {cache.write5mTokens !== undefined && (
        <span>
          {`5분 쓰기 ${cache.write5mTokens === null ? '미확인' : formatNumber(cache.write5mTokens)} / 60분 쓰기 ${cache.write1hTokens == null ? '미확인' : formatNumber(cache.write1hTokens)}`}
        </span>
      )}
    </span>
  );
}

function legacySummaryText(
  summary: NonNullable<NonNullable<SceneUsageReceipt['receipt']>['summary']>
) {
  if (summary.status === 'included')
    return `이전 기록 요약 포함 (장면 ${formatNumber(Number(summary.coveredSources))}개)`;
  return null;
}

function useSceneUsageDetail(attemptId: string | undefined) {
  const source = endpointRecord(readerEndpoints.readAttemptSceneUsage, {
    attemptId: attemptId ?? '',
  }) as RecordSource<SceneUsageDetail>;
  const query = useQuery<SceneUsageDetail>({
    queryKey: queryKeys.record(source.key, 0),
    queryFn: ({ signal }) => source.load(signal),
    enabled: !!attemptId,
  });
  return attemptId
    ? {
        value: query.data ?? null,
        error: query.error ? toUiMessage(query.error) : null,
        retry: () => {
          void query.refetch();
        },
      }
    : null;
}

export function SceneReceipt({
  usage,
  contextSummary,
  model = false,
  loreDetails,
  onLoreToggle,
}: {
  usage?: SceneUsageReceipt;
  contextSummary?: ReaderRun['contextSummary'];
  model?: boolean;
  loreDetails?: ReactNode;
  onLoreToggle?: (open: boolean) => void;
}) {
  const id = useId();
  const [loreOpen, setLoreOpen] = useState(false);
  const detail = useSceneUsageDetail(usage?.attemptId);
  const receipt = usage?.receipt;
  const lore = detail?.value?.lore;
  const cache = detail?.value?.cache;
  const compactedSources =
    contextSummary?.status === 'ready' && contextSummary.compactedSources > 0
      ? contextSummary.compactedSources
      : 0;
  const legacySummary =
    compactedSources === 0 && receipt?.summary ? legacySummaryText(receipt.summary) : null;
  const rows: { key: string; label: string; value: ReactNode }[] = [
    ...(model && receipt
      ? [
          {
            key: 'model',
            label: '모델',
            value: (
              <>
                <span>{receipt.model.title}</span>
                {receipt.model.title.trim() !== receipt.model.modelId.trim() && (
                  <small className="scene-receipt-model-id">{receipt.model.modelId}</small>
                )}
              </>
            ),
          },
        ]
      : []),
    ...(receipt?.prompt ? [{ key: 'prompt', label: '프롬프트', value: receipt.prompt.title }] : []),
    ...(receipt
      ? [
          {
            key: 'persona',
            label: '페르소나',
            value: receipt.persona
              ? (receipt.persona.name ?? receipt.persona.title ?? receipt.persona.id)
              : '선택 없음',
          },
        ]
      : []),
    ...(compactedSources > 0
      ? [
          {
            key: 'compacted',
            label: '이전 장면',
            value: `앞선 장면 ${formatNumber(compactedSources)}개는 필요할 때 story.read 도구로 조회해요`,
          },
        ]
      : legacySummary
        ? [{ key: 'summary', label: '이전 대화 요약', value: legacySummary }]
        : []),
    ...(cache && (cache.readTokens !== null || cache.writeTokens !== null)
      ? [
          {
            key: 'cache',
            label: '캐시',
            value: <SceneCache cache={cache} inputTokens={usage?.inputTokens ?? null} />,
          },
        ]
      : []),
    ...(lore
      ? [
          {
            key: 'lore',
            label: '로어',
            value: (
              <>
                <span className="scene-receipt-lore-line">
                  <span>
                    {lore.entries.length
                      ? `${formatNumber(Number(lore.entries.length))}건 포함`
                      : '포함한 로어 없음'}
                  </span>
                  {lore.selection && (
                    <small>
                      {`자동 선별, 대상 ${amount(lore.selection.total)}, 판단 ${amount(lore.selection.evaluated)}, 선택 ${amount(lore.selection.selected)}${Number(lore.selection.failed ?? 0) === 0 ? '' : `, 실패 ${formatNumber(Number(lore.selection.failed ?? 0))}건`}`}
                    </small>
                  )}
                  {(lore.entries.length > 0 || loreDetails !== undefined) && (
                    <button
                      type="button"
                      className="scene-receipt-expand"
                      aria-expanded={loreOpen}
                      aria-controls={`${id}-lore`}
                      onClick={() => {
                        setLoreOpen(!loreOpen);
                        onLoreToggle?.(!loreOpen);
                      }}
                    >
                      <DropdownIcon size={14} aria-hidden="true" />
                      {loreOpen ? '목록 접기' : '목록 보기'}
                    </button>
                  )}
                </span>
              </>
            ),
          },
        ]
      : []),
  ];
  return (
    <div className="scene-receipt-body" data-testid="scene-receipt">
      {usage && <SceneContextBar usage={usage} />}
      {rows.length > 0 && (
        <dl className="scene-receipt">
          {rows.map((row) => (
            <div key={row.key} data-row={row.key}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {detail && !detail.value && (
        <div className="scene-receipt-pending">
          <LoadingState
            presentation="inline"
            loading={!detail.error}
            error={detail.error}
            errorLabel={'캐시와 로어 기록을 불러오지 못했어요.'}
            label={'캐시와 로어 기록을 불러오는 중이에요…'}
            onRetry={detail.retry}
          />
        </div>
      )}
      {lore && loreOpen && (
        <div id={`${id}-lore`} className="scene-receipt-lore-detail">
          <RequestLoreView lore={lore} heading={false} showSelection={false} />
          {loreDetails}
        </div>
      )}
    </div>
  );
}
