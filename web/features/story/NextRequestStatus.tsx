import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { CanonIcon, CloseIcon, OptionsIcon, OutlineIcon } from '../../ui/ui-icons.js';
import { chatSettingsEndpoints, outlineEndpoints } from '#contracts';
import type { ChatOptionState } from '../../../core/chat-options.js';
import type { OutlineFocus } from '../../../core/outline.js';
import type { StoryGuideDetail } from '../../../core/story-guide.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { api, callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { IconButton } from '../../ui/IconButton.js';
import { queryKeys } from '../../lib/query-client.js';
import { useAction } from '../../lib/useAction.js';

const _ko_prompts_level: Record<string, string> = {
  theme: '작품 방향과 주제',
  mainStory: '메인 스토리',
  arc: '큰 사건',
  episode: '회차',
  beat: '작은 사건',
};

export function NextRequestStatus({
  chatId,
  refreshKey,
  compact,
  activePresetTitle,
  onOpenOutline,
  onOpenOptions,
  onOpenStoryGuide,
}: {
  chatId: string;
  refreshKey: string | null;
  compact: boolean;
  activePresetTitle?: string | null;
  onOpenOutline: (nodeId: string) => void;
  onOpenOptions: () => void;
  onOpenStoryGuide: () => void;
}) {
  const queryClient = useQueryClient();
  const clearAction = useAction();
  const { busy, error } = clearAction;
  const base = `/chats/${encodeURIComponent(chatId)}`;

  const focusQuery = useQuery<OutlineFocus>({
    queryKey: queryKeys.outlineFocus(chatId),
    queryFn: ({ signal }) => api<OutlineFocus>(`${base}/outline/focus`, undefined, 'GET', signal),
    enabled: Boolean(chatId),
  });
  const optionsQuery = useQuery<ChatOptionState>({
    queryKey: queryKeys.chatOptions(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        chatSettingsEndpoints.readOptions,
        { chatId },
        signal
      ) as Promise<ChatOptionState>,
    enabled: Boolean(chatId),
  });
  const guideQuery = useQuery<StoryGuideDetail>({
    queryKey: queryKeys.storyGuide(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        chatSettingsEndpoints.readStoryGuide,
        { chatId },
        signal
      ) as Promise<StoryGuideDetail>,
    enabled: Boolean(chatId),
  });

  const loadedKey = useRef<string | null>(refreshKey);
  useEffect(() => {
    if (refreshKey === null || refreshKey === loadedKey.current) return;
    loadedKey.current = refreshKey;
    void queryClient.invalidateQueries(
      { queryKey: queryKeys.outlineFocus(chatId) },
      { cancelRefetch: false }
    );
    void queryClient.invalidateQueries(
      { queryKey: queryKeys.chatOptions(chatId) },
      { cancelRefetch: false }
    );
    void queryClient.invalidateQueries(
      { queryKey: queryKeys.storyGuide(chatId) },
      { cancelRefetch: false }
    );
  }, [chatId, refreshKey, queryClient]);

  const focus = focusQuery.data ?? null;
  const pendingOptions = (optionsQuery.data?.pending.length ?? 0) > 0;
  const storyGuide = guideQuery.data?.config.enabled ?? false;
  const desktopPreset = !compact && activePresetTitle ? activePresetTitle : null;
  const count =
    (focus ? 1 : 0) + (pendingOptions ? 1 : 0) + (storyGuide ? 1 : 0) + (desktopPreset ? 1 : 0);
  if (!count) return null;

  async function clear() {
    await clearAction.run(async () => {
      await callEndpoint(outlineEndpoints.setFocus, { chatId, nodeId: null });
      queryClient.setQueryData<OutlineFocus>(queryKeys.outlineFocus(chatId), null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.outlinePrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.outlineFocusPrefix });
    });
  }
  const failure = error && (
    <span className="error" role="alert">
      {error}
    </span>
  );
  if (compact)
    return (
      <div className="next-request-status">
        <ActionMenu
          className="next-request-menu"
          placement="top"
          viewport
          label={`다음 요청에 적용할 상태 ${formatNumber(Number(count))}개`}
          summary={
            <span className="next-request-summary">{`다음 요청 ${formatNumber(count)}`}</span>
          }
        >
          <div className="action-menu-group">
            {focus && (
              <button type="button" onClick={() => onOpenOutline(focus.nodeId)}>
                <OutlineIcon size={18} aria-hidden="true" />
                {'진행 중 플롯'}: {_ko_prompts_level[focus.level] ?? focus.level} {focus.title}
              </button>
            )}
            {pendingOptions && (
              <button type="button" onClick={onOpenOptions}>
                <OptionsIcon size={18} aria-hidden="true" />
                {'1회 옵션 예약'}
              </button>
            )}
            {storyGuide && (
              <button type="button" onClick={onOpenStoryGuide}>
                <CanonIcon size={18} aria-hidden="true" />
                {'원작 참고'}
              </button>
            )}
          </div>
          {focus && (
            <div className="action-menu-group">
              <button type="button" disabled={busy} onClick={() => void clear()}>
                <CloseIcon size={18} aria-hidden="true" />
                {'진행 중 플롯 해제'}
              </button>
            </div>
          )}
        </ActionMenu>
        {failure}
      </div>
    );
  return (
    <div
      className="composer-status next-request-status"
      role="group"
      aria-label={'다음 요청에 적용'}
    >
      {focus && (
        <span className="next-request-item outline-focus-status">
          <OutlineIcon size={14} aria-hidden="true" />
          <span>{'진행 중 플롯'}</span>
          <button
            type="button"
            className="link-button"
            aria-label={`${focus.title} 플롯 열기`}
            onClick={() => onOpenOutline(focus.nodeId)}
          >
            {_ko_prompts_level[focus.level] ?? focus.level} {focus.title}
          </button>
          <IconButton
            label={'진행 중 플롯 해제'}
            icon={CloseIcon}
            size={14}
            className="fork-notice-close"
            disabled={busy}
            onClick={() => void clear()}
          />
        </span>
      )}
      {pendingOptions && (
        <button type="button" className="link-button next-request-item" onClick={onOpenOptions}>
          <OptionsIcon size={14} aria-hidden="true" />
          {'1회 옵션 예약'}
        </button>
      )}
      {desktopPreset && (
        <button
          type="button"
          className="link-button next-request-item"
          data-testid="active-option-preset"
          onClick={onOpenOptions}
        >
          <OptionsIcon size={14} aria-hidden="true" />
          {desktopPreset}
        </button>
      )}
      {storyGuide && (
        <button type="button" className="link-button next-request-item" onClick={onOpenStoryGuide}>
          <CanonIcon size={14} aria-hidden="true" />
          {'원작 참고'}
        </button>
      )}
      {failure}
    </div>
  );
}
