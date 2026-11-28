import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useRef, useState } from 'react';
import type { BotDefaults, BotPersonaDefault } from '../core/bot-defaults.js';
import type { Content, Library } from '../core/product.js';
import { chatEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { ContentPicker } from './ContentPicker.js';
import { Dialog } from './Dialog.js';
import { refValue } from './content-ref.js';
import { SaveButton } from './SaveButton.js';
import { useRetryableEffect } from './useRetryableEffect.js';

export function BotDefaultPersona({
  bot,
  library,
  onClose,
}: {
  bot: Content;
  library: Library;
  onClose: () => void;
}) {
  const [saved, setSaved] = useState<BotDefaults | null>(null);
  const [mode, setMode] = useState<BotPersonaDefault['mode']>('inherit');
  const [personaId, setPersonaId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lock = useRef(false);
  const botId = bot.id;
  const retryLoad = useRetryableEffect(() => {
    let alive = true;
    setError(null);
    void callEndpoint(chatEndpoints.readBotDefaults, { botId })
      .then((value) => {
        if (!alive) return;
        setSaved(value);
        setMode(value.persona.mode);
        setPersonaId(value.persona.mode === 'persona' ? value.persona.persona.id : '');
      })
      .catch((cause) => {
        if (alive) setError(toUiMessage(cause));
      });
    return () => {
      alive = false;
    };
  }, [botId]);
  const selected = library.contents.find((item) => item.id === personaId);
  async function save() {
    if (!saved || lock.current || (mode === 'persona' && !selected)) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await callEndpoint(chatEndpoints.updateBotDefaults, {
        botId,
        expectedRevision: saved.revision,
        persona:
          mode === 'persona' && selected
            ? { mode, persona: { id: selected.id } }
            : { mode: mode === 'none' ? 'none' : 'inherit' },
      });
      onClose();
    } catch (cause) {
      setError(toUiMessage(cause));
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
