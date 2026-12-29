import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from '../../ui/IconButton.js';
import { SidePanelHost } from '../../ui/SidePanelHost.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import type { PromptWorkspace, SavedPromptCombination } from '../../../core/product.js';
import { ChatOptionSettings } from './ChatOptionSettings.js';
import './chat-prompt-options.css';

type Props = {
  open: boolean;
  modal?: boolean;
  workspace: PromptWorkspace | null;
  combinations?: SavedPromptCombination[];
  promptRevision?: string;
  isNativeWork?: boolean;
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
  return (
    <SidePanelHost
      id="chat-prompt-options"
      className="chat-prompt-options"
      open={props.open}
      modal={props.modal}
      label={'창작 옵션 패널'}
      onClose={props.onClose}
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
          combinations={chatId === props.chatId ? props.combinations : undefined}
          isNativeWork={chatId === props.chatId ? props.isNativeWork : undefined}
          disabled={props.disabled}
          workspaceRevision={props.workspace?.revision}
          promptRevision={chatId === props.chatId ? props.promptRevision : undefined}
          onDirtyChange={reportDirty}
          onBusyChange={reportBusy}
        />
      ))}
    </SidePanelHost>
  );
}

function ChatScopeEditor({
  chatId,
  visible,
  active,
  combinations,
  isNativeWork,
  disabled,
  workspaceRevision,
  promptRevision,
  onDirtyChange,
  onBusyChange,
}: {
  chatId: string;
  visible: boolean;
  active: boolean;
  combinations?: SavedPromptCombination[];
  isNativeWork?: boolean;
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
        combinations={combinations}
        isNativeWork={isNativeWork}
        disabled={disabled}
        workspaceRevision={workspaceRevision}
        promptRevision={promptRevision}
        onDirtyChange={dirty}
        onBusyChange={busy}
      />
    </div>
  );
}
