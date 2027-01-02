import { compareConnectionDisplayOrder, compareModelDisplayOrder } from '../../core/model-order.js';
import {
  assertContentFormat,
  finalizeContentRecord,
  prepareContentInput,
} from './content-input.js';
import { queueImageCleanup } from '../db/unused-data.js';
import { buildVersionMetadata } from '../db/version-summary.js';
import { saveConnection } from '../providers/provider-connections.js';
import { recordContentProfileEvents } from '../content-profile-events.js';
import { projectNativeRisuPackage } from '../risu/risu-native-projection.js';
import {
  HttpError,
  boolean,
  choice,
  fields,
  number,
  parse,
  record,
  text,
} from '../request-validation.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import { resolveTokenizerProfile } from '../../core/tokenizer-profiles.js';
import { promptWorkspace, validateCombinationOwner } from './prompt-workspace.js';
import {
  combinationOwner,
  comparePromptCombinationDisplayOrder,
  ownsPromptCombination,
} from '../../core/prompt-combinations.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { createDefaultRisuPrompt } from '../../core/prompt-defaults.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  MAX_JUDGMENT_PRICES,
  judgmentPriceKey,
  modelToJudgmentPricing,
  type JudgmentPriceEntry,
  type JudgmentPriceTarget,
} from '../../core/judgment-settings.js';
import { recordPromptWorkspaceUpdate } from './prompt-workspace-events.js';
import type { Store } from '../store.js';
import type { IllustrationPreset } from '../../core/illustration-presets.js';
import type { Palette } from '../../core/theme-palettes.js';
import type { Theme } from '../../core/themes.js';
import {
  VERTEX_GEMINI_DEFAULT_TIMEOUT_MS,
  isGeminiProtocol,
  isJudgmentOnlyProtocol,
  type Content,
  type ContentRef,
  type ModelSnapshot,
  type PromptPreset,
  type SavedPromptCombination,
  type Connection,
  type ModelPreset,
  type Library,
} from '../../core/product.js';
import {
  isProviderSetting,
  SAVED_MODEL_INPUT_KEYS,
  modelPricing,
  validateModelGeneration,
} from '../providers/provider-validation.js';

import { validateMainWritingProgram } from '../../core/creative-preset.js';
import {
  promptControls,
  resolveEditablePromptValues,
  validateEditableRisuPrompt,
} from '../../core/risu-prompt.js';

import type { RisuContent } from '../../core/risu-content.js';
import { resolvePackageModules } from './package-features.js';
import {
  contentImages,
  isAnyNativeContent,
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  type LegacyRisuContent,
} from '../../core/content-model.js';
import { pruneEntityProjectionImagesInTransaction } from './narrative-graph-store.js';
import { AppError, validationAppError } from '../app-errors.js';
import { ValidationError } from '../../core/validation-error.js';

export type ProductKindMap = {
  content: Content;
  'prompt-preset': PromptPreset;
  'prompt-combination': SavedPromptCombination;
  connection: Connection;
  model: ModelPreset;
  theme: Theme;
  palette: Palette;
  'illustration-preset': IllustrationPreset;
};
export type ProductKind = keyof ProductKindMap;
export type HiddenKind = ProductKind | 'asset';
export type ProductKindValue<K extends ProductKind> = Omit<ProductKindMap[K], 'id' | 'revision'> &
  Partial<Pick<ProductKindMap[K], 'id' | 'revision'>>;

type Row = Record<string, any>;
const json = JSON.stringify;
function parseStoredRecord<K extends ProductKind>(_kind: K, body: string): ProductKindMap[K] {
  return parse(body) as ProductKindMap[K];
}
export type ReferenceSource = 'library' | 'preserve';
const PROJECTED_CONTENT_CACHE_LIMIT = 256;

function compactContentForStorage(content: Content): Record<string, unknown> {
  if (!isLegacyRisuContent(content) || !content.package?.nativeRisu)
    return content as unknown as Record<string, unknown>;
  const {
    body: _body,
    lore: _lore,
    starts: _starts,
    identity: _identity,
    variableDefaults: _variableDefaults,
    loreActivation,
    ...restPkg
  } = content.package;
  return {
    ...content,
    text: '',
    __compactRisu: 1,
    package: {
      ...restPkg,
      ...(loreActivation ? { loreActivation: { mode: loreActivation.mode } } : {}),
    },
  };
}

