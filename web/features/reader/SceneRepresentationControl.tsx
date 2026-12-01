import type { SceneRepresentationControlState } from './scene-representation.js';

export function SceneRepresentationControl({
  control,
  onSelectTranslation,
  onSelectOriginal,
}: {
  control: SceneRepresentationControlState;
  onSelectTranslation: () => void;
  onSelectOriginal: () => void;
}) {
  if (control.kind === 'generate') {
    return (
      <button
        type="button"
        className="secondary scene-translation-action"
        data-testid="scene-representation-control"
        aria-label={control.label}
        disabled={control.disabled}
        onClick={onSelectTranslation}
      >
        {control.label}
      </button>
    );
  }

  return (
    <div
      className="segmented compact"
      role="group"
      data-testid="scene-representation-control"
      aria-label={'원문과 번역 보기'}
    >
      <button
        type="button"
        aria-label={control.translationLabel}
        aria-pressed={control.activeMode === 'translation'}
        disabled={control.translationDisabled}
        onClick={onSelectTranslation}
      >
        {control.translationLabel}
      </button>
      <button
        type="button"
        aria-label={'원문 보기'}
        aria-pressed={control.activeMode === 'original'}
        onClick={onSelectOriginal}
      >
        {'원문'}
      </button>
    </div>
  );
}
