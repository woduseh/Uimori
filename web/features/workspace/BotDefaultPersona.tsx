import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useState } from 'react';
import type { BotDefaults, BotPersonaDefault } from '../../../core/bot-defaults.js';
import type { Content, Library } from '../../../core/product.js';
import { chatEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { ContentPicker } from '../library/ContentPicker.js';
import { Dialog } from '../../ui/Dialog.js';
import { refValue } from '../library/content-ref.js';
import { queryKeys } from '../../lib/query-client.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { useAction } from '../../lib/useAction.js';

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
  const [draft, setDraft] = useState<{
    botId: string;
    mode: BotPersonaDefault['mode'];
    personaId: string;
  } | null>(null);
  const saveAction = useAction();
  const { busy } = saveAction;
  const botId = bot.id;

  const query = useQuery<BotDefaults>({
    queryKey: queryKeys.botDefaults(botId),
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readBotDefaults, { botId }, signal),
  });
  const saved = query.data ?? null;
  const error = saveAction.error ?? (query.error ? toUiMessage(query.error) : null);

  const { mode, personaId } =
    draft?.botId === botId
      ? draft
      : {
          mode: saved?.persona.mode ?? 'inherit',
          personaId: saved?.persona.mode === 'persona' ? saved.persona.persona.id : '',
        };

  const retryLoad = () => {
    saveAction.reset();
    void query.refetch();
  };
  const selected = library.contents.find((item) => item.id === personaId);
  async function save() {
    if (!saved || (mode === 'persona' && !selected)) return;
    await saveAction.run(async () => {
      const next = await callEndpoint(chatEndpoints.updateBotDefaults, {
        botId,
        persona:
          mode === 'persona' && selected
            ? { mode, persona: { id: selected.id } }
            : { mode: mode === 'none' ? 'none' : 'inherit' },
      });
      queryClient.setQueryData(queryKeys.botDefaults(botId), next);
      onClose();
    });
  }
  return (
    <Dialog
      open
      title={'봇 기본 페르소나'}
      className="bot-organize-dialog"
      onClose={() => {
        if (!saveAction.isRunning()) onClose();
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
            onChange={(event) =>
              setDraft({ botId, mode: event.target.value as BotPersonaDefault['mode'], personaId })
            }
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
              onChange={(value) =>
                setDraft({ botId, mode, personaId: value.slice(0, value.lastIndexOf('@')) })
              }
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
