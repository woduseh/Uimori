import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useEffect, useState } from 'react';
import {
  DEFAULT_LORE_CONTEXT,
  type LoreContextDefaults,
  type LoreContextPolicy,
} from '../core/lore-context.js';
import { promptEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { queryKeys } from './lib/query-client.js';
import { LoreContextPolicyEditor } from './LoreContextPolicyEditor.js';
import { SaveButton } from './SaveButton.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import './settings-actions.css';

const policyOf = ({ revision: _revision, ...policy }: LoreContextDefaults): LoreContextPolicy =>
  policy;

export function LoreContextDefaultsEditor({
  onDirtyChange,
  onSaveHandlerChange,
}: {
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<LoreContextDefaults | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const query = useQuery<LoreContextDefaults>({
    queryKey: queryKeys.loreContextDefaults,
    queryFn: ({ signal }) => callEndpoint(promptEndpoints.readLoreContextDefaults, {}, signal),
  });
  const saved = query.data ?? null;
  const error = writeError ?? (query.error ? toUiMessage(query.error) : null);
  const dirty = !!saved && !!draft && JSON.stringify(saved) !== JSON.stringify(draft);

  useEffect(() => {
    if (saved && !dirty && !invalid && !busy) {
      setDraft(structuredClone(saved));
      setInvalid(false);
    }
  }, [saved, dirty, invalid, busy]);

  const load = async () => {
    setWriteError(null);
    const result = await query.refetch();
    if (result.data) {
      setDraft(structuredClone(result.data));
      setInvalid(false);
    }
  };
  useEffect(() => onDirtyChange(dirty || invalid || busy), [busy, dirty, invalid, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const save = async () => {
    if (!draft || invalid || busy) return false;
    if (!dirty) return true;
    setBusy(true);
    setWriteError(null);
    setMessage(null);
    try {
      const accepted: LoreContextDefaults = await callEndpoint(
        promptEndpoints.updateLoreContextDefaults,
        { expectedRevision: draft.revision, ...policyOf(draft) }
      );
      queryClient.setQueryData(queryKeys.loreContextDefaults, accepted);
      setDraft(structuredClone(accepted));
      setMessage('저장했어요. 새 채팅부터 적용돼요.');
      return true;
    } catch (caught) {
      setWriteError(toUiMessage(caught));
      return false;
    } finally {
      setBusy(false);
    }
  };
  useSettingsSaveHandler(onSaveHandlerChange, save);
  if (!draft)
    return (
      <section
        className="settings-section settings-loading-region"
        aria-label={'로어 컨텍스트 기본값'}
      >
        <LoadingState
          presentation="region"
          loading={!error}
          error={error}
          label={'로어 컨텍스트 기본값을 불러오는 중이에요…'}
          onRetry={() => void load()}
        />
      </section>
    );
  return (
    <section className="settings-section" aria-label={'로어 컨텍스트 기본값'}>
      <fieldset disabled={busy} className="lore-context-fields">
        <LoreContextPolicyEditor
          value={policyOf(draft)}
          onChange={(policy) => {
            setDraft({ revision: draft.revision, ...policy });
            setMessage(null);
          }}
          onPendingChange={setInvalid}
          defaults={DEFAULT_LORE_CONTEXT}
          resetLabel={'초기값으로 되돌리기'}
          profileRevision={draft.revision}
          footerAction={
            <SaveButton
              type="button"
              label={'로어 컨텍스트 기본값 저장'}
              text={'저장'}
              aria-busy={busy}
              disabled={!dirty || invalid || busy}
              onClick={save}
            />
          }
        />
      </fieldset>
      <TransientNotice content={message} />
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
    </section>
  );
}
