import { chatEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  areWorkValuesEqual,
  defaultWorkValues,
  summarizeWorkValues,
  type WorkSession,
  type WorkValue,
  type WorkValues,
} from '../../../core/work-fields.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { WorkControlFields } from './WorkControlFields.js';
import {
  clearDirectingWorkControlsDraft,
  readDirectingWorkControlsDraft,
  writeDirectingWorkControlsDraft,
} from './directing-draft.js';
import './work-controls.css';

export function WorkControlsTab({
  open,
  chatId,
  headRevision,
  workSession,
  runActive = false,
  onDirtyChange,
}: {
  open: boolean;
  chatId: string;
  headRevision?: string | null;
  workSession: WorkSession;
  runActive?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: queryKeys.workControls(chatId),
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readWorkControls, { chatId }, signal),
    enabled: open && Boolean(chatId && workSession.fields.length),
  });

  const serverValues = query.data?.values ?? workSession.initialValues;
  const [initialSaved] = useState(() => readDirectingWorkControlsDraft(chatId));
  const [draft, setDraft] = useState<WorkValues>(() =>
    structuredClone(initialSaved?.values ?? serverValues)
  );
  const [syncedValues, setSyncedValues] = useState<WorkValues>(() =>
    structuredClone(query.data?.values ?? initialSaved?.baseValues ?? workSession.initialValues)
  );
  const [restored, setRestored] = useState(() =>
    Boolean(
      initialSaved &&
        !areWorkValuesEqual(
          workSession.fields,
          initialSaved.values,
          query.data?.values ?? initialSaved.baseValues
        )
    )
  );
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const syncedValuesRef = useRef<WorkValues>(syncedValues);
  syncedValuesRef.current = syncedValues;
  const syncedStampRef = useRef<string>(
    query.data
      ? `${query.data.headRevision ?? '__root__'}:${query.data.revision}:${JSON.stringify(query.data.values)}`
      : ''
  );
  const prevChatIdRef = useRef(chatId);
  const lastRefetchedHeadRef = useRef<string | null | undefined>(undefined);

  const [conflict, setConflict] = useState(() =>
    Boolean(
      initialSaved &&
        query.data &&
        !areWorkValuesEqual(workSession.fields, query.data.values, initialSaved.baseValues) &&
        !areWorkValuesEqual(workSession.fields, initialSaved.values, query.data.values)
    )
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const serverStamp = query.data
    ? `${query.data.headRevision ?? '__root__'}:${query.data.revision}:${JSON.stringify(query.data.values)}`
    : '';

  useEffect(() => {
    if (!open || headRevision === undefined || !query.data) return;
    if (query.data.headRevision === headRevision) {
      lastRefetchedHeadRef.current = headRevision;
      return;
    }
    if (lastRefetchedHeadRef.current !== headRevision) {
      lastRefetchedHeadRef.current = headRevision;
      void query.refetch();
    }
  }, [open, headRevision, query.data, query.refetch]);

  useEffect(() => {
    if (prevChatIdRef.current !== chatId) {
      prevChatIdRef.current = chatId;
      lastRefetchedHeadRef.current = undefined;
      const saved = readDirectingWorkControlsDraft(chatId);
      const nextSynced = structuredClone(
        query.data?.values ?? saved?.baseValues ?? workSession.initialValues
      );
      syncedValuesRef.current = nextSynced;
      syncedStampRef.current = serverStamp;
      setSyncedValues(nextSynced);
      if (saved && !areWorkValuesEqual(workSession.fields, saved.values, nextSynced)) {
        setDraft(structuredClone(saved.values));
        setRestored(true);
        setConflict(
          Boolean(
            query.data &&
              !areWorkValuesEqual(workSession.fields, query.data.values, saved.baseValues)
          )
        );
      } else {
        if (saved) clearDirectingWorkControlsDraft(chatId);
        setDraft(nextSynced);
        setRestored(false);
        setConflict(false);
      }
      setError(null);
      setNotice(null);
      return;
    }
    if (!query.data || serverStamp === syncedStampRef.current) return;
    const isLocallyDirty = !areWorkValuesEqual(
      workSession.fields,
      draftRef.current,
      syncedValuesRef.current
    );
    const nextServerValues = structuredClone(query.data.values);
    const serverValuesChanged = !areWorkValuesEqual(
      workSession.fields,
      nextServerValues,
      syncedValuesRef.current
    );
    syncedValuesRef.current = nextServerValues;
    syncedStampRef.current = serverStamp;
    setSyncedValues(nextServerValues);
    if (
      !isLocallyDirty ||
      areWorkValuesEqual(workSession.fields, draftRef.current, nextServerValues)
    ) {
      setDraft(nextServerValues);
      clearDirectingWorkControlsDraft(chatId);
      setRestored(false);
      setConflict(false);
      setError(null);
    } else if (serverValuesChanged) {
      setConflict(true);
    }
  }, [chatId, query.data, serverStamp, workSession.fields, workSession.initialValues]);

  const dirty = useMemo(
    () => !areWorkValuesEqual(workSession.fields, draft, syncedValues),
    [workSession.fields, draft, syncedValues]
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const defaults = useMemo(() => defaultWorkValues(workSession.fields), [workSession.fields]);
  const isAtDefault = useMemo(
    () => areWorkValuesEqual(workSession.fields, draft, defaults),
    [workSession.fields, draft, defaults]
  );
  const initialSummary = useMemo(
    () => summarizeWorkValues(workSession.fields, workSession.initialValues),
    [workSession.fields, workSession.initialValues]
  );

  const effectiveRunActive = runActive || Boolean(query.data?.activeRun);

  function persistNextDraft(nextDraft: WorkValues) {
    if (areWorkValuesEqual(workSession.fields, nextDraft, syncedValuesRef.current)) {
      clearDirectingWorkControlsDraft(chatId);
      setRestored(false);
      setConflict(false);
    } else {
      writeDirectingWorkControlsDraft(chatId, {
        values: nextDraft,
        baseValues: syncedValuesRef.current,
      });
    }
  }

  function discardDraft(nextValues?: WorkValues) {
    const next = structuredClone(nextValues ?? syncedValuesRef.current);
    syncedValuesRef.current = next;
    setSyncedValues(next);
    setDraft(next);
    clearDirectingWorkControlsDraft(chatId);
    setRestored(false);
    setConflict(false);
    setError(null);
    setNotice(null);
  }

  function updateField(id: string, value: WorkValue) {
    const nextDraft = { ...draftRef.current, [id]: value };
    setDraft(nextDraft);
    persistNextDraft(nextDraft);
    setNotice(null);
  }

  async function applyChanges() {
    if (!query.data || saving || !dirty || effectiveRunActive) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await callEndpoint(chatEndpoints.updateWorkControls, {
        chatId,
        values: draftRef.current,
        expectedHeadRevision: query.data.headRevision,
        expectedRevision: query.data.revision,
      });
      const next = structuredClone(updated.values);
      syncedValuesRef.current = next;
      syncedStampRef.current = `${updated.headRevision ?? '__root__'}:${updated.revision}:${JSON.stringify(updated.values)}`;
      setSyncedValues(next);
      setDraft(next);
      clearDirectingWorkControlsDraft(chatId);
      setRestored(false);
      setConflict(false);
      queryClient.setQueryData(queryKeys.workControls(chatId), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
      setNotice('작품 설정을 적용했어요. 다음 장면부터 반영돼요.');
    } catch (caught) {
      setError(toUiMessage(caught, '작품 설정을 적용하지 못했어요.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="work-controls-tab" data-testid="work-controls-tab">
      <div className="work-controls-tab-head">
        <h3>{'작품 설정'}</h3>
        <p className="work-controls-tab-hint">
          {
            '지금 장면 이후부터 반영할 서사 방향이에요. 분기를 바꾸거나 되감으면 그 시점의 설정으로 돌아가요.'
          }
        </p>
      </div>

      {query.isPending && (
        <LoadingState presentation="inline" label={'작품 설정을 불러오는 중이에요…'} />
      )}
      {query.isError && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" className="secondary" onClick={() => void query.refetch()}>
              {'다시 불러오기'}
            </button>
          }
        >
          {toUiMessage(query.error, '작품 설정을 불러오지 못했어요.')}
        </NoticeBanner>
      )}

      {conflict && query.data && (
        <NoticeBanner
          tone="info"
          label={'작품 설정 외부 변경'}
          actions={
            <button
              type="button"
              className="secondary"
              disabled={saving}
              onClick={() => discardDraft(query.data.values)}
            >
              {'최신 설정 불러오기'}
            </button>
          }
        >
          {
            '장면이나 분기가 바뀌어 서버의 작품 설정이 달라졌어요. 지금 작성 중인 내용은 유지했어요.'
          }
        </NoticeBanner>
      )}

      {restored && dirty && !conflict && (
        <NoticeBanner
          tone="info"
          compact
          label={'임시 저장 작품 설정 복원'}
          actions={
            <button
              type="button"
              className="ghost"
              disabled={saving}
              onClick={() => discardDraft()}
            >
              {'초안 버리기'}
            </button>
          }
        >
          {'적용하지 않은 작품 설정 초안을 복원했어요.'}
        </NoticeBanner>
      )}

      {effectiveRunActive && (
        <div data-testid="work-controls-run-active-notice">
          <NoticeBanner tone="info" label={'응답 생성 중 안내'}>
            {'응답 생성이 끝난 뒤 적용할 수 있어요. 작성 중인 내용은 그대로 유지돼요.'}
          </NoticeBanner>
        </div>
      )}

      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <TransientNotice content={notice} />

      <WorkControlFields
        fields={workSession.fields}
        values={draft}
        disabled={saving || query.isPending}
        onChange={updateField}
      />

      <div className="work-controls-footer">
        <button
          type="button"
          className="ghost"
          data-testid="work-controls-reset-default"
          disabled={saving || isAtDefault}
          onClick={() => {
            const nextDefaults = structuredClone(defaults);
            setDraft(nextDefaults);
            persistNextDraft(nextDefaults);
            setNotice(null);
          }}
        >
          {'기본값으로'}
        </button>
        <div className="work-controls-footer-actions">
          {dirty && (
            <button
              type="button"
              className="ghost"
              data-testid="work-controls-cancel"
              disabled={saving}
              onClick={() => discardDraft()}
            >
              {'취소'}
            </button>
          )}
          <SaveButton
            type="button"
            label={'작품 설정 적용'}
            text={'적용'}
            data-testid="work-controls-apply"
            disabled={!dirty || saving || !query.data || effectiveRunActive}
            aria-busy={saving}
            onClick={() => void applyChanges()}
          />
        </div>
      </div>

      <details className="work-controls-initial" data-testid="work-controls-initial-summary">
        <summary>{'시작할 때 정한 조건'}</summary>
        <dl className="work-start-summary-list">
          {initialSummary.map((item) => (
            <div className="work-start-summary-row" key={item.fieldId}>
              <dt>{item.label}</dt>
              <dd>{item.displayValue}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
