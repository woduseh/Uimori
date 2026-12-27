import { OptionsIcon } from '../../ui/ui-icons.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { formatNumber } from '../../lib/format.js';

export function NextRequestStatus({
  pendingOptions,
  compact,
  activePresetTitle,
  onOpenOptions,
}: {
  pendingOptions: boolean;
  compact: boolean;
  activePresetTitle?: string | null;
  onOpenOptions: () => void;
}) {
  const desktopPreset = !compact && activePresetTitle ? activePresetTitle : null;
  const count = (pendingOptions ? 1 : 0) + (desktopPreset ? 1 : 0);
  if (!count) return null;

  if (compact)
    return (
      <div className="next-request-status">
        <ActionMenu
          className="next-request-menu"
          placement="top"
          label={`다음 요청에 적용할 상태 ${formatNumber(count)}개`}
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
