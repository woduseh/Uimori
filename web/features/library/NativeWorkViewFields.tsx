import {
  CUSTOM_VIEW_ENUM_VALUE_MAX_CHARS,
  CUSTOM_VIEW_MAX_ENUM_VALUES,
  CUSTOM_VIEW_MAX_PROPS,
  CUSTOM_VIEW_MAX_SLOTS,
  CUSTOM_VIEW_PROP_TYPES,
  isCustomViewPropName,
  isCustomViewSlotName,
  type CustomViewPropType,
  type NativeCustomViewDefinition,
  type NativeCustomViewProp,
  type NativeCustomViewSlot,
} from '../../../core/custom-views.js';
import { uniqueMediaSlug } from '../../../core/package-media.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { IconButton } from '../../ui/IconButton.js';
import { AddIcon, DeleteIcon } from '../../ui/ui-icons.js';
import { DraftCommitInput } from './NativeWorkMediaSubpanels.js';
import './native-work-view-fields.css';

export function NativeWorkViewFields({
  view,
  disabled,
  onChange,
}: {
  view: NativeCustomViewDefinition;
  disabled: boolean;
  onChange: (updater: (current: NativeCustomViewDefinition) => NativeCustomViewDefinition) => void;
}) {
  const props = view.props ?? [];
  const slots = view.slots ?? [];

  function editProp(index: number, change: Partial<NativeCustomViewProp>) {
    onChange((current) => ({
      ...current,
      props: current.props?.map((prop, i) => (i === index ? { ...prop, ...change } : prop)),
    }));
  }

  function editSlot(index: number, change: Partial<NativeCustomViewSlot>) {
    onChange((current) => ({
      ...current,
      slots: current.slots?.map((slot, i) => (i === index ? { ...slot, ...change } : slot)),
    }));
  }

  return (
    <>
      <div className="studio-prose-block studio-prose-divider">
        <div className="studio-field-head">
          <span className="studio-field-label">{`속성(Props) 정의 (${props.length})`}</span>
          <button
            type="button"
            className="secondary"
            disabled={disabled || props.length >= CUSTOM_VIEW_MAX_PROPS}
            onClick={() => {
              const name = uniqueMediaSlug(
                new Set(props.map((prop) => prop.name.toLowerCase())),
                'prop'
              );
              onChange((current) => ({
                ...current,
                props: [...(current.props ?? []), { name, type: 'string', translatable: false }],
              }));
            }}
          >
            <AddIcon size={16} aria-hidden="true" />
            {'속성 추가'}
          </button>
        </div>
        {props.map((prop, index) => (
          <div className="studio-prose-block" key={`prop-row-${index}`}>
            <div className="studio-view-field-row">
              <DraftCommitInput
                ariaLabel="속성 이름"
                committedValue={prop.name}
                disabled={disabled}
                placeholder="propName"
                maxLength={48}
                normalize={(raw) => {
                  const name = raw.replace(/[^A-Za-z0-9_-]/gu, '');
                  if (
                    !isCustomViewPropName(name) ||
                    props.some((p, i) => i !== index && p.name.toLowerCase() === name.toLowerCase())
                  )
                    return null;
                  return name;
                }}
                onCommit={(name) => editProp(index, { name })}
              />
              <select
                aria-label="속성 타입"
                value={prop.type ?? 'string'}
                disabled={disabled}
                onChange={(e) => editProp(index, { type: e.target.value as CustomViewPropType })}
              >
                {CUSTOM_VIEW_PROP_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
              <input
                type="text"
                aria-label="기본값"
                value={prop.default ?? ''}
                disabled={disabled}
                maxLength={500}
                placeholder="기본값 (선택)"
                onChange={(e) => editProp(index, { default: e.target.value || undefined })}
              />
              <label className="check">
                <input
                  type="checkbox"
                  checked={prop.translatable === true}
                  disabled={disabled || prop.type === 'number' || prop.type === 'boolean'}
                  aria-label={`${prop.name} 속성 번역`}
                  onChange={(e) => editProp(index, { translatable: e.target.checked })}
                />
                <span>{'번역'}</span>
              </label>
              <IconButton
                icon={DeleteIcon}
                size={16}
                label={`${prop.name} 속성 삭제`}
                disabled={disabled}
                onClick={() =>
                  onChange((current) => ({
                    ...current,
                    props: current.props?.filter((_, i) => i !== index),
                  }))
                }
              />
            </div>
            {prop.type === 'enum' && (
              <label>
                <span>{`허용값 (세로줄로 구분, 최대 ${CUSTOM_VIEW_MAX_ENUM_VALUES}개, 각 ${CUSTOM_VIEW_ENUM_VALUE_MAX_CHARS}자)`}</span>
                <DelimitedListInput
                  aria-label={`${prop.name} 허용값`}
                  placeholder="easy | normal | hard"
                  disabled={disabled}
                  value={prop.enumValues}
                  separator="|"
                  joiner=" | "
                  onChange={(values) => {
                    if (
                      values.length > CUSTOM_VIEW_MAX_ENUM_VALUES ||
                      values.some((v) => v.length > CUSTOM_VIEW_ENUM_VALUE_MAX_CHARS)
                    )
                      return;
                    editProp(index, { enumValues: values.length ? values : undefined });
                  }}
                />
              </label>
            )}
          </div>
        ))}
      </div>
      <div className="studio-prose-block studio-prose-divider">
        <div className="studio-field-head">
          <span className="studio-field-label">{`텍스트 슬롯 (${slots.length})`}</span>
          <button
            type="button"
            className="secondary"
            disabled={disabled || slots.length >= CUSTOM_VIEW_MAX_SLOTS}
            onClick={() => {
              const name = uniqueMediaSlug(new Set(slots.map((slot) => slot.name)), 'note');
              onChange((current) => ({
                ...current,
                slots: [...(current.slots ?? []), { name }],
              }));
            }}
          >
            <AddIcon size={16} aria-hidden="true" />
            {'슬롯 추가'}
          </button>
        </div>
        <p className="entity-helper-text">
          {
            '태그 안의 일반 문장은 default, <slot:note>…</slot:note>는 note로 지정해요. 별도 설정이 없으면 슬롯의 글을 번역해요.'
          }
        </p>
        {slots.map((slot, index) => (
          <div className="studio-view-field-row" key={`slot-row-${index}`}>
            <DraftCommitInput
              ariaLabel="슬롯 이름"
              committedValue={slot.name}
              disabled={disabled}
              placeholder="note"
              maxLength={32}
              normalize={(raw) => {
                const name = raw.toLowerCase().replace(/[^a-z0-9_-]/gu, '');
                if (
                  !isCustomViewSlotName(name) ||
                  slots.some((s, i) => i !== index && s.name === name)
                )
                  return null;
                return name;
              }}
              onCommit={(name) => editSlot(index, { name })}
            />
            <label className="check">
              <input
                type="checkbox"
                checked={slot.translatable !== false}
                disabled={disabled}
                aria-label={`${slot.name} 슬롯 번역`}
                onChange={(e) => editSlot(index, { translatable: e.target.checked })}
              />
              <span>{'번역'}</span>
            </label>
            <IconButton
              icon={DeleteIcon}
              size={16}
              label={`${slot.name} 슬롯 삭제`}
              disabled={disabled}
              onClick={() =>
                onChange((current) => ({
                  ...current,
                  slots: current.slots?.filter((_, i) => i !== index),
                }))
              }
            />
          </div>
        ))}
      </div>
    </>
  );
}
