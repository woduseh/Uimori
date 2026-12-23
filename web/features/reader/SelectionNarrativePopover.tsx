import { narrativeEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type Ref, type SubmitEvent, useMemo, useState } from 'react';
import {
  EPISTEMIC_HOLDER_STATES,
  type EpistemicHolderState,
  type VisibilityRule,
} from '../../../core/narrative-entities.js';
import type { FactType, NarrativeLedgerPayload } from '../../../core/narrative-ledger.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { IconButton } from '../../ui/IconButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import { FACT_TYPE_LABELS, HOLDER_STATE_LABELS } from '../story/narrative-labels.js';

type RecordKind = 'fact' | 'epistemic' | 'relationship' | 'thread';
type VisibilityKind = VisibilityRule['kind'];

const NON_REL_FACT_TYPES: readonly FactType[] = [
  'event',
  'possession',
  'location',
  'injury',
  'status',
  'world',
];

function compactSnippet(text: string, max: number): string {
  const single = text.replace(/\s+/gu, ' ').trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

export function SelectionNarrativePopover({
  ref,
  position,
  chatId,
  botId,
  sourceId,
  quote,
  onClose,
  onSaved,
}: {
  ref?: Ref<HTMLDivElement>;
  position: { top: number; left: number } | null;
  chatId: string;
  botId?: string;
  sourceId: string;
  quote: string;
  onClose: () => void;
  onSaved: (notice: string) => void;
}) {
  const queryClient = useQueryClient();
  const evidenceQuote = quote.trim().slice(0, 1000);
  const graphQuery = useQuery({
    queryKey: queryKeys.narrativeGraph(botId ?? ''),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readGraph, { id: botId! }, signal),
    enabled: Boolean(botId),
  });

  const entities = useMemo(
    () => (graphQuery.data?.entities ?? []).filter((e) => !e.archived),
    [graphQuery.data]
  );
  const characters = useMemo(() => entities.filter((e) => e.kind === 'character'), [entities]);
  const entityNameById = useMemo(() => new Map(entities.map((e) => [e.id, e.name])), [entities]);
  const epistemics = graphQuery.data?.epistemics ?? [];
  const relations = graphQuery.data?.relations ?? [];

  const [recordKind, setRecordKind] = useState<RecordKind>('fact');
  const [factType, setFactType] = useState<FactType>('event');
  const [factText, setFactText] = useState(() => evidenceQuote);
  const [subjectEntityId, setSubjectEntityId] = useState('');
  const [visibilityKind, setVisibilityKind] = useState<VisibilityKind>('public');
  const [knownByEntityId, setKnownByEntityId] = useState('');
  const [requiredSecretId, setRequiredSecretId] = useState('');

  const [epistemicId, setEpistemicId] = useState('');
  const [holderEntityId, setHolderEntityId] = useState('');
  const [holderState, setHolderState] = useState<EpistemicHolderState>('knows');
  const [perceivedMd, setPerceivedMd] = useState('');

  const [relationId, setRelationId] = useState('');
  const [relationState, setRelationState] = useState<'active' | 'inactive'>('active');
  const [relationSummary, setRelationSummary] = useState(() => evidenceQuote);
  const [relationVoiceHint, setRelationVoiceHint] = useState('');

  const [threadTitle, setThreadTitle] = useState(() => compactSnippet(evidenceQuote, 48));
  const [threadSummary, setThreadSummary] = useState(() => evidenceQuote);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const defaultKnownById = characters[0]?.id ?? entities[0]?.id ?? '';
  const defaultRequiredSecretId = epistemics[0]?.id ?? '';

  const epistemicSelectionMissing =
    Boolean(epistemicId) && !epistemics.some((ep) => ep.id === epistemicId);
  const holderSelectionMissing =
    Boolean(holderEntityId) && !entities.some((e) => e.id === holderEntityId);
  const knownBySelectionMissing =
    Boolean(knownByEntityId) && !entities.some((e) => e.id === knownByEntityId);
  const requiredSecretSelectionMissing =
    Boolean(requiredSecretId) && !epistemics.some((ep) => ep.id === requiredSecretId);
  const relationSelectionMissing =
    Boolean(relationId) && !relations.some((rel) => rel.id === relationId);

  const effectiveEpistemicId = epistemicId
    ? epistemicSelectionMissing
      ? ''
      : epistemicId
    : defaultRequiredSecretId;
  const effectiveHolderId = holderEntityId
    ? holderSelectionMissing
      ? ''
      : holderEntityId
    : defaultKnownById;
  const effectiveKnownById = knownByEntityId
    ? knownBySelectionMissing
      ? ''
      : knownByEntityId
    : defaultKnownById;
  const effectiveRequiredSecretId = requiredSecretId
    ? requiredSecretSelectionMissing
      ? ''
      : requiredSecretId
    : defaultRequiredSecretId;

  function buildVisibility():
    | { ok: true; visibility: VisibilityRule | undefined }
    | { ok: false; error: string } {
    if (visibilityKind === 'public') return { ok: true, visibility: undefined };
    if (visibilityKind === 'author-only') {
      return { ok: true, visibility: { kind: 'author-only' } };
    }
    if (visibilityKind === 'known-by') {
      if (knownBySelectionMissing) {
        return {
          ok: false,
          error: '선택했던 인물이 목록에서 사라졌어요. 공개 대상을 다시 선택해 주세요.',
        };
      }
      if (!effectiveKnownById) {
        return { ok: false, error: '이 기록을 알고 있는 인물을 선택해 주세요.' };
      }
      return { ok: true, visibility: { kind: 'known-by', entityIds: [effectiveKnownById] } };
    }
    if (requiredSecretSelectionMissing) {
      return {
        ok: false,
        error: '선택했던 비밀이 목록에서 사라졌어요. 연동할 비밀을 다시 선택해 주세요.',
      };
    }
    if (!effectiveRequiredSecretId) {
      return { ok: false, error: '연동할 비밀을 선택해 주세요.' };
    }
    return {
      ok: true,
      visibility: { kind: 'requires-secret', secretId: effectiveRequiredSecretId },
    };
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    let kind: 'fact' | 'epistemic' | 'thread';
    let payload: NarrativeLedgerPayload;

    if (recordKind === 'fact') {
      if (!factText.trim()) {
        setError('기록할 사실 내용을 입력해 주세요.');
        return;
      }
      const vis = buildVisibility();
      if (!vis.ok) {
        setError(vis.error);
        return;
      }
      kind = 'fact';
      payload = {
        kind: 'fact',
        factType,
        textMd: factText.trim(),
        ...(subjectEntityId ? { subjectEntityId } : {}),
        ...(vis.visibility ? { visibility: vis.visibility } : {}),
        ...(evidenceQuote ? { evidenceQuote } : {}),
      };
    } else if (recordKind === 'epistemic') {
      if (epistemicSelectionMissing || holderSelectionMissing) {
        setError('선택했던 비밀이나 인물이 목록에서 사라졌어요. 다시 선택해 주세요.');
        return;
      }
      if (!effectiveEpistemicId || !effectiveHolderId) {
        setError('인식 변화를 기록할 비밀과 인물을 선택해 주세요.');
        return;
      }
      kind = 'epistemic';
      payload = {
        kind: 'epistemic',
        epistemicId: effectiveEpistemicId,
        holderEntityId: effectiveHolderId,
        state: holderState,
        ...(perceivedMd.trim() ? { perceivedMd: perceivedMd.trim() } : {}),
        ...(evidenceQuote ? { evidenceQuote } : {}),
      };
    } else if (recordKind === 'relationship') {
      if (relationSelectionMissing) {
        setError('선택했던 관계가 목록에서 사라졌어요. 다시 선택해 주세요.');
        return;
      }
      const textMd = relationSummary.trim() || evidenceQuote;
      if (!textMd) {
        setError('관계 변화 내용을 입력해 주세요.');
        return;
      }
      const vis = buildVisibility();
      if (!vis.ok) {
        setError(vis.error);
        return;
      }
      kind = 'fact';
      payload = {
        kind: 'fact',
        factType: 'relationship',
        textMd,
        ...(relationId
          ? {
              relationship: {
                relationId,
                state: relationState,
                ...(relationSummary.trim() ? { summaryMd: relationSummary.trim() } : {}),
                ...(relationState === 'active' && relationVoiceHint.trim()
                  ? { voiceHintMd: relationVoiceHint.trim() }
                  : {}),
              },
            }
          : {}),
        ...(vis.visibility ? { visibility: vis.visibility } : {}),
        ...(evidenceQuote ? { evidenceQuote } : {}),
      };
    } else {
      if (!threadTitle.trim() || !threadSummary.trim()) {
        setError('떡밥 제목과 설명을 입력해 주세요.');
        return;
      }
      const vis = buildVisibility();
      if (!vis.ok) {
        setError(vis.error);
        return;
      }
      kind = 'thread';
      payload = {
        kind: 'thread',
        title: threadTitle.trim(),
        summaryMd: threadSummary.trim(),
        ...(vis.visibility ? { visibility: vis.visibility } : {}),
        ...(evidenceQuote ? { evidenceQuote } : {}),
      };
    }

    setBusy(true);
    try {
      await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
        chatId,
        sourceId,
        kind,
        op: 'assert',
        payload,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.narrativeLedgerPrefix(chatId) }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.narrativeSourceEventsPrefix(chatId),
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.narrativeEyesPrefix(chatId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix }),
      ]);
      onSaved('선택한 구절을 서사 상태에 기록했어요.');
    } catch (caught) {
      setError(toUiMessage(caught, '서사 상태를 기록하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      ref={ref}
      className="reader-revision-popover selection-narrative-popover"
      role="dialog"
      aria-label="선택한 구절 서사 기록"
      data-testid="selection-narrative-popover"
      data-placed={position ? 'true' : 'false'}
      style={position ?? undefined}
    >
      <div className="reader-revision-header">
        <strong>{'서사 상태 확정'}</strong>
        <IconButton className="ghost" icon={CloseIcon} size={16} label="닫기" onClick={onClose} />
      </div>

      <div className="reader-revision-source" data-testid="selection-narrative-quote">
        <p>{evidenceQuote}</p>
      </div>

      <SegmentedControl<RecordKind>
        label="기록 종류"
        size="compact"
        fullWidth
        value={recordKind}
        options={[
          { value: 'fact', label: '사실로 기록' },
          { value: 'epistemic', label: '인식 변화' },
          { value: 'relationship', label: '관계 변화' },
          { value: 'thread', label: '떡밥 등록' },
        ]}
        onChange={(next) => {
          setRecordKind(next);
          setError(null);
        }}
      />

      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}

      <form className="selection-narrative-form" onSubmit={(event) => void handleSubmit(event)}>
        {recordKind === 'fact' && (
          <>
            <label>
              <span>{'사실 종류'}</span>
              <select
                aria-label="사실 종류"
                value={factType}
                disabled={busy}
                onChange={(event) => setFactType(event.target.value as FactType)}
              >
                {NON_REL_FACT_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {FACT_TYPE_LABELS[type]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{'확정 내용'}</span>
              <textarea
                aria-label="확정 내용"
                rows={3}
                disabled={busy}
                value={factText}
                onChange={(event) => setFactText(event.target.value)}
              />
            </label>
            {entities.length > 0 && (
              <label>
                <span>{'관련 대상 (선택)'}</span>
                <select
                  aria-label="관련 대상"
                  value={subjectEntityId}
                  disabled={busy}
                  onChange={(event) => setSubjectEntityId(event.target.value)}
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

        {recordKind === 'epistemic' && (
          <>
            {epistemics.length === 0 || entities.length === 0 ? (
              <p className="reader-revision-note">
                {
                  '서재의 인물과 세계 탭에서 비밀과 인물을 먼저 등록하면 인식 변화를 기록할 수 있어요.'
                }
              </p>
            ) : (
              <>
                <label>
                  <span>{'비밀 항목'}</span>
                  <select
                    aria-label="비밀 항목"
                    value={effectiveEpistemicId}
                    disabled={busy}
                    onChange={(event) => setEpistemicId(event.target.value)}
                  >
                    {epistemics.map((ep) => (
                      <option key={ep.id} value={ep.id}>
                        {ep.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{'인식 대상 인물'}</span>
                  <select
                    aria-label="인식 대상 인물"
                    value={effectiveHolderId}
                    disabled={busy}
                    onChange={(event) => setHolderEntityId(event.target.value)}
                  >
                    {(characters.length > 0 ? characters : entities).map((entity) => (
                      <option key={entity.id} value={entity.id}>
                        {entity.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{'인식 상태'}</span>
                  <select
                    aria-label="인식 상태"
                    value={holderState}
                    disabled={busy}
                    onChange={(event) => setHolderState(event.target.value as EpistemicHolderState)}
                  >
                    {EPISTEMIC_HOLDER_STATES.map((st) => (
                      <option key={st} value={st}>
                        {HOLDER_STATE_LABELS[st]}
                      </option>
                    ))}
                  </select>
                </label>
                {(holderState === 'believes' || holderState === 'suspects') && (
                  <label>
                    <span>{'인물이 믿거나 의심하는 내용 (선택)'}</span>
                    <textarea
                      aria-label="인물이 믿거나 의심하는 내용"
                      rows={2}
                      disabled={busy}
                      placeholder="인물의 시선에서 받아들인 내용을 적어 보세요."
                      value={perceivedMd}
                      onChange={(event) => setPerceivedMd(event.target.value)}
                    />
                  </label>
                )}
              </>
            )}
          </>
        )}

        {recordKind === 'relationship' && (
          <>
            {relations.length > 0 && (
              <label>
                <span>{'연결할 관계 (선택)'}</span>
                <select
                  aria-label="연결할 관계"
                  value={relationId}
                  disabled={busy}
                  onChange={(event) => setRelationId(event.target.value)}
                >
                  <option value="">{'일반 관계 사실로 기록'}</option>
                  {relations.map((rel) => {
                    const fromName = entityNameById.get(rel.fromEntityId) ?? rel.fromEntityId;
                    const toName = entityNameById.get(rel.toEntityId) ?? rel.toEntityId;
                    return (
                      <option key={rel.id} value={rel.id}>
                        {`${fromName} → ${toName} (${rel.relationKind})`}
                      </option>
                    );
                  })}
                </select>
              </label>
            )}
            {relationId && (
              <label>
                <span>{'관계 상태'}</span>
                <select
                  aria-label="관계 상태"
                  value={relationState}
                  disabled={busy}
                  onChange={(event) =>
                    setRelationState(event.target.value as 'active' | 'inactive')
                  }
                >
                  <option value="active">{'유지 또는 내용 갱신'}</option>
                  <option value="inactive">{'관계 비활성화'}</option>
                </select>
              </label>
            )}
            <label>
              <span>{'관계 변화 요약'}</span>
              <textarea
                aria-label="관계 변화 요약"
                rows={2}
                disabled={busy}
                value={relationSummary}
                onChange={(event) => setRelationSummary(event.target.value)}
              />
            </label>
            {relationId && relationState === 'active' && (
              <label>
                <span>{'바뀐 말투 참고 (선택)'}</span>
                <input
                  type="text"
                  aria-label="바뀐 말투 참고"
                  disabled={busy}
                  placeholder="예: 거리감을 두고 존댓말로 돌아섬"
                  value={relationVoiceHint}
                  onChange={(event) => setRelationVoiceHint(event.target.value)}
                />
              </label>
            )}
          </>
        )}

        {recordKind === 'thread' && (
          <>
            <label>
              <span>{'떡밥 제목'}</span>
              <input
                type="text"
                aria-label="떡밥 제목"
                maxLength={200}
                disabled={busy}
                value={threadTitle}
                onChange={(event) => setThreadTitle(event.target.value)}
              />
            </label>
            <label>
              <span>{'떡밥 설명'}</span>
              <textarea
                aria-label="떡밥 설명"
                rows={3}
                disabled={busy}
                value={threadSummary}
                onChange={(event) => setThreadSummary(event.target.value)}
              />
            </label>
          </>
        )}

        {recordKind !== 'epistemic' && (
          <div className="selection-narrative-visibility">
            <label>
              <span>{'공개 범위'}</span>
              <select
                aria-label="공개 범위"
                value={visibilityKind}
                disabled={busy}
                onChange={(event) => {
                  const next = event.target.value as VisibilityKind;
                  setVisibilityKind(next);
                  if (next === 'known-by' && !knownByEntityId && defaultKnownById) {
                    setKnownByEntityId(defaultKnownById);
                  } else if (
                    next === 'requires-secret' &&
                    !requiredSecretId &&
                    defaultRequiredSecretId
                  ) {
                    setRequiredSecretId(defaultRequiredSecretId);
                  }
                }}
              >
                <option value="public">{'전체 공개'}</option>
                {(entities.length > 0 || visibilityKind === 'known-by') && (
                  <option value="known-by">{'특정 인물만 인지'}</option>
                )}
                {(epistemics.length > 0 || visibilityKind === 'requires-secret') && (
                  <option value="requires-secret">{'비밀 공개 시 노출'}</option>
                )}
                <option value="author-only">{'작가 메모 전용'}</option>
              </select>
            </label>
            {visibilityKind === 'known-by' && (entities.length > 0 || knownBySelectionMissing) && (
              <label>
                <span>{'인지 인물'}</span>
                <select
                  aria-label="인지 인물"
                  value={effectiveKnownById}
                  disabled={busy}
                  onChange={(event) => setKnownByEntityId(event.target.value)}
                >
                  {knownBySelectionMissing && (
                    <option value="">{'선택한 인물이 사라졌어요 — 다시 선택해 주세요'}</option>
                  )}
                  {entities.map((entity) => (
                    <option key={entity.id} value={entity.id}>
                      {entity.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {visibilityKind === 'requires-secret' &&
              (epistemics.length > 0 || requiredSecretSelectionMissing) && (
                <label>
                  <span>{'연결할 비밀'}</span>
                  <select
                    aria-label="연결할 비밀"
                    value={effectiveRequiredSecretId}
                    disabled={busy}
                    onChange={(event) => setRequiredSecretId(event.target.value)}
                  >
                    {requiredSecretSelectionMissing && (
                      <option value="">{'선택한 비밀이 사라졌어요 — 다시 선택해 주세요'}</option>
                    )}
                    {epistemics.map((ep) => (
                      <option key={ep.id} value={ep.id}>
                        {ep.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}
          </div>
        )}

        <div className="reader-revision-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            {'취소'}
          </button>
          <SaveButton
            type="submit"
            className="primary"
            data-testid="selection-narrative-save"
            label="서사 상태 확정"
            text="확정"
            aria-busy={busy}
            disabled={
              busy ||
              (recordKind === 'epistemic' && (epistemics.length === 0 || entities.length === 0))
            }
          />
        </div>
      </form>
    </div>
  );
}
