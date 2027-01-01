import { useId, useMemo } from 'react';
import type {
  RequestPreview,
  RequestPreviewDeliveryStatus,
} from '../../../core/request-preview.js';
import { formatNumber } from '../../lib/format.js';
import { Badge } from '../../ui/Badge.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  CREATIVE_MODE_LABELS,
  DISCLOSURE_POLICY_LABELS,
  formatCastReference,
  formatPerspectiveSummary,
} from './narrative-labels.js';

const DELIVERY_STATUS_LABELS: Record<RequestPreviewDeliveryStatus, string> = {
  applied: '적용됨',
  unused: '프리셋 미사용',
  withheld: '비공개 차단',
  discoverable: '도구 조회 가능',
  fallback: '호환 경로',
};

const DELIVERED_SECRET_MODE_LABELS: Record<'known' | 'authorized' | 'dramatic_irony', string> = {
  known: '인물 인지',
  authorized: '공개 허용',
  dramatic_irony: '극적 아이러니',
};

export function RequestPreviewSemanticSection({
  preview,
  anchorPoint,
}: {
  preview: Pick<RequestPreview, 'semantic' | 'narrative' | 'deliveryReceipt' | 'caveats'>;
  anchorPoint?: string;
}) {
  const receiptCaptionId = useId();
  const semantic = preview.semantic;
  const narrative = preview.narrative;
  const receipt = preview.deliveryReceipt;

  const entityNameById = useMemo(
    () => new Map((narrative?.activeCast ?? []).map((entry) => [entry.entityId, entry.name])),
    [narrative?.activeCast]
  );

  const hasReceiptEntries = Boolean(receipt && receipt.entries.length > 0);
  if (!semantic?.creativePolicy && !narrative && !hasReceiptEntries) return null;

  const hybridStrictUnverified =
    preview.caveats.includes('HYBRID_STRICT_UNVERIFIED') ||
    Boolean(narrative?.hybridStrictUnverified);
  const epistemicMode = narrative?.epistemicMode ?? semantic?.creativePolicy?.context.epistemicMode;
  const showEpistemicMode = Boolean(epistemicMode && epistemicMode !== 'dramatic_irony');
  const hasEpistemicSignals =
    showEpistemicMode ||
    (narrative?.withheldSecretCount ?? 0) > 0 ||
    (narrative?.authorizedSecretCount ?? 0) > 0;
  const povText =
    narrative?.povLabel ??
    formatPerspectiveSummary(
      narrative?.effectivePerspective ?? semantic?.creativePolicy?.perspective,
      entityNameById
    );
  const writingMode = semantic?.creativePolicy?.mode;

  const receiptSummaryMeta = receipt
    ? receipt.entries.every((entry) => entry.status === 'applied')
      ? '모두 적용됨'
      : receipt.entries.some((entry) => entry.status === 'fallback')
        ? `${formatNumber(receipt.entries.length)}개 항목 (호환 경로 포함)`
        : `${formatNumber(receipt.entries.length)}개 항목`
    : null;

  return (
    <section
      className="request-preview-semantic"
      aria-label="이번 장면 설정"
      data-testid="request-preview-semantic"
    >
      <div className="request-preview-semantic-head">
        <strong>{'이번 장면 설정'}</strong>
        {narrative?.readScopeMode === 'flashback' && (
          <div className="request-preview-semantic-badges">
            <Badge tone="info" data-testid="request-preview-flashback-badge">
              {anchorPoint
                ? `회상: ${anchorPoint}`
                : narrative.flashbackSceneNumber === 0
                  ? '회상: 초기 설정 기준'
                  : '회상 시점'}
            </Badge>
          </div>
        )}
      </div>

      {narrative?.readScopeMode === 'flashback' && (
        <NoticeBanner tone="info">
          {
            '회상 모드로 실행돼요. 기준 장면 직후의 인식, 관계, 원고만 참고하며 새로 쓰는 장면은 현재 원고 뒤에 이어져요.'
          }
        </NoticeBanner>
      )}

      {hybridStrictUnverified && (
        <NoticeBanner tone="info">
          {
            'Risu 카드 원문이나 스크립트는 엄격 비공개 경계 밖에서 실행돼요. 비밀은 인물과 세계의 비밀 항목에 분리해 두세요.'
          }
        </NoticeBanner>
      )}

      {(writingMode || narrative || semantic?.creativePolicy) && (
        <dl className="request-preview-semantic-meta">
          {writingMode && (
            <div>
              <dt>{'집필 방식'}</dt>
              <dd>{CREATIVE_MODE_LABELS[writingMode]}</dd>
            </div>
          )}
          <div>
            <dt>{'시점'}</dt>
            <dd>{povText}</dd>
          </div>
          {narrative?.activeCast && narrative.activeCast.length > 0 && (
            <div>
              <dt>{'참고한 인물과 설정'}</dt>
              <dd className="request-preview-semantic-chips">
                {narrative.activeCast.map((entry) => (
                  <Badge key={entry.entityId} tone={entry.role === 'focal' ? 'accent' : 'outline'}>
                    {formatCastReference(entry.name, entry.role)}
                  </Badge>
                ))}
              </dd>
            </div>
          )}
          {hasEpistemicSignals && (
            <div>
              <dt>{'인식 경계'}</dt>
              <dd className="request-preview-semantic-epistemic">
                <div className="request-preview-semantic-chips">
                  {showEpistemicMode && epistemicMode && (
                    <Badge tone="outline">{DISCLOSURE_POLICY_LABELS[epistemicMode]}</Badge>
                  )}
                  {(narrative?.withheldSecretCount ?? 0) > 0 && (
                    <Badge tone="warning">
                      {`비공개 비밀 ${formatNumber(narrative!.withheldSecretCount!)}건 차단`}
                    </Badge>
                  )}
                  {(narrative?.authorizedSecretCount ?? 0) > 0 && (
                    <Badge tone="accent">
                      {`이번 장면 공개 허용 ${formatNumber(narrative!.authorizedSecretCount)}건`}
                    </Badge>
                  )}
                </div>
                {epistemicMode === 'strict' && (
                  <small className="muted">
                    {
                      '엄격 비공개는 구조화된 비밀과 공개 범위가 지정된 장면에 적용되며, 일반 자유 서술 본문은 별도로 검열하지 않아요.'
                    }
                  </small>
                )}
              </dd>
            </div>
          )}
          {narrative &&
            (narrative.ledgerEventCount > 0 ||
              (narrative.factCount ?? 0) > 0 ||
              (narrative.openThreadCount ?? 0) > 0) && (
              <div>
                <dt>{'서사 상태'}</dt>
                <dd>
                  {narrative.factCount !== undefined || narrative.openThreadCount !== undefined
                    ? `확정 사건 ${formatNumber(narrative.factCount ?? 0)}건, 열린 떡밥 ${formatNumber(narrative.openThreadCount ?? 0)}건`
                    : `활성 기록 ${formatNumber(narrative.ledgerEventCount)}건`}
                </dd>
              </div>
            )}
        </dl>
      )}

      {receipt && receipt.entries.length > 0 && (
        <details className="request-preview-fold" data-testid="request-preview-delivery-receipt">
          <summary className="request-preview-fold-summary">
            <span id={receiptCaptionId} className="request-preview-fold-title">
              {'설정 반영 확인'}
            </span>
            {receiptSummaryMeta && (
              <span className="request-preview-fold-meta">{receiptSummaryMeta}</span>
            )}
          </summary>
          <div className="request-preview-fold-body">
            <div
              tabIndex={0}
              role="region"
              aria-labelledby={receiptCaptionId}
              className="request-preview-receipt-wrap"
            >
              <table className="request-preview-receipt-table" aria-labelledby={receiptCaptionId}>
                <thead>
                  <tr>
                    <th scope="col">{'항목'}</th>
                    <th scope="col">{'설정'}</th>
                    <th scope="col">{'반영 상태'}</th>
                  </tr>
                </thead>
                <tbody>
                  {receipt.entries.map((entry) => (
                    <tr key={entry.key} data-delivery-status={entry.status}>
                      <th scope="row">{entry.label}</th>
                      <td>{entry.setting}</td>
                      <td>
                        <span
                          className="request-preview-delivery-status"
                          data-status={entry.status}
                        >
                          {DELIVERY_STATUS_LABELS[entry.status]}
                        </span>
                        {entry.detail && (
                          <small className="request-preview-delivery-detail">{entry.detail}</small>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {receipt.epistemics && receipt.epistemics.deliveredTitles.length > 0 && (
              <p className="request-preview-delivered-secrets">
                <span className="muted">{'이번 장면에 반영되는 정보: '}</span>
                {receipt.epistemics.deliveredTitles
                  .map((item) => `${item.title} (${DELIVERED_SECRET_MODE_LABELS[item.mode]})`)
                  .join(', ')}
              </p>
            )}
          </div>
        </details>
      )}
    </section>
  );
}
