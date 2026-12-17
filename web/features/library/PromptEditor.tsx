import { deletionEndpoints, promptEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  createEmptyNativeCreativeProgram,
  isNativeCreativeProgram,
  validateMainWritingProgram,
} from '../../../core/native-creative-program.js';
import { DismissibleError } from '../../ui/DismissibleError.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { EditorStudio, useStudioSection } from './EditorStudio.js';
import { presetChangeSection, presetChanges, presetSections } from './studio-sections.js';
import { EditorChanges, PreviousVersionAction, RestoredVersionNotice } from './EditorChanges.js';
import { changedValuePaths } from './editor-values.js';
import { useCodeFieldBases } from './change-review.js';
import { CodeFieldBaseContext } from '../../ui/CodeField.js';
import type { EditorReveal } from '../../ui/code-field-reveal.js';
import { CopyIcon } from '../../ui/ui-icons.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { useShortcut } from '../../lib/shortcuts.js';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { NativeCreativePresetEditor } from './NativeCreativePresetEditor.js';
import { NativeRisuPresetEditor } from './NativeRisuPresetEditor.js';
import { useResourceAnchor } from './resource-anchor.js';
import { RisuExportButton } from './RisuExportButton.js';
import { UifumiOpenButton } from './UifumiOpenButton.js';
import type {
  ContentRef,
  Library,
  PromptPreset,
  PromptPresetSummary,
  PromptRole,
} from '../../../core/product.js';
import { DEFAULT_MAIN_PROMPT, DEFAULT_TRANSLATION_PROMPT } from '../../../core/prompts.js';
import { reconcilePromptValues } from '../../../core/risu-prompt.js';
import { createDefaultRisuPrompt } from '../../../core/prompt-defaults.js';
import {
  ResourceEditorProvider,
  ResourceEditorStatus,
  ResourceEditorActions,
  requestResourceConflictReview,
  useResourceEditor,
  useResourceEditorCommands,
  useEditorSaveCommand,
} from './resource-editor.js';
import { editableResource, type PromptEditModel } from '../../../core/resource-editing.js';
import { ResourceEditorSession } from './resource-editor-session.js';
import './prompt-editor.css';

const defaults: Record<PromptRole, string> = {
  main: DEFAULT_MAIN_PROMPT,
  translation: DEFAULT_TRANSLATION_PROMPT,
};
const roles = ['main', 'translation'] as const;
const keyOf = (value: ContentRef) => `${value.id}@${value.revision}`;
type Props = {
  heading?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
  headingTrailing?: ReactNode;
  initialRole?: PromptRole;
  initialPreset?: PromptPreset | null;
  initialProgramKind?: 'risu' | 'native-semantic';
  onOpenPreset?: (preset: PromptPreset) => void;
  onSaved?: (
    preset: PromptPreset,
    created: boolean,
    creationOrganizationRevision: number | null
  ) => Promise<boolean>;
  library: Library;
  reload?: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
};
function createSession(
  role: PromptRole,
  preset?: PromptPreset | PromptPresetSummary | null,
  programKind: 'risu' | 'native-semantic' = 'risu'
) {
  const nativeNew = preset === null && role === 'main' && programKind === 'native-semantic';
  return new ResourceEditorSession({
    editorKey: preset
      ? `prompt-preset:${preset.id}`
      : `new:prompt-preset:${role}:${nativeNew ? 'new-native' : preset === null ? 'new' : 'builtin'}`,
    kind: 'prompt-preset',
    targetId: preset?.id ?? null,
    initialModel:
      preset && 'program' in preset
        ? editableResource('prompt-preset', preset)
        : {
            title:
              preset?.title ??
              (preset === null
                ? ''
                : `${String(role) === 'main' ? '창작' : '번역'} 사용자 프롬프트`),
            role,
            program: nativeNew
              ? createEmptyNativeCreativeProgram('novel')
              : createDefaultRisuPrompt(defaults[role], role),
            values: {},
          },
  });
}

