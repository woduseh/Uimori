import { deletionEndpoints } from '#contracts';
import { toUiMessage } from '../../lib/api-errors.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  createEmptyNativeCreativeProgram,
  createEmptyNativeTranslationProgram,
  isNativeCreativeProgram,
  isNativePromptProgram,
  isNativeTranslationProgram,
  validateMainWritingProgram,
} from '../../../core/native-creative-program.js';
import { DismissibleError } from '../../ui/DismissibleError.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { EditorStudio, useStudioSection } from './EditorStudio.js';
import { presetChangeSection, presetChanges, presetSections } from './studio-sections.js';
import { EditorChanges, PreviousVersionAction, RestoredVersionNotice } from './EditorChanges.js';
import { changedValuePaths } from './editor-values.js';
import type { EditorReveal } from '../../ui/code-field-reveal.js';
import { CopyIcon } from '../../ui/ui-icons.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { useShortcut } from '../../lib/shortcuts.js';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { NativeCreativePresetEditor } from './NativeCreativePresetEditor.js';
import { NativeRisuPresetEditor } from './NativeRisuPresetEditor.js';
import { NativeTranslationPresetEditor } from './NativeTranslationPresetEditor.js';
import { useResourceAnchor } from './resource-anchor.js';
import { ResourceExportButton } from './ResourceExportButton.js';
import { RisuExportButton } from './RisuExportButton.js';
import { UifumiOpenButton } from './UifumiOpenButton.js';
import type { Library, PromptPreset, PromptRole } from '../../../core/product.js';
import { reconcilePromptValues } from '../../../core/risu-prompt.js';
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

type Props = {
  heading?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
  headingTrailing?: ReactNode;
  initialRole?: PromptRole;
  initialPreset: PromptPreset | null;
  onSaved?: (
    preset: PromptPreset,
    created: boolean,
    creationOrganizationRevision: number | null
  ) => Promise<boolean>;
  onDeleted?: () => void;
  library: Library;
  reload?: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
};

