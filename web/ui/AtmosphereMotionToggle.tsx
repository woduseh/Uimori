import { PauseIcon, PlayIcon } from './ui-icons.js';

export function AtmosphereMotionToggle({
  paused,
  onToggle,
  className,
  testId = 'atmosphere-motion-toggle',
}: {
  paused: boolean;
  onToggle: () => void;
  className?: string;
  testId?: string;
}) {
  const label = paused ? '움직임 재생' : '움직임 일시정지';
  return (
    <button
      type="button"
      className={className}
      aria-pressed={paused}
      aria-label={label}
      title={label}
      data-active={paused ? 'true' : undefined}
      data-testid={testId}
      onClick={onToggle}
    >
      {paused ? (
        <PlayIcon size={14} aria-hidden="true" />
      ) : (
        <PauseIcon size={14} aria-hidden="true" />
      )}
      <span>{label}</span>
    </button>
  );
}