export function PromptEditor({
  heading,
  headingRef,
  headingTrailing,
  initialRole = 'main',
  initialPreset,
  initialProgramKind = 'risu',
  onOpenPreset,
  onSaved,
  library,
  reload,
  onError,
  onDirtyChange,
}: Props) {
  const [role, setRole] = useState<PromptRole>(initialRole);
  const [localPresets, setLocalPresets] = useState<PromptPreset[]>([]);
  const [selectedSessions, setSelectedSessions] = useState<
    Record<PromptRole, ResourceEditorSession>
  >(
    () =>
      Object.fromEntries(
        roles.map((role) => [
          role,
          createSession(
            role,
            role === initialRole ? initialPreset : undefined,
            role === initialRole ? initialProgramKind : 'risu'
          ),
        ])
      ) as Record<PromptRole, ResourceEditorSession>
  );
  const cache = useRef(
    new Map(Object.values(selectedSessions).map((session) => [session.editorKey, session]))
  );
  const session = selectedSessions[role];
  const shared = useResourceEditor<PromptEditModel>(session);
  const { model, state, setModel } = shared;
  const commands = useResourceEditorCommands(shared);
  const sectionId = useId();
  const sections = presetSections(model.program);
  const isNative = isNativeCreativeProgram(model.program);
  const changedPaths = useMemo(
    () => (state.dirty ? changedValuePaths(state.document.baseModel, model) : []),
    [state.dirty, state.document.baseModel, model]
  );
  const changes = state.dirty
    ? presetChanges(sections, changedPaths, [
        ...Object.keys(state.local.rawFields),
        ...state.local.unappliedFields,
      ])
    : [];
  const [section, selectSection] = useStudioSection(
    isNative ? 'native-prompt' : 'prompt',
    sections.map((item) => item.id),
    isNative ? 'philosophy' : 'blocks',
    !!initialPreset
  );
  const sectionOf = presetChangeSection(sections);
  const codeBases = useCodeFieldBases(state.document.baseModel, model, state.dirty, sectionOf);
  const [reveal, setReveal] = useState<EditorReveal | null>(null);
  const revealEpoch = useRef(0);
  const anchor = useResourceAnchor('prompt-preset', state.document.targetId);
  const base: PromptPreset | null = state.document.targetId
    ? {
        ...(state.document.baseModel as PromptEditModel),
        id: state.document.targetId,
        revision: state.document.baseRevision!,
      }
    : null;
  const draft = {
    ...model,
    base,
    source: base ? keyOf(base) : session.options.editorKey.split(':').at(-1)!,
    dirty: state.dirty,
  };
  const [placing, setPlacing] = useState(false);
  const [cloningNative, setCloningNative] = useState(false);
  const busy = state.saving || placing || cloningNative;
  const canCloneNative =
    !isNative &&
    !!base &&
    role === 'main' &&
    Boolean(library.promptPresets?.find((item) => item.id === base.id)?.phemeBuiltin);
  const pendingTemplate = state.local.unappliedFields.length > 0;
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const presets = [
    ...new Map(
      [...(library.promptPresets ?? []), ...localPresets]
        .sort((a, b) => a.revision - b.revision)
        .map((item) => [item.id, item])
    ).values(),
  ];
  const dirty = [...cache.current.values()].some((session) => {
    const state = session.snapshot();
    return state.dirty || state.creationPending;
  });
  useEffect(() => {
    onDirtyChange?.(dirty || busy);
  }, [dirty, busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    const document = session.snapshot().document;
    const latest = [...(library.promptPresets ?? []), ...localPresets].find(
      (item) => item.id === document.targetId && item.revision > (document.baseRevision ?? 0)
    );
    if (latest && document.baseRevision !== null)
      void session.refresh().catch((cause) => setError(toUiMessage(cause)));
  }, [session, library.promptPresets, localPresets]);
  const edit = (
    action: Partial<PromptEditModel> | ((current: PromptEditModel) => PromptEditModel)
  ) => {
    setModel((current) =>
      typeof action === 'function' ? action(current) : { ...current, ...action }
    );
    setError(null);
    setStatus(null);
  };
  function choose(source: string) {
    if (pendingTemplate || busy) return;
    const preset = presets.find((item) => item.role === role && keyOf(item) === source);
    const key = preset ? `prompt-preset:${preset.id}` : `new:prompt-preset:${role}:${source}`;
    let next = cache.current.get(key);
    if (!next) {
      next = createSession(role, source === 'new' ? null : preset);
      cache.current.set(next.editorKey, next);
    }
    setSelectedSessions((current) => ({ ...current, [role]: next }));
    setError(null);
    setStatus(null);
  }
  async function save(update: boolean) {
    if (
      busy ||
      !state.ready ||
      (!state.creationPending && (!model.title.trim() || (update && !base)))
    )
      return false;
    setError(null);
    setStatus(null);
    try {
      const previousKey = session.editorKey;
      const result = state.creationPending
        ? await session.save()
        : await session.save(
            {
              ...model,
              title: model.title.trim(),
              program: validateMainWritingProgram(model.program, model.role, { editable: true }),
            } satisfies PromptEditModel,
            { copy: !update && !!base }
          );
      const accepted = result.saved as PromptPreset;
      cache.current.delete(previousKey);
      cache.current.set(session.editorKey, session);
      setLocalPresets((current) => [
        ...current.filter((item) => item.id !== accepted.id),
        accepted,
      ]);
      setStatus('프롬프트를 저장했어요.');
      setPlacing(true);
      const warnings: string[] = [];
      try {
        const placed = await onSaved?.(
          accepted,
          result.creationIntent,
          result.creationOrganizationRevision ?? null
        );
        if (placed === false)
          warnings.push(`프롬프트는 저장됐지만 폴더에 배치하지 못했어요. ${''}`);
      } catch (caught) {
        warnings.push(`프롬프트는 저장됐지만 폴더에 배치하지 못했어요. ${toUiMessage(caught)}`);
      }
      try {
        await reload?.();
      } catch (caught) {
        warnings.push(
          `프롬프트는 저장됐지만 목록을 다시 불러오지 못했어요. ${toUiMessage(caught)}`
        );
      }
      if (warnings.length) {
        const warning =
          warnings.length === 1
            ? warnings[0]
            : `${warnings[0]}
${warnings[1]}`;
        setError(warning);
        onError(warning);
      }
      return !session.snapshot().dirty;
    } catch (caught) {
      requestResourceConflictReview(session);
      setError(toUiMessage(caught));
      return false;
    } finally {
      setPlacing(false);
    }
  }
  async function cloneToNative() {
    if (!base || !canCloneNative || busy || draft.dirty || pendingTemplate) return;
    setCloningNative(true);
    setError(null);
    setStatus(null);
    try {
      const created = (await callEndpoint(promptEndpoints.cloneNativePreset, {
        id: base.id,
      })) as PromptPreset;
      setLocalPresets((current) => [...current.filter((item) => item.id !== created.id), created]);
      try {
        await onSaved?.(created, true, null);
      } catch {
        // Non-blocking folder placement notice.
      }
      try {
        await reload?.();
      } catch {
        // Reload failure handled on next list refresh.
      }
      if (onOpenPreset) {
        onOpenPreset(created);
      } else {
        const nextSession = createSession('main', created);
        cache.current.set(nextSession.editorKey, nextSession);
        setSelectedSessions((current) => ({ ...current, main: nextSession }));
        setStatus('네이티브 프리셋으로 복제했어요.');
      }
    } catch (caught) {
      setError(toUiMessage(caught));
    } finally {
      setCloningNative(false);
    }
  }
  const saveButton = useRef<HTMLButtonElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const titleErrorId = useId();
  const [titleTouched, setTitleTouched] = useState(false);
  const titleMissing = !state.creationPending && !draft.title.trim();
  const titleError = titleMissing && titleTouched;
  const editorRoot = useRef<HTMLElement>(null);
  const requestTitle = () => {
    setTitleTouched(true);
    titleField.current?.focus();
  };
  useShortcut('editor.save', requestTitle, { scope: editorRoot, active: titleMissing });
  useEditorSaveCommand(session, () => {
    if (titleMissing) {
      requestTitle();
      return Promise.resolve(false);
    }
    if (
      [...cache.current.values()].some(
        (other) => other !== session && (other.snapshot().dirty || other.snapshot().creationPending)
      )
    )
      throw new UiError('다른 역할이나 프리셋에도 미저장 초안이 있어요.');
    return save(!!base);
  });
  if (!state.ready) return <ResourceEditorStatus value={shared} />;
  const saveActions = (
    <div className="prompt-save-actions">
      <div className="prompt-save-buttons">
        <SaveButton
          ref={saveButton}
          type="button"
          label={state.creationPending ? '이전 요청 확인' : '프롬프트 저장'}
          text={state.creationPending ? '이전 요청 확인' : undefined}
          aria-busy={busy}
          disabled={
            busy ||
            (!state.creationPending && (!draft.title.trim() || (!!draft.base && !draft.dirty)))
          }
          className="primary native-editor-save"
          onClick={() => void save(!!draft.base)}
        />
        {draft.base && (
          <ActionMenu label={'프롬프트 관리'} className="prompt-management-menu">
            <PreviousVersionAction
              commands={commands}
              subject={draft.title}
              sections={(paths) => presetChanges(sections, paths)}
              sectionOf={sectionOf}
            />
            <div className="action-menu-group">
              <button
                type="button"
                className="secondary"
                disabled={busy || state.creationPending || !draft.title.trim()}
                onClick={() => void save(false)}
              >
                <CopyIcon size={18} aria-hidden="true" />
                {'사본으로 저장'}
              </button>
              {canCloneNative && (
                <button
                  type="button"
                  className="secondary"
                  data-testid="clone-native-preset-editor-action"
                  disabled={busy || draft.dirty || pendingTemplate}
                  onClick={() => void cloneToNative()}
                >
                  <CopyIcon size={18} aria-hidden="true" />
                  {'네이티브 프리셋으로 복제'}
                </button>
              )}
              {!isNative && (
                <>
                  <UifumiOpenButton
                    kind="prompt-preset"
                    id={draft.base.id}
                    title={draft.base.title}
                    disabled={busy || draft.dirty || pendingTemplate}
                  />
                  <RisuExportButton
                    kind="prompt-presets"
                    id={draft.base.id}
                    revision={draft.base.revision}
                    title={draft.base.title}
                    disabled={busy || draft.dirty || pendingTemplate}
                    onError={setExportError}
                  />
                </>
              )}
            </div>
            <div className="action-menu-group">
              <DeleteButton
                endpoint={deletionEndpoints.deletePromptPreset}
                params={{ id: draft.base.id }}
                revision={draft.base.revision}
                title={draft.base.title}
                label={'프롬프트 삭제'}
                disabled={busy}
                onError={onError}
                onDeleted={async () => {
                  const removed = draft.base!.id;
                  setLocalPresets((current) => current.filter((item) => item.id !== removed));
                  for (const [key, cached] of cache.current) {
                    if (cached.snapshot().document.targetId === removed) cache.current.delete(key);
                  }
                  setSelectedSessions(
                    (current) =>
                      Object.fromEntries(
                        roles.map((role) => {
                          if (current[role].snapshot().document.targetId !== removed)
                            return [role, current[role]];
                          const next = createSession(role);
                          cache.current.set(next.editorKey, next);
                          return [role, next];
                        })
                      ) as Record<PromptRole, ResourceEditorSession>
                  );
                  await reload?.();
                  setStatus('프롬프트를 삭제했어요.');
                }}
              />
            </div>
          </ActionMenu>
        )}
      </div>
    </div>
  );
  const metadata = (
    <div className="prompt-metadata-fields">
      <div className="prompt-editor-row">
        <label>
          {'역할'}
          <select
            aria-label={'프롬프트 역할'}
            disabled={busy || pendingTemplate || !!initialPreset || isNative}
            value={role}
            onChange={(event) => {
              setRole(event.target.value as PromptRole);
              setError(null);
              setStatus(null);
            }}
          >
            <option value="main">{'창작'}</option>
            <option value="translation">{'번역'}</option>
          </select>
        </label>
        {initialPreset === undefined && (
          <label>
            {'불러올 프롬프트'}
            <select
              aria-label={'불러올 프롬프트'}
              disabled={busy || pendingTemplate}
              value={draft.source === 'builtin' || draft.source === 'new' ? '' : draft.source}
              onChange={(event) => choose(event.target.value)}
            >
              <option value="" disabled>
                {'저장된 프롬프트 선택'}
              </option>
              {presets
                .filter((item) => item.role === role)
                .map((item) => (
                  <option key={keyOf(item)} value={keyOf(item)}>
                    {item.title}
                  </option>
                ))}
              {draft.base && !presets.some((item) => keyOf(item) === draft.source) && (
                <option value={draft.source}>{`${draft.title}, 편집 중`}</option>
              )}
            </select>
          </label>
        )}
        {initialPreset === undefined && (
          <button
            type="button"
            className="secondary"
            disabled={busy || pendingTemplate}
            onClick={() => choose('new')}
          >
            {'새 프롬프트 생성'}
          </button>
        )}
      </div>
    </div>
  );
  return (
    <ResourceEditorProvider value={shared} saveButton={saveButton}>
      <section
        ref={editorRoot}
        className="prompt-editor"
        data-testid="prompt-editor"
        aria-label={'전체 프롬프트 편집'}
      >
        <EditorStudio
          label={'프리셋 편집 영역'}
          sections={sections}
          changed={changes}
          value={section}
          onSelect={selectSection}
          idPrefix={sectionId}
          header={
            <div className="prompt-editor-heading">
              {heading}
              <div className="editor-title">
                <h2 ref={headingRef} tabIndex={-1} className="editor-title-field">
                  <input
                    ref={titleField}
                    aria-label={'프롬프트 이름'}
                    aria-invalid={titleError || undefined}
                    aria-describedby={titleError ? titleErrorId : undefined}
                    placeholder={'프롬프트 이름'}
                    required
                    maxLength={160}
                    disabled={busy}
                    value={draft.title}
                    onChange={(event) => {
                      setTitleTouched(true);
                      edit({ title: event.target.value });
                    }}
                  />
                </h2>
                {titleError && (
                  <small id={titleErrorId} className="editor-title-error" role="alert">
                    {'이름을 입력해 주세요.'}
                  </small>
                )}
              </div>
              <ResourceEditorActions
                value={shared}
                commands={commands}
                hideSyncError
                changes={
                  <EditorChanges
                    commands={commands}
                    changes={changes}
                    current={model}
                    subject={draft.title}
                    sectionOf={sectionOf}
                    save={{
                      run: () => {
                        if (titleMissing) {
                          setTitleTouched(true);
                          return Promise.resolve(false);
                        }
                        return save(!!draft.base);
                      },
                      label: '프롬프트 저장',
                      disabled: busy || state.creationPending,
                      error: titleMissing ? '이름을 입력해 주세요.' : error,
                    }}
                    onReveal={(target) => {
                      selectSection(target.section);
                      setReveal({
                        section: target.section,
                        item: target.item,
                        field: target.field,
                        range: { from: target.offset ?? 0, to: target.offset ?? 0 },
                        epoch: ++revealEpoch.current,
                      });
                    }}
                  />
                }
              />
              {saveActions}
              {headingTrailing}
            </div>
          }
          notice={
            <>
              <RestoredVersionNotice commands={commands} />
              {canCloneNative && (
                <div className="native-preset-fork-banner">
                  <span>
                    {
                      '이 프리셋은 내장 Phēmē 원본이에요. 네이티브 프리셋으로 복제하면 문구와 집필 방식을 자유롭게 편집해도 의미론적 창작 엔진이 그대로 유지돼요.'
                    }
                  </span>
                  <button
                    type="button"
                    className="secondary"
                    data-testid="clone-native-preset-banner-button"
                    disabled={busy || draft.dirty || pendingTemplate}
                    onClick={() => void cloneToNative()}
                  >
                    <CopyIcon size={16} aria-hidden="true" />
                    {'네이티브 프리셋으로 복제'}
                  </button>
                </div>
              )}
              <DismissibleError error={exportError} onDismiss={() => setExportError(null)} />
            </>
          }
        >
          <fieldset className="prompt-editor-fields" disabled={busy}>
            {initialPreset === undefined && metadata}
            <fieldset className="prompt-composer-frame">
              <CodeFieldBaseContext value={codeBases}>
                {isNativeCreativeProgram(draft.program) ? (
                  <NativeCreativePresetEditor
                    key={`${role}:${session.options.editorKey}`}
                    program={draft.program}
                    values={model.values}
                    onValuesChange={(values) => edit({ values })}
                    metadata={initialPreset !== undefined ? metadata : undefined}
                    onChange={(program) =>
                      edit((current) => ({
                        ...current,
                        program,
                        values: reconcilePromptValues(program, current.values).values,
                      }))
                    }
                  />
                ) : (
                  <NativeRisuPresetEditor
                    key={`${role}:${session.options.editorKey}`}
                    reveal={reveal}
                    anchor={anchor}
                    onSelect={selectSection}
                    idPrefix={sectionId}
                    program={draft.program}
                    metadata={initialPreset !== undefined ? metadata : undefined}
                    values={model.values}
                    onValuesChange={(values) => edit({ values })}
                    onChange={(program) =>
                      edit((current) => ({
                        ...current,
                        program,
                        values: reconcilePromptValues(program, current.values).values,
                      }))
                    }
                  />
                )}
              </CodeFieldBaseContext>
            </fieldset>
          </fieldset>
          <TransientNotice content={busy ? null : status} />
          <DismissibleError error={error} onDismiss={() => setError(null)} />
        </EditorStudio>
      </section>
    </ResourceEditorProvider>
  );
}