function createSession(role: PromptRole, preset: PromptPreset | null) {
  return new ResourceEditorSession({
    editorKey: preset ? `prompt-preset:${preset.id}` : `new:prompt-preset:${role}:new-native`,
    kind: 'prompt-preset',
    targetId: preset?.id ?? null,
    initialModel: preset
      ? editableResource('prompt-preset', preset)
      : {
          title: '',
          role,
          program:
            role === 'translation'
              ? createEmptyNativeTranslationProgram()
              : createEmptyNativeCreativeProgram('novel'),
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
  onSaved,
  onDeleted,
  library,
  reload,
  onError,
  onDirtyChange,
}: Props) {
  const [role, setRole] = useState<PromptRole>(initialRole);
  const [session, setSession] = useState<ResourceEditorSession>(() =>
    createSession(initialRole, initialPreset)
  );
  const shared = useResourceEditor<PromptEditModel>(session);
  const { model, state, setModel } = shared;
  const commands = useResourceEditorCommands(shared);
  const sectionId = useId();
  const sections = presetSections(model.program);
  const isNative = isNativePromptProgram(model.program);
  const studioStorageKey = isNativeCreativeProgram(model.program)
    ? 'native-prompt'
    : isNativeTranslationProgram(model.program)
      ? 'native-translation-prompt'
      : 'prompt';
  const defaultSection = isNativeCreativeProgram(model.program)
    ? 'philosophy'
    : isNativeTranslationProgram(model.program)
      ? 'translation-principles'
      : 'blocks';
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
    studioStorageKey,
    sections.map((item) => item.id),
    defaultSection,
    !!initialPreset
  );
  const sectionOf = presetChangeSection(sections);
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
    dirty: state.dirty,
  };
  const [placing, setPlacing] = useState(false);
  const busy = state.saving || placing;
  const pendingTemplate = state.local.unappliedFields.length > 0;
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => {
    onDirtyChange?.(state.dirty || busy);
  }, [state.dirty, busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    const document = session.snapshot().document;
    const latest = (library.promptPresets ?? []).find(
      (item) => item.id === document.targetId && item.revision > (document.baseRevision ?? 0)
    );
    if (latest && document.baseRevision !== null)
      void session.refresh().catch((cause) => setError(toUiMessage(cause)));
  }, [session, library.promptPresets]);
  const edit = (
    action: Partial<PromptEditModel> | ((current: PromptEditModel) => PromptEditModel)
  ) => {
    setModel((current) =>
      typeof action === 'function' ? action(current) : { ...current, ...action }
    );
    setError(null);
    setStatus(null);
  };
  async function save(update: boolean) {
    if (busy || !state.ready || !model.title.trim() || (update && !base)) return false;
    setError(null);
    setStatus(null);
    try {
      const result = await session.save(
        {
          ...model,
          title: model.title.trim(),
          program: validateMainWritingProgram(model.program, model.role, { editable: true }),
        } satisfies PromptEditModel,
        { copy: !update && !!base }
      );
      const accepted = result.saved as PromptPreset;
      setStatus('프롬프트를 저장했어요.');
      setPlacing(true);
      const warnings: string[] = [];
      try {
        const placed = await onSaved?.(
          accepted,
          result.created,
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
      if (update) requestResourceConflictReview(session);
      setError(toUiMessage(caught));
      return false;
    } finally {
      setPlacing(false);
    }
  }
  const saveButton = useRef<HTMLButtonElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const titleErrorId = useId();
  const [titleTouched, setTitleTouched] = useState(false);
  const titleMissing = !draft.title.trim();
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
    return save(!!base);
  });
  if (!state.ready) return <ResourceEditorStatus value={shared} />;
  const saveActions = (
    <div className="prompt-save-actions">
      <div className="prompt-save-buttons">
        <SaveButton
          ref={saveButton}
          type="button"
          label="프롬프트 저장"
          aria-busy={busy}
          disabled={busy || !draft.title.trim() || (!!draft.base && !draft.dirty)}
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
                disabled={busy || !draft.title.trim()}
                onClick={() => void save(false)}
              >
                <CopyIcon size={18} aria-hidden="true" />
                {'사본으로 저장'}
              </button>
              <ResourceExportButton
                kind="prompt-preset"
                id={draft.base.id}
                disabled={busy || draft.dirty || pendingTemplate}
                onError={setExportError}
              />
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
                title={draft.base.title}
                label={'프롬프트 삭제'}
                disabled={busy}
                onError={onError}
                onDeleted={async () => {
                  await reload?.();
                  if (onDeleted) {
                    onDeleted();
                    return;
                  }
                  setSession(createSession(role, null));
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
            disabled={busy || pendingTemplate || !!base}
            value={role}
            onChange={(event) => {
              const nextRole = event.target.value as PromptRole;
              setRole(nextRole);
              setSession(createSession(nextRole, null));
              setError(null);
              setStatus(null);
            }}
          >
            <option value="main">{'창작'}</option>
            <option value="translation">{'번역'}</option>
          </select>
        </label>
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
                      disabled: busy,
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
              <DismissibleError error={exportError} onDismiss={() => setExportError(null)} />
            </>
          }
        >
          <fieldset className="prompt-editor-fields" disabled={busy}>
            <fieldset className="prompt-composer-frame">
              {isNativeCreativeProgram(draft.program) ? (
                <NativeCreativePresetEditor
                  key={`${role}:${session.options.editorKey}`}
                  program={draft.program}
                  values={model.values}
                  onValuesChange={(values) => edit({ values })}
                  metadata={metadata}
                  onChange={(program) =>
                    edit((current) => ({
                      ...current,
                      program,
                      values: reconcilePromptValues(program, current.values).values,
                    }))
                  }
                />
              ) : isNativeTranslationProgram(draft.program) ? (
                <NativeTranslationPresetEditor
                  key={`${role}:${session.options.editorKey}`}
                  program={draft.program}
                  values={model.values}
                  onValuesChange={(values) => edit({ values })}
                  metadata={metadata}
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
                  metadata={metadata}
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
            </fieldset>
          </fieldset>
          <TransientNotice content={busy ? null : status} />
          <DismissibleError error={error} onDismiss={() => setError(null)} />
        </EditorStudio>
      </section>
    </ResourceEditorProvider>
  );
}
