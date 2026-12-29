import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from '../../ui/IconButton.js';
import { SidePanelHost } from '../../ui/SidePanelHost.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import type { PromptWorkspace, SavedPromptCombination } from '../../../core/product.js';
import { ChatOptionSettings } from './ChatOptionSettings.js';
import type { OptionEditState } from './chat-option-draft.js';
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
  onEditStateChange: (state: OptionEditState) => void;
  onBusyChange: (busy: boolean) => void;
};

export function ChatPromptOptions(props: Props) {
  const [contexts, setContexts] = useState<string[]>([]);
  const [editScopes, setEditScopes] = useState<Record<string, OptionEditState>>({});
  const [busyScopes, setBusyScopes] = useState<Record<string, boolean>>({});
  const closeButton = useRef<HTMLButtonElement>(null);
  const reportEdit = useCallback((key: string, value: OptionEditState) => {
    setEditScopes((current) => (current[key] === value ? current : { ...current, [key]: value }));
  }, []);
  const reportBusy = useCallback((key: string, value: boolean) => {
    setBusyScopes((current) => (current[key] === value ? current : { ...current, [key]: value }));
  }, []);
  useEffect(() => {
    const activeId = props.open ? props.chatId : undefined;
    setContexts((current) => {
      const kept = current.filter(
        (id) =>
          id === activeId || (editScopes[id] ?? 'clean') !== 'clean' || busyScopes[id] === true
      );
      if (activeId && !kept.includes(activeId)) kept.push(activeId);
      if (kept.length === current.length && kept.every((id, index) => id === current[index]))
        return current;
      return kept;
    });
  }, [props.open, props.chatId, editScopes, busyScopes]);
  useEffect(
    () => props.onEditStateChange((props.chatId && editScopes[props.chatId]) || 'clean'),
    [editScopes, props.chatId, props.onEditStateChange]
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
          onEditStateChange={reportEdit}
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
  onEditStateChange,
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
  onEditStateChange: (key: string, value: OptionEditState) => void;
  onBusyChange: (key: string, value: boolean) => void;
}) {
  const edit = useCallback(
    (value: OptionEditState) => onEditStateChange(chatId, value),
    [chatId, onEditStateChange]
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
        onEditStateChange={edit}
        onBusyChange={busy}
      />
    </div>
  );
}
