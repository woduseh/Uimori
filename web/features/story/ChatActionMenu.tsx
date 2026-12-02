import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { Copy, LoaderCircle, PinOff } from 'lucide-react';
import type { Chat } from '../../../core/types.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { Dialog } from '../../ui/Dialog.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { CloseIcon, EditIcon, PinIcon } from '../../ui/ui-icons.js';
import { chatEndpoints } from '#contracts';
import { api, callEndpoint } from '../../lib/api.js';
import { forgetChatStorage } from '../../lib/storage-keys.js';
import { useAction } from '../../lib/useAction.js';

type ChatActions = {
  chat: Chat;
  disabled?: boolean;
  onCopyChat?: (chatId: string) => void;
  copying?: boolean;
  onChatsChanged: () => Promise<void>;
  onError: (error: string | null) => void;
};

export function ChatActionMenu({
  chat,
  disabled = false,
  onCopyChat,
  copying = false,
  onRename,
  onChatsChanged,
  onError,
}: ChatActions & { onRename: () => void }) {
  function rename(event: MouseEvent<HTMLButtonElement>) {
    const menu = event.currentTarget.closest('details');
    if (menu) {
      menu.open = false;
      menu.querySelector('summary')?.focus();
    }
    onRename();
  }
  const pinAction = useAction({
    fallbackError: '채팅 고정을 바꾸지 못했어요.',
    onError,
  });
  const pinning = pinAction.busy;
  async function togglePin(event: MouseEvent<HTMLButtonElement>) {
    const menu = event.currentTarget.closest('details');
    await pinAction.run(async () => {
      await callEndpoint(chatEndpoints.pinChat, { chatId: chat.id, pinned: !chat.pinnedAt });
      if (menu) menu.open = false;
      await onChatsChanged();
    });
  }
  return (
    <ActionMenu label={`${chat.title || '이름 없는 채팅'} 채팅 메뉴`} viewport>
      <div className="action-menu-group">
        {onCopyChat && (
          <button type="button" disabled={copying} onClick={() => onCopyChat(chat.id)}>
            {copying ? (
              <LoaderCircle size={18} className="activity-spinner" aria-hidden="true" />
            ) : (
              <Copy size={18} aria-hidden="true" />
            )}
            {copying ? '복사 중' : '채팅 복사'}
          </button>
        )}
        <button type="button" onClick={rename}>
          <EditIcon size={18} aria-hidden="true" />
          {'제목 변경'}
        </button>
        <button type="button" disabled={pinning} onClick={togglePin}>
          {chat.pinnedAt ? (
            <PinOff size={18} aria-hidden="true" />
          ) : (
            <PinIcon size={18} aria-hidden="true" />
          )}
          {chat.pinnedAt ? '고정 해제' : '상단 고정'}
        </button>
      </div>
      <div className="action-menu-group">
        <DeleteButton
          endpoint={chatEndpoints.deleteChat}
          params={{ chatId: chat.id }}
          title={chat.title}
          label={'채팅 삭제'}
          confirmLabel={'영구 삭제'}
          disabled={disabled}
          description={'이 채팅을 영구 삭제해요. 실행 중인 작업은 먼저 취소하거나 완료해 주세요.'}
          onError={onError}
          onDeleted={() => {
            forgetChatStorage(chat.id);
            return onChatsChanged();
          }}
        />
      </div>
    </ActionMenu>
  );
}

export function ChatTitleDialog({
  chat,
  disabled = false,
  onChatsChanged,
  onClose,
}: {
  chat: Chat | undefined;
  disabled?: boolean;
  onChatsChanged: () => Promise<void>;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={!!chat}
      title={'채팅 제목 변경'}
      onClose={onClose}
      className="bot-organize-dialog"
    >
      {chat && (
        <div className="bot-chat-menu">
          <ChatTitleEditor
            key={chat.id}
            chat={chat}
            disabled={disabled}
            onChatsChanged={onChatsChanged}
            onClose={onClose}
          />
        </div>
      )}
    </Dialog>
  );
}

function ChatTitleEditor({
  chat,
  disabled,
  onChatsChanged,
  onClose,
}: {
  chat: Chat;
  disabled: boolean;
  onChatsChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(chat.title);
  const [baseTitle, setBaseTitle] = useState(chat.title);
  const [baseTitleRevision, setBaseTitleRevision] = useState(chat.titleRevision ?? 0);
  const saveAction = useAction({ fallbackError: '채팅 제목을 저장하지 못했어요.' });
  const saving = saveAction.busy;
  const error = saveAction.error;
  const observedTitleRevision = useRef(chat.titleRevision ?? 0);
  const dirty = draft !== baseTitle;
  useEffect(() => {
    const changed = observedTitleRevision.current !== (chat.titleRevision ?? 0);
    observedTitleRevision.current = chat.titleRevision ?? 0;
    if (changed && !dirty && !saving) {
      setDraft(chat.title);
      setBaseTitle(chat.title);
      setBaseTitleRevision(chat.titleRevision ?? 0);
    }
  }, [chat.title, chat.titleRevision, dirty, saving]);
  async function save() {
    if (!draft.trim()) return;
    await saveAction.run(async () => {
      const updated = await api<Chat>(
        `/chats/${encodeURIComponent(chat.id)}/title`,
        { title: draft.trim(), expectedTitleRevision: baseTitleRevision },
        'PATCH'
      );
      setDraft(updated.title);
      setBaseTitle(updated.title);
      setBaseTitleRevision(updated.titleRevision ?? 0);
      await onChatsChanged();
      onClose();
    });
  }
  return (
    <form
      className="bot-chat-title-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label>
        {'채팅 제목'}
        <input
          aria-label={'채팅 제목'}
          value={draft}
          required
          disabled={disabled || saving}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <div className="form-actions">
        <button
          type="button"
          className="secondary"
          disabled={saving}
          onClick={() => {
            setDraft(chat.title);
            setBaseTitle(chat.title);
            setBaseTitleRevision(chat.titleRevision ?? 0);
            saveAction.reset();
            onClose();
          }}
        >
          <CloseIcon size={18} aria-hidden="true" />
          {'취소'}
        </button>
        <SaveButton
          label={'제목 저장'}
          disabled={disabled || !dirty || !draft.trim()}
          aria-busy={saving}
        />
      </div>
      {dirty && (chat.titleRevision ?? 0) !== baseTitleRevision && (
        <small>{'제목이 다른 곳에서 변경됐어요. 취소하면 최신 제목을 불러와요.'}</small>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
