import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from '../../ui/IconButton.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import type { PromptWorkspace } from '../../../core/product.js';
import { ChatOptionSettings } from './ChatOptionSettings.js';
import './chat-prompt-options.css';

type Props = {
  open: boolean;
  modal?: boolean;
  workspace: PromptWorkspace | null;
  promptRevision?: string;
  disabled: boolean;
  chatId?: string;
  tabs?: (close: () => void) => ReactNode;
  onClose: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
};

export function ChatPromptOptions(props: Props) {
  const [contexts, setContexts] = useState<string[]>([]);
  const [dirtyScopes, setDirtyScopes] = useState<Record<string, boolean>>({});
  const [busyScopes, setBusyScopes] = useState<Record<string, boolean>>({});
  const closeButton = useRef<HTMLButtonElement>(null);
  const reportDirty = useCallback((key: string, value: boolean) => {
    setDirtyScopes((current) => (current[key] === value ? current : { ...current, [key]: value }));
  }, []);
  const reportBusy = useCallback((key: string, value: boolean) => {
    setBusyScopes((current) => (current[key] === value ? current : { ...current, [key]: value }));
  }, []);
  useEffect(() => {
    const activeId = props.open ? props.chatId : undefined;
    setContexts((current) => {
      const kept = current.filter(
        (id) => id === activeId || dirtyScopes[id] === true || busyScopes[id] === true
      );
      if (activeId && !kept.includes(activeId)) kept.push(activeId);
      if (kept.length === current.length && kept.every((id, index) => id === current[index]))
        return current;
      return kept;
    });
  }, [props.open, props.chatId, dirtyScopes, busyScopes]);
  useEffect(
    () => props.onDirtyChange(!!props.chatId && !!dirtyScopes[props.chatId]),
    [dirtyScopes, props.chatId, props.onDirtyChange]
  );
  useEffect(
    () => props.onBusyChange(!!props.chatId && !!busyScopes[props.chatId]),
    [busyScopes, props.chatId, props.onBusyChange]
  );
  useEffect(() => {
    if (props.open) closeButton.current?.focus();
  }, [props.open]);
  useEffect(() => {
    if (!props.open) return;
    const background = [
      ...document.querySelectorAll<HTMLElement>(
        '.app-shell > .sidebar, .app-shell > .story-workspace'
      ),
    ];
    for (const node of background) node.inert = props.modal ?? false;
    return () => {
      for (const node of background) node.inert = false;
    };
  }, [props.open, props.modal]);
  return (
    <aside
      id="chat-prompt-options"
      className="chat-prompt-options"
      hidden={!props.open}
      role={props.modal ? 'dialog' : 'region'}
      aria-modal={props.modal && props.open ? true : undefined}
      aria-label={'창작 옵션 패널'}
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          props.onClose();
        }
        if (event.key === 'Tab' && props.modal) {
          const nodes = [
            ...event.currentTarget.querySelectorAll<HTMLElement>(
              'button,input,textarea,select,summary'
            ),
          ].filter((node) => !node.matches(':disabled') && node.checkVisibility());
          const first = nodes[0],
            last = nodes.at(-1);
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }
      }}
    >
      {props.tabs ? (
        props.tabs(props.onClose)
      ) : (
        <header className="chat-options-header">
          <h2>{'창작 옵션'}</h2>
          <IconButton
            ref={closeButton}
            label={'창작 옵션 닫기'}
            icon={CloseIcon}
            onClick={props.onClose}
          />
        </header>
      )}
      {contexts.map((chatId) => (
        <ChatScopeEditor
          key={chatId}
          chatId={chatId}
          visible={chatId === props.chatId}
          active={props.open && chatId === props.chatId}
          disabled={props.disabled}
          workspaceRevision={props.workspace?.revision}
          promptRevision={chatId === props.chatId ? props.promptRevision : undefined}
          onDirtyChange={reportDirty}
          onBusyChange={reportBusy}
        />
      ))}
    </aside>
  );
}

function ChatScopeEditor({
  chatId,
  visible,
  active,
  disabled,
  workspaceRevision,
  promptRevision,
  onDirtyChange,
  onBusyChange,
}: {
  chatId: string;
  visible: boolean;
  active: boolean;
  disabled: boolean;
  workspaceRevision?: number;
  promptRevision?: string;
  onDirtyChange: (key: string, value: boolean) => void;
  onBusyChange: (key: string, value: boolean) => void;
}) {
  const dirty = useCallback(
    (value: boolean) => onDirtyChange(chatId, value),
    [chatId, onDirtyChange]
  );
  const busy = useCallback((value: boolean) => onBusyChange(chatId, value), [chatId, onBusyChange]);
  return (
    <div className="chat-options-scope-panel" aria-label={'이 채팅 옵션'} hidden={!visible}>
      <ChatOptionSettings
        chatId={chatId}
        active={active}
        disabled={disabled}
        workspaceRevision={workspaceRevision}
        promptRevision={promptRevision}
        onDirtyChange={dirty}
        onBusyChange={busy}
      />
    </div>
  );
}
