import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useEffect, useRef, useState } from 'react';
import type { BotDefaults, BotPersonaDefault } from '../core/bot-defaults.js';
import type { Content, Library } from '../core/product.js';
import { chatEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { ContentPicker } from './ContentPicker.js';
import { Dialog } from './Dialog.js';
import { refValue } from './content-ref.js';
import { queryKeys } from './lib/query-client.js';
import { SaveButton } from './SaveButton.js';

export function BotDefaultPersona({
  bot,
  library,
  onClose,
}: {
  bot: Content;
  library: Library;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<BotPersonaDefault['mode']>('inherit');
  const [personaId, setPersonaId] = useState('');
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const lock = useRef(false);
  const initialized = useRef<string | null>(null);
  const botId = bot.id;

  const query = useQuery<BotDefaults>({
    queryKey: queryKeys.botDefaults(botId),
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readBotDefaults, { botId }, signal),
  });
  const saved = query.data ?? null;
  const error = writeError ?? (query.error ? toUiMessage(query.error) : null);

  useEffect(() => {
    if (!saved || initialized.current === botId) return;
    initialized.current = botId;
    setMode(saved.persona.mode);
    setPersonaId(saved.persona.mode === 'persona' ? saved.persona.persona.id : '');
  }, [botId, saved]);

  const retryLoad = () => {
    setWriteError(null);
    void query.refetch();
  };
  const selected = library.contents.find((item) => item.id === personaId);
  async function save() {
    if (!saved || lock.current || (mode === 'persona' && !selected)) return;
    lock.current = true;
    setBusy(true);
    setWriteError(null);
    try {
      const next = await callEndpoint(chatEndpoints.updateBotDefaults, {
        botId,
        expectedRevision: saved.revision,
        persona:
          mode === 'persona' && selected
            ? { mode, persona: { id: selected.id } }
            : { mode: mode === 'none' ? 'none' : 'inherit' },
      });
      queryClient.setQueryData(queryKeys.botDefaults(botId), next);
      onClose();
    } catch (cause) {
      setWriteError(toUiMessage(cause));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      title={'봇 기본 페르소나'}
      className="bot-organize-dialog"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        className="bot-folder-create"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {!saved && (
          <LoadingState
            presentation="placeholder"
            loading={!error}
            error={error}
            errorLabel={'기본 페르소나를 불러오지 못했어요.'}
            label={'기본 설정을 불러오는 중이에요…'}
            onRetry={retryLoad}
          />
        )}
        <label>
          {'기본 페르소나'}
          <select
            aria-label={'봇 기본 페르소나 방식'}
            disabled={!saved || busy}
            value={mode}
            onChange={(event) => setMode(event.target.value as BotPersonaDefault['mode'])}
          >
            <option value="inherit">{'기본 페르소나 미지정'}</option>
            <option value="none">{'페르소나 없음'}</option>
            <option value="persona">{'페르소나 지정'}</option>
          </select>
        </label>
        {mode === 'persona' && (
          <>
            <ContentPicker
              library={library}
              role="persona"
              label={'봇의 기본 페르소나 선택'}
              value={selected ? refValue(selected) : ''}
              selectedContent={selected}
              disabled={!saved || busy}
              onChange={(value) => setPersonaId(value.slice(0, value.lastIndexOf('@')))}
            />
            {personaId && !selected && (
              <p role="status">{'저장된 페르소나가 삭제됐어요. 다른 페르소나를 선택해 주세요.'}</p>
            )}
          </>
        )}
        {saved && error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <SaveButton
          disabled={!saved || busy || (mode === 'persona' && !selected)}
          label={'기본 페르소나 저장'}
          text={'저장'}
          aria-busy={busy}
        />
      </form>
    </Dialog>
  );
}
