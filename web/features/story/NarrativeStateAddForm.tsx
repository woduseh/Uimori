import { narrativeEndpoints } from '#contracts';
import { useEffect, useState } from 'react';
import {
  EPISTEMIC_HOLDER_STATES,
  type EpistemicHolderState,
  type NarrativeEntity,
  type NarrativeEpistemic,
  type VisibilityRule,
} from '../../../core/narrative-entities.js';
import type { FactType, NarrativeLedgerKind } from '../../../core/narrative-ledger.js';
import { FACT_TYPES } from '../../../core/narrative-ledger-validation.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Chip } from '../../ui/Chip.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import {
  FACT_TYPE_LABELS,
  HOLDER_STATE_LABELS,
  VISIBILITY_KIND_LABELS,
} from './narrative-labels.js';

export function NarrativeStateAddForm({
  chatId,
  headRevision,
  entities,
  locations,
  epistemics,
  busy,
  onBusyChange,
  onDirtyChange,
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
  onDirtyChange?: (dirty: boolean) => void;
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
  const [visibility, setVisibility] = useState<VisibilityRule>({ kind: 'public' });
  const characterEntities = entities.filter((entity) => entity.kind === 'character');
  const epistemicHolders = characterEntities.length > 0 ? characterEntities : entities;
  const linkedSecret =
    visibility.kind === 'requires-secret' && epistemics.some((ep) => ep.id === visibility.secretId);
  const dirty =
    addKind === 'fact'
      ? Boolean(factText.trim() || factSubjectId || factLocationId || visibility.kind !== 'public')
      : addKind === 'epistemic'
        ? Boolean(epPerceived.trim() || epId || epHolderId || epState !== 'knows')
        : Boolean(
            threadTitle.trim() ||
              threadSummary.trim() ||
              threadEntityId ||
              visibility.kind !== 'public'
          );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  function validateSelectedVisibility(): VisibilityRule | null {
    if (visibility.kind === 'known-by' && visibility.entityIds.length === 0) {
      onError('특정 인물만 알도록 지정하려면 최소 1명의 인물을 선택해 주세요.');
      return null;
    }
    if (visibility.kind === 'requires-secret' && !linkedSecret) {
      onError('비밀 연동 공개 범위를 사용하려면 연동할 비밀을 선택해 주세요.');
      return null;
    }
    return visibility;
  }

  async function submitNewEvent() {
    if (busy) return;
    onError(null);
    const sourceId = anchorScope === 'head' ? headRevision : null;

    if (addKind === 'fact') {
      if (!factText.trim()) {
        onError('사건 내용을 입력해 주세요.');
        return;
      }
      const checkedVisibility = validateSelectedVisibility();
      if (!checkedVisibility) return;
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
            visibility: checkedVisibility,
          },
        });
        setFactText('');
        setVisibility({ kind: 'public' });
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
      const targetHolderId = epHolderId || epistemicHolders[0]?.id || '';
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
    const checkedVisibility = validateSelectedVisibility();
    if (!checkedVisibility) return;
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
          visibility: checkedVisibility,
        },
      });
      setThreadTitle('');
      setThreadSummary('');
      setVisibility({ kind: 'public' });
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
              value={epHolderId || epistemicHolders[0]?.id || ''}
              onChange={(event) => setEpHolderId(event.target.value)}
            >
              {epistemicHolders.map((entity) => (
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

      {(addKind === 'fact' || addKind === 'thread') && (
        <>
          <label>
            <span>{'공개 범위'}</span>
            <select
              aria-label="기록 공개 범위"
              value={visibility.kind}
              onChange={(event) => {
                const kind = event.target.value as VisibilityRule['kind'];
                if (kind === 'public') setVisibility({ kind: 'public' });
                else if (kind === 'author-only') setVisibility({ kind: 'author-only' });
                else if (kind === 'known-by')
                  setVisibility({
                    kind: 'known-by',
                    entityIds: entities[0] ? [entities[0].id] : [],
                  });
                else
                  setVisibility({
                    kind: 'requires-secret',
                    secretId: epistemics[0]?.id ?? '',
                  });
              }}
            >
              {(['public', 'author-only', 'known-by', 'requires-secret'] as const).map((kind) => (
                <option key={kind} value={kind}>
                  {VISIBILITY_KIND_LABELS[kind]}
                </option>
              ))}
            </select>
          </label>
          {visibility.kind === 'known-by' && (
            <div className="narrative-visibility-picker">
              {entities.length > 0 ? (
                <div className="native-chip-picker">
                  {entities.map((entity) => {
                    const selected = visibility.entityIds.includes(entity.id);
                    return (
                      <Chip
                        key={entity.id}
                        aria-pressed={selected}
                        onClick={() =>
                          setVisibility({
                            kind: 'known-by',
                            entityIds: selected
                              ? visibility.entityIds.filter((id) => id !== entity.id)
                              : [...visibility.entityIds, entity.id],
                          })
                        }
                      >
                        {entity.name}
                      </Chip>
                    );
                  })}
                </div>
              ) : (
                <p className="narrative-ledger-card-meta">
                  {'먼저 서재의 인물과 세계 탭에서 인물을 등록해 주세요.'}
                </p>
              )}
            </div>
          )}
          {visibility.kind === 'requires-secret' &&
            (epistemics.length > 0 ? (
              <label>
                <span>{'연동 비밀'}</span>
                <select
                  aria-label="연동할 비밀"
                  value={linkedSecret ? visibility.secretId : ''}
                  aria-invalid={!linkedSecret}
                  onChange={(event) =>
                    setVisibility({ kind: 'requires-secret', secretId: event.target.value })
                  }
                >
                  {!linkedSecret && (
                    <option value="" disabled>
                      {visibility.secretId
                        ? '연결된 비밀이 없어요. 다시 선택해 주세요.'
                        : '비밀을 선택해 주세요.'}
                    </option>
                  )}
                  {epistemics.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      {ep.title}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <p className="narrative-ledger-card-meta">
                {'먼저 서재의 비밀과 인식 탭에서 비밀을 등록해 주세요.'}
              </p>
            ))}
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
