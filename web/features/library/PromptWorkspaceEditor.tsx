import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  useSettingsSaveHandler,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
import {
  isNativeCreativeProgram,
  isNativeTranslationProgram,
} from '../../../core/native-creative-program.js';
import { promptControls } from '../../../core/risu-prompt.js';
import { ExpandIcon, EditIcon, OptionsIcon, SaveIcon, CloseIcon } from '../../ui/ui-icons.js';
import { IconButton } from '../../ui/IconButton.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { Library, PromptRole } from '../../../core/product.js';
import type { WorkspaceEditModel } from '../../../core/resource-editing.js';
import {
  combinationOwner,
  matchesPromptCombination,
  ownsPromptCombination,
} from '../../../core/prompt-combinations.js';
import { createDefaultRisuPrompt } from '../../../core/prompt-defaults.js';
import { resolvePromptValues } from '../../../core/risu-prompt.js';
import { promptEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { ResourceEditorSession } from './resource-editor-session.js';
import { PromptControlFields } from './PromptControlFields.js';
import { CombinationLeaveDialog, PromptCombinationManager } from './PromptCombinationManager.js';
import { SettingsDetail } from '../settings/SettingsDetail.js';
import { promptPresetOptionLabel } from '../story/storyLabels.js';
import {
  ResourceEditorProvider,
  ResourceEditorStatus,
  ResourceEditorActions,
  requestResourceConflictReview,
  useResourceEditor,
} from './resource-editor.js';
import './prompt-editor.css';
import './prompt-composer.css';
import '../../ui/toggle-row.css';

export function PromptWorkspaceEditor({
  library,
  reload,
  onDirtyChange,
  onSaveHandlerChange,
  onEditPrompt,
  navigationDisabled = false,
  roleRequest,
}: {
  library: Library;
  reload?: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onEditPrompt?: (presetId?: string) => void;
  navigationDisabled?: boolean;
  roleRequest?: { role: PromptRole; seq: number } | null;
}) {
  const presetId = useId();
  const [role, setRole] = useState<PromptRole>(() => roleRequest?.role ?? 'main');
  useEffect(() => {
    if (roleRequest) setRole(roleRequest.role);
  }, [roleRequest]);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [comboName, setComboName] = useState('');
  const [savingCombo, setSavingCombo] = useState(false);
  const [comboOpen, setComboOpen] = useState(false);
  const [manageCombinations, setManageCombinations] = useState(false);
  const [comboError, setComboError] = useState<string | null>(null);
  const [selectedCombo, setSelectedCombo] = useState('');
  const [combinationDirty, setCombinationDirty] = useState(false);
  const [leaveCombo, setLeaveCombo] = useState<(() => void) | null>(null);
  const comboDirty = comboOpen && !!comboName.trim();
  const saveComboButton = useRef<HTMLButtonElement>(null);
  const manageComboButton = useRef<HTMLButtonElement>(null);
  const [session] = useState(
    () =>
      new ResourceEditorSession({
        editorKey: 'prompt-workspace:current',
        kind: 'prompt-workspace',
        targetId: 'current',
        initialModel: {
          main: { title: '', program: createDefaultRisuPrompt('', 'main'), values: {} },
          translation: {
            title: '',
            program: createDefaultRisuPrompt('', 'translation'),
            values: {},
          },
        },
      })
  );
  const shared = useResourceEditor<WorkspaceEditModel>(session);
  const { model: draft, setModel, state } = shared;
  const { dirty, conflict } = state;
  const busy = state.saving || applying;
  const saveError = state.error || applyError;
  const draftDirty = comboDirty || combinationDirty;
  useEffect(() => {
    onDirtyChange?.(dirty || busy || draftDirty);
  }, [dirty, busy, draftDirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const save = useCallback(async () => {
    const current = session.snapshot();
    if (!current.ready || current.saving || current.conflict || applying) return false;
    setApplyError(null);
    try {
      await session.save();
      setNotice('변경사항을 자동 저장했어요.');
      return !session.snapshot().dirty;
    } catch {
      return false;
    }
  }, [session, applying]);
  useSettingsSaveHandler(onSaveHandlerChange, async () => {
    if (draftDirty) return false;
    if (session.snapshot().conflict) {
      requestResourceConflictReview(session);
      return false;
    }
    const result = await save();
    if (!result) requestResourceConflictReview(session);
    return result;
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each model edit restarts the autosave debounce.
  useEffect(() => {
    if (!state.autosavePending || busy || saveError || conflict) return;
    const timer = setTimeout(() => void save(), 300);
    return () => clearTimeout(timer);
  }, [draft, state.autosavePending, busy, saveError, conflict, save]);

  function edit(update: (current: WorkspaceEditModel) => WorkspaceEditModel) {
    setModel(update);
    setNotice(null);
  }
  async function applyPreset(presetId: string) {
    const current = session.snapshot();
    if (applying || current.saving || current.dirty || current.conflict) return;
    setApplying(true);
    setApplyError(null);
    try {
      await callEndpoint(promptEndpoints.applyPreset, {
        expectedRevision: current.document.baseRevision ?? 0,
        role,
        presetId,
      });
      await session.reloadSaved();
      setSelectedCombo('');
      setNotice('프롬프트를 적용했어요.');
    } catch (caught) {
      setApplyError(toUiMessage(caught));
      await session.refresh().catch(() => {});
    } finally {
      setApplying(false);
    }
  }
  if (!state.ready)
    return (
      <LoadingState
        presentation="region"
        loading={!state.error}
        error={state.error}
        label={'기본 프롬프트를 불러오는 중이에요…'}
        onRetry={() => void session.open().catch(() => {})}
      />
    );
  const current = draft[role];
  const preset = library.promptPresets?.find(
    (item) => item.id === current.presetId && item.role === role
  );
  const combinations =
    library.promptCombinations?.filter((item) =>
      matchesPromptCombination(item, combinationOwner(current, role), role, current.program)
    ) ?? [];
  const ownedCombinations =
    library.promptCombinations?.filter((item) =>
      ownsPromptCombination(item, combinationOwner(current, role), role)
    ) ?? [];
  const defaultValues = resolvePromptValues(current.program, current.defaultValues ?? {});
  const values = resolvePromptValues(current.program, { ...defaultValues, ...current.values });
  const selected = combinations.find((item) => item.id === selectedCombo);
  const equalValues = (other: typeof values) =>
    Object.keys(values).every((key) => JSON.stringify(values[key]) === JSON.stringify(other[key]));
  const comboValue =
    selected && equalValues(resolvePromptValues(current.program, selected.values))
      ? selected.id
      : equalValues(defaultValues)
        ? 'default'
        : 'custom';
  const showRecovery = conflict || !!saveError || (dirty && !state.autosavePending);
  return (
    <ResourceEditorProvider value={shared}>
      <section
        aria-label={'기본 프롬프트 설정'}
        className="prompt-editor prompt-current-settings"
        hidden={comboOpen || manageCombinations}
      >
        {showRecovery && <ResourceEditorActions value={shared} hideSyncError />}
        <div className="prompt-editor-fields">
          <div className="prompt-role-bar">
            <SegmentedControl<PromptRole>
              label={'기본 프롬프트 역할'}
              value={role}
              disabled={busy || dirty}
              options={[
                { value: 'main', label: '창작 프롬프트' },
                { value: 'translation', label: '번역 프롬프트' },
              ]}
              onChange={(next) => {
                setRole(next);
                setSelectedCombo('');
              }}
            />
          </div>
          <section className="settings-group">
            <div className="settings-group-body">
              <div className="settings-row">
                <label className="settings-row-copy" htmlFor={presetId}>
                  <strong
                    data-setting={role === 'translation' ? 'translationPrompt' : 'mainPrompt'}
                  >
                    {role === 'translation' ? '적용 중인 번역 프롬프트' : '적용 중인 창작 프롬프트'}
                  </strong>
                  <small>
                    {role === 'translation'
                      ? '번역 요청에 기본으로 사용할 프롬프트 프리셋이에요.'
                      : '새 채팅을 시작할 때 기본으로 적용할 창작 프롬프트예요.'}
                  </small>
                </label>
                <div className="settings-row-control prompt-current-preset">
                  <select
                    id={presetId}
                    aria-label={'기본 프롬프트'}
                    value={preset?.id ?? ''}
                    disabled={busy || dirty || conflict}
                    onChange={(event) => {
                      if (event.target.value) void applyPreset(event.target.value);
                    }}
                  >
                    {!preset && <option value="">{current.title}</option>}
                    {library.promptPresets
                      ?.filter((item) => item.role === role)
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {promptPresetOptionLabel(
                            item,
                            item.id === current.presetId ? current.title : undefined
                          )}
                        </option>
                      ))}
                  </select>
                  {onEditPrompt && (
                    <IconButton
                      icon={EditIcon}
                      label={'프롬프트 편집'}
                      className="secondary"
                      disabled={busy || dirty || navigationDisabled}
                      onClick={() => onEditPrompt(preset?.id)}
                    />
                  )}
                </div>
              </div>
            </div>
          </section>
          <details className="settings-disclosure-panel pc-composer-fold" open>
            <summary>
              <ExpandIcon className="settings-disclosure-chevron" size={16} aria-hidden="true" />
              <span>{role === 'translation' ? '번역 옵션' : '창작 옵션'}</span>
              <span className="settings-disclosure-summary-meta">
                <span>
                  {comboValue === 'default'
                    ? '기본값'
                    : comboValue === 'custom'
                      ? '사용자 설정'
                      : selected?.title}
                </span>
              </span>
            </summary>
            {promptControls(current.program).length || ownedCombinations.length ? (
              <div className="settings-group-body prompt-current-options">
                <div className="prompt-combination-toolbar">
                  <label>
                    {'옵션 프리셋'}
                    <select
                      aria-label={'옵션 프리셋'}
                      value={comboValue}
                      disabled={applying || !!saveError || conflict}
                      onChange={(event) => {
                        const id = event.target.value;
                        if (id === 'custom') return;
                        const item = combinations.find((entry) => entry.id === id);
                        setSelectedCombo(item?.id ?? '');
                        edit((draft) => ({
                          ...draft,
                          [role]: {
                            ...draft[role],
                            values:
                              id === 'default'
                                ? {}
                                : resolvePromptValues(current.program, item!.values),
                            optionValues: id === 'default' ? {} : item!.values,
                          },
                        }));
                      }}
                    >
                      <option value="default">{'기본값'}</option>
                      <option value="custom" disabled>
                        {'사용자 설정'}
                      </option>
                      {combinations.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <IconButton
                    ref={saveComboButton}
                    icon={SaveIcon}
                    size={18}
                    className="secondary"
                    label={'현재 선택을 새 옵션 프리셋으로 저장'}
                    disabled={dirty || busy || conflict}
                    onClick={() => {
                      setComboName('');
                      setComboError(null);
                      setComboOpen(true);
                    }}
                  />
                  <IconButton
                    ref={manageComboButton}
                    icon={OptionsIcon}
                    size={18}
                    className="secondary"
                    label={'옵션 프리셋 관리'}
                    onClick={() => setManageCombinations(true)}
                  />
                </div>
                <fieldset className="prompt-editor-fields" disabled={applying || conflict}>
                  <PromptControlFields
                    program={current.program}
                    values={values}
                    onChange={(id, value) => {
                      setSelectedCombo('');
                      edit((draft) => ({
                        ...draft,
                        [role]: {
                          ...draft[role],
                          values: { ...draft[role].values, [id]: value },
                          optionValues: { ...draft[role].optionValues, [id]: value },
                        },
                      }));
                    }}
                  />
                </fieldset>
              </div>
            ) : (
              <p className="muted">
                {isNativeCreativeProgram(current.program)
                  ? '네이티브 창작 프리셋의 문체와 집필 방식은 프롬프트 편집기에서 직접 조정해요.'
                  : isNativeTranslationProgram(current.program)
                    ? '네이티브 번역 프리셋의 원칙과 문체는 프롬프트 편집기에서 직접 조정해요.'
                    : '이 프롬프트에는 선택할 옵션이 없어요.'}
              </p>
            )}
          </details>
        </div>
        {(conflict || saveError) && (
          <NoticeBanner tone="error">
            {conflict ? '프롬프트가 바뀌었어요.' : saveError && saveError}
          </NoticeBanner>
        )}
        {(saveError || (dirty && !busy && !state.autosavePending)) && (
          <button
            type="button"
            className="secondary"
            disabled={busy || conflict}
            onClick={() => void save()}
          >
            {'다시 저장'}
          </button>
        )}
        {conflict && !showRecovery && <ResourceEditorStatus value={shared} hideSyncError />}
        {(busy || (dirty && !showRecovery)) && (
          <p role="status" className="muted">
            {'저장 중…'}
          </p>
        )}
        <TransientNotice content={busy || dirty ? null : notice} />
      </section>
      <PromptCombinationManager
        open={manageCombinations}
        sectionLabel={'기본 프롬프트'}
        returnFocus={() => manageComboButton.current}
        onClose={() => setManageCombinations(false)}
        current={current}
        role={role}
        workspaceRevision={state.document.baseRevision ?? 0}
        combinations={library.promptCombinations ?? []}
        reload={reload}
        onDirtyChange={setCombinationDirty}
      />
      <SettingsDetail
        open={comboOpen}
        location={['기본 프롬프트', '옵션 프리셋 저장']}
        backDisabled={savingCombo}
        returnFocus={() => saveComboButton.current}
        onBack={() => {
          if (comboDirty) setLeaveCombo(() => () => setComboOpen(false));
          else setComboOpen(false);
        }}
      >
        <label>
          {'옵션 프리셋 이름'}
          <input
            aria-label={'옵션 프리셋 이름'}
            value={comboName}
            maxLength={200}
            disabled={savingCombo}
            onChange={(event) => setComboName(event.target.value)}
          />
        </label>
        {comboError && <NoticeBanner tone="error">{comboError}</NoticeBanner>}
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            disabled={savingCombo}
            onClick={() => setComboOpen(false)}
          >
            <CloseIcon size={18} aria-hidden="true" />
            {'취소'}
          </button>
          <SaveButton
            type="button"
            className="primary"
            label={'옵션 프리셋 저장'}
            aria-busy={savingCombo}
            disabled={!comboName.trim() || savingCombo}
            onClick={async () => {
              setSavingCombo(true);
              try {
                await callEndpoint(promptEndpoints.createCombination, {
                  title: comboName.trim(),
                  role,
                  values: current.values,
                  workspaceRevision: state.document.baseRevision,
                });
                await reload?.();
                setComboOpen(false);
              } catch (caught) {
                setComboError(toUiMessage(caught));
              } finally {
                setSavingCombo(false);
              }
            }}
          />
        </div>
        <CombinationLeaveDialog proceed={leaveCombo} onContinue={() => setLeaveCombo(null)} />
      </SettingsDetail>
    </ResourceEditorProvider>
  );
}
