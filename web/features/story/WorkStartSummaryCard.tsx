import { chatEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { SlidersHorizontal } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { summarizeWorkValues, type WorkSession } from '../../../core/work-fields.js';
import { callEndpoint } from '../../lib/api.js';
import { readOptionalStorage } from '../../lib/optional-storage.js';
import { queryKeys } from '../../lib/query-client.js';
import { storageKeys, writeRecentStorage } from '../../lib/storage-keys.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import './work-controls.css';

function formatBannerDescription(
  summary: ReturnType<typeof summarizeWorkValues>,
  nonDefaultItems: ReturnType<typeof summarizeWorkValues>
): string {
  if (nonDefaultItems.length > 0) {
    const head = nonDefaultItems
      .slice(0, 2)
      .map((item) => `${item.label}: ${item.displayValue}`)
      .join(', ');
    return nonDefaultItems.length > 2 ? `${head} 외 ${nonDefaultItems.length - 2}개` : head;
  }
  const labels = summary.slice(0, 2).map((item) => item.label);
  if (summary.length === 1) return `${labels[0]} 항목이 기본값으로 적용돼 있어요.`;
  if (summary.length === 2) return `${labels.join(', ')} 항목이 기본값으로 적용돼 있어요.`;
  return `${labels.join(', ')} 외 ${summary.length - 2}개 항목이 기본값으로 적용돼 있어요.`;
}

export function WorkStartControlsBanner({
  chatId,
  workSession,
  onEditWorkControls,
}: {
  chatId: string;
  workSession: WorkSession;
  onEditWorkControls: () => void;
}) {
  const [dismissed, setDismissed] = useState(
    () => readOptionalStorage('local', storageKeys.dismissedWorkControlsBanner(chatId)) === '1'
  );

  useEffect(() => {
    setDismissed(
      readOptionalStorage('local', storageKeys.dismissedWorkControlsBanner(chatId)) === '1'
    );
  }, [chatId]);

  const query = useQuery({
    queryKey: queryKeys.workControls(chatId),
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readWorkControls, { chatId }, signal),
    enabled: !dismissed && Boolean(chatId && workSession.fields.length),
  });

  const activeValues = query.data?.values ?? workSession.initialValues;
  const summary = useMemo(
    () => summarizeWorkValues(workSession.fields, activeValues),
    [workSession.fields, activeValues]
  );
  const nonDefaultItems = useMemo(() => summary.filter((item) => !item.isDefault), [summary]);

  if (dismissed || !workSession.fields.length) return null;

  const title =
    nonDefaultItems.length > 0 ? '이번 세계의 작품 설정' : '시작 전에 작품 설정을 조정할 수 있어요';
  const description = formatBannerDescription(summary, nonDefaultItems);

  return (
    <div className="work-start-banner-wrap">
      <section
        className="work-start-banner"
        aria-label={'작품 설정 안내'}
        data-testid="work-controls-turn0-banner"
      >
        <SlidersHorizontal size={18} className="work-start-banner-icon" aria-hidden="true" />
        <div className="work-start-banner-copy">
          <strong className="work-start-banner-title">{title}</strong>
          <p className="work-start-banner-desc">{description}</p>
        </div>
        <div className="work-start-banner-actions">
          <button
            type="button"
            className="secondary work-start-banner-open"
            data-testid="work-controls-banner-open"
            onClick={onEditWorkControls}
          >
            {nonDefaultItems.length > 0 ? '설정 바꾸기' : '설정 열기'}
          </button>
          <button
            type="button"
            className="ghost icon-button work-start-banner-dismiss"
            data-testid="work-controls-banner-dismiss"
            aria-label={'작품 설정 안내 닫기'}
            title={'안내 닫기'}
            onClick={() => {
              writeRecentStorage(storageKeys.dismissedWorkControlsBanner(chatId), '1');
              setDismissed(true);
            }}
          >
            <CloseIcon size={16} aria-hidden="true" />
          </button>
        </div>
      </section>
    </div>
  );
}

export function WorkStartSummaryCard({
  chatId,
  workSession,
  onEditWorkControls,
}: {
  chatId: string;
  workSession: WorkSession;
  onEditWorkControls: () => void;
}) {
  const query = useQuery({
    queryKey: queryKeys.workControls(chatId),
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readWorkControls, { chatId }, signal),
    enabled: Boolean(chatId && workSession.fields.length),
  });

  const activeValues = query.data?.values ?? workSession.initialValues;
  const summary = useMemo(
    () => summarizeWorkValues(workSession.fields, activeValues),
    [workSession.fields, activeValues]
  );
  const nonDefaultItems = useMemo(() => summary.filter((item) => !item.isDefault), [summary]);

  return (
    <section
      className="work-start-summary-card"
      aria-label={'이번 세계의 시작 조건'}
      data-testid="work-start-summary-card"
    >
      <div className="work-start-summary-head">
        <h3>{'이번 세계의 시작 조건'}</h3>
        <button
          type="button"
          className="secondary"
          data-testid="work-start-summary-edit"
          onClick={onEditWorkControls}
        >
          {'설정 바꾸기'}
        </button>
      </div>
      {nonDefaultItems.length > 0 ? (
        <dl className="work-start-summary-list">
          {nonDefaultItems.map((item) => (
            <div className="work-start-summary-row" key={item.fieldId}>
              <dt>{item.label}</dt>
              <dd>{item.displayValue}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="work-start-summary-empty">
          {'기본 설정으로 시작했어요. 첫 문장을 입력해 이야기를 바로 열어 보세요.'}
        </p>
      )}
    </section>
  );
}
