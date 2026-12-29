import { readerEndpoints } from '#contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { RequestImagePreview } from '../../../core/request-images.js';
import type { RequestPreview } from '../../../core/request-preview.js';
import type { ReaderNavigationItem } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Dialog } from '../../ui/Dialog.js';
import { formatNumber } from '../../lib/format.js';
import { parseOwnJson } from '../../lib/json.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { LoreContextDiagnostics } from './LoreContextDiagnostics.js';
import { NarrativeEyesPanel } from './NarrativeEyesPanel.js';
import { flashbackPoint } from './flashback.js';
import { RequestPreviewSemanticSection } from './RequestPreviewSemanticSection.js';
import { formatPrefixBlockLabel, formatPrefixDiffBadge } from './task-trace.js';
import './request-preview.css';
import { Badge } from '../../ui/Badge.js';

const amount = (value: number | null) => (value === null ? '미확인' : formatNumber(value));
const entries = (value: number | null) =>
  value === null ? '미확인' : `${formatNumber(Number(value))}개`;
const noImages: readonly RequestImagePreview[] = [];

export function RequestPreviewDialog({
  open,
  chatId,
  botId,
  navigation,
  request,
  requestImages = noImages,
  loreContextReset,
  refreshKey,
  unavailable,
  onClose,
}: {
  open: boolean;
  chatId: string;
  botId?: string;
  navigation: readonly ReaderNavigationItem[];
  request: string;
  requestImages?: readonly RequestImagePreview[];
  loreContextReset: boolean;
  refreshKey: string;
  unavailable: boolean;
  onClose: () => void;
}) {
  const imageKey = JSON.stringify(requestImages);
  const key = JSON.stringify([chatId, request, imageKey, loreContextReset, refreshKey]);
  const hasInput = !!request.trim() || requestImages.length > 0;
  const ready = open && hasInput && !unavailable;

  const query = useQuery<RequestPreview>({
    queryKey: queryKeys.requestPreview(key),
    queryFn: ({ signal }) =>
      callEndpoint(
        readerEndpoints.previewRequest,
        {
          chatId,
          request,
          ...(imageKey !== '[]'
            ? { requestImages: parseOwnJson(imageKey) as RequestImagePreview[] }
            : {}),
          ...(loreContextReset ? { loreContextReset: true } : {}),
        },
        signal
      ) as Promise<RequestPreview>,
    enabled: ready,
    staleTime: 0,
    retry: 0,
    placeholderData: (previousData, previousQuery) => {
      const prevKey = previousQuery?.queryKey[1];
      return typeof prevKey === 'string' && prevKey.startsWith(`[${JSON.stringify(chatId)},`)
        ? keepPreviousData(previousData)
        : undefined;
    },
  });

  const preview = query.data ?? null;
  const anchor = preview?.narrative?.timeAnchor;
  const anchorPoint = anchor ? flashbackPoint(navigation, anchor.sourceId) : undefined;
  const error = query.error ? toUiMessage(query.error, '미리보기를 불러오지 못했어요.') : null;

  const tokens = preview?.tokens;
  const percent =
    tokens?.estimatedInputTokens !== null &&
    tokens?.estimatedInputTokens !== undefined &&
    tokens.inputTokenLimit
      ? (tokens.estimatedInputTokens / tokens.inputTokenLimit) * 100
      : null;

  return (
    <Dialog
      open={open}
      title={'다음 요청 미리보기'}
      headerTitle={'다음 요청 미리보기'}
      className="request-preview-dialog"
      scopeKey={chatId}
      onClose={onClose}
    >
      {!hasInput ? (
        <p>{'장면 요청을 입력하면 다음 생성의 설정과 컨텍스트를 확인할 수 있어요.'}</p>
      ) : unavailable ? (
        <NoticeBanner>{'현재 작업을 마치고 미리보기를 다시 확인해 주세요.'}</NoticeBanner>
      ) : (
        <>
          {(error || preview?.error || preview?.snapshot.stale) && (
            <div className="request-preview-heading">
              <button type="button" className="secondary" onClick={() => void query.refetch()}>
                {'다시 확인'}
              </button>
            </div>
          )}
          {error ? (
            <NoticeBanner tone="error">{error}</NoticeBanner>
          ) : !preview ? (
            <LoadingState presentation="placeholder" label={'다음 요청을 확인하고 있어요…'} />
          ) : preview.snapshot.stale ? (
            <NoticeBanner>
              {'확인 중에 컨텍스트나 설정이 바뀌었어요. 다시 확인해 주세요.'}
            </NoticeBanner>
          ) : (
            <div data-testid="request-preview">
              {preview.error && (
                <NoticeBanner>
                  {preview.error === 'MAIN_MODEL_REQUIRED'
                    ? '본문 모델을 선택하면 입력량을 계산할 수 있어요.'
                    : '현재 조건의 입력량을 계산하지 못했어요. 자료와 프롬프트 설정을 확인해 주세요.'}
                </NoticeBanner>
              )}
              <dl className="request-preview-facts">
                <div>
                  <dt>{'본문 모델'}</dt>
                  <dd>{preview.selected.model?.title ?? '선택하지 않음'}</dd>
                </div>
                <div>
                  <dt>{'프롬프트'}</dt>
                  <dd>{preview.selected.prompt?.title ?? '기본 프롬프트'}</dd>
                </div>
                <div>
                  <dt>{'페르소나'}</dt>
                  <dd>{preview.selected.persona?.title ?? '없음'}</dd>
                </div>
                <div>
                  <dt>{'로어 준비'}</dt>
                  <dd>
                    {`고정 ${entries(preview.lore.pinnedEntries)}, 유지 ${entries(preview.lore.retainedEntries)}`}
                    {preview.lore.selectionPending && <small>{'추가 로어 선별 예정'}</small>}
                    {preview.lore.resetRequested && <small>{'이번 요청에서 조회 로어 제외'}</small>}
                  </dd>
                </div>
                <div>
                  <dt>{'이전 장면 범위'}</dt>
                  <dd>
                    {(preview.summary.compactedSources ?? 0) > 0
                      ? `도구 조회로 전환된 이전 장면: ${amount(preview.summary.compactedSources)}개`
                      : '전체 장면 포함'}
                  </dd>
                </div>
              </dl>
              <div className="request-preview-budget">
                <p>
                  {tokens?.estimatedInputTokens == null
                    ? '입력량 미확인'
                    : `입력 약 ${amount(tokens.estimatedInputTokens)} / ${amount(tokens.inputTokenLimit)} 토큰`}
                  {percent !== null && ` (${formatNumber(percent, { maximumFractionDigits: 1 })}%)`}
                </p>
                {percent !== null && tokens?.inputTokenLimit && (
                  <meter
                    aria-label={'다음 요청의 입력 한도 대비 추정 컨텍스트'}
                    min={0}
                    max={tokens.inputTokenLimit}
                    value={Math.min(tokens.estimatedInputTokens!, tokens.inputTokenLimit)}
                  />
                )}
                {!!tokens?.imageCount && (
                  <small className="muted">
                    {`참고 이미지 ${tokens.imageCount}장, 이미지 입력 약 ${amount(tokens.estimatedImageTokens ?? null)}토큰 포함`}
                  </small>
                )}
                {tokens?.tokenizerInfo?.fallback && (
                  <p role="status">
                    {'선택한 토크나이저를 불러오지 못해 일반 추정치를 사용했어요.'}
                  </p>
                )}
                {preview.caveats.includes('NATIVE_CALLBACKS_DEFERRED') && (
                  <small className="muted">
                    {'Risu 스크립트가 요청을 수정하기 전 기준의 추정치예요.'}
                  </small>
                )}
                {preview.caveats.includes('SCENE_CHECKPOINT_CORRUPT') && (
                  <p role="alert">
                    {
                      '손상된 장면 상태 체크포인트가 감지됐어요. 상태를 덮어쓰기 전에 백업과 DB 상태를 확인해 주세요.'
                    }
                  </p>
                )}
              </div>
              <RequestPreviewSemanticSection preview={preview} anchorPoint={anchorPoint} />
              {preview.loreContext && (
                <details
                  className="request-preview-lore-details"
                  data-testid="request-preview-lore-diagnostics"
                >
                  <summary>
                    {`조회 로어 유지 상세 (${formatNumber(preview.loreContext.stats.retainedEntries)} / ${formatNumber(preview.loreContext.policy.maxRetainedEntries)}개)`}
                  </summary>
                  <LoreContextDiagnostics
                    snapshot={preview.loreContext}
                    reset={preview.lore.resetRequested}
                    label={'다음 요청 조회 로어 유지'}
                  />
                </details>
              )}
              <NarrativeEyesPanel
                chatId={chatId}
                botId={botId}
                defaultEntityId={
                  preview.narrative?.effectivePerspective?.focalEntityId ?? undefined
                }
                anchorSourceId={anchor?.sourceId}
                anchorPoint={anchorPoint}
              />
              {preview.diffFromLastTurn && (
                <section
                  className="request-preview-diff"
                  aria-label={'직전 턴 대비 변경점'}
                  data-testid="request-preview-diff"
                >
                  <strong>{'직전 턴 대비 변경점'}</strong>
                  {!preview.diffFromLastTurn.hasPreviousTurn ? (
                    <p className="muted">
                      {'직전 완료된 집필 기록이 없어 첫 요청으로 계산했어요.'}
                    </p>
                  ) : (
                    (() => {
                      const diff = preview.diffFromLastTurn;
                      const items: string[] = [];
                      if (diff.modelChanged)
                        items.push(`모델: ${diff.modelChanged.from} → ${diff.modelChanged.to}`);
                      if (diff.promptChanged)
                        items.push(
                          `프롬프트: ${diff.promptChanged.from} → ${diff.promptChanged.to}`
                        );
                      if (diff.personaChanged)
                        items.push(
                          `페르소나: ${diff.personaChanged.from} → ${diff.personaChanged.to}`
                        );
                      if (diff.compactedSourcesDelta)
                        items.push(
                          `요약 장면: ${diff.compactedSourcesDelta > 0 ? `+${diff.compactedSourcesDelta}` : diff.compactedSourcesDelta}`
                        );
                      const hasStructuralChange =
                        items.length > 0 ||
                        diff.addedLoreTitles.length > 0 ||
                        diff.removedLoreTitles.length > 0;
                      return (
                        <div className="request-preview-diff-body">
                          {diff.inputTokensDelta !== null && (
                            <Badge tone="outline">
                              {`추정 입력 토큰 ${diff.inputTokensDelta >= 0 ? `+${formatNumber(diff.inputTokensDelta)}` : formatNumber(diff.inputTokensDelta)}`}
                            </Badge>
                          )}
                          {preview.prefixDiff && (
                            <Badge
                              tone={
                                preview.prefixDiff.diff.reason === 'identical' ||
                                preview.prefixDiff.diff.reason === 'appended'
                                  ? 'accent'
                                  : 'outline'
                              }
                            >
                              {formatPrefixDiffBadge(preview.prefixDiff.diff)}
                            </Badge>
                          )}
                          {preview.prefixDiff &&
                            preview.prefixDiff.diff.reason !== 'identical' &&
                            preview.prefixDiff.diff.reason !== 'appended' && (
                              <small className="muted">
                                {`첫 변경 지점: ${formatPrefixBlockLabel(preview.prefixDiff.diff.divergedBlockId ?? preview.prefixDiff.diff.previousBlockId, preview.prefixDiff.diff.divergedKey ?? preview.prefixDiff.diff.previousKey)}`}
                              </small>
                            )}
                          {!hasStructuralChange && (
                            <span className="muted">{'모델, 프롬프트, 로어 변동 없음'}</span>
                          )}
                          {items.length > 0 && (
                            <ul className="request-preview-diff-list">
                              {items.map((entry) => (
                                <li key={entry}>{entry}</li>
                              ))}
                            </ul>
                          )}
                          {diff.addedLoreTitles.length > 0 && (
                            <p className="request-preview-diff-lore is-added">
                              {`+ 로어: ${diff.addedLoreTitles.join(', ')}`}
                            </p>
                          )}
                          {diff.removedLoreTitles.length > 0 && (
                            <p className="request-preview-diff-lore is-removed">
                              {`- 로어: ${diff.removedLoreTitles.join(', ')}`}
                            </p>
                          )}
                        </div>
                      );
                    })()
                  )}
                </section>
              )}
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
