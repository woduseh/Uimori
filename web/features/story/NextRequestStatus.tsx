import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { OptionsIcon } from '../../ui/ui-icons.js';
import { chatSettingsEndpoints } from '#contracts';
import type { ChatOptionState } from '../../../core/chat-options.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';

export function NextRequestStatus({
  chatId,
  refreshKey,
  compact,
  activePresetTitle,
  onOpenOptions,
}: {
  chatId: string;
  refreshKey: string | null;
  compact: boolean;
  activePresetTitle?: string | null;
  onOpenOptions: () => void;
}) {
  const queryClient = useQueryClient();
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

  const loadedKey = useRef<string | null>(refreshKey);
  useEffect(() => {
    if (refreshKey === null || refreshKey === loadedKey.current) return;
    loadedKey.current = refreshKey;
    void queryClient.invalidateQueries(
      { queryKey: queryKeys.chatOptions(chatId) },
      { cancelRefetch: false }
    );
  }, [chatId, refreshKey, queryClient]);

  const pendingOptions = (optionsQuery.data?.pending.length ?? 0) > 0;
  const desktopPreset = !compact && activePresetTitle ? activePresetTitle : null;
  const count = (pendingOptions ? 1 : 0) + (desktopPreset ? 1 : 0);
  if (!count) return null;

  if (compact)
    return (
      <div className="next-request-status">
        <ActionMenu
          className="next-request-menu"
          placement="top"
          label={`다음 요청에 적용할 상태 ${formatNumber(Number(count))}개`}
          summary={
            <span className="next-request-summary">{`다음 요청 ${formatNumber(count)}`}</span>
          }
        >
          <div className="action-menu-group">
            {pendingOptions && (
              <button type="button" onClick={onOpenOptions}>
                <OptionsIcon size={18} aria-hidden="true" />
                {'1회 옵션 예약'}
              </button>
            )}
          </div>
        </ActionMenu>
      </div>
    );
  return (
    <div
      className="composer-status next-request-status"
      role="group"
      aria-label={'다음 요청에 적용'}
    >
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
    </div>
  );
}
