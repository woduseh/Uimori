import { narrativeEndpoints } from '#contracts';
import { useState } from 'react';
import {
  EPISTEMIC_HOLDER_STATES,
  type EpistemicHolderState,
  type NarrativeEntity,
  type NarrativeEpistemic,
} from '../../../core/narrative-entities.js';
import type { FactType, NarrativeLedgerKind } from '../../../core/narrative-ledger.js';
import { FACT_TYPES } from '../../../core/narrative-ledger-validation.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { FACT_TYPE_LABELS, HOLDER_STATE_LABELS } from './narrative-labels.js';

export function NarrativeStateAddForm({
  chatId,
  headRevision,
  entities,
  locations,
  epistemics,
  busy,
  onBusyChange,
  onSaved,
  onCancel,
  onError,
}: {
  chatId: string;
  headRevision: string | null;
  entities: readonly NarrativeEntity[];
  locations: readonly NarrativeEntity[];
  epistemics: readonly NarrativeEpistemic[];
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onSaved: (notice: string) => Promise<void>;
  onCancel: () => void;
  onError: (message: string | null) => void;
}) {
  const [addKind, setAddKind] = useState<NarrativeLedgerKind>('fact');
  const [anchorScope, setAnchorScope] = useState<'head' | 'root'>('head');
  const [factType, setFactType] = useState<FactType>('event');
  const [factSubjectId, setFactSubjectId] = useState('');
  const [factLocationId, setFactLocationId] = useState('');
  const [factText, setFactText] = useState('');
  const [epId, setEpId] = useState('');
  const [epHolderId, setEpHolderId] = useState('');
  const [epState, setEpState] = useState<EpistemicHolderState>('knows');
  const [epPerceived, setEpPerceived] = useState('');
  const [threadTitle, setThreadTitle] = useState('');
  const [threadSummary, setThreadSummary] = useState('');
  const [threadEntityId, setThreadEntityId] = useState('');

  async function submitNewEvent() {
    if (busy) return;
    onError(null);
    const sourceId = anchorScope === 'head' ? headRevision : null;

    if (addKind === 'fact') {
      if (!factText.trim()) {
        onError('사건 내용을 입력해 주세요.');
        return;
      }
      onBusyChange(true);
      try {
        await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
          chatId,
          sourceId,
          kind: 'fact',
          op: 'assert',
          status: 'confirmed',
          payload: {
            kind: 'fact',
            factType,
            ...(factSubjectId ? { subjectEntityId: factSubjectId } : {}),
            ...(factType === 'location' && factLocationId ? { locationId: factLocationId } : {}),
            textMd: factText.trim(),
          },
        });
        setFactText('');
        await onSaved('확정 사건을 기록했어요.');
      } catch (caught) {
        onError(toUiMessage(caught, '사건을 기록하지 못했어요.'));
      } finally {
        onBusyChange(false);
      }
      return;
    }

    if (addKind === 'epistemic') {
      const targetEpId = epId || epistemics[0]?.id || '';
      const targetHolderId = epHolderId || entities[0]?.id || '';
      if (!targetEpId || !targetHolderId) {
        onError('비밀과 인물을 선택해 주세요.');
        return;
      }
      onBusyChange(true);
      try {
        await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
          chatId,
          sourceId,
          kind: 'epistemic',
          op: 'assert',
          status: 'confirmed',
          payload: {
            kind: 'epistemic',
            epistemicId: targetEpId,
            holderEntityId: targetHolderId,
            state: epState,
            ...(epPerceived.trim() ? { perceivedMd: epPerceived.trim() } : {}),
          },
        });
        setEpPerceived('');
        await onSaved('인식 변화를 기록했어요.');
      } catch (caught) {
        onError(toUiMessage(caught, '인식 변화를 기록하지 못했어요.'));
      } finally {
        onBusyChange(false);
      }
      return;
    }

    if (!threadTitle.trim() || !threadSummary.trim()) {
      onError('떡밥 제목과 내용을 입력해 주세요.');
      return;
    }
    onBusyChange(true);
    try {
      await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
        chatId,
        sourceId,
        kind: 'thread',
        op: 'assert',
        status: 'confirmed',
        payload: {
          kind: 'thread',
          title: threadTitle.trim(),
          summaryMd: threadSummary.trim(),
          ...(threadEntityId ? { entityIds: [threadEntityId] } : {}),
        },
      });
      setThreadTitle('');
      setThreadSummary('');
      await onSaved('열린 떡밥을 기록했어요.');
    } catch (caught) {
      onError(toUiMessage(caught, '떡밥을 기록하지 못했어요.'));
    } finally {
      onBusyChange(false);
    }
  }

  return (
    <div className="narrative-add-form" data-testid="narrative-add-form">
      <SegmentedControl
        label="기록 종류"
        size="compact"
        fullWidth
        value={addKind}
        options={[
          { value: 'fact', label: '확정 사건' },
          { value: 'epistemic', label: '인식 변화', disabled: epistemics.length === 0 },
          { value: 'thread', label: '열린 떡밥' },
        ]}
        onChange={setAddKind}
      />

      {addKind === 'fact' && (
        <>
          <label>
            <span>{'사건 유형'}</span>
            <select
              value={factType}
              onChange={(event) => setFactType(event.target.value as FactType)}
            >
              {FACT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {FACT_TYPE_LABELS[type]}
                </option>
              ))}
            </select>
          </label>
          {entities.length > 0 && (
            <label>
              <span>{'관련 항목 (선택)'}</span>
              <select
                value={factSubjectId}
                onChange={(event) => setFactSubjectId(event.target.value)}
              >
                <option value="">{'지정 안 함'}</option>
                {entities.map((entity) => (
                  <option key={entity.id} value={entity.id}>
                    {entity.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {factType === 'location' && locations.length > 0 && (
            <label>
              <span>{'이동한 장소'}</span>
              <select
                value={factLocationId}
                onChange={(event) => setFactLocationId(event.target.value)}
              >
                <option value="">{'장소 선택…'}</option>
                {locations.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            <span>{'내용'}</span>
            <textarea
              rows={3}
              placeholder="장면에서 확정된 사실을 간결하게 적어 주세요."
              value={factText}
              onChange={(event) => setFactText(event.target.value)}
            />
          </label>
        </>
      )}

      {addKind === 'epistemic' && (
        <>
          <label>
            <span>{'비밀'}</span>
            <select
              value={epId || epistemics[0]?.id || ''}
              onChange={(event) => setEpId(event.target.value)}
            >
              {epistemics.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.title}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{'인물'}</span>
            <select
              value={epHolderId || entities[0]?.id || ''}
              onChange={(event) => setEpHolderId(event.target.value)}
            >
              {entities.map((entity) => (
                <option key={entity.id} value={entity.id}>
                  {entity.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{'인식 상태'}</span>
            <select
              value={epState}
              onChange={(event) => setEpState(event.target.value as EpistemicHolderState)}
            >
              {EPISTEMIC_HOLDER_STATES.map((st) => (
                <option key={st} value={st}>
                  {HOLDER_STATE_LABELS[st]}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{'인식 내용 (선택)'}</span>
            <textarea
              rows={2}
              placeholder="인물이 새로 알게 되거나 믿게 된 내용"
              value={epPerceived}
              onChange={(event) => setEpPerceived(event.target.value)}
            />
          </label>
        </>
      )}

      {addKind === 'thread' && (
        <>
          <label>
            <span>{'떡밥 제목'}</span>
            <input
              type="text"
              maxLength={200}
              placeholder="예: 봉인된 편지의 발신인"
              value={threadTitle}
              onChange={(event) => setThreadTitle(event.target.value)}
            />
          </label>
          <label>
            <span>{'내용'}</span>
            <textarea
              rows={2}
              placeholder="앞으로 이어질 단서나 미해결 의문"
              value={threadSummary}
              onChange={(event) => setThreadSummary(event.target.value)}
            />
          </label>
          {entities.length > 0 && (
            <label>
              <span>{'관련 항목 (선택)'}</span>
              <select
                value={threadEntityId}
                onChange={(event) => setThreadEntityId(event.target.value)}
              >
                <option value="">{'지정 안 함'}</option>
                {entities.map((entity) => (
                  <option key={entity.id} value={entity.id}>
                    {entity.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}

      {headRevision && (
        <label>
          <span>{'연결 위치'}</span>
          <select
            value={anchorScope}
            onChange={(event) => setAnchorScope(event.target.value as 'head' | 'root')}
          >
            <option value="head">{'현재 최신 장면에 연결'}</option>
            <option value="root">{'이야기 시작에 연결'}</option>
          </select>
        </label>
      )}

      <div className="narrative-add-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          {'취소'}
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void submitNewEvent()}
        >
          {'기록 저장'}
        </button>
      </div>
    </div>
  );
}
