import type { PendingChatOptions } from '../../../core/chat-options.js';
import { formatNumber } from '../../lib/format.js';
import { OptionsIcon } from '../../ui/ui-icons.js';

export function NextRequestStatus({
  pending = [],
  activePresetTitle,
  onOpenOptions,
}: {
  pending?: PendingChatOptions[];
  activePresetTitle?: string | null;
  onOpenOptions: () => void;
}) {
  const count = pending.reduce((sum, item) => sum + Object.keys(item.values).length, 0);
  if (!count && !activePresetTitle) return null;
  return (
    <div
      className="composer-status next-request-status"
      role="group"
      aria-label={'다음 요청에 적용'}
    >
      {count > 0 && (
        <button type="button" className="link-button next-request-item" onClick={onOpenOptions}>
          <OptionsIcon size={14} aria-hidden="true" />
          {`1회 옵션 ${formatNumber(count)}개`}
        </button>
      )}
      {activePresetTitle && (
        <button
          type="button"
          className="link-button next-request-item"
          data-testid="active-option-preset"
          onClick={onOpenOptions}
        >
          <OptionsIcon size={14} aria-hidden="true" />
          {activePresetTitle}
        </button>
      )}
    </div>
  );
}
