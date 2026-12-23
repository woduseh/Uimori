import { readerEndpoints, storyEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toUiMessage } from '../../lib/api-errors.js';

import {
  useSettingsSaveHandler,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { AuthorNotesEditor } from './AuthorNotesEditor.js';
import type { StoryDetail } from '../../../core/story.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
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
  revealNotes?: number;
  refreshKey?: unknown;
};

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
  revealNotes,
  refreshKey,
}: PanelProps) {
  const queryClient = useQueryClient();
  const scopeKey = JSON.stringify([chatId, headRevision, settingsRevision, profileRevision]);
  const [contextDirty, setContextDirty] = useState(false);
  const contextSave = useRef<(() => Promise<boolean>) | null>(null);
  const registerContextSave = useRef((handler: (() => Promise<boolean>) | null) => {
    contextSave.current = handler;
  }).current;
  const hasUnsavedChanges = contextDirty;
  useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges);
  }, [hasUnsavedChanges, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const query = useQuery<StoryDetail>({
    queryKey: queryKeys.storyDetail(chatId, scopeKey),
    queryFn: ({ signal }) =>
      callEndpoint(readerEndpoints.readChatStory, { chatId }, signal) as Promise<StoryDetail>,
    enabled: active,
  });
  const detail = query.data ?? null;
  const error = query.error ? toUiMessage(query.error, '작업을 완료하지 못했어요.') : null;
  const reportError = useEffectEvent(onError);
  useEffect(() => {
    if (error) reportError(error);
  }, [error]);
  const prevRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (prevRefreshKey.current === refreshKey) return;
    prevRefreshKey.current = refreshKey;
    if (active)
      void queryClient.invalidateQueries(
        { queryKey: queryKeys.storyDetail(chatId, scopeKey) },
        { cancelRefetch: false }
      );
  }, [active, chatId, scopeKey, refreshKey, queryClient]);

  async function load() {
    await queryClient.fetchQuery({
      queryKey: queryKeys.storyDetail(chatId, scopeKey),
      queryFn: ({ signal }) =>
        callEndpoint(readerEndpoints.readChatStory, { chatId }, signal) as Promise<StoryDetail>,
      staleTime: 0,
    });
  }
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
      <AuthorNotesEditor
        headRevision={headRevision}
        notes={detail?.notes ?? []}
        revealRequest={active ? revealNotes : undefined}
        revision={detail?.notesRevision ?? 0}
        disabled={!detail}
        onSave={async (command) => {
          await callEndpoint(storyEndpoints.writeNote, { chatId, ...command });
          onChanged();
        }}
        onRefresh={load}
        onError={onError}
        onDirtyChange={setContextDirty}
        onSaveHandlerChange={registerContextSave}
      />
    </section>
  );
}
