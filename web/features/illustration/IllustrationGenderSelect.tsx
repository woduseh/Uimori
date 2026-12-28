import {
  ILLUSTRATION_CHARACTER_GENDERS,
  type IllustrationCharacterGender,
  resolveIllustrationGender,
} from '../../../core/illustration-profiles.js';

const labels: Record<IllustrationCharacterGender, string> = {
  girl: '여성 (girl)',
  boy: '남성 (boy)',
  other: '기타 (other)',
};

export function IllustrationGenderSelect({
  value,
  onChange,
  label,
  disabled,
  emptyLabel = '미지정',
}: {
  value?: string;
  onChange: (gender: IllustrationCharacterGender | undefined) => void;
  label?: string;
  disabled?: boolean;
  emptyLabel?: string;
}) {
  const gender = resolveIllustrationGender(value);
  const unknown = !gender && value?.trim();
  return (
    <select
      aria-label={label}
      value={gender ?? (unknown || '')}
      disabled={disabled}
      onChange={(event) => onChange(resolveIllustrationGender(event.target.value))}
    >
      <option value="">{emptyLabel}</option>
      {ILLUSTRATION_CHARACTER_GENDERS.map((id) => (
        <option key={id} value={id}>
          {labels[id]}
        </option>
      ))}
      {unknown && (
        <option disabled value={unknown}>{`${unknown} (기존 입력 유지, 생성 시 미지정)`}</option>
      )}
    </select>
  );
}
