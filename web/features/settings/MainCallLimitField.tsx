import { useId, type ComponentProps } from 'react';
import { MAX_MAIN_MODEL_CALLS, preparationCallLimit } from '../../../core/chat-settings.js';

export function MainCallLimitField(
  props: Pick<ComponentProps<'input'>, 'value' | 'onChange' | 'onBlur' | 'onKeyDown'>
) {
  const hint = useId();
  const calls = Number(props.value);
  const valid = Number.isInteger(calls) && calls >= 1 && calls <= MAX_MAIN_MODEL_CALLS;
  return (
    <label className="settings-row">
      <span className="settings-row-copy">
        <strong>{'본문 모델 호출 한도'}</strong>
        <small id={hint}>
          {`1~${MAX_MAIN_MODEL_CALLS}회. 도구 조회 후 이어지는 본문 요청도 포함해요.`}
          {valid &&
            ` 자동 요약과 원작 참고는 각각 최대 ${preparationCallLimit(calls)}회, 로어 선별과 거절 판정은 별도로 계산해요.`}
        </small>
      </span>
      <span className="settings-row-control">
        <input
          aria-label={'본문 모델 호출 한도'}
          aria-describedby={hint}
          type="number"
          min={1}
          max={MAX_MAIN_MODEL_CALLS}
          step={1}
          required
          {...props}
        />
      </span>
    </label>
  );
}
