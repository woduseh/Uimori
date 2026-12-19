import { SettingLabel } from './setting-fields.js';
import type { ComponentProps } from 'react';
import { MAX_MAIN_MODEL_CALLS } from '../../../core/chat-settings.js';

export function MainCallLimitField(
  props: Pick<ComponentProps<'input'>, 'value' | 'onChange' | 'onBlur' | 'onKeyDown'>
) {
  return (
    <label className="settings-row">
      <span className="settings-row-copy">
        <SettingLabel name="mainLimit" />
        <small>{`1~${MAX_MAIN_MODEL_CALLS}회`}</small>
      </span>
      <span className="settings-row-control">
        <input
          aria-label={'본문 모델 호출 한도'}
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
