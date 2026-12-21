import { IconButton } from './IconButton.js';
import { BackIcon, DownIcon, ForwardIcon, UpIcon } from './ui-icons.js';
import type { ReorderAxis } from './useReorderableList.js';
import './reorderable-list.css';

export function ReorderStepButtons({
  canMoveBackward,
  canMoveForward,
  disabled = false,
  axis = 'vertical',
  onStep,
  backwardLabel,
  forwardLabel,
  size = 16,
  className = '',
}: {
  canMoveBackward: boolean;
  canMoveForward: boolean;
  disabled?: boolean;
  axis?: ReorderAxis;
  onStep: (offset: -1 | 1) => void;
  backwardLabel?: string;
  forwardLabel?: string;
  size?: number;
  className?: string;
}) {
  const horizontal = axis === 'horizontal';
  const prevLabel = backwardLabel ?? (horizontal ? '앞으로 이동' : '위로 이동');
  const nextLabel = forwardLabel ?? (horizontal ? '뒤로 이동' : '아래로 이동');
  return (
    <span className={`reorder-step-buttons ${className}`.trimEnd()}>
      <IconButton
        label={prevLabel}
        icon={horizontal ? BackIcon : UpIcon}
        size={size}
        className="reorder-step-button"
        data-reorder-step="-1"
        disabled={disabled || !canMoveBackward}
        onClick={() => onStep(-1)}
      />
      <IconButton
        label={nextLabel}
        icon={horizontal ? ForwardIcon : DownIcon}
        size={size}
        className="reorder-step-button"
        data-reorder-step="1"
        disabled={disabled || !canMoveForward}
        onClick={() => onStep(1)}
      />
    </span>
  );
}
