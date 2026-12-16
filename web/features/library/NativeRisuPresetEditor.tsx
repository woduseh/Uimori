import { UiError } from '../../lib/ui-error.js';
import { formatNumber } from '../../lib/format.js';

import type { ResourceModel } from '../../../core/resource-editing.js';
import { isNativeCreativeProgram } from '../../../core/native-creative-program.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  useAnchorArrival,
  type ResourceAnchor,
  type ResourceAnchorRequest,
} from './resource-anchor.js';
import {
  createNativeRisuPresetProgram,
  nativeRisuPresetSource,
  nativeRisuToggleItems,
} from '../../../core/risu-native-preset.js';
import {
  validateRisuPrompt,
  type RisuPrompt,
  type PromptValue,
} from '../../../core/risu-prompt.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { PromptControlFields } from './PromptControlFields.js';
import { NativeRisuRegexEditor } from './NativeRisuRegexEditor.js';
import { StudioPanel, useStudioItem } from './EditorStudio.js';
import { EditorHelperItemAction } from '../helper/EditorHelperAction.js';
import { NativeRisuToggleEditor } from './NativeRisuToggleEditor.js';
import {
  useBufferedEditorState,
  useUnappliedEditorField,
  useEditorSavePreparation,
} from './resource-editor.js';
import {
  presetSection,
  presetSectionLabelKey,
  promptBlockTypeLabels,
  type PresetSection,
} from './studio-sections.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { IconButton } from '../../ui/IconButton.js';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import { CbsNamesContext, CodeField } from '../../ui/CodeField.js';
import { cbsUseLocator } from './CbsReferenceList.js';
import { useCbsNames, usePresetReferences } from './cbs-reference-index.js';
import {
  codeFieldName,
  revealEditorTarget,
  type EditorJumpTarget,
  type EditorReveal,
} from '../../ui/code-field-reveal.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { NativeDeleteDialog } from './NativeDeleteDialog.js';
import {
  AddIcon,
  UpIcon,
  DownIcon,
  DeleteIcon,
  DragHandleIcon,
  ExpandIcon,
} from '../../ui/ui-icons.js';
import { reorderIndex, useReorderableList } from '../../ui/useReorderableList.js';
import './native-editor.css';
import { Badge } from '../../ui/Badge.js';
import { EmptyState } from '../../ui/EmptyState.js';

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const ROLE_TYPES = ['plain', 'cache', 'persona', 'description', 'authornote'];
const blockBody = (block: Record<string, unknown>) =>
  ['plain', 'chatML'].includes(text(block.type)) ? text(block.text) : text(block.innerFormat);
const roleField = (block: Record<string, unknown>) =>
  ['plain', 'cache'].includes(text(block.type)) ? 'role' : 'role2';
const blockRole = (block: Record<string, unknown>) => {
  const role = text(block[roleField(block)]) || (block.type === 'cache' ? 'all' : 'system');
  return role === 'bot' ? 'assistant' : role;
};

type Section = PresetSection;
let regexJumpEpoch = 0;

