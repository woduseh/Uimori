import { useId, useState } from 'react';
import {
  NATIVE_VISUAL_MAX_EXPRESSION_ALIAS_GROUPS,
  NATIVE_VISUAL_MAX_EXPRESSION_ALIASES_PER_GROUP,
  NATIVE_VISUAL_MAX_VARIANTS,
  type NativeVisualVariant,
  validateNativeVisualDefinition,
} from '../../../core/native-work.js';
import type { WorkField } from '../../../core/work-fields.js';
import { formatNumber } from '../../lib/format.js';
import { Chip } from '../../ui/Chip.js';
import { CloseIcon } from '../../ui/ui-icons.js';

export function NativeExpressionAliases({
  aliases = {},
  disabled,
  onChange,
}: {
  aliases?: Record<string, string[]>;
  disabled: boolean;
  onChange: (aliases: Record<string, string[]>) => void;
}) {
  const [expression, setExpression] = useState('');
  const [synonym, setSynonym] = useState('');
  const [error, setError] = useState('');
  const namesId = useId();
  const add = () => {
    const key = expression.trim();
    const value = synonym.trim();
    const current = Object.hasOwn(aliases, key) ? aliases[key]! : [];
    if (key === value || current.includes(value)) {
      setError('이미 등록된 표정이에요.');
      return;
    }
    const next = { ...aliases, [key]: [...current, value] };
    try {
      validateNativeVisualDefinition({ expressionAliases: next }, new Set());
    } catch {
      setError(
        `표정은 최대 ${NATIVE_VISUAL_MAX_EXPRESSION_ALIAS_GROUPS}개, 표정마다 동의어는 ${NATIVE_VISUAL_MAX_EXPRESSION_ALIASES_PER_GROUP}개까지 등록할 수 있어요. 표정 이름도 확인하세요.`
      );
      return;
    }
    onChange(next);
    setExpression(key);
    setSynonym('');
    setError('');
  };
  return (
    <details className="native-advanced studio-disclosure">
      <summary>
        <span>{'표정 동의어'}</span>
        <span className="studio-summary-meta">{`${formatNumber(Object.keys(aliases).length)}개 표정`}</span>
      </summary>
      <div className="entity-disclosure-body">
        <p className="entity-helper-text">
          {
            '에셋에 지정한 표정을 다른 말로도 찾게 해요. 예를 들어 smile에 미소와 웃음을 하나씩 등록하세요.'
          }
        </p>
        <div className="native-work-grid-2">
          <label>
            <span>{'기준 표정'}</span>
            <input
              list={namesId}
              placeholder="smile"
              maxLength={80}
              value={expression}
              disabled={disabled}
              onChange={(e) => setExpression(e.target.value)}
            />
            <datalist id={namesId}>
              {Object.keys(aliases).map((key) => (
                <option key={key} value={key} />
              ))}
            </datalist>
          </label>
          <div className="native-presentation-add-row">
            <label>
              <span>{'동의어'}</span>
              <input
                value={synonym}
                placeholder="미소"
                maxLength={80}
                disabled={disabled}
                onChange={(e) => setSynonym(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="secondary"
              disabled={disabled || !expression.trim() || !synonym.trim()}
              onClick={add}
            >
              {'동의어 추가'}
            </button>
          </div>
        </div>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {Object.entries(aliases).map(([name, values]) => (
          <div key={name} className="studio-sub-group">
            <strong>{name}</strong>
            <div className="native-chip-picker">
              {values.map((value) => (
                <Chip
                  key={value}
                  disabled={disabled}
                  aria-label={`${name} 동의어 ${value} 삭제`}
                  onClick={() => {
                    const next = { ...aliases, [name]: values.filter((v) => v !== value) };
                    if (!next[name]!.length) delete next[name];
                    onChange(next);
                  }}
                >
                  {value}
                  <CloseIcon size={14} aria-hidden="true" />
                </Chip>
              ))}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

function optionsFor(field?: WorkField) {
  if (field?.type === 'boolean')
    return [
      { id: 'true', label: '켜짐' },
      { id: 'false', label: '꺼짐' },
    ];
  return field?.type === 'select' || field?.type === 'multi' ? field.options : [];
}

function initialCondition(field: WorkField) {
  const firstOption = optionsFor(field)[0];
  return {
    field: field.id,
    equals:
      firstOption?.id ?? (field.type === 'number' ? String(field.default ?? field.min ?? 0) : ''),
  };
}

export function NativeVisualVariants({
  controls = [],
  variants = [],
  index,
  onSelect,
  disabled,
  onChange,
}: {
  controls?: WorkField[];
  variants?: NativeVisualVariant[];
  index: number;
  onSelect: (index: number) => void;
  disabled: boolean;
  onChange: (variants: NativeVisualVariant[]) => void;
}) {
  const choicesId = useId();
  const variant = variants[index];
  if (!controls.length && !variants.length)
    return (
      <p className="entity-helper-text">
        {'작품 옵션을 만들면 옵션값에 따라 리더 디자인을 바꿀 수 있어요.'}
      </p>
    );
  const field = controls.find((item) => item.id === variant?.when.field);
  const choices = optionsFor(field);
  const changeCondition = (when: NativeVisualVariant['when']) =>
    onChange(variants.with(index, { ...variant!, when }));
  return (
    <section className="studio-presentation-section" aria-label="작품 옵션별 디자인">
      <div className="native-presentation-add-row">
        <label>
          <span>{'편집할 디자인'}</span>
          <select value={variant ? index : -1} onChange={(e) => onSelect(Number(e.target.value))}>
            <option value={-1}>{'작품 기본 디자인'}</option>
            {variants.map(({ when }, i) => {
              const control = controls.find((item) => item.id === when.field);
              const label = optionsFor(control).find((choice) => choice.id === when.equals)?.label;
              return (
                <option
                  key={i}
                  value={i}
                >{`${i + 1}. ${control?.label || when.field} (${label || when.equals})`}</option>
              );
            })}
          </select>
        </label>
        <button
          type="button"
          className="secondary"
          disabled={disabled || !controls.length || variants.length >= NATIVE_VISUAL_MAX_VARIANTS}
          onClick={() => {
            onChange([...variants, { when: initialCondition(controls[0]!) }]);
            onSelect(variants.length);
          }}
        >
          {'조건 추가'}
        </button>
      </div>
      {variant && (
        <div className="entity-subcard">
          <div className="native-work-grid-2">
            <label>
              <span>{'조건 옵션'}</span>
              <select
                value={variant.when.field}
                disabled={disabled}
                onChange={(e) =>
                  changeCondition(
                    initialCondition(controls.find((item) => item.id === e.target.value)!)
                  )
                }
              >
                {!field && (
                  <option value={variant.when.field}>{`${variant.when.field} (연결 끊김)`}</option>
                )}
                {controls.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{'조건값'}</span>
              {choices.length > 0 && !(field?.type === 'select' && field.allowCustomText) ? (
                <select
                  value={variant.when.equals}
                  disabled={disabled}
                  onChange={(e) => changeCondition({ ...variant.when, equals: e.target.value })}
                >
                  {!choices.some((choice) => choice.id === variant.when.equals) && (
                    <option
                      value={variant.when.equals}
                    >{`${variant.when.equals} (연결 끊김)`}</option>
                  )}
                  {choices.map((choice) => (
                    <option key={choice.id} value={choice.id}>
                      {choice.label}
                    </option>
                  ))}
                </select>
              ) : (
                <>
                  <input
                    type={field?.type === 'number' ? 'number' : 'text'}
                    step={field?.type === 'number' ? 'any' : undefined}
                    value={variant.when.equals}
                    maxLength={200}
                    disabled={disabled}
                    placeholder={field?.type === 'number' ? '숫자 입력' : '값 입력'}
                    list={choicesId}
                    onChange={(e) => changeCondition({ ...variant.when, equals: e.target.value })}
                  />
                  <datalist id={choicesId}>
                    {choices.map((choice) => (
                      <option key={choice.id} value={choice.id}>
                        {choice.label}
                      </option>
                    ))}
                  </datalist>
                </>
              )}
            </label>
          </div>
          {!variant.when.equals.trim() && (
            <p className="error">{'저장하려면 조건값을 입력해 주세요.'}</p>
          )}
          <p className="entity-helper-text">
            {
              '아래에서 바꾼 디자인만 이 조건에 적용해요. 미리보기에는 이 조건 하나만 적용돼요. 실제로 여러 조건이 맞으면 목록 아래쪽이 우선해요.'
            }
          </p>
          <div className="studio-field-head">
            <button type="button" className="secondary" onClick={() => onSelect(-1)}>
              {'기본 디자인 편집'}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={disabled}
              onClick={() => {
                onChange(variants.filter((_, i) => i !== index));
                onSelect(-1);
              }}
            >
              {'조건 삭제'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
