import { useQuery } from '@tanstack/react-query';
import { SlidersHorizontal } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { summarizeWorkValues, type WorkSession } from '../../../core/work-fields.js';
import { readOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys, writeRecentStorage } from '../../lib/storage-keys.js';
import { IconButton } from '../../ui/IconButton.js';
import { CloseIcon, ExpandIcon } from '../../ui/ui-icons.js';
import { workControlsQuery } from './work-controls-query.js';
import './work-controls.css';

type StartProps = {
  chatId: string;
  workSession: WorkSession;
  onEditWorkControls: () => void;
};

function useStartSummary({ chatId, workSession }: StartProps, enabled = true) {
  const { fields, initialValues } = workSession;
  const { data } = useQuery({
    ...workControlsQuery(chatId),
    enabled: enabled && Boolean(chatId && fields.length),
  });
  const values = data?.values ?? initialValues;
  return useMemo(() => {
    const summary = summarizeWorkValues(fields, values);
    return { summary, changed: summary.filter((item) => !item.isDefault) };
  }, [fields, values]);
}

export function WorkStartControlsBanner(props: StartProps) {
  const key = storageKeys.dismissedWorkControlsBanner(props.chatId);
  const [dismissed, setDismissed] = useState(() => readOptionalStorage('local', key) === '1');
  const { summary, changed } = useStartSummary(props, !dismissed);
  const descriptionId = useId();
  if (dismissed || !summary.length) return null;

  const items = changed.length ? changed : summary;
  const labels = items.map((item) =>
    changed.length ? `${item.label}: ${item.displayValue}` : item.label
  );
  const description = labels.length > 1 ? `${labels[0]} 외 ${labels.length - 1}개` : labels[0];

  return (
    <section
      className="work-start-banner"
      aria-label="작품 설정 안내"
      data-testid="work-controls-turn0-banner"
    >
      <button
        type="button"
        className="ghost work-start-banner-open"
        data-testid="work-controls-banner-open"
        aria-label="작품 설정 열기"
        aria-describedby={descriptionId}
        onClick={props.onEditWorkControls}
      >
        <SlidersHorizontal size={18} aria-hidden="true" />
        <span className="work-start-banner-copy">
          <strong>작품 설정</strong>
          <span id={descriptionId} title={labels.join(', ')}>
            {description}
          </span>
        </span>
        <ExpandIcon size={16} aria-hidden="true" />
      </button>
      <IconButton
        className="ghost work-start-banner-dismiss"
        data-testid="work-controls-banner-dismiss"
        label="작품 설정 안내 닫기"
        icon={CloseIcon}
        size={16}
        onClick={() => {
          writeRecentStorage(key, '1');
          setDismissed(true);
        }}
      />
    </section>
  );
}

export function WorkStartSummaryCard(props: StartProps) {
  const { changed } = useStartSummary(props);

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
          onClick={props.onEditWorkControls}
        >
          {'설정 바꾸기'}
        </button>
      </div>
      {changed.length > 0 && (
        <dl className="work-start-summary-list">
          {changed.map((item) => (
            <div className="work-start-summary-row" key={item.fieldId}>
              <dt>{item.label}</dt>
              <dd>{item.displayValue}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
