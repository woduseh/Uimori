import { useId, useMemo } from 'react';
import type {
  RequestPreview,
  RequestPreviewDeliveryStatus,
} from '../../../core/request-preview.js';
import { formatNumber } from '../../lib/format.js';
import { Badge } from '../../ui/Badge.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  CAST_ROLE_LABELS,
  CREATIVE_MODE_LABELS,
  DISCLOSURE_POLICY_LABELS,
  SEMANTIC_ZONE_INFO,
  formatAdapterLabel,
  formatPerspectiveSummary,
  type SemanticZoneKey,
} from './narrative-labels.js';

const ZONE_ORDER: readonly SemanticZoneKey[] = [
  'constitution',
  'canon',
  'workingMemory',
  'immutableTranscript',
  'turnFrameContext',
  'turnFrameDirectives',
  'currentInput',
];

function breakpointMatchesZone(zoneKey: SemanticZoneKey, bpZone: string): boolean {
  if (zoneKey === 'turnFrameContext' || zoneKey === 'turnFrameDirectives') {
    return bpZone === 'turnFrame';
  }
  return bpZone === zoneKey;
}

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

export function RequestPreviewSemanticSection({ preview }: { preview: RequestPreview }) {
  const receiptCaptionId = useId();
  const semantic = preview.semantic;
  const narrative = preview.narrative;
  const receipt = preview.deliveryReceipt;

  const entityNameById = useMemo(
    () => new Map((narrative?.activeCast ?? []).map((entry) => [entry.entityId, entry.name])),
    [narrative?.activeCast]
  );

  if (!semantic && !narrative && !receipt) return null;

  const adapterLabel = formatAdapterLabel(semantic?.adapter);
  const hybridStrictUnverified =
    preview.caveats.includes('HYBRID_STRICT_UNVERIFIED') ||
    Boolean(narrative?.hybridStrictUnverified);
  const epistemicMode = narrative?.epistemicMode ?? semantic?.creativePolicy?.context.epistemicMode;
  const povText =
    narrative?.povLabel ??
    formatPerspectiveSummary(
      narrative?.effectivePerspective ?? semantic?.creativePolicy?.perspective,
      entityNameById
    );
  const writingMode = semantic?.creativePolicy?.mode;

  const nonZeroZones = semantic ? ZONE_ORDER.filter((key) => semantic.zones[key] > 0) : [];

  return (
    <section
      className="request-preview-semantic"
      aria-label="Turn Frame과 캐시 경계"
      data-testid="request-preview-semantic"
    >
      <div className="request-preview-semantic-head">
        <strong>{'Turn Frame과 캐시 경계'}</strong>
        <div className="request-preview-semantic-badges">
          {semantic?.compilerVersion === 'uimori-semantic-ir-1' && (
            <Badge tone="accent">{'Semantic IR'}</Badge>
          )}
          {adapterLabel && <Badge tone="outline">{adapterLabel}</Badge>}
          {narrative?.readScopeMode === 'flashback' && (
            <Badge tone="info" data-testid="request-preview-flashback-badge">
              {narrative.flashbackSceneNumber === 0
                ? '회상: 초기 설정 기준'
                : narrative.flashbackSceneNumber
                  ? `회상: ${formatNumber(narrative.flashbackSceneNumber)}장 직후`
                  : '회상 시점'}
            </Badge>
          )}
        </div>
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

      {narrative?.responseUnitNormalized && (
        <NoticeBanner tone="info">
          {`선택한 프리셋의 모드 계약에 맞춰 응답 단위가 ${
            narrative.responseUnitNormalized.requested === 'manuscript' ? '원고 단위' : '상호작용'
          }에서 ${
            narrative.responseUnitNormalized.effective === 'manuscript' ? '원고 단위' : '상호작용'
          }으로 조정됐어요.`}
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
              <dt>{'등장 인물'}</dt>
              <dd className="request-preview-semantic-chips">
                {narrative.activeCast.map((entry) => {
                  const receiptCast = narrative.cast?.find((c) => c.entityId === entry.entityId);
                  const tierSuffix = receiptCast?.tiers.length
                    ? `, T${receiptCast.tiers.join('+')}`
                    : '';
                  return (
                    <Badge
                      key={entry.entityId}
                      tone={entry.role === 'focal' ? 'accent' : 'outline'}
                    >
                      {`${entry.name} (${CAST_ROLE_LABELS[entry.role]}${tierSuffix})`}
                    </Badge>
                  );
                })}
              </dd>
            </div>
          )}
          {(epistemicMode ||
            (narrative?.withheldSecretCount ?? 0) > 0 ||
            (narrative?.authorizedSecretCount ?? 0) > 0) && (
            <div>
              <dt>{'인식 경계'}</dt>
              <dd className="request-preview-semantic-epistemic">
                <div className="request-preview-semantic-chips">
                  {epistemicMode && (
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
        <div
          className="request-preview-receipt-section"
          data-testid="request-preview-delivery-receipt"
        >
          <strong id={receiptCaptionId} className="request-preview-receipt-heading">
            {'창작 의도 전달 영수증'}
          </strong>
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={receiptCaptionId}
            className="request-preview-receipt-wrap"
          >
            <table className="request-preview-receipt-table" aria-labelledby={receiptCaptionId}>
              <thead>
                <tr>
                  <th scope="col">{'설정 항목'}</th>
                  <th scope="col">{'선택값'}</th>
                  <th scope="col">{'전달 결과'}</th>
                </tr>
              </thead>
              <tbody>
                {receipt.entries.map((entry) => (
                  <tr key={entry.key} data-delivery-status={entry.status}>
                    <th scope="row">{entry.label}</th>
                    <td>{entry.setting}</td>
                    <td>
                      <span className="request-preview-delivery-status" data-status={entry.status}>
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
              <span className="muted">{'집필 모델 전달 진실: '}</span>
              {receipt.epistemics.deliveredTitles
                .map((item) => `${item.title} (${DELIVERED_SECRET_MODE_LABELS[item.mode]})`)
                .join(', ')}
            </p>
          )}
        </div>
      )}

      {semantic && nonZeroZones.length > 0 && (
        <div className="request-preview-zones-wrap">
          <table className="request-preview-zones">
            <caption className="sr-only">{'프롬프트 구간별 추정 토큰과 캐시 경계'}</caption>
            <thead>
              <tr>
                <th scope="col">{'구간'}</th>
                <th scope="col">{'안정성'}</th>
                <th scope="col" className="is-numeric">
                  {'토큰'}
                </th>
              </tr>
            </thead>
            <tbody>
              {nonZeroZones.map((zoneKey) => {
                const info = SEMANTIC_ZONE_INFO[zoneKey];
                const hasBreakpoint = semantic.cacheBreakpoints.some((bp) =>
                  breakpointMatchesZone(zoneKey, bp.zone)
                );
                return (
                  <tr key={zoneKey}>
                    <td>
                      <span className="request-preview-zone-cell">
                        <span>{info.label}</span>
                        {hasBreakpoint && <Badge tone="accent">{'캐시 경계'}</Badge>}
                      </span>
                    </td>
                    <td className="muted">{info.stability}</td>
                    <td className="is-numeric">{formatNumber(semantic.zones[zoneKey])}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          <div className="request-preview-cache-summary">
            <span className="muted">
              {`캐시 앵커 ${formatNumber(semantic.cacheBreakpoints.length)}곳`}
            </span>
            {semantic.diagnostics.length === 0 ? (
              <Badge tone="success">{'네이티브 프로토콜 배치 정상'}</Badge>
            ) : (
              <details className="request-preview-diagnostics">
                <summary>{`프로토콜 배치 참고 ${formatNumber(semantic.diagnostics.length)}건`}</summary>
                <ul>
                  {semantic.diagnostics.map((diag, idx) => (
                    <li key={`${diag.code}:${diag.blockId}:${idx}`}>
                      <code>{diag.code}</code>
                      {` (${diag.blockId}, ${diag.status === 'mapped' ? '적용됨' : '미적용'})`}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
