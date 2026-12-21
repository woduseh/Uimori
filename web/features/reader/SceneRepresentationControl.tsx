import { SegmentedButtons } from '../../ui/SegmentedControl.js';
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
    <SegmentedButtons
      label={'원문과 번역 보기'}
      size="compact"
      testId="scene-representation-control"
      value={control.activeMode ?? ''}
      options={[
        {
          value: 'translation',
          label: control.translationLabel,
          disabled: control.translationDisabled,
        },
        { value: 'original', label: '원문 보기', content: '원문' },
      ]}
      onChange={(mode) => (mode === 'translation' ? onSelectTranslation() : onSelectOriginal())}
    />
  );
}
