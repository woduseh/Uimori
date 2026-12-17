import { chatEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { summarizeWorkValues, type WorkSession } from '../../../core/work-fields.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import './work-controls.css';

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
