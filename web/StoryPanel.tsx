import { toUiMessage } from './api-errors.js';

import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import { useEffect, useRef, useState } from 'react';
import { ContextPanel } from './ContextPanel.js';
import type { StoryDetail } from '../core/story.js';
import { api } from './api.js';
import './story.css';
type PanelProps = {
  chatId: string;
  headRevision: string | null;
  settingsRevision: number;
  profileRevision?: number;
  onChanged: () => void;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  active?: boolean;
  hideHeading?: boolean;
  refreshKey?: unknown;
  onAskHelper?: (request: string) => void;
};
const id = encodeURIComponent;
function useScope(key: string) {
  const scope = useRef({ key, alive: true, generation: 0 });
  if (scope.current.key !== key) {
    scope.current.key = key;
    scope.current.generation++;
  }
  useEffect(() => {
    scope.current.alive = true;
    return () => {
      scope.current.alive = false;
    };
  }, []);
  return () => {
    const captured = scope.current.generation;
    return () => scope.current.alive && scope.current.generation === captured;
  };
}

export function StoryPanel(props: PanelProps) {
  return <StoryPanelEditor key={props.chatId} {...props} />;
}

function StoryPanelEditor({
  chatId,
  headRevision,
  settingsRevision,
  profileRevision,
  onChanged,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
  active = true,
  hideHeading = false,
  refreshKey,
}: PanelProps) {
  const capture = useScope(
    JSON.stringify([chatId, headRevision, settingsRevision, profileRevision])
  );
  const [detail, setDetail] = useState<StoryDetail | null>(null);
  const request = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [contextDirty, setContextDirty] = useState(false);
  const contextSave = useRef<(() => Promise<boolean>) | null>(null);
  const registerContextSave = useRef((handler: (() => Promise<boolean>) | null) => {
    contextSave.current = handler;
  }).current;
  const base = `/chats/${id(chatId)}`;
  const hasUnsavedChanges = contextDirty;
  useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges);
  }, [hasUnsavedChanges, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  function report(caught: unknown) {
    const failure = toUiMessage(caught, '작업을 완료하지 못했어요.');
    setError(failure);
    onError(failure);
  }
  async function load() {
    const valid = capture(),
      sequence = ++request.current;
    try {
      const result = await api<StoryDetail>(`${base}/story`);
      if (!valid() || sequence !== request.current) return;
      setDetail(result);
    } catch (caught) {
      if (valid() && sequence === request.current) report(caught);
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: Scope revisions reload notes; toggling visibility preserves drafts.
  useEffect(() => {
    setDetail(null);
  }, [chatId, headRevision, settingsRevision, profileRevision]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload on scope changes or reactivation; render-local load must not replace drafts on every render.
  useEffect(() => {
    if (active) void load();
  }, [active, chatId, headRevision, settingsRevision, profileRevision, refreshKey]);
  useSettingsSaveHandler(onSaveHandlerChange, async () => {
    if (contextDirty && !(await contextSave.current?.())) return false;
    return true;
  });
  return (
    <section className="story-panel" aria-label={'이야기 기억과 컨텍스트'}>
      {!hideHeading && <h3>{'기억과 컨텍스트'}</h3>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <ContextPanel
        chatId={chatId}
        headRevision={headRevision}
        notes={detail?.notes}
        notesRevision={detail?.notesRevision}
        active={active}
        refreshKey={refreshKey}
        onRefreshStory={load}
        onChanged={onChanged}
        onError={onError}
        onDirtyChange={setContextDirty}
        onSaveHandlerChange={registerContextSave}
      />
    </section>
  );
}