export function NativeRisuPresetEditor({
  program,
  onChange,
  onPendingDraftChange,
  values = {},
  onValuesChange,
  metadata,
  anchor = null,
  onSelect,
  idPrefix: id,
  reveal = null,
}: {
  reveal?: EditorReveal | null;
  onSelect: (section: Section) => void;
  idPrefix: string;
  anchor?: ResourceAnchorRequest | null;
  program: RisuPrompt;
  onChange: (program: RisuPrompt) => void;
  onPendingDraftChange?: (pending: boolean) => void;
  values?: Record<string, PromptValue>;
  onValuesChange?: (values: Record<string, PromptValue>) => void;
  metadata?: ReactNode;
}) {
  const compact = useCompactLayout();
  const [showFields, setShowFields] = useState(false);
  const blockTypes = promptBlockTypeLabels();
  const source = program.nativeRisuPreset.preset;
  const [selected, setSelected] = useState(0);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [regexPending, setRegexPending] = useState(false);
  const [togglePending, setTogglePending] = useState(false);
  const [removing, setRemoving] = useState<number | null>(null);
  const [regexFocus, setRegexFocus] = useState<{ index: number; epoch: number } | null>(null);
  const arrival = useRef<AbortController | null>(null);
  useEffect(() => () => arrival.current?.abort(), []);
  const references = usePresetReferences(source);
  const names = useCbsNames(references);
  const sections: readonly Section[] = ['blocks', 'regex', 'variables'];
  const locate = cbsUseLocator((target) =>
    sections.includes(target as Section) ? presetSectionLabelKey(target as Section) : target
  );
  function jumpTo(use: EditorJumpTarget) {
    const target = use.section as Section;
    if (!sections.includes(target) && target !== 'options') return;
    onSelect(target);
    if (target === 'blocks' && use.item !== null) {
      setSelected(use.item);
      setQuery('');
    }
    if (target === 'regex' && use.item !== null)
      setRegexFocus({ index: use.item, epoch: ++regexJumpEpoch });
    arrival.current?.abort();
    arrival.current = new AbortController();
    revealEditorTarget(
      () => document.getElementById(`${id}-${target}-panel`),
      use,
      '.native-item-detail',
      arrival.current.signal
    );
  }
  const revealed = useRef(0);
  const revealTarget = useStableHandler(jumpTo);
  useEffect(() => {
    if (!reveal || revealed.current === reveal.epoch) return;
    revealed.current = reveal.epoch;
    revealTarget(reveal);
  }, [reveal, revealTarget]);
  const [pendingParts, setPendingParts] = useBufferedEditorState<string[]>(
    'prompt.native.pendingParts',
    []
  );
  const pending =
    pendingParts.some((part) => part !== 'regex' && part !== 'toggles') ||
    regexPending ||
    togglePending;
  useUnappliedEditorField('prompt.native.source', pending);
  useEditorSavePreparation('prompt.native.source', (model) => {
    if (pendingParts.some((part) => part !== 'regex' && part !== 'toggles'))
      throw new UiError('프롬프트에 잘못 입력된 내용을 확인해 주세요.');
    return model;
  });
  const prepareProgram = (model: ResourceModel, patch: Record<string, unknown>): ResourceModel => {
    if (!('program' in model) || isNativeCreativeProgram(model.program))
      throw new UiError('프리셋 편집기에서 저장해 주세요.');
    const input = { ...model.program.nativeRisuPreset.preset, ...patch };
    return {
      ...model,
      program: validateRisuPrompt({
        ...model.program,
        ...createNativeRisuPresetProgram(nativeRisuPresetSource(input)),
      }),
    };
  };
  useEffect(() => {
    onPendingDraftChange?.(pending);
  }, [pending, onPendingDraftChange]);
  useEffect(() => () => onPendingDraftChange?.(false), [onPendingDraftChange]);
  const items = source.promptTemplate as Record<string, unknown>[];
  const index = Math.min(selected, Math.max(0, items.length - 1));
  const entry = items[index];
  useStudioItem(entry ? index : null, entry ? blockTitle(entry) : '', 'blocks');
  const anchorSection = (target: ResourceAnchor): Section =>
    target.section === 'prompt' ? 'blocks' : (presetSection(target.path ?? '') ?? 'options');
  useAnchorArrival(
    anchor,
    (target) => {
      const panel = document.getElementById(`${id}-${anchorSection(target)}-panel`);
      return target.index !== null && anchorSection(target) === 'blocks'
        ? (panel?.querySelector('.native-item-detail') ?? null)
        : panel;
    },
    (target) => {
      const next = anchorSection(target);
      onSelect(next);
      if (next === 'blocks' && target.index !== null) {
        setSelected(target.index);
        setQuery('');
      }
    }
  );
  function mark(part: string, active: boolean) {
    setPendingParts((current) =>
      active ? [...new Set([...current, part])] : current.filter((key) => key !== part)
    );
  }
  function update(patch: Record<string, unknown>, part?: string) {
    try {
      if (Object.hasOwn(patch, 'customPromptTemplateToggle'))
        nativeRisuToggleItems(text(patch.customPromptTemplateToggle));
      onChange({
        ...program,
        nativeRisuPreset: { ...program.nativeRisuPreset, preset: { ...source, ...patch } },
      });
      setError(null);
      if (part) mark(part, false);
    } catch (caught) {
      setError(toUiMessage(caught));
      if (part) mark(part, true);
    }
  }
  function item(patch: Record<string, unknown>) {
    update({
      promptTemplate: items.map((value, i) => (i === index ? { ...value, ...patch } : value)),
    });
  }
  function move(delta: number) {
    const next = [...items];
    [next[index], next[index + delta]] = [next[index + delta]!, next[index]!];
    update({ promptTemplate: next });
    setSelected(index + delta);
  }
  const blockReorder = useReorderableList<number>({
    enabled: items.length > 1,
    parseId: Number,
    scrollContainerSelector: '.native-item-list',
    onStart: (from) => setSelected(from),
    onReorder: (from, targetIndex, position) => {
      const next = [...items];
      const [moved] = next.splice(from, 1);
      if (!moved) return;
      const insertion = reorderIndex(from, targetIndex, position);
      if (insertion === from) return;
      next.splice(insertion, 0, moved);
      update({ promptTemplate: next });
      setSelected(insertion);
    },
    onStep: (from, offset) => {
      const to = from + offset;
      if (to < 0 || to >= items.length) return;
      const next = [...items];
      [next[from], next[to]] = [next[to]!, next[from]!];
      update({ promptTemplate: next });
      setSelected(to);
    },
  });
  function blockTitle(block: Record<string, unknown>) {
    return text(block.name) || blockTypes[text(block.type)] || text(block.type);
  }
  function remove(target: number) {
    setRemoving(null);
    update({ promptTemplate: items.filter((_, i) => i !== target) });
    setSelected(Math.max(0, target - 1));
  }
  function removeSelected() {
    if (entry?.type === 'plain' && !text(entry.text).trim()) remove(index);
    else setRemoving(index);
  }
  function add() {
    update({
      promptTemplate: [...items, { type: 'plain', role: 'system', text: '', name: '새 프롬프트' }],
    });
    setSelected(items.length);
    setQuery('');
  }
  return (
    <CbsNamesContext.Provider value={names}>
      <section
        aria-label={'Risu 프롬프트 원본 편집'}
        className="native-editor native-risu-preset-editor"
      >
        {error && (
          <NoticeBanner className="native-editor-notice" tone="error">
            {error}
          </NoticeBanner>
        )}
        {pending && (
          <NoticeBanner className="native-editor-notice">
            {'직접 편집 중인 원문이 있어요. 저장할 때 함께 반영돼요.'}
          </NoticeBanner>
        )}
        <StudioPanel section="blocks" className="native-editor-split native-panes">
          <aside className="native-item-list" aria-label={'프롬프트 블록 목록'}>
            <input
              type="search"
              aria-label={'프롬프트 블록 찾기'}
              placeholder={'블록 찾기'}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="native-list-heading">
              <strong>{'프롬프트 블록'}</strong>
              <IconButton label={'프롬프트 블록 추가'} icon={AddIcon} onClick={add} />
            </div>
            {items
              .map((block, i) => ({ block, i }))
              .filter(({ block }) =>
                (text(block.name) + ' ' + (blockTypes[text(block.type)] ?? text(block.type)))
                  .toLocaleLowerCase()
                  .includes(query.toLocaleLowerCase())
              )
              .map(({ block, i }) => (
                <button
                  type="button"
                  key={i}
                  data-studio-item={i}
                  aria-current={index === i ? 'true' : undefined}
                  title={'끌어서 순서 변경'}
                  onClick={() => setSelected(i)}
                  {...blockReorder.itemProps(i)}
                >
                  <strong>
                    {i + 1}. {blockTitle(block)}
                  </strong>
                  <small className="ui-meta-row">
                    <Badge tone="outline">
                      {ROLE_TYPES.includes(text(block.type))
                        ? blockRole(block)
                        : (blockTypes[text(block.type)] ?? text(block.type))}
                    </Badge>
                    {text(block.name) && ROLE_TYPES.includes(text(block.type)) && (
                      <span>{blockTypes[text(block.type)] ?? text(block.type)}</span>
                    )}
                    {!!blockBody(block).length && (
                      <span>{`${formatNumber(Number(blockBody(block).length))}자`}</span>
                    )}
                  </small>
                  <span
                    className="reorder-handle native-row-drag-handle"
                    aria-hidden="true"
                    {...blockReorder.handleProps(i)}
                  >
                    <DragHandleIcon size={16} />
                  </span>
                </button>
              ))}
          </aside>
          <div className="native-item-detail">
            {!!items.length && (
              <div className="native-mobile-picker">
                <select
                  className="single-line-select"
                  aria-label={'현재 프롬프트 블록'}
                  value={index}
                  onChange={(e) => setSelected(Number(e.target.value))}
                >
                  <button type="button">
                    <span>{entry && `${index + 1}. ${blockTitle(entry)}`}</span>
                  </button>
                  {items.map((block, i) => (
                    <option key={i} value={i}>
                      {i + 1}. {blockTitle(block)}
                    </option>
                  ))}
                </select>
                <IconButton label={'프롬프트 블록 추가'} icon={AddIcon} onClick={add} />
              </div>
            )}
            {entry ? (
              <>
                <div className="native-detail-heading">
                  <h3>{blockTitle(entry)}</h3>
                  {compact && (
                    <button
                      type="button"
                      className="ghost native-block-toggle"
                      aria-expanded={showFields}
                      aria-controls={`${id}-block-fields`}
                      onClick={() => setShowFields((current) => !current)}
                    >
                      <ExpandIcon size={16} aria-hidden="true" />
                      {'블록 설정'}
                      <small>
                        {ROLE_TYPES.includes(text(entry.type))
                          ? blockRole(entry)
                          : (blockTypes[text(entry.type)] ?? text(entry.type))}
                      </small>
                    </button>
                  )}
                  <EditorHelperItemAction
                    index={index}
                    label={blockTitle(entry)}
                    section="blocks"
                  />
                  {compact ? (
                    <ActionMenu label={'블록 메뉴'}>
                      {items.length > 1 && (
                        <div className="action-menu-group">
                          <button type="button" disabled={index === 0} onClick={() => move(-1)}>
                            <UpIcon size={16} aria-hidden="true" />
                            {'블록 위로'}
                          </button>
                          <button
                            type="button"
                            disabled={index === items.length - 1}
                            onClick={() => move(1)}
                          >
                            <DownIcon size={16} aria-hidden="true" />
                            {'블록 아래로'}
                          </button>
                        </div>
                      )}
                      <div className="action-menu-group">
                        <button type="button" className="danger" onClick={removeSelected}>
                          <DeleteIcon size={16} aria-hidden="true" />
                          {'선택한 블록 삭제'}
                        </button>
                      </div>
                    </ActionMenu>
                  ) : (
                    <>
                      {items.length > 1 && (
                        <>
                          <IconButton
                            label={'블록 위로'}
                            icon={UpIcon}
                            disabled={index === 0}
                            onClick={() => move(-1)}
                          />
                          <IconButton
                            label={'블록 아래로'}
                            icon={DownIcon}
                            disabled={index === items.length - 1}
                            onClick={() => move(1)}
                          />
                        </>
                      )}
                      <IconButton
                        label={'선택한 블록 삭제'}
                        icon={DeleteIcon}
                        onClick={removeSelected}
                      />
                    </>
                  )}
                </div>
                <div
                  id={`${id}-block-fields`}
                  className="native-field-row"
                  hidden={compact && !showFields}
                >
                  <label>
                    {'블록 이름'}
                    <input
                      aria-label={`${formatNumber(Number(index + 1))}번 블록 이름`}
                      value={text(entry.name)}
                      onChange={(e) => item({ name: e.target.value })}
                    />
                  </label>
                  {ROLE_TYPES.includes(text(entry.type)) && (
                    <label>
                      {'메시지 역할'}
                      <select
                        aria-label={`${formatNumber(Number(index + 1))}번 블록 역할`}
                        value={blockRole(entry)}
                        onChange={(e) =>
                          item({
                            [roleField(entry)]:
                              e.target.value === 'assistant' && entry.type !== 'cache'
                                ? 'bot'
                                : e.target.value,
                          })
                        }
                      >
                        {entry.type === 'cache' && <option value="all">{'전체 역할'}</option>}
                        <option value="system">system</option>
                        <option value="user">user</option>
                        <option value="assistant">assistant</option>
                      </select>
                    </label>
                  )}
                </div>
                {['plain', 'chatML'].includes(text(entry.type)) ? (
                  <label>
                    {'본문 (Risu CBS)'}
                    <CodeField
                      className="native-main-text"
                      name={codeFieldName('blocks', index, 'text')}
                      aria-label={`${formatNumber(Number(index + 1))}번 프롬프트 본문`}
                      value={text(entry.text)}
                      onChange={(next) => item({ text: next })}
                    />
                  </label>
                ) : (
                  ['persona', 'description', 'authornote'].includes(text(entry.type)) && (
                    <label>
                      {`감싸는 문구: ${'{{slot}}'}`}
                      <CodeField
                        name={codeFieldName('blocks', index, 'innerFormat')}
                        aria-label={`${formatNumber(Number(index + 1))}번 감싸는 문구`}
                        rows={8}
                        value={text(entry.innerFormat)}
                        onChange={(next) => item({ innerFormat: next })}
                      />
                    </label>
                  )
                )}
                {entry.type === 'authornote' && (
                  <label>
                    {'작가 노트 기본값'}
                    <CodeField
                      name={codeFieldName('blocks', index, 'defaultText')}
                      aria-label={'작가 노트 기본값'}
                      rows={6}
                      value={text(entry.defaultText)}
                      onChange={(next) => item({ defaultText: next })}
                    />
                  </label>
                )}
                {entry.type === 'cache' && (
                  <label>
                    {'캐시 대상 메시지 수'}
                    <input
                      type="number"
                      min={1}
                      max={4}
                      value={Number(entry.depth) || 1}
                      onChange={(e) => item({ depth: Number(e.target.value) })}
                    />
                  </label>
                )}
                {entry.type === 'chat' && (
                  <>
                    <div className="native-field-row">
                      <label>
                        {'시작 위치'}
                        <input
                          type="number"
                          value={Number(entry.rangeStart ?? 0)}
                          onChange={(e) => item({ rangeStart: Number(e.target.value) })}
                        />
                      </label>
                      <label>
                        {'끝 위치'}
                        <select
                          aria-label={'대화 끝 위치 유형'}
                          value={typeof entry.rangeEnd === 'number' ? 'index' : 'end'}
                          onChange={(e) =>
                            item({
                              rangeEnd: e.target.value === 'end' ? 'end' : 0,
                            })
                          }
                        >
                          <option value="end">{'마지막까지'}</option>
                          <option value="index">{'직접 지정'}</option>
                        </select>
                      </label>
                      {typeof entry.rangeEnd === 'number' && (
                        <label>
                          {'지정 위치'}
                          <input
                            type="number"
                            aria-label={'대화 끝 위치'}
                            value={entry.rangeEnd}
                            onChange={(e) => item({ rangeEnd: Number(e.target.value) })}
                          />
                        </label>
                      )}
                    </div>
                  </>
                )}
                {entry.type === 'memory' && (
                  <p className="muted">
                    {'이 블록은 실행하지 않아요. 기억은 채팅의 기억과 메모 설정에서 관리해요.'}
                  </p>
                )}
                <details className="native-advanced">
                  <summary>
                    {`블록 종류: ${blockTypes[text(entry.type)] ?? text(entry.type)}`}
                  </summary>
                  <label>
                    {'종류'}
                    <select
                      aria-label={`${formatNumber(Number(index + 1))}번 블록 종류`}
                      value={text(entry.type)}
                      onChange={(e) => item({ type: e.target.value })}
                    >
                      {!Object.hasOwn(blockTypes, text(entry.type)) && (
                        <option value={text(entry.type)}>
                          {`실행 미지원: ${text(entry.type)}`}
                        </option>
                      )}
                      {Object.entries(blockTypes).map(([key, label]) => (
                        <option key={key} value={key}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {entry.type === 'plain' && (
                    <label>
                      {'지침 위치'}
                      <select
                        value={text(entry.type2)}
                        onChange={(e) => item({ type2: e.target.value })}
                      >
                        <option value="">{'일반'}</option>
                        <option value="main">{'메인 지침'}</option>
                        <option value="globalNote">{'글로벌 노트'}</option>
                        {text(entry.type2) &&
                          !['main', 'globalNote'].includes(text(entry.type2)) && (
                            <option value={text(entry.type2)}>{text(entry.type2)}</option>
                          )}
                      </select>
                    </label>
                  )}
                </details>
              </>
            ) : (
              <EmptyState
                align="start"
                className="native-empty"
                title={'블록이 없어요.'}
                actions={
                  <button type="button" onClick={add}>
                    <AddIcon size={18} aria-hidden="true" />
                    {'프롬프트 블록 추가'}
                  </button>
                }
              />
            )}
          </div>
        </StudioPanel>
        <StudioPanel section="options" className="native-section-body">
          {metadata}
          <h3>{'프리셋 기본 옵션'}</h3>
          {!!nativeRisuToggleItems(text(source.customPromptTemplateToggle)).length &&
          onValuesChange ? (
            <PromptControlFields
              program={program}
              values={values}
              onChange={(key, value) => onValuesChange({ ...values, [key]: value })}
            />
          ) : (
            <div className="native-form-stack">
              <p className="muted">{'토글이 없어요.'}</p>
              <button type="button" className="secondary" onClick={() => onSelect('variables')}>
                {'변수와 토글 열기'}
              </button>
            </div>
          )}
        </StudioPanel>
        <StudioPanel section="variables" className="native-section-body native-toggle-panel">
          <NativeRisuToggleEditor
            value={text(source.customPromptTemplateToggle)}
            variables={text(source.templateDefaultVariables)}
            program={program}
            references={references}
            locate={locate}
            onJump={jumpTo}
            draftPath="prompt.native.toggles"
            onPendingChange={setTogglePending}
            prepareSave={(model, values) =>
              prepareProgram(model, {
                customPromptTemplateToggle: values.toggles,
                templateDefaultVariables: values.variables,
              })
            }
            onChange={({ toggles, variables }) =>
              update(
                { customPromptTemplateToggle: toggles, templateDefaultVariables: variables },
                'toggles'
              )
            }
          />
        </StudioPanel>
        <StudioPanel section="regex" className="native-panes native-regex-panel">
          <NativeRisuRegexEditor
            focus={regexFocus}
            value={(source.regex ?? source.presetRegex ?? []) as unknown[]}
            draftPath="prompt.native.regex"
            onPendingChange={setRegexPending}
            prepareSave={(model, regex) =>
              prepareProgram(model, {
                [source.regex != null || source.presetRegex == null ? 'regex' : 'presetRegex']:
                  regex,
              })
            }
            onChange={(regex) =>
              update({
                [source.regex != null || source.presetRegex == null ? 'regex' : 'presetRegex']:
                  regex,
              })
            }
          />
        </StudioPanel>
        <NativeDeleteDialog
          target={removing === null ? null : blockTitle(items[removing] ?? {})}
          action={'블록 삭제'}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            if (removing !== null) remove(removing);
          }}
        />
      </section>
    </CbsNamesContext.Provider>
  );
}
