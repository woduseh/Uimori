import { resourceEditorEndpoints as endpoints } from '#contracts';
import { ApiError, callEndpoint, definiteRejection, libraryChangedKey } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { UiError } from '../../lib/ui-error.js';
import { isNativeWorkContent } from '../../../core/content-model.js';
import { pruneNativeWorkEntityId, pruneNativeWorkEpistemicId } from '../../../core/native-work.js';
import { normalizeLegacyWorkPolicy } from '../../../core/native-work-policy-compat.js';
import {
  editableResource,
  type ResourceKind,
  type ResourceModel,
  type SavedResource,
  type ResourceSaveResult,
} from '../../../core/resource-editing.js';
import {
  readRecovery,
  writeRecovery,
  deleteRecoveryIfToken,
  type RecoveryBuffer,
} from './editor-recovery.js';
import { sameEditorValue } from './editor-values.js';
import { readOptionalStorage, writeOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { promptWorkspaceChange } from '../../lib/live-frames.js';
import { announceLocalChange } from '../../lib/live-stream.js';

export type EditorBuffer = {
  model: ResourceModel;
  rawFields: Record<string, string>;
  unappliedFields: string[];
};
export type EditorDocument = {
  targetId: string | null;
  baseRevision: number | null;
  baseModel: ResourceModel;
};
export type EditorState = {
  document: EditorDocument;
  local: EditorBuffer;
  ready: boolean;
  dirty: boolean;
  saving: boolean;
  autosavePending: boolean;
  error: string | null;
  conflict: boolean;
  recovery: 'none' | 'pending' | 'saved' | 'failed';
  restoreVersion: number;
};

function recoveredEditorModel(model: ResourceModel): ResourceModel {
  if (!isNativeWorkContent(model)) return model;
  const work = normalizeLegacyWorkPolicy(model.work) as typeof model.work;
  return work === model.work ? model : { ...model, work };
}

type EditorOptions = {
  editorKey: string;
  kind: ResourceKind;
  targetId: string | null;
  initialModel: ResourceModel;
  /** Only for a model fetched for this opening, never for a cached preview. */
  initialRevision?: number;
};

export class ResourceEditorSession {
  private state: EditorState;
  private readonly listeners = new Set<() => void>();
  private opening: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private recoveryWrites = Promise.resolve();
  private readonly recoveryTokens = new Map<string, string>();
  // When an older draft is recovered the current manuscript is known, but
  // the manuscript that draft was based on is not.
  private recoveredRevision: number | null | undefined;
  private generation = 0;
  private loadVersion = 0;
  private readonly preparations = new Map<string, (model: ResourceModel) => ResourceModel>();
  private disposed = false;
  private writing: Promise<void> | null = null;
  private _lastUndoGraphNotUndone = false;
  get lastUndoGraphNotUndone() {
    return this._lastUndoGraphNotUndone;
  }
  readonly options: EditorOptions;
  constructor(options: EditorOptions) {
    this.options = options;
    this.state = {
      document: {
        targetId: options.targetId,
        baseRevision: null,
        baseModel: options.initialModel,
      },
      local: { model: options.initialModel, rawFields: {}, unappliedFields: [] },
      ready: false,
      dirty: false,
      saving: false,
      autosavePending: false,
      error: null,
      conflict: false,
      recovery: 'none',
      restoreVersion: 0,
    };
  }
  get editorKey() {
    const id = this.state.document.targetId;
    return id ? `${this.options.kind}:${id}` : this.options.editorKey;
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private emit(update: Partial<EditorState>) {
    this.state = { ...this.state, ...update };
    for (const listener of this.listeners) listener();
  }
  private isDirty(local: EditorBuffer, baseline = this.state.document.baseModel) {
    return Object.keys(local.rawFields).length > 0 || !sameEditorValue(local.model, baseline);
  }
  private adopt(model: ResourceModel, targetId: string | null, revision: number | null) {
    this.generation++;
    this.recoveredRevision = undefined;
    this.emit({
      local: { model, rawFields: {}, unappliedFields: [] },
      document: { targetId, baseRevision: revision, baseModel: model },
      ready: true,
      dirty: false,
      autosavePending: false,
      conflict: false,
      error: null,
      recovery: 'none',
      restoreVersion: this.state.restoreVersion + 1,
    });
  }
  private target() {
    return { kind: this.options.kind, id: this.state.document.targetId ?? '' };
  }
  private readTarget() {
    return callEndpoint(endpoints.readResource, this.target()) as Promise<SavedResource>;
  }
  open(): Promise<void> {
    this.disposed = false;
    if (this.opening) return this.opening;
    const load = ++this.loadVersion;
    this.opening = (async () => {
      try {
        const { targetId, initialRevision } = this.options;
        const saved = targetId && initialRevision === undefined ? await this.readTarget() : null;
        if (this.disposed || load !== this.loadVersion) return;
        let recovered: RecoveryBuffer<ResourceModel> | undefined;
        let recoveryFailed = false;
        try {
          recovered = await readRecovery<ResourceModel>(this.editorKey);
          // Older tabs also kept a frozen creation request. Prefer any newer draft,
          // and recover a lone request as editable text without ever sending it.
          const scope = readOptionalStorage('session', storageKeys.editorTabScope);
          if (scope) {
            const key = `resource-creation:${this.options.editorKey}:${scope}`;
            const legacy = await readRecovery<{ model: ResourceModel }>(key);
            if (legacy?.token && legacy.model?.model) {
              if (!recovered?.token) {
                recovered = { ...legacy, model: legacy.model.model };
                await writeRecovery(this.editorKey, recovered);
              }
              await deleteRecoveryIfToken(key, legacy.token);
            }
          }
        } catch {
          recoveryFailed = true;
        }
        if (this.disposed || load !== this.loadVersion) return;
        this.adopt(
          saved ? editableResource(this.options.kind, saved) : this.options.initialModel,
          targetId,
          saved?.revision ?? initialRevision ?? null
        );
        if (recovered?.token) {
          this.recoveryTokens.set(this.editorKey, recovered.token);
          const local = {
            model: recoveredEditorModel(recovered.model),
            rawFields: recovered.rawFields,
            unappliedFields: [],
          };
          const dirty = this.isDirty(local);
          const conflict = dirty && recovered.revision !== this.state.document.baseRevision;
          if (conflict) this.recoveredRevision = recovered.revision;
          this.emit({
            local,
            dirty,
            conflict,
            recovery: dirty ? 'saved' : 'none',
            restoreVersion: this.state.restoreVersion + 1,
          });
        } else if (recoveryFailed) this.emit({ recovery: 'failed' });
      } catch (error) {
        if (!this.disposed && load === this.loadVersion) {
          this.opening = null;
          this.emit({ error: toUiMessage(error) });
        }
        throw error;
      }
    })();
    return this.opening;
  }
  private queueRecovery(remove = false, key = this.editorKey) {
    clearTimeout(this.timer);
    const generation = this.generation;
    const value =
      remove || !this.state.dirty
        ? undefined
        : {
            token: crypto.randomUUID(),
            revision:
              this.recoveredRevision === undefined
                ? this.state.document.baseRevision
                : this.recoveredRevision,
            model: this.state.local.model,
            rawFields: this.state.local.rawFields,
          };
    this.recoveryWrites = this.recoveryWrites
      .catch(() => {})
      .then(async () => {
        if (value) {
          await writeRecovery(key, value);
          this.recoveryTokens.set(key, value.token);
        } else {
          const token = this.recoveryTokens.get(key);
          if (token) {
            await deleteRecoveryIfToken(key, token);
            this.recoveryTokens.delete(key);
          }
        }
      })
      .then(
        () => {
          if (generation === this.generation && key === this.editorKey)
            this.emit({ recovery: value ? 'saved' : 'none' });
        },
        () => {
          if (generation === this.generation && key === this.editorKey)
            this.emit({ recovery: 'failed' });
        }
      );
    return this.recoveryWrites;
  }
  private change(local: EditorBuffer) {
    if (!this.state.ready || this.disposed) return;
    const dirty = this.isDirty(local);
    this.generation++;
    this.emit({ local, dirty, autosavePending: dirty, recovery: 'pending' });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.queueRecovery(), 350);
  }
  setModel(action: ResourceModel | ((current: ResourceModel) => ResourceModel)) {
    const model = typeof action === 'function' ? action(this.state.local.model) : action;
    if (sameEditorValue(model, this.state.local.model)) return;
    this.change({ ...this.state.local, model });
  }
  setField(path: string, value: string | undefined) {
    if (this.state.local.rawFields[path] === value) return;
    const rawFields = { ...this.state.local.rawFields };
    if (value === undefined) delete rawFields[path];
    else rawFields[path] = value;
    this.change({ ...this.state.local, rawFields });
  }
  pendingField(path: string, pending: boolean) {
    if (this.state.local.unappliedFields.includes(path) === pending) return;
    this.emit({
      local: {
        ...this.state.local,
        unappliedFields: pending
          ? [...this.state.local.unappliedFields, path]
          : this.state.local.unappliedFields.filter((item) => item !== path),
      },
    });
  }
  prepareOnSave(path: string, prepare: (model: ResourceModel) => ResourceModel) {
    this.preparations.set(path, prepare);
    return () => {
      this.preparations.delete(path);
    };
  }
  private prepared(model: ResourceModel): ResourceModel {
    for (const prepare of this.preparations.values()) model = prepare(model);
    if (this.state.local.unappliedFields.some((path) => !this.preparations.has(path)))
      throw new UiError(
        '입력한 문법에 오류가 없는지 확인해 주세요. 작성한 내용은 그대로 유지돼요.'
      );
    return model;
  }
  captureForHelper() {
    const state = this.state;
    if (!state.ready) return null;
    const document = state.document;
    const model =
      state.dirty || !document.targetId
        ? structuredClone(this.prepared(state.local.model))
        : undefined;
    return {
      kind: this.options.kind,
      targetId: document.targetId,
      revision: document.baseRevision,
      title:
        model && 'title' in model
          ? model.title
          : 'title' in state.local.model
            ? state.local.model.title
            : '기본 프롬프트',
      source: model ? ('unsaved' as const) : ('saved' as const),
      ...(model ? { model } : {}),
    };
  }
  async flush() {
    await this.open();
    await this.queueRecovery();
  }
  syncExternalRevision(
    _nextRevision: number,
    options?: { deletedEntityId?: string; deletedEpistemicId?: string }
  ) {
    if (!this.state.ready || this.disposed || this.state.document.baseRevision === null) {
      return Promise.resolve();
    }
    let nextBaseModel = this.state.document.baseModel;
    let nextLocalModel = this.state.local.model;
    const deletedEntityId = options?.deletedEntityId;
    if (deletedEntityId) {
      if (isNativeWorkContent(nextBaseModel)) {
        const prunedBase = pruneNativeWorkEntityId(nextBaseModel.work, deletedEntityId);
        if (prunedBase.changed) nextBaseModel = { ...nextBaseModel, work: prunedBase.work };
      }
      if (isNativeWorkContent(nextLocalModel)) {
        const prunedLocal = pruneNativeWorkEntityId(nextLocalModel.work, deletedEntityId);
        if (prunedLocal.changed) nextLocalModel = { ...nextLocalModel, work: prunedLocal.work };
      }
    }
    const deletedEpistemicId = options?.deletedEpistemicId;
    if (deletedEpistemicId) {
      if (isNativeWorkContent(nextBaseModel)) {
        const prunedBase = pruneNativeWorkEpistemicId(nextBaseModel.work, deletedEpistemicId);
        if (prunedBase.changed) nextBaseModel = { ...nextBaseModel, work: prunedBase.work };
      }
      if (isNativeWorkContent(nextLocalModel)) {
        const prunedLocal = pruneNativeWorkEpistemicId(nextLocalModel.work, deletedEpistemicId);
        if (prunedLocal.changed) nextLocalModel = { ...nextLocalModel, work: prunedLocal.work };
      }
    }
    if (
      nextBaseModel !== this.state.document.baseModel ||
      nextLocalModel !== this.state.local.model
    ) {
      const local =
        nextLocalModel === this.state.local.model
          ? this.state.local
          : { ...this.state.local, model: nextLocalModel };
      const dirty = this.isDirty(local, nextBaseModel);
      this.emit({
        document: {
          ...this.state.document,
          baseModel: nextBaseModel,
        },
        local,
        dirty,
      });
    }
    return this.refresh();
  }
  async refresh() {
    if (this.disposed) return;
    await this.open();
    let saved: SavedResource;
    for (;;) {
      while (this.writing) await this.writing;
      if (this.disposed || !this.state.document.targetId) return;
      const load = this.loadVersion;
      saved = await this.readTarget();
      if (this.disposed) return;
      if (!this.writing && load === this.loadVersion) break;
    }
    if (saved.revision <= (this.state.document.baseRevision ?? 0)) return;
    const savedModel = editableResource(this.options.kind, saved);
    if (sameEditorValue(savedModel, this.state.document.baseModel)) {
      // A previously recovered draft can still be based on a different manuscript.
      // A graph-only revision cannot prove that it is safe to replace that manuscript.
      if (this.recoveredRevision !== undefined && this.state.dirty) return;
      this.recoveredRevision = undefined;
      this.emit({
        document: { ...this.state.document, baseRevision: saved.revision },
        conflict: false,
      });
      if (this.state.dirty) await this.queueRecovery();
      return;
    }
    if (this.state.dirty) this.emit({ conflict: true });
    else this.adopt(savedModel, this.state.document.targetId, saved.revision);
  }
  async reloadSaved() {
    await this.open();
    if (this.state.saving) return false;
    const load = ++this.loadVersion;
    const generation = this.generation;
    const id = this.state.document.targetId;
    const saved = id ? await this.readTarget() : null;
    if (this.disposed || load !== this.loadVersion || generation !== this.generation) return false;
    this.adopt(
      saved ? editableResource(this.options.kind, saved) : this.options.initialModel,
      id,
      saved?.revision ?? null
    );
    await this.queueRecovery(true);
    return !this.disposed && !this.state.dirty;
  }
  async readSaved() {
    const id = this.state.document.targetId;
    if (!id) return null;
    const saved = await this.readTarget();
    return { revision: saved.revision, model: editableResource(this.options.kind, saved) };
  }
  async readPrevious() {
    if (!this.state.document.targetId) return null;
    try {
      const previous = await callEndpoint(endpoints.readPreviousResource, this.target());
      return { ...previous, model: previous.model as ResourceModel };
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }
  save(model?: ResourceModel, options?: { copy?: boolean }): Promise<ResourceSaveResult> {
    return this.write(() => this.saveNow(model, options));
  }
  private async saveNow(
    model?: ResourceModel,
    options?: { copy?: boolean }
  ): Promise<ResourceSaveResult> {
    await this.open();
    if (this.state.saving) throw new UiError('저장 중이에요.');
    if (this.state.conflict && !options?.copy)
      throw new UiError(
        '저장된 자료가 바뀌었어요. 입력을 복사해 두고 최신 저장본을 불러와 주세요.'
      );
    if (model && !options?.copy) this.setModel(model);
    const creating = !!options?.copy || !this.state.document.targetId;
    let prepared: ResourceModel;
    try {
      prepared = this.prepared(model ?? this.state.local.model);
    } catch (error) {
      this.emit({ error: toUiMessage(error) });
      throw error;
    }
    const document = this.state.document;
    const generation = this.generation;
    const previousKey = this.editorKey;
    this.loadVersion++;
    this.emit({ saving: true, error: null });
    try {
      const result = (await callEndpoint(endpoints.saveResource, {
        kind: this.options.kind,
        id: creating ? null : document.targetId,
        expectedRevision: creating ? undefined : (document.baseRevision ?? undefined),
        model: prepared,
      })) as ResourceSaveResult;
      this.recoveredRevision = undefined;
      const targetId =
        this.options.kind === 'prompt-workspace' ? 'current' : (result.saved as { id: string }).id;
      const savedModel = editableResource(this.options.kind, result.saved);
      if (generation === this.generation) {
        this.adopt(savedModel, targetId, result.saved.revision);
      } else {
        const dirty = this.isDirty(this.state.local, savedModel);
        this.emit({
          document: { targetId, baseRevision: result.saved.revision, baseModel: savedModel },
          dirty,
          autosavePending: dirty,
          conflict: false,
        });
      }
      if (previousKey !== this.editorKey) await this.queueRecovery(true, previousKey);
      await this.queueRecovery();
      this.notifySaved();
      return result;
    } catch (error) {
      const failure =
        creating && !definiteRejection(error)
          ? new UiError(
              '등록 결과를 확인하지 못했어요. 다시 저장하기 전에 서재 목록을 확인해 주세요.',
              { cause: error }
            )
          : error;
      this.emit({
        error: toUiMessage(failure),
        conflict:
          this.state.conflict || (!creating && error instanceof ApiError && error.status === 409),
      });
      if (creating && this.state.dirty) await this.queueRecovery();
      throw failure;
    } finally {
      this.emit({ saving: false });
    }
  }
  private write<T>(work: () => Promise<T>): Promise<T> {
    const running = work();
    const settled = running.then(
      () => {},
      () => {}
    );
    this.writing = settled;
    void settled.then(() => {
      if (this.writing === settled) this.writing = null;
    });
    return running;
  }
  undo() {
    return this.write(() => this.undoNow());
  }
  private async undoNow() {
    if (!this.state.document.targetId || this.state.dirty || this.state.saving)
      throw new UiError('미저장 입력을 먼저 저장하거나 취소해 주세요.');
    const generation = this.generation;
    const load = ++this.loadVersion;
    const result = (await callEndpoint(endpoints.undoResource, {
      ...this.target(),
      expectedRevision: this.state.document.baseRevision ?? 0,
    })) as ResourceSaveResult;
    this._lastUndoGraphNotUndone = Boolean(result.graphNotUndone);
    if (!this.disposed && load === this.loadVersion && generation === this.generation) {
      this.adopt(
        editableResource(this.options.kind, result.saved),
        this.state.document.targetId,
        result.saved.revision
      );
    }
    this.notifySaved();
    return result.saved.revision;
  }
  discard() {
    return this.reloadSaved();
  }
  dispose() {
    this.disposed = true;
    this.loadVersion++;
    clearTimeout(this.timer);
    if (this.state.ready) {
      if (this.state.dirty || this.state.recovery === 'pending') void this.queueRecovery();
    } else this.opening = null;
  }
  private notifySaved() {
    window.dispatchEvent(new Event('uimori-resource-saved'));
    if (this.options.kind !== 'content')
      announceLocalChange(promptWorkspaceChange, { echoed: false });
    writeOptionalStorage('local', libraryChangedKey, String(Date.now()));
  }
}