function hydrateStoredContent(raw: Row): Content {
  const { __compactRisu: _compact, ...rest } = raw;
  const pkg = rest.package as RisuContent | undefined;
  if (!pkg?.nativeRisu) return rest as Content;
  const projected = projectNativeRisuPackage(pkg, rest.kind as Content['kind']).pkg;
  return {
    ...(rest as LegacyRisuContent),
    text: projected.body ?? '',
    package: projected,
  };
}

export class ProductStore {
  readonly store: Store;
  private readonly projectedContentCache = new Map<string, Content>();
  constructor(store: Store) {
    this.store = store;
  }
  private parseVersionRow<K extends ProductKind>(kind: K, body: string): ProductKindMap[K] {
    if (kind !== 'content') return parse(body) as ProductKindMap[K];
    return this.parseContent(body) as ProductKindMap[K];
  }
  private parseContent(body: string, forSnapshot = false): Content {
    const parsed = parse(body) as Row;
    // Older backups can contain expanded fields alongside nativeRisu. At execution
    // time the original card remains authoritative, as for compact rows.
    if (!parsed?.__compactRisu && !(forSnapshot && parsed?.package?.nativeRisu))
      return parsed as Content;
    if (this.db.isTransaction) return hydrateStoredContent(parsed);
    const cacheKey = `${String(parsed.id)}:${String(parsed.revision)}`;
    const cached = this.projectedContentCache.get(cacheKey);
    if (cached) return structuredClone(cached);
    const hydrated = hydrateStoredContent(parsed);
    if (this.projectedContentCache.size >= PROJECTED_CONTENT_CACHE_LIMIT) {
      const oldest = this.projectedContentCache.keys().next().value;
      if (oldest !== undefined) this.projectedContentCache.delete(oldest);
    }
    this.projectedContentCache.set(cacheKey, hydrated);
    return structuredClone(hydrated);
  }
  get db() {
    return this.store.db;
  }
  all<K extends ProductKind>(kind: K): ProductKindMap[K][] {
    return (
      this.db
        .prepare(
          isProviderSetting(kind)
            ? 'SELECT body FROM provider_settings v WHERE kind=? AND NOT EXISTS(SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id) ORDER BY id'
            : 'SELECT v.body FROM versions v WHERE kind=? AND NOT EXISTS(SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id) ORDER BY id'
        )
        .all(kind) as Row[]
    ).map((r) =>
      isProviderSetting(kind) ? parseStoredRecord(kind, r.body) : this.parseVersionRow(kind, r.body)
    );
  }
  contentMetadata() {
    return this.db
      .prepare(
        `SELECT v.id, v.revision,
          COALESCE(v.subkind, json_extract(v.body,'$.kind')) AS kind,
          COALESCE(v.title, json_extract(v.body,'$.title')) AS title
        FROM versions v WHERE v.kind='content'
          AND NOT EXISTS(SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id)
        ORDER BY v.id`
      )
      .all() as Pick<Content, 'id' | 'revision' | 'kind' | 'title'>[];
  }
  promptMetadata(): import('../../core/product.js').PromptPresetSummary[] {
    const rows = this.db
      .prepare(
        `
      SELECT v.id AS id,
        v.revision AS revision,
        COALESCE(v.title, json_extract(v.body,'$.title')) AS title,
        COALESCE(v.subkind, json_extract(v.body,'$.role')) AS role,
        json_extract(v.body,'$.program.kind') AS programKind
      FROM versions v WHERE v.kind='prompt-preset'
        AND NOT EXISTS(SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id)
      ORDER BY v.id
    `
      )
      .all() as Row[];
    return rows.map((row) => {
      const programKind: 'risu' | 'native-semantic' | 'native-translation-v1' =
        row.programKind === 'native-semantic'
          ? 'native-semantic'
          : row.programKind === 'native-translation-v1'
            ? 'native-translation-v1'
            : 'risu';
      const semanticCompatible = programKind === 'native-semantic';
      return {
        id: String(row.id),
        revision: Number(row.revision),
        title: String(row.title),
        role: String(row.role) as PromptPreset['role'],
        programKind,
        ...(semanticCompatible ? { semanticCompatible: true } : {}),
      };
    });
  }
  isHidden(kind: HiddenKind, id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM library_hidden WHERE kind=? AND id=?').get(kind, id);
  }
  private liveRevision(kind: ProductKind, id: string): number | undefined {
    const table = isProviderSetting(kind) ? 'provider_settings' : 'versions';
    const row = this.store
      .stmt(`SELECT v.revision FROM ${table} v WHERE v.kind=? AND v.id=?
      AND NOT EXISTS (SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id)`)
      .get(kind, id);
    return row ? Number(row.revision) : undefined;
  }
  isLive(kind: ProductKind, id: string): boolean {
    return this.liveRevision(kind, id) !== undefined;
  }
  assertAvailable(kind: ProductKind, id: string): number {
    const revision = this.liveRevision(kind, id);
    if (revision === undefined) throw new AppError(404, 'LIBRARY_ITEM_DELETED');
    return revision;
  }
  available<K extends ProductKind>(kind: K, id: string): ProductKindMap[K] {
    this.assertAvailable(kind, id);
    return this.stored(kind, id);
  }
  reference<K extends ProductKind>(
    source: ReferenceSource,
    kind: K,
    id: string
  ): ProductKindMap[K] {
    return source === 'preserve' ? this.stored(kind, id) : this.available(kind, id);
  }
  writable<K extends ProductKind>(kind: K, id: string): ProductKindMap[K] {
    if (!this.isLive(kind, id)) throw new AppError(409, 'REVISION_CONFLICT');
    return this.stored(kind, id);
  }
  stored<K extends ProductKind>(kind: K, id: string, revision?: number): ProductKindMap[K] {
    if (isProviderSetting(kind)) {
      const row = this.db
        .prepare('SELECT revision,body FROM provider_settings WHERE kind=? AND id=?')
        .get(kind, id) as Row | undefined;
      if (!row || (revision !== undefined && revision !== row.revision))
        throw new HttpError(404, 'Setting not found');
      return parseStoredRecord(kind, row.body);
    }
    return this.parseVersionRow(kind, this.versionBody(kind, id, revision));
  }
  snapshotContent(id: string, revision?: number): Content {
    return this.parseContent(this.versionBody('content', id, revision), true);
  }
  private versionBody(kind: ProductKind, id: string, revision?: number): string {
    const row =
      revision === undefined
        ? this.store.stmt('SELECT body FROM versions WHERE kind=? AND id=?').get(kind, id)
        : this.store
            .stmt('SELECT body FROM versions WHERE kind=? AND id=? AND revision=?')
            .get(kind, id, revision);
    if (!row) throw new HttpError(404, `${kind} revision not found`);
    return row.body as string;
  }
  editable<K extends ProductKind>(kind: K, id: string, expected?: number): ProductKindMap[K] {
    const current = this.writable(kind, id);
    if (expected !== undefined && current.revision !== expected)
      throw new AppError(409, 'REVISION_CONFLICT');
    return current;
  }
  save<K extends ProductKind>(
    kind: K,
    value: ProductKindValue<K>,
    id?: string,
    expected?: number
  ): ProductKindMap[K] {
    let saved!: ProductKindMap[K];
    this.store.transaction(() => {
      saved = this.saveInTransaction(kind, value, id, expected);
    });
    return saved;
  }
  saveInTransaction<K extends ProductKind>(
    kind: K,
    value: ProductKindValue<K>,
    id?: string,
    expected?: number,
    createId?: string,
    priorOverride?: ProductKindMap[K],
    prevalidatedContent = false
  ): ProductKindMap[K] {
    if (
      createId &&
      (id ||
        this.db
          .prepare(
            'SELECT 1 FROM versions WHERE id=? UNION SELECT 1 FROM provider_settings WHERE id=? UNION SELECT 1 FROM library_hidden WHERE id=?'
          )
          .get(createId, createId, createId))
    )
      throw new HttpError(409, 'New library identity already exists');
    const prior = id ? (priorOverride ?? this.editable(kind, id, expected)) : null;
    const result: Row & ContentRef = {
      ...value,
      id: id ?? createId ?? randomUUID(),
      revision: (prior?.revision ?? 0) + 1,
    };
    if (kind === 'content') {
      finalizeContentRecord(this, result as Content, prior as Content | null, prevalidatedContent);
    }
    if (isProviderSetting(kind))
      this.db
        .prepare(
          'INSERT INTO provider_settings VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET revision=excluded.revision,body=excluded.body'
        )
        .run(kind, result.id, result.revision, json(result));
    else {
      const storedValue = kind === 'content' ? compactContentForStorage(result as Content) : result;
      const meta = buildVersionMetadata(kind, result);
      this.db
        .prepare(
          'INSERT INTO versions(kind,id,revision,body,title,subkind,summary_json) VALUES(?,?,?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET revision=excluded.revision,body=excluded.body,title=excluded.title,subkind=excluded.subkind,summary_json=excluded.summary_json'
        )
        .run(
          kind,
          result.id,
          result.revision,
          json(storedValue),
          meta.title,
          meta.subkind,
          meta.summaryJson
        );
      if (kind === 'content' && prior) {
        const nextContent = result as Content;
        const validImageIds = new Set(contentImages(nextContent).map((img) => img.id));
        pruneEntityProjectionImagesInTransaction(this.db, result.id, validImageIds);
        if (isNativeWorkContent(prior) && isNativeWorkContent(nextContent)) {
          const nextMediaHashes = new Set<string>([
            ...(nextContent.work.fonts ?? []).map((f) => f.blobHash),
            ...(nextContent.work.audio?.tracks ?? []).map((t) => t.blobHash),
          ]);
          const droppedMediaHashes = [
            ...(prior.work.fonts ?? []).map((f) => f.blobHash),
            ...(prior.work.audio?.tracks ?? []).map((t) => t.blobHash),
          ].filter((h) => !nextMediaHashes.has(h));
          if (droppedMediaHashes.length > 0) {
            queueImageCleanup(this.db, droppedMediaHashes);
            this.store.requestImageCleanup();
          }
        }
      }
    }
    if (
      kind === 'content' &&
      (isNativeWorkContent(result) ||
        isNativePersonaContent(result) ||
        isNativeModuleContent(result) ||
        Boolean(result.package))
    )
      resolvePackageModules(
        this,
        [
          {
            id: result.id,
            revision: result.revision,
            role: isNativeWorkContent(result)
              ? 'bot'
              : isNativePersonaContent(result)
                ? 'persona'
                : 'module',
          },
        ],
        {
          latest: true,
        }
      );
    if (!prior) this.store.libraryOrganization.register(kind, result.id, result.kind);
    if (kind === 'content' || kind === 'prompt-preset') {
      recordContentProfileEvents(this.db, kind, result.id);
      this.store.invalidated('resources');
    } else if (kind === 'prompt-combination') {
      this.store.invalidated('resources');
    } else if (kind === 'model' || kind === 'connection') {
      this.store.invalidated('models');
    }
    return result as ProductKindMap[K];
  }
  validateContentDryRun(value: unknown, id?: string): void {
    const raw = record(value);
    const expected =
      id && raw.expectedRevision !== undefined
        ? number(raw.expectedRevision, 'revision')
        : undefined;
    const prior = id ? this.editable('content', id, expected) : null;
    assertContentFormat(prior, typeof raw.format === 'string' ? raw.format : undefined);
    const { body, prevalidatedNative } = prepareContentInput(this.store, value, id);
    const candidate: Row & ContentRef = {
      ...body,
      id: id ?? randomUUID(),
      revision: (prior?.revision ?? 0) + 1,
    };
    finalizeContentRecord(this, candidate as Content, prior, prevalidatedNative);
  }
  content(value: unknown, id?: string, inTransaction = false, createId?: string) {
    const { body, expected, prevalidatedNative } = prepareContentInput(
      this.store,
      value,
      id,
      createId
    );
    const save = () =>
      this.saveInTransaction(
        'content',
        body,
        id,
        expected,
        createId,
        undefined,
        prevalidatedNative
      );
    return inTransaction ? save() : this.store.transaction(save);
  }
  bumpContentRevisionInTransaction(
    contentId: string,
    options: { syncUndoRevision?: boolean } = {}
  ): number {
    if (!this.db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
    const current = this.writable('content', contentId);
    const nextRevision = current.revision + 1;
    const updated = isAnyNativeContent(current)
      ? { ...current, revision: nextRevision }
      : {
          ...current,
          revision: nextRevision,
          ...(current.package ? { package: { ...current.package, revision: nextRevision } } : {}),
        };
    const storedValue = compactContentForStorage(updated);
    const meta = buildVersionMetadata('content', updated as Record<string, unknown>);
    this.db
      .prepare(
        "UPDATE versions SET revision=?,body=?,title=?,subkind=?,summary_json=? WHERE kind='content' AND id=?"
      )
      .run(nextRevision, json(storedValue), meta.title, meta.subkind, meta.summaryJson, contentId);
    if (options.syncUndoRevision === true) {
      this.db
        .prepare(
          "UPDATE resource_undo_entries SET saved_revision=? WHERE kind='content' AND id=? AND saved_revision=?"
        )
        .run(nextRevision, contentId, current.revision);
    }
    recordContentProfileEvents(this.db, 'content', contentId);
    this.store.invalidated('resources');
    return nextRevision;
  }
  promptCombination(value: unknown) {
    const b = record(value);
    fields(b, ['title', 'role', 'values', 'owner', 'expectedRevision', 'workspaceRevision']);
    const role = choice(b.role, ['main', 'translation'], 'prompt role');
    return this.store.transaction(() => {
      const workspace = promptWorkspace(this.store);
      const current = workspace[role];
      const fromWorkspace = Object.hasOwn(b, 'workspaceRevision');
      if (fromWorkspace && (Object.hasOwn(b, 'owner') || Object.hasOwn(b, 'expectedRevision')))
        throw new HttpError(400, 'Choose one prompt combination source');
      const owner = fromWorkspace
        ? combinationOwner(current, role)
        : validateCombinationOwner(b.owner);
      let program = current.program;
      if (fromWorkspace || owner.kind === 'workspace') {
        if (owner.kind === 'workspace' && owner.role !== role)
          throw new HttpError(400, 'Prompt role mismatch');
        if (!fromWorkspace && current.presetId)
          throw new HttpError(400, 'Current prompt belongs to a preset');
        const expected = fromWorkspace ? b.workspaceRevision : b.expectedRevision;
        if (
          expected !== undefined &&
          workspace.revision !== number(expected, 'prompt workspace revision')
        )
          throw new AppError(409, 'REVISION_CONFLICT');
      } else {
        const expected =
          b.expectedRevision === undefined
            ? undefined
            : number(b.expectedRevision, 'prompt revision');
        const preset = this.editable('prompt-preset', owner.id, expected);
        if (preset.role !== role) throw new HttpError(400, 'Prompt role mismatch');
        program = preset.program;
      }
      const values = resolveEditablePromptValues(program, record(b.values));
      const siblings = this.all('prompt-combination')
        .filter((item) => ownsPromptCombination(item, owner, role))
        .sort(comparePromptCombinationDisplayOrder);
      if (siblings.some((item) => item.displayOrder === undefined)) {
        const assignOrder = this.db.prepare(
          "UPDATE versions SET body=json_set(body, '$.displayOrder', ?) WHERE kind='prompt-combination' AND id=?"
        );
        siblings.forEach((item, order) => {
          if (item.displayOrder !== order) assignOrder.run(order, item.id);
        });
      }
      const maxOrder = siblings.reduce(
        (max, item, index) => Math.max(max, item.displayOrder ?? index),
        -1
      );
      return this.saveInTransaction('prompt-combination', {
        title: text(b.title, 'title', 200),
        role,
        values,
        owner,
        controls: promptControls(program),
        displayOrder: maxOrder + 1,
      });
    });
  }
  private preparePromptPresetInput(value: unknown, id?: string) {
    const b = record(value);
    fields(b, ['title', 'role', 'text', 'program', 'values', 'expectedRevision']);
    const role = choice(b.role, ['main', 'translation'], 'prompt role');
    let program: PromptPreset['program'];
    try {
      program =
        b.program !== undefined
          ? validateMainWritingProgram(b.program, role, { editable: true })
          : validateEditableRisuPrompt(
              createDefaultRisuPrompt(text(b.text, 'prompt text', 200000, true), role)
            );
    } catch (error) {
      if (error instanceof ValidationError) throw validationAppError(error);
      throw error;
    }
    return {
      expected:
        id && b.expectedRevision !== undefined ? number(b.expectedRevision, 'revision') : undefined,
      preset: {
        title: text(b.title, 'title', 200),
        role,
        program,
        values: resolveEditablePromptValues(
          program,
          b.values === undefined ? {} : record(b.values)
        ),
      },
    };
  }
  private assertPromptPresetRoleAvailable(id: string, role: 'main' | 'translation'): void {
    const selected = this.db
      .prepare(`SELECT json_extract(body,'$.main.presetId') AS main,
        json_extract(body,'$.translation.presetId') AS translation FROM prompt_workspace WHERE id=1`)
      .get() as { main: string | null; translation: string | null };
    if (
      (selected.main === id && role !== 'main') ||
      (selected.translation === id && role !== 'translation')
    )
      throw new AppError(409, 'PROMPT_PRESET_ROLE_IN_USE');
  }
  validatePromptPresetDryRun(value: unknown, id?: string): void {
    const { expected, preset } = this.preparePromptPresetInput(value, id);
    if (id) {
      this.editable('prompt-preset', id, expected);
      this.assertPromptPresetRoleAvailable(id, preset.role);
    }
  }
  promptPreset(value: unknown, id?: string, inTransaction = false, createId?: string) {
    const { expected, preset } = this.preparePromptPresetInput(value, id);
    const save = () => {
      if (id) this.assertPromptPresetRoleAvailable(id, preset.role);
      return this.saveInTransaction('prompt-preset', preset, id, expected, createId);
    };
    return inTransaction ? save() : this.store.transaction(save);
  }
  connection(value: unknown, id?: string) {
    return saveConnection(this, value, id);
  }
  prepareModel(value: unknown, id?: string, validationConnection?: Connection) {
    let b = record(value);
    fields(b, [...SAVED_MODEL_INPUT_KEYS, 'displayOrder', 'expectedRevision']);
    const expectedRevision =
      id && b.expectedRevision !== undefined ? number(b.expectedRevision, 'revision') : undefined;
    const current = id ? this.editable('model', id, expectedRevision) : undefined;
    if (
      current &&
      b.enabled !== undefined &&
      Object.keys(b).every((key) => key === 'enabled' || key === 'expectedRevision')
    ) {
      b = { ...current, enabled: b.enabled };
    }
    const displayOrder = current ? current.displayOrder : b.displayOrder;
    const connectionId = text(b.connectionId, 'connection ID', 100);
    if (validationConnection && validationConnection.id !== connectionId)
      throw new HttpError(400, 'Validation connection mismatch');
    const connection = validationConnection ?? this.writable('connection', connectionId);
    const modelId = text(b.modelId, 'model ID', 300);
    if (isJudgmentOnlyProtocol(connection.protocol) && b.maxOutputTokens === undefined) {
      b = { ...b, maxOutputTokens: 256 };
    }
    validateModelGeneration(b, connection.protocol, connection.endpoint);
    const gemini = isGeminiProtocol(connection.protocol);
    const prepared: Omit<ModelPreset, 'id' | 'revision'> = {
      title: text(b.title, 'title', 200),
      connectionId,
      modelId,
      ...generationFromModel(b as ModelPreset),
      ...(b.executionMode !== undefined
        ? {
            executionMode: choice(
              b.executionMode,
              ['realtime', 'batch'],
              'execution mode'
            ) as NonNullable<ModelPreset['executionMode']>,
          }
        : {}),
      capabilityProtocol: connection.protocol,
      ...(b.inputTokenLimit !== undefined ? { inputTokenLimit: b.inputTokenLimit } : {}),
      ...(b.tokenizer !== undefined ? { tokenizer: b.tokenizer } : {}),
      ...(gemini || b.timeoutMs !== undefined
        ? { timeoutMs: b.timeoutMs ?? VERTEX_GEMINI_DEFAULT_TIMEOUT_MS }
        : {}),
      ...(b.providerOptions !== undefined
        ? { providerOptions: structuredClone(b.providerOptions) }
        : {}),
      ...(b.enabled !== undefined ? { enabled: boolean(b.enabled) } : {}),
      ...(displayOrder !== undefined
        ? { displayOrder: number(displayOrder, 'model display order', 0) }
        : {}),
      ...(b.pricing !== undefined ? { pricing: modelPricing(b.pricing) } : {}),
      source: {
        kind: connection.catalog.some((item) => item.id === modelId) ? 'catalog' : 'manual',
        catalogUpdatedAt: connection.catalogUpdatedAt ?? null,
      },
    };
    return { value: prepared, expectedRevision };
  }
  private syncJudgmentModelWorkspaceInTransaction(saved: ModelPreset) {
    if (!isJudgmentOnlyProtocol(saved.capabilityProtocol)) return;
    if (saved.enabled === false) {
      const anotherActive = this.all('model').some(
        (item) =>
          item.id !== saved.id &&
          item.connectionId === saved.connectionId &&
          item.modelId === saved.modelId &&
          item.enabled !== false
      );
      if (anotherActive) return;
    }
    const wsRow = this.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as
      | { body?: unknown }
      | undefined;
    if (!wsRow || typeof wsRow.body !== 'string') return;
    const workspace = JSON.parse(wsRow.body) as {
      judgment?: {
        provider?: unknown;
        connectionId?: unknown;
        modelId?: unknown;
        longContext?: unknown;
      };
      judgmentPricing?: JudgmentPriceEntry[];
    };
    let changed = false;
    if (
      workspace.judgment?.provider === 'typesafe-compatible' &&
      workspace.judgment.connectionId === saved.connectionId &&
      workspace.judgment.modelId === saved.modelId &&
      (workspace.judgment.longContext === true) !== (saved.longContext === true)
    ) {
      workspace.judgment.longContext = saved.longContext === true;
      changed = true;
    }
    const target: JudgmentPriceTarget = {
      provider: 'typesafe-compatible',
      connectionId: saved.connectionId,
      modelId: saved.modelId,
    };
    const nextPricing = modelToJudgmentPricing(saved.pricing);
    const currentEntries = Array.isArray(workspace.judgmentPricing)
      ? workspace.judgmentPricing
      : [];
    const targetKey = judgmentPriceKey(target);
    const existingEntry = currentEntries.find((entry) => judgmentPriceKey(entry) === targetKey);
    if (!isDeepStrictEqual(existingEntry?.pricing, nextPricing)) {
      const others = currentEntries.filter((entry) => judgmentPriceKey(entry) !== targetKey);
      if (nextPricing) {
        if (others.length < MAX_JUDGMENT_PRICES) {
          workspace.judgmentPricing = [...others, { ...target, pricing: nextPricing }];
          changed = true;
        }
      } else {
        workspace.judgmentPricing = others;
        changed = true;
      }
    }
    if (changed) {
      this.db
        .prepare('UPDATE prompt_workspace SET body=? WHERE id=1')
        .run(JSON.stringify(workspace));
      recordPromptWorkspaceUpdate(this.db);
    }
  }
  saveModel(value: ProductKindValue<'model'>, id?: string, expected?: number): ModelPreset {
    return this.store.transaction(() => {
      const saved = this.saveInTransaction('model', value, id, expected);
      this.syncJudgmentModelWorkspaceInTransaction(saved);
      return saved;
    });
  }
  model(value: unknown, id?: string) {
    return this.store.transaction(() => {
      const prepared = this.prepareModel(value, id);
      const saved = this.saveInTransaction('model', prepared.value, id, prepared.expectedRevision);
      this.syncJudgmentModelWorkspaceInTransaction(saved);
      return saved;
    });
  }
  moveModel(id: string, value: unknown) {
    return this.moveProviderSetting('model', id, value);
  }
  moveConnection(id: string, value: unknown) {
    return this.moveProviderSetting('connection', id, value);
  }
  private moveProviderSetting(kind: 'model' | 'connection', id: string, value: unknown) {
    const body = record(value);
    fields(body, ['targetId', 'position', 'expectedOrder']);
    const targetId = text(body.targetId, 'display order target', 100);
    const position = choice(body.position, ['before', 'after'], 'display order position');
    return this.store.transaction(() => {
      const item = this.writable(kind, id);
      const group = this.all(kind)
        .filter(
          (candidate) =>
            kind === 'connection' ||
            (candidate as ModelPreset).connectionId === (item as ModelPreset).connectionId
        )
        .sort((a, b) =>
          kind === 'connection'
            ? compareConnectionDisplayOrder(a as Connection, b as Connection)
            : compareModelDisplayOrder(a as ModelPreset, b as ModelPreset)
        );
      if (
        !Array.isArray(body.expectedOrder) ||
        JSON.stringify(body.expectedOrder) !== JSON.stringify(group.map((item) => item.id))
      )
        throw new AppError(409, 'REVISION_CONFLICT');
      const index = group.findIndex((item) => item.id === id);
      if (targetId === id) return { moved: false };
      const [moving] = group.splice(index, 1);
      const target = group.findIndex((item) => item.id === targetId);
      if (target < 0) throw new HttpError(400, 'Move target outside the list');
      group.splice(target + (position === 'after' ? 1 : 0), 0, moving!);
      const update = this.store.stmt(
        "UPDATE provider_settings SET body=json_set(body, '$.displayOrder', ?) WHERE kind=? AND id=?"
      );
      group.forEach((item, order) => {
        if (item.displayOrder !== order) update.run(order, kind, item.id);
      });
      return { moved: true };
    });
  }
  modelSnapshot(
    id: string,
    role?: string,
    authorize = true,
    options?: { executionMode?: ModelPreset['executionMode'] }
  ): ModelSnapshot {
    try {
      const { displayOrder: _displayOrder, ...model } = this.available('model', id);
      if (authorize && model.enabled === false) throw new HttpError(403, 'Model disabled');
      const { displayOrder: _connectionOrder, ...connection } = this.available(
        'connection',
        model.connectionId
      );
      if (authorize) this.authorize(connection);
      if (
        authorize &&
        model.capabilityProtocol !== undefined &&
        model.capabilityProtocol !== connection.protocol
      )
        throw new HttpError(400, 'Connection protocol changed; review and save the model settings');
      if (authorize) validateModelGeneration(model, connection.protocol, connection.endpoint);
      const effectiveMode =
        options?.executionMode ??
        (role === 'main' || role === 'translation' ? model.executionMode : 'realtime');
      const pricingSnapshot = resolveModelPricing(
        effectiveMode === model.executionMode ? model : { ...model, executionMode: effectiveMode },
        connection
      );
      const snapshotExecutionMode =
        options?.executionMode !== undefined
          ? options.executionMode
          : role !== undefined && model.executionMode === 'batch' && effectiveMode !== 'batch'
            ? effectiveMode
            : model.executionMode;
      return structuredClone({
        ...model,
        ...(snapshotExecutionMode !== undefined ? { executionMode: snapshotExecutionMode } : {}),
        tokenizer: resolveTokenizerProfile({ ...model, connection }),
        connection,
        ...(pricingSnapshot ? { pricingSnapshot } : {}),
      });
    } catch (error) {
      if (role && error instanceof HttpError)
        throw Object.assign(new AppError(error.statusCode, 'MODEL_UNAVAILABLE', { role }), {
          cause: error,
        });
      throw error;
    }
  }
  authorize(connection: Connection) {
    const current = this.stored('connection', connection.id);
    if (
      this.isHidden('connection', connection.id) ||
      !current.enabled ||
      current.endpoint !== connection.endpoint ||
      current.protocol !== connection.protocol ||
      current.credentialRef !== connection.credentialRef
    )
      throw new AppError(403, 'PROVIDER_CONNECTION_UNAVAILABLE');
    return structuredClone(connection);
  }
  library(): Library & { connections: Connection[] };
  library(summary: boolean): Library;
  library(summary = false): Library {
    const connections = this.all('connection').sort(compareConnectionDisplayOrder);
    const connectionOrder = new Map(connections.map((connection, index) => [connection.id, index]));
    const models = this.all('model').sort(
      (a, b) =>
        (connectionOrder.get(a.connectionId) ?? Number.MAX_SAFE_INTEGER) -
          (connectionOrder.get(b.connectionId) ?? Number.MAX_SAFE_INTEGER) ||
        compareModelDisplayOrder(a, b)
    );
    const contents = summary
      ? (
          this.db
            .prepare(
              "SELECT v.summary_json, CASE WHEN v.summary_json IS NULL THEN v.body ELSE NULL END AS body FROM versions v WHERE kind='content' AND NOT EXISTS(SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id) ORDER BY id"
            )
            .all() as Row[]
        ).map((r) => {
          if (typeof r.summary_json === 'string') return parse(r.summary_json);
          const fallback = buildVersionMetadata('content', parse(r.body));
          return parse(fallback.summaryJson!);
        })
      : this.all('content');
    return {
      ...(summary ? { contentBodiesOmitted: true, assetsOmitted: true } : {}),
      organization: this.store.libraryOrganization.snapshot(),
      promptPresets: summary ? this.promptMetadata() : this.all('prompt-preset'),
      promptCombinations: this.all('prompt-combination').sort(comparePromptCombinationDisplayOrder),
      contents,
      connections: summary
        ? connections.map(({ catalog, ...connection }) => ({
            ...connection,
            catalogCount: catalog.length,
          }))
        : connections,
      models,
      assets: summary ? [] : this.store.assets.list(),
    };
  }
}
