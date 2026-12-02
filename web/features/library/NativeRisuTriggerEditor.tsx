import { formatNumber } from '../../lib/format.js';
import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import type { ResourceModel } from '../../../core/resource-editing.js';
import { useEffect, useRef, useState } from 'react';
import {
  useBufferedEditorState,
  useUnappliedEditorField,
  useEditorSavePreparation,
} from './resource-editor.js';
import { AddIcon } from '../../ui/ui-icons.js';
import { IconButton } from '../../ui/IconButton.js';
import { CodeField } from '../../ui/CodeField.js';
import { parseJsonInput } from '../../lib/json-input.js';
import { codeFieldName } from '../../ui/code-field-reveal.js';
import { NativeDeleteDialog } from './NativeDeleteDialog.js';
import { useStudioItem } from './EditorStudio.js';
import { EditorHelperItemAction } from '../helper/EditorHelperAction.js';
import './native-risu-trigger.css';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function NativeRisuTriggerEditor({
  value,
  onChange,
  draftPath,
  onPendingChange,
  prepareSave,
  disabled = false,
  focus = null,
}: {
  focus?: { index: number; epoch: number } | null;
  value: unknown[];
  onChange: (entries: unknown[]) => void;
  draftPath: string;
  onPendingChange?: (pending: boolean) => void;
  disabled?: boolean;
  prepareSave?: (model: ResourceModel, entries: unknown[]) => ResourceModel;
}) {
  const [selected, setSelected] = useState(focus?.index ?? 0);
  const focused = useRef(focus?.epoch);
  useEffect(() => {
    if (!focus || focused.current === focus.epoch) return;
    focused.current = focus.epoch;
    setSelected(focus.index);
  }, [focus]);
  const [draft, setDraft] = useBufferedEditorState<{
    index: number;
    text: string;
  } | null>(draftPath, null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const [removals, setRemovals] = useState(0);
  const pending = draft !== null;
  const index = draft?.index ?? Math.min(selected, Math.max(0, value.length - 1));
  const entry = value[index];
  const effects = record(entry) && Array.isArray(entry.effect) ? entry.effect : [];
  const lua =
    effects.length > 0 &&
    effects.every(
      (effect) => record(effect) && effect.type === 'triggerlua' && typeof effect.code === 'string'
    );
  const raw = draft?.text ?? JSON.stringify(entry, null, 2) ?? '';
  useStudioItem(
    entry === undefined ? null : index,
    entry === undefined ? '' : triggerTitle(entry, index)
  );
  useUnappliedEditorField(draftPath, pending);
  useEditorSavePreparation(draftPath, (model) => {
    if (!draft) return model;
    const parsed = parseJsonInput(draft.text, '트리거 JSON 객체를 확인해 주세요.');
    if (!record(parsed) || draft.index >= value.length)
      throw new UiError('트리거 JSON 객체를 확인해 주세요.');
    if (!prepareSave) throw new UiError('트리거 JSON을 편집기에 적용해 주세요.');
    return prepareSave(
      model,
      value.map((item, i) => (i === draft.index ? parsed : item))
    );
  });
  useEffect(() => {
    onPendingChange?.(pending);
  }, [pending, onPendingChange]);
  useEffect(() => () => onPendingChange?.(false), [onPendingChange]);

  function replace(next: unknown) {
    onChange(value.map((item, i) => (i === index ? next : item)));
  }
  function triggerTitle(item: unknown, i: number) {
    return record(item) && typeof item.comment === 'string' && item.comment
      ? item.comment
      : `트리거 ${formatNumber(Number(i + 1))}`;
  }
  function remove(target: number) {
    setRemoving(null);
    onChange(value.filter((_, i) => i !== target));
    setRemovals((count) => count + 1);
    setSelected(Math.max(0, target - 1));
  }
  function move(delta: number) {
    const next = [...value];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    onChange(next);
    setSelected(index + delta);
  }
  const jsonEditor = (
    <div className="native-trigger-json">
      <label>
        {'트리거 원문 JSON'}
        <textarea
          aria-label={'트리거 원문 JSON'}
          rows={14}
          spellCheck={false}
          disabled={disabled}
          value={raw}
          onChange={(event) => {
            const text = event.target.value;
            setDraft(text === JSON.stringify(entry, null, 2) ? null : { index, text });
            setError(null);
          }}
        />
      </label>
      {pending && (
        <p className="muted">
          {'저장하면 JSON도 함께 저장돼요. 다른 항목을 편집하려면 먼저 편집기에 적용해 주세요.'}
        </p>
      )}
      <div className="form-actions">
        <button
          type="button"
          disabled={disabled || !pending}
          onClick={() => {
            try {
              if (index >= value.length)
                throw new UiError(
                  '편집하던 항목을 찾을 수 없어요. 입력을 되돌린 뒤 다시 확인해 주세요.'
                );
              const parsed = parseJsonInput(raw, '트리거는 JSON 객체로 입력해 주세요.');
              if (!record(parsed)) throw new UiError('트리거는 JSON 객체로 입력해 주세요.');
              replace(parsed);
              setDraft(null);
              setError(null);
            } catch (caught) {
              setError(toUiMessage(caught, 'JSON을 확인해 주세요.'));
            }
          }}
        >
          {'편집기에 적용'}
        </button>
        <button
          type="button"
          className="ghost"
          disabled={disabled || !pending}
          onClick={() => {
            setDraft(null);
            setError(null);
          }}
        >
          {'입력 되돌리기'}
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );

  return (
    <section className="native-trigger-editor" aria-label={'Lua와 트리거 편집기'}>
      <div className="native-trigger-heading">
        <h3>{'Lua와 트리거'}</h3>
        <IconButton
          className="ghost"
          icon={AddIcon}
          size={18}
          label={'항목 추가'}
          disabled={disabled || pending}
          onClick={() => {
            onChange([
              ...value,
              {
                comment: '새 Lua',
                type: 'start',
                conditions: [],
                effect: [{ type: 'triggerlua', code: '' }],
              },
            ]);
            setSelected(value.length);
          }}
        />
      </div>
      {value.length > 0 && (
        <>
          <select
            aria-label={'트리거 선택'}
            disabled={disabled || pending}
            value={index}
            onChange={(event) => setSelected(Number(event.target.value))}
          >
            {value.map((item, i) => (
              <option key={i} value={i}>
                {triggerTitle(item, i)}
              </option>
            ))}
          </select>
          {record(entry) && (
            <label>
              {'이름'}
              <input
                aria-label={'트리거 이름'}
                disabled={disabled || pending}
                value={typeof entry.comment === 'string' ? entry.comment : ''}
                onChange={(event) => replace({ ...entry, comment: event.target.value })}
              />
            </label>
          )}
          {lua && record(entry) ? (
            <>
              {effects.map((effect, effectIndex) => (
                <label key={`${removals}:${effectIndex}`}>
                  {effects.length > 1
                    ? `Lua 소스 ${formatNumber(Number(effectIndex + 1))}`
                    : 'Lua 소스'}
                  <CodeField
                    language="lua"
                    name={codeFieldName('triggers', index, `effect.${effectIndex}`)}
                    aria-label={
                      effects.length > 1
                        ? `Lua 소스 ${formatNumber(Number(effectIndex + 1))}`
                        : 'Lua 소스'
                    }
                    rows={14}
                    spellCheck={false}
                    font="mono"
                    disabled={disabled || pending}
                    value={effect.code as string}
                    onChange={(code) =>
                      replace({
                        ...entry,
                        effect: effects.map((item, i) =>
                          i === effectIndex ? { ...item, code } : item
                        ),
                      })
                    }
                  />
                </label>
              ))}
              <details className="native-advanced" open={pending || undefined}>
                <summary>{'실행 조건과 순서 (원문 편집)'}</summary>
                {jsonEditor}
              </details>
            </>
          ) : (
            jsonEditor
          )}
        </>
      )}
      {value.length === 0 && !pending && (
        <p className="native-trigger-empty">{'등록된 Lua나 트리거가 없어요.'}</p>
      )}
      {value.length === 0 && pending && jsonEditor}
      {value.length > 0 && (
        <div className="native-trigger-actions">
          <EditorHelperItemAction index={index} label={triggerTitle(entry, index)} />
          <button
            type="button"
            className="ghost"
            disabled={disabled || pending || index === 0}
            onClick={() => move(-1)}
          >
            {'위로'}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={disabled || pending || index >= value.length - 1}
            onClick={() => move(1)}
          >
            {'아래로'}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={disabled || pending}
            onClick={() =>
              lua && effects.every((effect) => !String(effect.code).trim())
                ? remove(index)
                : setRemoving(index)
            }
          >
            {'항목 삭제'}
          </button>
        </div>
      )}
      <NativeDeleteDialog
        target={removing === null ? null : triggerTitle(value[removing], removing)}
        action={'항목 삭제'}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          if (removing !== null) remove(removing);
        }}
      />
    </section>
  );
}
