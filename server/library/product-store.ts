import { inferUsageKind, usageOnlyWire, usageOnlyResult } from '../providers/usage-accounting.js';
import type { UsageKind } from '#contracts';
import { compareConnectionDisplayOrder, compareModelDisplayOrder } from '../../core/model-order.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { storeImage, type StoredImage } from '../illustration/image-storage.js';
import { readExternalBlob } from '../db/blob-store.js';
import { queueImageCleanup } from '../db/unused-data.js';
import { buildVersionMetadata } from '../db/version-summary.js';
import { saveConnection } from '../providers/provider-connections.js';
import { recordContentProfileEvents } from '../content-profile-events.js';
import { assertRisuContentSource } from '../../core/risu-native.js';
import { stripDeprecatedRisuPresetFields } from '../../core/risu-deprecated-fields.js';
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
import { estimateCost } from '../../core/pricing-estimate.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { translationPolicy } from '../../core/translation-settings.js';
import {
  currentModelRoutes,
  parseModelRoutes,
  promptWorkspace,
  chatPromptWorkspace,
  freezeCurrentPrompts,
  validateCurrentPrompt,
  validateCombinationOwner,
} from './prompt-workspace.js';
import {
  combinationOwner,
  comparePromptCombinationDisplayOrder,
  ownsPromptCombination,
} from '../../core/prompt-combinations.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { createDefaultRisuPrompt } from '../../core/prompt-defaults.js';
import { randomUUID, createHash } from 'node:crypto';
import type { Store } from '../store.js';
import type { ChatAssetDetails, UpdateChatProfile } from '#contracts';
import { modelRefSchema } from '#contracts/operations';
import type { IllustrationPreset } from '../../core/illustration-presets.js';
import type { Palette } from '../../core/theme-palettes.js';
import type { Theme } from '../../core/themes.js';
import {
  defaultProfile,
  workspaceModelRef,
  VERTEX_GEMINI_DEFAULT_TIMEOUT_MS,
  isGeminiProtocol,
  type Content,
  type ContentRef,
  type ModelSnapshot,
  type PromptPreset,
  type SavedPromptCombination,
  type ChatProfile,
  type ProfileSnapshot,
  type Connection,
  type ModelPreset,
  type Library,
  type Asset,
  type Attempt,
} from '../../core/product.js';
import type { RunSnapshot, Resource } from '../../core/types.js';
import type { ProviderResult, WireRecord } from '../../core/transport.js';
import {
  isProviderSetting,
  SAVED_MODEL_INPUT_KEYS,
  modelPricing,
  validateModelGeneration,
  validateModelSnapshot,
} from '../providers/provider-archive.js';

import { isNativePromptProgram, validateMainWritingProgram } from '../../core/creative-preset.js';
import {
  promptControls,
  resolveEditablePromptValues,
  validateEditableRisuPrompt,
} from '../../core/risu-prompt.js';

import { assertModelSelection } from '../providers/provider-selection.js';

import {
  assertLegacyRisuPackage,
  validateLegacyRisuPackage,
  type AttachmentPackage,
  type ContentAttachment,
  type RisuContent,
} from '../../core/risu-content.js';
import { compileContentAttachment } from '../../core/package-runtime.js';
import {
  assertContentModuleReferences,
  assertPackageReferences,
  resolvePackageModules,
  resolvePackageProfile,
} from './package-features.js';
import {
  contentImages,
  contentModuleRefs,
  isAnyNativeContent,
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
  type LegacyRisuContent,
  type NativeModuleContent,
  type NativePersonaContent,
  type NativeWorkContent,
} from '../../core/content-model.js';
import { validateNativeModule, type NativeModule } from '../../core/native-module.js';
import { validateNativePersona, type NativePersona } from '../../core/native-persona.js';
import { independentTextMedia } from '../chat/chat-media.js';
import { pruneEntityProjectionImagesInTransaction } from './narrative-graph-store.js';
import { validateNativeWork, type NativeWork } from '../../core/native-work.js';
import { assertPackageImageReferences } from '../illustration/package-image-references.js';
import { decodeImage } from '../illustration/package-images.js';
import { assertPackageMediaReferences } from './package-media.js';
import { validateLoreContextPolicy } from '../../core/lore-context.js';
import type { WorkSession } from '../../core/work-fields.js';
import { AppError, validationAppError } from '../app-errors.js';
import { parseInput } from '../endpoint.js';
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
function parseProviderSetting<K extends ProductKind>(_kind: K, body: string): ProductKindMap[K] {
  return parse(body) as ProductKindMap[K];
}
export type ReferenceSource = 'library' | 'preserve';
export type ProfileChange = Omit<UpdateChatProfile, 'chatId'>;

const SNAPSHOT_CACHE_LIMIT = 32;
const NATIVE_RISU_CACHE_LIMIT = 128;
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
  if (!raw || typeof raw !== 'object' || !raw.__compactRisu) return raw as Content;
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
  private readonly snapshotCache = new Map<string, ProfileSnapshot>();
  private readonly nativeRisuCache = new Map<string, boolean>();
  private readonly projectedContentCache = new Map<string, Content>();
  private readonly projectedPackageCache = new Map<string, AttachmentPackage>();
  private cachedSnapshotEpoch = -1;
  constructor(store: Store) {
    this.store = store;
  }
  private currentEpoch(): number {
    const epoch = this.store.snapshotEpoch();
    if (epoch !== this.cachedSnapshotEpoch) {
      this.snapshotCache.clear();
      this.nativeRisuCache.clear();
      this.cachedSnapshotEpoch = epoch;
    }
    return epoch;
  }
  private parseVersionRow<K extends ProductKind>(kind: K, body: string): ProductKindMap[K] {
    if (kind !== 'content') return parse(body) as ProductKindMap[K];
    const parsed = parse(body) as Row;
    if (!parsed || typeof parsed !== 'object' || !parsed.__compactRisu) {
      return parsed as ProductKindMap[K];
    }
    if (this.db.isTransaction) {
      return hydrateStoredContent(parsed) as ProductKindMap[K];
    }
    this.currentEpoch();
    const cacheKey = `${String(parsed.id)}:${String(parsed.revision)}`;
    const cached = this.projectedContentCache.get(cacheKey);
    if (cached) return structuredClone(cached) as ProductKindMap[K];
    const hydrated = hydrateStoredContent(parsed);
    if (this.projectedContentCache.size >= PROJECTED_CONTENT_CACHE_LIMIT) {
      const oldest = this.projectedContentCache.keys().next().value;
      if (oldest !== undefined) this.projectedContentCache.delete(oldest);
    }
    this.projectedContentCache.set(cacheKey, hydrated);
    return structuredClone(hydrated) as ProductKindMap[K];
  }
  private projectCachedPackage(pkg: AttachmentPackage): AttachmentPackage {
    if (!pkg.nativeRisu) return structuredClone(pkg);
    const risuPkg = pkg as RisuContent;
    if (this.db.isTransaction) {
      const kind = this.stored('content', risuPkg.id, risuPkg.revision).kind;
      return projectNativeRisuPackage(risuPkg, kind).pkg;
    }
    this.currentEpoch();
    const cacheKey = `${risuPkg.id}:${risuPkg.revision}`;
    const cached = this.projectedPackageCache.get(cacheKey);
    if (cached) return structuredClone(cached);
    const kind = this.stored('content', risuPkg.id, risuPkg.revision).kind;
    const projected = projectNativeRisuPackage(risuPkg, kind).pkg;
    if (this.projectedPackageCache.size >= PROJECTED_CONTENT_CACHE_LIMIT) {
      const oldest = this.projectedPackageCache.keys().next().value;
      if (oldest !== undefined) this.projectedPackageCache.delete(oldest);
    }
    this.projectedPackageCache.set(cacheKey, projected);
    return structuredClone(projected);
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
      isProviderSetting(kind)
        ? parseProviderSetting(kind, r.body)
        : this.parseVersionRow(kind, r.body)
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
  isLive(kind: ProductKind, id: string): boolean {
    const table = isProviderSetting(kind) ? 'provider_settings' : 'versions';
    return (
      !this.isHidden(kind, id) &&
      !!this.db.prepare(`SELECT 1 FROM ${table} WHERE kind=? AND id=?`).get(kind, id)
    );
  }
  assertAvailable(kind: ProductKind, id: string) {
    if (!this.isLive(kind, id)) throw new AppError(404, 'LIBRARY_ITEM_DELETED');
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
      return parseProviderSetting(kind, row.body);
    }
    const r = (
      revision === undefined
        ? this.db.prepare('SELECT body FROM versions WHERE kind=? AND id=?').get(kind, id)
        : this.db
            .prepare('SELECT body FROM versions WHERE kind=? AND id=? AND revision=?')
            .get(kind, id, revision)
    ) as Row | undefined;
    if (!r) throw new HttpError(404, `${kind} revision not found`);
    return this.parseVersionRow(kind, r.body);
  }
  editable<K extends ProductKind>(kind: K, id: string, expected?: number): ProductKindMap[K] {
    const current = this.writable(kind, id);
    if (current.revision !== expected) throw new AppError(409, 'REVISION_CONFLICT');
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
    createId?: string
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
    const prior = id ? this.editable(kind, id, expected) : null;
    const result: Row & ContentRef = {
      ...value,
      id: id ?? createId ?? randomUUID(),
      revision: (prior?.revision ?? 0) + 1,
    };
    if (kind === 'content') {
      const priorContent = prior as Content | null;
      if (priorContent && priorContent.format !== result.format) {
        const formatErr =
          priorContent.format === NATIVE_PERSONA_FORMAT || result.format === NATIVE_PERSONA_FORMAT
            ? 'NATIVE_PERSONA_INVALID'
            : priorContent.format === NATIVE_MODULE_FORMAT || result.format === NATIVE_MODULE_FORMAT
              ? 'NATIVE_MODULE_INVALID'
              : 'NATIVE_WORK_INVALID';
        throw new AppError(400, formatErr);
      }
      if (isNativeWorkContent(result)) {
        try {
          const validated = validateNativeWork(result.work);
          const promotedVisuals =
            validated.visuals?.guideMd !== undefined
              ? {
                  ...validated.visuals,
                  guideMd: independentTextMedia(this.store, validated.visuals.guideMd),
                }
              : validated.visuals;
          const promoted: NativeWork = {
            ...validated,
            premiseMd: independentTextMedia(this.store, validated.premiseMd),
            worldMd: independentTextMedia(this.store, validated.worldMd),
            openings: validated.openings.map((opening) => ({
              ...opening,
              textMd: independentTextMedia(this.store, opening.textMd),
            })),
            ...(validated.documents
              ? {
                  documents: validated.documents.map((doc) => ({
                    ...doc,
                    textMd: independentTextMedia(this.store, doc.textMd),
                  })),
                }
              : {}),
            ...(promotedVisuals ? { visuals: promotedVisuals } : {}),
          };
          result.work = validateNativeWork(promoted);
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
        assertPackageImageReferences(this.db, result.work.images);
        assertPackageMediaReferences(this.db, result.work);
        if (result.work.modules?.length) {
          const keptModuleIds = priorContent
            ? new Set(contentModuleRefs(priorContent).map((m) => m.id))
            : undefined;
          assertContentModuleReferences(this, [], result.work.modules, keptModuleIds);
        }
      } else if (isNativePersonaContent(result)) {
        try {
          const validated = validateNativePersona(result.persona);
          const promoted: NativePersona = {
            ...validated,
            profileMd: independentTextMedia(this.store, validated.profileMd),
            ...(validated.documents
              ? {
                  documents: validated.documents.map((doc) => ({
                    ...doc,
                    textMd: independentTextMedia(this.store, doc.textMd),
                  })),
                }
              : {}),
          };
          result.persona = validateNativePersona(promoted);
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
        const keptModuleIds = priorContent
          ? new Set(contentModuleRefs(priorContent).map((m) => m.id))
          : undefined;
        assertContentModuleReferences(
          this,
          result.persona.images,
          result.persona.modules,
          keptModuleIds
        );
      } else if (isNativeModuleContent(result)) {
        try {
          const validated = validateNativeModule(result.module);
          const promoted: NativeModule = {
            ...validated,
            documents: validated.documents.map((doc) => ({
              ...doc,
              textMd: independentTextMedia(this.store, doc.textMd),
            })),
          };
          result.module = validateNativeModule(promoted);
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
        const keptModuleIds = priorContent
          ? new Set(contentModuleRefs(priorContent).map((m) => m.id))
          : undefined;
        assertContentModuleReferences(
          this,
          result.module.images,
          result.module.modules,
          keptModuleIds
        );
      } else if (result.package) {
        result.package = validateLegacyRisuPackage({
          ...result.package,
          id: result.id,
          revision: result.revision,
          title: result.title,
          description: result.description,
          body: result.text,
        });
        const keptModuleIds = priorContent
          ? new Set(contentModuleRefs(priorContent).map((m) => m.id))
          : undefined;
        assertPackageReferences(this, result.package, keptModuleIds);
      }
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
    const b = { ...record(value) };
    const expected = id ? number(b.expectedRevision, 'revision') : undefined;
    const prior = id ? this.editable('content', id, expected) : null;
    if (b.format !== undefined) {
      if (b.format === NATIVE_WORK_FORMAT) {
        if (prior && !isNativeWorkContent(prior)) {
          throw new AppError(400, 'NATIVE_WORK_INVALID');
        }
        fields(b, ['format', 'kind', 'title', 'description', 'work', 'expectedRevision']);
        choice(b.kind ?? 'bot', ['bot'], 'content kind');
        text(b.title, 'title', 200);
        text(b.description ?? '', 'description', 4000, true);
        let work: NativeWork;
        try {
          work = validateNativeWork(b.work);
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
        assertPackageImageReferences(this.db, work.images);
        assertPackageMediaReferences(this.db, work);
        if (work.modules?.length) {
          const keptModuleIds = prior
            ? new Set(contentModuleRefs(prior).map((m) => m.id))
            : undefined;
          assertContentModuleReferences(this, [], work.modules, keptModuleIds);
        }
        return;
      }
      if (b.format === NATIVE_PERSONA_FORMAT) {
        if (prior && !isNativePersonaContent(prior)) {
          throw new AppError(400, 'NATIVE_PERSONA_INVALID');
        }
        fields(b, ['format', 'kind', 'title', 'description', 'persona', 'expectedRevision']);
        choice(b.kind ?? 'persona', ['persona'], 'content kind');
        text(b.title, 'title', 200);
        text(b.description ?? '', 'description', 4000, true);
        let persona: NativePersona;
        try {
          persona = validateNativePersona(b.persona);
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
        const keptModuleIds = prior
          ? new Set(contentModuleRefs(prior).map((m) => m.id))
          : undefined;
        assertContentModuleReferences(this, persona.images, persona.modules, keptModuleIds);
        return;
      }
      if (b.format === NATIVE_MODULE_FORMAT) {
        if (prior && !isNativeModuleContent(prior)) {
          throw new AppError(400, 'NATIVE_MODULE_INVALID');
        }
        fields(b, ['format', 'kind', 'title', 'description', 'module', 'expectedRevision']);
        choice(b.kind ?? 'module', ['module'], 'content kind');
        text(b.title, 'title', 200);
        text(b.description ?? '', 'description', 4000, true);
        let mod: NativeModule;
        try {
          mod = validateNativeModule(b.module);
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
        const keptModuleIds = prior
          ? new Set(contentModuleRefs(prior).map((m) => m.id))
          : undefined;
        assertContentModuleReferences(this, mod.images, mod.modules, keptModuleIds);
        return;
      }
      throw new HttpError(400, 'Unsupported content format');
    }
    if (prior && isAnyNativeContent(prior)) {
      const errCode = isNativePersonaContent(prior)
        ? 'NATIVE_PERSONA_INVALID'
        : isNativeModuleContent(prior)
          ? 'NATIVE_MODULE_INVALID'
          : 'NATIVE_WORK_INVALID';
      throw new AppError(400, errCode);
    }
    fields(b, [
      'kind',
      'title',
      'description',
      'text',
      'loading',
      'relatedIds',
      'expectedRevision',
      'package',
    ]);
    if (!Array.isArray(b.relatedIds) || b.relatedIds.length > 100)
      throw new HttpError(400, 'Invalid related IDs');
    if (
      id &&
      b.kind !== 'bot' &&
      !b.package &&
      this.db.prepare('SELECT 1 FROM chat_organization WHERE bot_id=? LIMIT 1').get(id)
    )
      throw new HttpError(400, 'A chat owner must remain available as a bot or package');
    const kind = choice(b.kind, ['bot', 'persona', 'module'], 'content kind');
    if (!id && b.package === undefined && kind === 'persona') {
      text(b.title, 'title', 200);
      text(b.description, 'description', 4000, true);
      const profileMd = text(b.text, 'text', SOURCE_TEXT_MAX_CHARS, true);
      choice(b.loading, ['pinned', 'discoverable'], 'loading');
      for (const x of b.relatedIds) text(x, 'related ID', 100);
      validateNativePersona({ version: 1, profileMd, images: [] });
      return;
    }
    let packageInput = b.package;
    if (packageInput === undefined) {
      const card = {
        name: text(b.title, 'title', 200),
        description: text(b.text, 'text', SOURCE_TEXT_MAX_CHARS, true),
        creator_notes: text(b.description, 'description', 4000, true),
        first_mes: '',
        character_book: { entries: [] },
        extensions: { risuai: {} },
      };
      packageInput = {
        version: 2,
        id: id ?? randomUUID(),
        revision: (prior?.revision ?? 0) + 1,
        title: card.name,
        description: card.creator_notes,
        body: card.description,
        lore: [],
        nativeRisu: {
          version: 1,
          card,
          assets: [],
          sourceHash: createHash('sha256').update(JSON.stringify(card)).digest('hex'),
        },
      };
    }
    if (packageInput && record(packageInput).nativeRisu) {
      const raw = record(packageInput);
      try {
        assertRisuContentSource(raw.nativeRisu);
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw new HttpError(
          400,
          error instanceof Error ? error.message : 'PACKAGE_NATIVE_RISU_INVALID'
        );
      }
      const { imageHandoff: _old, loreFolders: _folders, ...rest } = raw;
      packageInput = rest;
    }
    assertLegacyRisuPackage(packageInput);
    const pkg = projectNativeRisuPackage(packageInput, kind).pkg;
    const title = text(pkg.title, 'title', 200);
    const description = text(pkg.description, 'description', 4000, true);
    const bodyText = text(pkg.body ?? '', 'text', SOURCE_TEXT_MAX_CHARS, !!b.package);
    choice(b.loading, ['pinned', 'discoverable'], 'loading');
    for (const x of b.relatedIds) text(x, 'related ID', 100);
    const validatedPkg = validateLegacyRisuPackage({
      ...pkg,
      id: id ?? randomUUID(),
      revision: (prior?.revision ?? 0) + 1,
      title,
      description,
      body: bodyText,
    });
    const priorContent = prior as Content | null;
    const keptModuleIds = priorContent
      ? new Set(contentModuleRefs(priorContent).map((m) => m.id))
      : undefined;
    assertPackageReferences(this, validatedPkg, keptModuleIds);
  }
  content(value: unknown, id?: string, inTransaction = false, createId?: string) {
    const b = { ...record(value) };
    if (b.format !== undefined) {
      if (b.format === NATIVE_WORK_FORMAT) {
        fields(b, ['format', 'kind', 'title', 'description', 'work', 'expectedRevision']);
        const kind = choice(b.kind ?? 'bot', ['bot'], 'content kind');
        let work: NativeWork;
        try {
          work = validateNativeWork(b.work);
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
        const body: Omit<NativeWorkContent, 'id' | 'revision'> = {
          format: NATIVE_WORK_FORMAT,
          kind,
          title: text(b.title, 'title', 200),
          description: text(b.description ?? '', 'description', 4000, true),
          work,
        };
        const expected = id ? number(b.expectedRevision, 'revision') : undefined;
        return inTransaction
          ? this.saveInTransaction('content', body, id, expected, createId)
          : this.store.transaction(() =>
              this.saveInTransaction('content', body, id, expected, createId)
            );
      }
      if (b.format === NATIVE_PERSONA_FORMAT) {
        fields(b, ['format', 'kind', 'title', 'description', 'persona', 'expectedRevision']);
        const kind = choice(b.kind ?? 'persona', ['persona'], 'content kind');
        let persona: NativePersona;
        try {
          persona = validateNativePersona(b.persona);
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
        const body: Omit<NativePersonaContent, 'id' | 'revision'> = {
          format: NATIVE_PERSONA_FORMAT,
          kind,
          title: text(b.title, 'title', 200),
          description: text(b.description ?? '', 'description', 4000, true),
          persona,
        };
        const expected = id ? number(b.expectedRevision, 'revision') : undefined;
        return inTransaction
          ? this.saveInTransaction('content', body, id, expected, createId)
          : this.store.transaction(() =>
              this.saveInTransaction('content', body, id, expected, createId)
            );
      }
      if (b.format === NATIVE_MODULE_FORMAT) {
        fields(b, ['format', 'kind', 'title', 'description', 'module', 'expectedRevision']);
        const kind = choice(b.kind ?? 'module', ['module'], 'content kind');
        let mod: NativeModule;
        try {
          mod = validateNativeModule(b.module);
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
        const body: Omit<NativeModuleContent, 'id' | 'revision'> = {
          format: NATIVE_MODULE_FORMAT,
          kind,
          title: text(b.title, 'title', 200),
          description: text(b.description ?? '', 'description', 4000, true),
          module: mod,
        };
        const expected = id ? number(b.expectedRevision, 'revision') : undefined;
        return inTransaction
          ? this.saveInTransaction('content', body, id, expected, createId)
          : this.store.transaction(() =>
              this.saveInTransaction('content', body, id, expected, createId)
            );
      }
      throw new HttpError(400, 'Unsupported content format');
    }
    fields(b, [
      'kind',
      'title',
      'description',
      'text',
      'loading',
      'relatedIds',
      'expectedRevision',
      'package',
    ]);
    if (!Array.isArray(b.relatedIds) || b.relatedIds.length > 100)
      throw new HttpError(400, 'Invalid related IDs');
    if (
      id &&
      b.kind !== 'bot' &&
      !b.package &&
      this.db.prepare('SELECT 1 FROM chat_organization WHERE bot_id=? LIMIT 1').get(id)
    )
      throw new HttpError(400, 'A chat owner must remain available as a bot or package');
    const kind = choice(b.kind, ['bot', 'persona', 'module'], 'content kind');
    if (!id && b.package === undefined && kind === 'persona') {
      const title = text(b.title, 'title', 200);
      const description = text(b.description, 'description', 4000, true);
      const profileMd = text(b.text, 'text', SOURCE_TEXT_MAX_CHARS, true);
      choice(b.loading, ['pinned', 'discoverable'], 'loading');
      for (const x of b.relatedIds) text(x, 'related ID', 100);
      const body: Omit<NativePersonaContent, 'id' | 'revision'> = {
        format: NATIVE_PERSONA_FORMAT,
        kind: 'persona',
        title,
        description,
        persona: validateNativePersona({ version: 1, profileMd, images: [] }),
      };
      return inTransaction
        ? this.saveInTransaction('content', body, undefined, undefined, createId)
        : this.store.transaction(() =>
            this.saveInTransaction('content', body, undefined, undefined, createId)
          );
    }
    let packageInput = b.package;
    if (packageInput === undefined) {
      const card = {
        name: text(b.title, 'title', 200),
        description: text(b.text, 'text', SOURCE_TEXT_MAX_CHARS, true),
        creator_notes: text(b.description, 'description', 4000, true),
        first_mes: '',
        character_book: { entries: [] },
        extensions: { risuai: {} },
      };
      packageInput = {
        version: 2,
        id: createId ?? id ?? randomUUID(),
        revision: 1,
        title: card.name,
        description: card.creator_notes,
        body: card.description,
        lore: [],
        nativeRisu: {
          version: 1,
          card,
          assets: [],
          sourceHash: createHash('sha256').update(JSON.stringify(card)).digest('hex'),
        },
      };
    }
    if (packageInput && record(packageInput).nativeRisu) {
      const raw = record(packageInput);
      try {
        assertRisuContentSource(raw.nativeRisu);
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw new HttpError(
          400,
          error instanceof Error ? error.message : 'PACKAGE_NATIVE_RISU_INVALID'
        );
      }
      const { imageHandoff: _old, loreFolders: _folders, ...rest } = raw;
      packageInput = rest;
    }
    assertLegacyRisuPackage(packageInput);
    const pkg = projectNativeRisuPackage(packageInput, kind).pkg;
    const body = {
      kind,
      title: text(pkg.title, 'title', 200),
      description: text(pkg.description, 'description', 4000, true),
      text: text(pkg.body ?? '', 'text', SOURCE_TEXT_MAX_CHARS, !!b.package),
      loading: choice(b.loading, ['pinned', 'discoverable'], 'loading'),
      relatedIds: [...new Set(b.relatedIds.map((x: unknown) => text(x, 'related ID', 100)))],
      package: pkg,
    };
    const expected = id ? number(b.expectedRevision, 'revision') : undefined;
    return inTransaction
      ? this.saveInTransaction('content', body, id, expected, createId)
      : this.store.transaction(() =>
          this.saveInTransaction('content', body, id, expected, createId)
        );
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
        if (
          workspace.revision !==
          number(
            fromWorkspace ? b.workspaceRevision : b.expectedRevision,
            'prompt workspace revision'
          )
        )
          throw new AppError(409, 'REVISION_CONFLICT');
      } else {
        const preset = this.editable(
          'prompt-preset',
          owner.id,
          number(b.expectedRevision, 'prompt revision')
        );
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
  validatePromptPresetDryRun(value: unknown, id?: string): void {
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
    if (id) {
      this.editable('prompt-preset', id, number(b.expectedRevision, 'revision'));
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
    text(b.title, 'title', 200);
    resolveEditablePromptValues(program, b.values === undefined ? {} : record(b.values));
  }
  promptPreset(value: unknown, id?: string, inTransaction = false, createId?: string) {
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
    const save = () => {
      if (id) {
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
      return this.saveInTransaction(
        'prompt-preset',
        {
          title: text(b.title, 'title', 200),
          role,
          program,
          values: resolveEditablePromptValues(
            program,
            b.values === undefined ? {} : record(b.values)
          ),
        },
        id,
        id ? number(b.expectedRevision, 'revision') : undefined,
        createId
      );
    };
    return inTransaction ? save() : this.store.transaction(save);
  }
  connection(value: unknown, id?: string) {
    return saveConnection(this, value, id);
  }
  prepareModel(value: unknown, id?: string, validationConnection?: Connection) {
    const b = record(value);
    fields(b, [...SAVED_MODEL_INPUT_KEYS, 'displayOrder', 'expectedRevision']);
    const expectedRevision = id ? number(b.expectedRevision, 'revision') : undefined;
    const current = id ? this.editable('model', id, expectedRevision!) : undefined;
    const displayOrder = current ? current.displayOrder : b.displayOrder;
    const connectionId = text(b.connectionId, 'connection ID', 100);
    if (validationConnection && validationConnection.id !== connectionId)
      throw new HttpError(400, 'Validation connection mismatch');
    const connection = validationConnection ?? this.writable('connection', connectionId);
    const modelId = text(b.modelId, 'model ID', 300);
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
  model(value: unknown, id?: string) {
    const prepared = this.prepareModel(value, id);
    return this.save('model', prepared.value, id, prepared.expectedRevision);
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
      const model = this.writable(kind, id);
      const group = this.all(kind)
        .filter(
          (item) =>
            kind === 'connection' ||
            (item as ModelPreset).connectionId === (model as ModelPreset).connectionId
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
      const update = this.db.prepare(
        kind === 'model'
          ? "UPDATE provider_settings SET body=json_set(body, '$.displayOrder', ?) WHERE kind=? AND id=?"
          : "UPDATE provider_settings SET body=json_set(body, '$.displayOrder', ?) WHERE kind=? AND id=?"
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
      return structuredClone({
        ...model,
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
  profile(chatId: string, chat?: ReturnType<Store['chat']>): ChatProfile {
    if (!chat) this.store.chat(chatId);
    const r = this.db.prepare('SELECT body FROM profiles WHERE chat_id=?').get(chatId) as
      | Row
      | undefined;
    return currentProfile(this, r ? parse(r.body) : defaultProfile(chatId));
  }
  profileWithMeta(
    chatId: string,
    chat: ReturnType<Store['chat']>,
    preloaded: {
      profileBody: string | null;
      wsRoutesType: string | null;
      wsRoutesJson: string | null;
      wsHasNativeRisu: boolean;
    }
  ): {
    profile: ChatProfile;
    hasNativeRisu: boolean;
    hasPackageOrNativeWork: boolean;
    nativeWork: import('../../core/content-model.js').NativeWorkContent | null;
  } {
    const saved: ChatProfile = preloaded.profileBody
      ? parse(preloaded.profileBody)
      : defaultProfile(chatId);
    const modelRoutes = parseModelRoutes(preloaded.wsRoutesType, preloaded.wsRoutesJson);
    const profile = currentProfile(this, saved, {
      modelRoutes,
      botId: chat.botId,
      checkPinnedPreset: true,
    });
    const meta = profileAttachmentMeta.get(profile);
    let hasNativeRisu = Boolean(
      meta?.hasNativeRisu || preloaded.wsHasNativeRisu || meta?.pinnedPresetHasNativeRisu
    );
    if (!hasNativeRisu && meta?.hasRelated) {
      try {
        const snap = this.snapshotReadOnly(chatId, 'inspect');
        hasNativeRisu =
          !!snap.packages?.some((pkg) => pkg.nativeRisu) ||
          Object.values(snap.promptPresets ?? {}).some(
            (preset) =>
              preset && !isNativePromptProgram(preset.program) && preset.program.nativeRisuPreset
          );
      } catch {
        hasNativeRisu = false;
      }
    }
    return {
      profile,
      hasNativeRisu,
      hasPackageOrNativeWork: Boolean(meta?.hasPackageOrNativeWork),
      nativeWork: meta?.nativeWork ?? null,
    };
  }
  updateProfile(
    chatId: string,
    change: ProfileChange,
    held?: Pick<ChatProfile, 'pinned' | 'packageAttachments'>
  ): ChatProfile {
    return this.store.transaction(() => {
      this.store.writableChat(chatId);
      const prior = this.profile(chatId);
      if (prior.revision !== change.expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
      let requestedLore: ReturnType<typeof validateLoreContextPolicy> | undefined;
      try {
        requestedLore =
          change.loreContext === undefined
            ? undefined
            : validateLoreContextPolicy(change.loreContext);
      } catch {
        throw new HttpError(400, 'Invalid lore context policy');
      }
      const pinned = change.pinned ?? prior.pinned;
      const authorNote = change.authorNote ?? prior.authorNote ?? '';
      const baseline = held ?? prior;
      const prompt = pinned?.mainPromptPresetId;
      if (prompt && prompt !== prior.pinned?.mainPromptPresetId) {
        const preset = this.reference(
          prompt === baseline.pinned?.mainPromptPresetId ? 'preserve' : 'library',
          'prompt-preset',
          prompt
        );
        if (preset.role !== 'main') throw new AppError(400, 'PINNED_PROMPT_NOT_MAIN');
      }
      if (pinned?.mainModel?.id !== baseline.pinned?.mainModel?.id)
        assertModelSelection(this, pinned?.mainModel ?? null);
      const kept = baseline.packageAttachments ?? [];
      const packageAttachments =
        change.packageAttachments === undefined
          ? prior.packageAttachments
          : change.packageAttachments.map((r) => {
              attachableContent(this, r, kept);
              return { ...r, ...currentRef(this, 'content', r) };
            });
      resolvePackageModules(this, packageAttachments ?? [], {
        latest: true,
      });
      this.store.organization.assertBotAttachments(chatId, packageAttachments);
      const result: ChatProfile = {
        ...((requestedLore ?? prior.loreContext)
          ? { loreContext: requestedLore ?? prior.loreContext }
          : {}),
        ...(prior.workSession ? { workSession: prior.workSession } : {}),
        chatId,
        revision: prior.revision + 1,
        ...(pinned && Object.keys(pinned).length ? { pinned } : {}),
        ...(authorNote ? { authorNote } : {}),
        routes: {
          ...promptWorkspace(this.store).modelRoutes,
          ...(pinned?.mainModel ? { main: structuredClone(pinned.mainModel) } : {}),
        },
        ...(packageAttachments !== undefined ? { packageAttachments } : {}),
      };
      this.db
        .prepare(
          'INSERT INTO profiles VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET body=excluded.body'
        )
        .run(
          chatId,
          json(Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'routes')))
        );
      this.store.event(chatId, 'profile.updated', chatId);
      return result;
    });
  }
  setProfileWorkSessionInTransaction(chatId: string, workSession: WorkSession): void {
    this.store.assertInTransaction();
    const row = this.db.prepare('SELECT body FROM profiles WHERE chat_id=?').get(chatId) as
      | Row
      | undefined;
    const raw: Record<string, unknown> = row
      ? parse(row.body)
      : Object.fromEntries(
          Object.entries(defaultProfile(chatId)).filter(([key]) => key !== 'routes')
        );
    raw.workSession = structuredClone(workSession);
    this.db
      .prepare(
        'INSERT INTO profiles VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET body=excluded.body'
      )
      .run(chatId, json(raw));
  }
  hasNativeRisuAttachments(chatId: string, profile?: ChatProfile): boolean {
    const epoch = this.currentEpoch();
    if (epoch >= 0) {
      const cached = this.nativeRisuCache.get(chatId);
      if (cached !== undefined) {
        this.nativeRisuCache.delete(chatId);
        this.nativeRisuCache.set(chatId, cached);
        return cached;
      }
    }
    let result = false;
    try {
      const p = profile ?? this.profile(chatId);
      const meta = profileAttachmentMeta.get(p);
      const attachmentIds = (p.packageAttachments ?? []).map((item) => item.id);
      const directAttachmentHasNativeRisu =
        meta !== undefined
          ? meta.hasNativeRisu
          : attachmentIds.length > 0 &&
            Boolean(
              this.db
                .prepare(
                  `SELECT 1 FROM versions WHERE kind='content' AND id IN (SELECT value FROM json_each(?))
                   AND json_type(body,'$.package.nativeRisu') IS NOT NULL LIMIT 1`
                )
                .get(JSON.stringify(attachmentIds))
            );
      if (directAttachmentHasNativeRisu) {
        result = true;
      } else {
        const ws = promptWorkspace(this.store);
        if (
          (!isNativePromptProgram(ws.main.program) && ws.main.program.nativeRisuPreset) ||
          (!isNativePromptProgram(ws.translation.program) &&
            ws.translation.program.nativeRisuPreset)
        ) {
          result = true;
        } else {
          const presetIds = new Set<string>();
          if (p.pinned?.mainPromptPresetId) presetIds.add(p.pinned.mainPromptPresetId);
          if (ws.main.presetId) presetIds.add(ws.main.presetId);
          if (ws.translation.presetId) presetIds.add(ws.translation.presetId);
          if (
            presetIds.size > 0 &&
            this.db
              .prepare(
                `SELECT 1 FROM versions WHERE kind='prompt-preset' AND id IN (SELECT value FROM json_each(?))
                 AND json_type(body,'$.program.nativeRisuPreset') IS NOT NULL LIMIT 1`
              )
              .get(JSON.stringify([...presetIds]))
          ) {
            result = true;
          } else if (attachmentIds.length > 0) {
            const hasRelated =
              meta !== undefined
                ? meta.hasRelated
                : Boolean(
                    this.db
                      .prepare(
                        `SELECT 1 FROM versions WHERE kind='content' AND id IN (SELECT value FROM json_each(?))
                         AND (
                           COALESCE(json_array_length(body,'$.relatedIds'),0) > 0 OR
                           COALESCE(json_array_length(body,'$.work.modules'),0) > 0 OR
                           COALESCE(json_array_length(body,'$.persona.modules'),0) > 0 OR
                           COALESCE(json_array_length(body,'$.module.modules'),0) > 0
                         ) LIMIT 1`
                      )
                      .get(JSON.stringify(attachmentIds))
                  );
            if (hasRelated) {
              const snap = this.snapshotReadOnly(chatId, 'inspect');
              result =
                !!snap.packages?.some((pkg) => pkg.nativeRisu) ||
                Object.values(snap.promptPresets ?? {}).some(
                  (preset) =>
                    preset &&
                    !isNativePromptProgram(preset.program) &&
                    preset.program.nativeRisuPreset
                );
            }
          }
        }
      }
    } catch {
      return true;
    }
    if (epoch >= 0) {
      this.nativeRisuCache.set(chatId, result);
      if (this.nativeRisuCache.size > NATIVE_RISU_CACHE_LIMIT)
        this.nativeRisuCache.delete(this.nativeRisuCache.keys().next().value!);
    }
    return result;
  }
  snapshotReadOnly(
    chatId: string,
    requiredRole: 'main' | 'translation' | 'image' | 'inspect' = 'main',
    headRevision: string | null = this.store.chat(chatId).headRevision
  ): ProfileSnapshot {
    const epoch = this.currentEpoch();
    const key = epoch >= 0 ? `${chatId}\0${requiredRole}\0${headRevision ?? ''}` : null;
    if (key !== null) {
      const cached = this.snapshotCache.get(key);
      if (cached) {
        this.snapshotCache.delete(key);
        this.snapshotCache.set(key, cached);
        return cached;
      }
    }
    const built = this.buildSnapshot(chatId, requiredRole);
    if (key !== null) {
      this.snapshotCache.set(key, built);
      if (this.snapshotCache.size > SNAPSHOT_CACHE_LIMIT)
        this.snapshotCache.delete(this.snapshotCache.keys().next().value!);
    }
    return built;
  }
  snapshot(
    chatId: string,
    requiredRole: 'main' | 'translation' | 'image' | 'inspect' = 'main',
    headRevision: string | null = this.store.chat(chatId).headRevision
  ): ProfileSnapshot {
    return structuredClone(this.snapshotReadOnly(chatId, requiredRole, headRevision));
  }
  private buildSnapshot(
    chatId: string,
    requiredRole: 'main' | 'translation' | 'image' | 'inspect' = 'main'
  ): ProfileSnapshot {
    const { optionAdjustments: _notices, ...p } = this.profile(chatId);
    const workspace = (() => {
      if (requiredRole !== 'main' && requiredRole !== 'inspect')
        return chatPromptWorkspace(this.store, { mainModel: p.pinned?.mainModel });
      try {
        return chatPromptWorkspace(this.store, p.pinned);
      } catch (error) {
        if (
          requiredRole !== 'inspect' ||
          !(error instanceof AppError) ||
          error.code !== 'PINNED_PROMPT_UNAVAILABLE'
        )
          throw error;
        return chatPromptWorkspace(this.store, { mainModel: p.pinned?.mainModel });
      }
    })();
    const models: ProfileSnapshot['models'] = {};
    const routes = { ...p.routes };
    for (const role of ['main', 'translation'] as const) {
      const r = workspaceModelRef(workspace, role);
      if (!r) continue;
      try {
        models[role] = this.modelSnapshot(r.id, role, requiredRole !== 'inspect');
      } catch (error) {
        if (role === requiredRole) throw error;
        routes[role] = null;
      }
    }
    const frozen = freezeCurrentPrompts(workspace);
    const contextRef = workspaceModelRef(workspace, 'context');
    let contextModel: ModelSnapshot | undefined;
    if (contextRef) {
      try {
        contextModel = this.modelSnapshot(contextRef.id, undefined, false);
      } catch (error) {
        if (!(error instanceof HttpError) || ![403, 404, 409].includes(error.statusCode))
          throw error;
      }
    }
    const scriptRef = workspaceModelRef(workspace, 'script');
    let scriptModel: ModelSnapshot | undefined;
    if (scriptRef) {
      try {
        scriptModel = this.modelSnapshot(scriptRef.id, undefined, false);
      } catch (error) {
        if (!(error instanceof HttpError) || ![403, 404, 409].includes(error.statusCode))
          throw error;
      }
    }
    const profile: ProfileSnapshot = {
      ...p,
      routes,
      models,
      ...resolvePackageProfile(this, p),
      ...frozen,
      ...(contextModel ? { contextModel } : {}),
      ...(contextRef && !contextModel ? { contextModelUnavailable: true as const } : {}),
      ...(scriptModel ? { scriptModel } : {}),
      ...(scriptRef && !scriptModel ? { scriptModelUnavailable: true as const } : {}),
    };
    if (profile.packages)
      profile.packages = profile.packages.map((pkg) => this.projectCachedPackage(pkg));
    for (const preset of Object.values(profile.promptPresets ?? {}))
      if (!isNativePromptProgram(preset.program) && preset.program.nativeRisuPreset)
        stripDeprecatedRisuPresetFields(preset.program.nativeRisuPreset.preset);
    return profile;
  }
  resolveJobPrompt(snapshot: RunSnapshot, input: unknown): RunSnapshot {
    const resolved = structuredClone(snapshot);
    if (
      input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.hasOwn(input, 'translationGuide')
    )
      resolved.translationGuide = structuredClone(
        (input as { translationGuide: RunSnapshot['translationGuide'] }).translationGuide
      );
    for (const role of ['translation'] as const) {
      const key = `${role}ModelSelection`;
      if (
        input &&
        typeof input === 'object' &&
        Object.hasOwn(input, `${role}ModelSnapshot`) &&
        !Object.hasOwn(input, key)
      )
        throw new HttpError(400, `${role} model snapshot requires selection`);
      if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, key))
        continue;
      const selected = record(input)[key];
      resolved.profile ??= { ...defaultProfile(resolved.chatId), models: {} };
      if (selected === null) {
        if (record(input)[`${role}ModelSnapshot`] != null)
          throw new HttpError(400, `${role} model snapshot requires selection`);
        delete resolved.profile.models[role];
        resolved.profile.routes[role] = null;
      } else {
        const reference = parseInput(modelRefSchema, selected);
        const model = validateModelSnapshot(record(input)[`${role}ModelSnapshot`]);
        if (model.id !== reference.id) throw new HttpError(400, `${role} model snapshot mismatch`);
        resolved.profile.models[role] = model;
        resolved.profile.routes[role] = reference;
      }
    }
    if (
      input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.hasOwn(input, 'translationPrompt')
    ) {
      const data = record(input);
      const current = validateCurrentPrompt(data.translationPrompt, 'translation');
      const revision = number(data.promptWorkspaceRevision, 'prompt workspace revision');
      const preset = {
        ...current,
        id: 'current-translation',
        revision,
        role: 'translation' as const,
      };
      resolved.profile ??= { ...defaultProfile(resolved.chatId), models: {} };
      resolved.profile.prompts = {
        ...resolved.profile.prompts,
        translation: { id: preset.id, revision },
      };
      resolved.profile.promptPresets = { ...resolved.profile.promptPresets, translation: preset };
      resolved.profile.promptControls = {
        ...resolved.profile.promptControls,
        [`${preset.id}@${revision}`]: { values: current.values, combinations: [] },
      };
      if (data.translationPolicy) {
        const policy = translationPolicy(data.translationPolicy);
        resolved.settings.maxCalls = policy.maxCalls;
      }
    }
    return resolved;
  }
  resources(chatId: string, p: ProfileSnapshot): Resource[] {
    return [
      ...(p.packageAttachments ?? []).flatMap((ref) => {
        if (p.nativeWork && p.nativeWork.id === ref.id && p.nativeWork.revision === ref.revision) {
          return [];
        }
        const pkg = p.packages!.find(
          (item) => item.id === ref.id && item.revision === ref.revision
        )!;
        const compiled = compileContentAttachment(pkg, ref, {
          chatId,
        });
        return compiled.resources;
      }),
    ];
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
  startAttempt(
    chatId: string | null,
    runId: string | null,
    jobId: string | null,
    request: WireRecord,
    accounting?: { kind?: UsageKind; retainContent?: boolean }
  ) {
    const id = randomUUID();
    const numericOnly = accounting?.retainContent === false;
    const safe = numericOnly ? usageOnlyWire(request) : structuredClone(request);
    if (
      safe.body &&
      typeof safe.body === 'object' &&
      !Array.isArray(safe.body) &&
      'opaqueState' in safe.body
    )
      safe.body.opaqueState = '[provider continuation withheld]';
    this.db
      .prepare(
        "INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,started_at,usage_kind,usage_detached) VALUES(?,?,?,?,?,?,?,'running',?,?,?,?)"
      )
      .run(
        id,
        chatId,
        runId,
        jobId,
        request.role,
        request.connectionId,
        request.modelId,
        json(safe),
        new Date().toISOString(),
        accounting?.kind ?? inferUsageKind(request),
        numericOnly ? 1 : 0
      );
    return id;
  }
  resumeAttempt(id: string, owner: { kind: 'run' | 'job'; id: string }, request: WireRecord) {
    const row = this.db
      .prepare('SELECT run_id,job_id,role,connection_id,model_id,request FROM attempts WHERE id=?')
      .get(id) as Row | undefined;
    const ownerColumn = owner.kind === 'run' ? 'run_id' : 'job_id';
    const batch = this.db
      .prepare(
        `SELECT 1 FROM provider_batches WHERE attempt_id=? AND owner_kind=? AND ${ownerColumn}=?`
      )
      .get(id, owner.kind, owner.id);
    const previous = row ? parse(row.request) : null;
    const rowOwnerId = owner.kind === 'run' ? row?.run_id : row?.job_id;
    if (
      !row ||
      !batch ||
      rowOwnerId !== owner.id ||
      row.role !== request.role ||
      row.connection_id !== request.connectionId ||
      row.model_id !== request.modelId ||
      previous?.protocol !== request.protocol ||
      previous?.bodySha256 !== request.bodySha256 ||
      previous?.stablePrefixSha256 !== request.stablePrefixSha256 ||
      previous?.executionMode !== 'batch'
    )
      throw new HttpError(409, 'Batch attempt recovery mismatch');
    return id;
  }
  finishAttempt(id: string, result: ProviderResult) {
    try {
      this.writeFinishedAttempt(id, result);
    } catch (error) {
      const failureLabel = reportUnexpectedFailure('attempt-finish', error);
      try {
        this.writeFinishedAttemptFallback(id, result, failureLabel);
      } catch (fallbackError) {
        reportUnexpectedFailure('attempt-finish', fallbackError);
      }
      throw error;
    }
  }
  private estimateAttemptCost(requestText: unknown, usage: ProviderResult['usage']) {
    const request = parse(requestText);
    const anthropicBatch =
      request?.executionMode === 'batch' && request?.protocol === 'anthropic-messages-v1';
    const rawUsage = usage.raw;
    const reportedTier =
      rawUsage !== null &&
      typeof rawUsage === 'object' &&
      !Array.isArray(rawUsage) &&
      typeof rawUsage.service_tier === 'string'
        ? rawUsage.service_tier
        : undefined;
    const snapshotTier = request?.pricingSnapshot?.serviceTier;
    const actualTier =
      anthropicBatch && snapshotTier === 'batch'
        ? 'batch'
        : anthropicBatch && reportedTier === 'batch' && snapshotTier !== 'batch'
          ? 'standard'
          : reportedTier;
    let estimatedCost = estimateCost(request?.pricingSnapshot, usage, actualTier);
    if (
      anthropicBatch &&
      request?.pricingSnapshot?.serviceTier !== 'batch' &&
      estimatedCost.status !== 'unavailable'
    )
      estimatedCost = {
        ...estimatedCost,
        usd: estimatedCost.usd === null ? null : estimatedCost.usd * 0.5,
        subtotalUsd: estimatedCost.subtotalUsd * 0.5,
        lines: estimatedCost.lines.map((line) => ({
          ...line,
          rate: line.rate === null ? null : line.rate * 0.5,
          usd: line.usd === null ? null : line.usd * 0.5,
        })),
        notes: [...estimatedCost.notes, 'ANTHROPIC_BATCH_50_PERCENT'],
      };
    return { request, estimatedCost };
  }
  private writeFinishedAttemptFallback(id: string, result: ProviderResult, failureLabel: string) {
    const number = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;
    const status = typeof result?.status === 'string' ? result.status : 'error';
    let row: Row | undefined;
    try {
      row = this.db.prepare('SELECT request,usage_detached FROM attempts WHERE id=?').get(id) as
        | Row
        | undefined;
    } catch {
      row = undefined;
    }
    let request: Row | null = null;
    let estimatedCost: ReturnType<typeof estimateCost> | undefined;
    try {
      request = row ? parse(row.request) : null;
      if (result?.usage && typeof result.usage === 'object') {
        estimatedCost = this.estimateAttemptCost(row?.request, result.usage).estimatedCost;
      }
    } catch {
      estimatedCost = undefined;
    }
    const rawCode = result?.error?.code;
    const safeCode =
      typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{1,95}$/u.test(rawCode) ? rawCode : null;
    const errorCode =
      row?.usage_detached && request?.diagnosticRetention !== 'safe-code-v1' ? null : safeCode;
    const rawPriceRevision = result?.usage?.priceRevision;
    const priceRevision =
      !row?.usage_detached && typeof rawPriceRevision === 'string' && rawPriceRevision.length <= 128
        ? rawPriceRevision
        : null;
    const finishedAt = new Date().toISOString();
    let responseJson: string;
    try {
      responseJson = json({
        status,
        ...(estimatedCost ? { estimatedCost } : {}),
        executionDiagnostic: { finishedAt, failureLabel },
      });
    } catch {
      responseJson = json({
        status,
        executionDiagnostic: { finishedAt, failureLabel },
      });
    }
    this.db
      .prepare(
        `UPDATE attempts SET status=?,input_tokens=?,output_tokens=?,cost_usd=?,price_revision=?,error=?,
          estimated_usd=?,estimated_subtotal_usd=?,estimate_status=?,response=?,
          request=CASE WHEN usage_detached=1 AND json_type(request,'$.judgment.kind')='text' THEN json_object('judgment',json_object('kind',json_extract(request,'$.judgment.kind'))) WHEN usage_detached=1 AND json_extract(request,'$.executionMode')='batch' THEN json_object('executionMode','batch') WHEN usage_detached=1 THEN '{}' ELSE request END
          WHERE id=? AND status='running'`
      )
      .run(
        status,
        number(result?.usage?.inputTokens),
        number(result?.usage?.outputTokens),
        number(result?.usage?.costUsd),
        priceRevision,
        errorCode,
        estimatedCost ? number(estimatedCost.usd) : null,
        estimatedCost ? number(estimatedCost.subtotalUsd) : null,
        estimatedCost?.status ?? null,
        responseJson,
        id
      );
  }
  private writeFinishedAttempt(id: string, result: ProviderResult) {
    const row = this.db
      .prepare('SELECT request,usage_detached,started_at FROM attempts WHERE id=?')
      .get(id) as Row | undefined;
    const { request, estimatedCost } = this.estimateAttemptCost(row?.request, result.usage);
    const finishedAt = new Date().toISOString();
    const elapsedMs = Date.parse(finishedAt) - Date.parse(String(row?.started_at));
    const { timing, faults, ...reported } = result;
    const executionDiagnostic = {
      finishedAt,
      elapsedMs: Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : null,
      ...(faults?.length ? { faults } : {}),
      ...Object.fromEntries(
        (
          [
            'firstByteMs',
            'firstTextMs',
            'firstThoughtMs',
            'streamMs',
            'requestBytes',
            'responseBytes',
          ] as const
        ).flatMap((key) => {
          const value = timing?.[key];
          return typeof value === 'number' && Number.isFinite(value) && value >= 0
            ? [[key, value]]
            : [];
        })
      ),
    };
    const safeDetachedError =
      request?.diagnosticRetention === 'safe-code-v1' &&
      typeof result.error?.code === 'string' &&
      /^[A-Z][A-Z0-9_]{1,95}$/u.test(result.error.code)
        ? result.error.code
        : null;
    const safe = {
      ...structuredClone(reported),
      estimatedCost,
      opaqueState: result.opaqueState === null ? null : '[provider continuation withheld]',
      executionDiagnostic,
    };
    this.db
      .prepare(
        "UPDATE attempts SET status=?,response=?,input_tokens=?,output_tokens=?,cost_usd=?,raw_usage=?,price_revision=?,error=?,estimated_usd=?,estimated_subtotal_usd=?,estimate_status=?,request=CASE WHEN usage_detached=1 AND json_type(request,'$.judgment.kind')='text' THEN json_object('judgment',json_object('kind',json_extract(request,'$.judgment.kind'))) WHEN usage_detached=1 AND json_extract(request,'$.executionMode')='batch' THEN json_object('executionMode','batch') WHEN usage_detached=1 THEN '{}' ELSE request END WHERE id=? AND status='running'"
      )
      .run(
        result.status,
        json(
          row?.usage_detached
            ? {
                ...usageOnlyResult(result, estimatedCost),
                ...(safeDetachedError ? { error: { code: safeDetachedError } } : {}),
                executionDiagnostic,
              }
            : safe
        ),
        result.usage.inputTokens,
        result.usage.outputTokens,
        result.usage.costUsd,
        row?.usage_detached ? null : json(result.usage.raw),
        row?.usage_detached ? null : result.usage.priceRevision,
        row?.usage_detached ? safeDetachedError : (result.error?.code ?? null),
        estimatedCost.usd,
        estimatedCost.subtotalUsd,
        estimatedCost.status,
        id
      );
  }
  mockAttempt(
    chatId: string,
    runId: string | null,
    jobId: string | null,
    role: string,
    input: unknown
  ) {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,is_synthetic) VALUES(?,?,?,?,?,'local-scripted','deterministic-fixture','mock',?,1)"
      )
      .run(id, chatId, runId, jobId, role, json({ mock: true, input }));
    return id;
  }
  attempts(chatId: string): Attempt[] {
    return (
      this.db.prepare('SELECT * FROM attempts WHERE chat_id=? ORDER BY rowid').all(chatId) as Row[]
    ).map((r) => {
      const request = parse(r.request);
      const response = parse(r.response);
      return {
        id: r.id,
        runId: r.run_id,
        jobId: r.job_id,
        role: r.role,
        connectionId: r.connection_id,
        modelId: r.model_id,
        status: r.status,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        costUsd: r.cost_usd,
        estimatedCost: response?.estimatedCost,
        pricingSnapshot: request?.pricingSnapshot,
        pricingStartedAt: request?.pricingStartedAt,
        rawUsage: parse(r.raw_usage),
        priceRevision: r.price_revision,
        error: r.error,
        request,
        response,
      };
    });
  }
  assets(chatId?: string, includeHidden = false): Asset[] {
    const visible = includeHidden
      ? ''
      : " AND NOT EXISTS (SELECT 1 FROM library_hidden WHERE kind='asset' AND id=assets.id)";
    return (
      (chatId
        ? this.db.prepare(`SELECT body FROM assets WHERE chat_id=?${visible}`).all(chatId)
        : this.db.prepare(`SELECT body FROM assets WHERE 1=1${visible}`).all()) as Row[]
    ).map((r) => parse(r.body));
  }
  asset(id: string) {
    const r = this.db
      .prepare(
        'SELECT a.body,a.hash,i.bytes FROM assets a JOIN image_blobs i ON i.hash=a.hash WHERE a.id=?'
      )
      .get(id) as Row | undefined;
    if (!r) throw new AppError(404, 'IMAGE_NOT_FOUND');
    const bytes = readExternalBlob(this.db, String(r.hash), r.bytes as Uint8Array | null);
    if (!bytes) throw new AppError(404, 'IMAGE_NOT_FOUND');
    return { asset: parse(r.body) as Asset, bytes };
  }
  createAsset(
    chatId: string,
    {
      mime,
      base64,
      generationMeta,
      ...details
    }: ChatAssetDetails & {
      mime: string;
      base64: string;
      generationMeta?: StoredImage['generationMeta'];
    }
  ) {
    this.store.writableChat(chatId);
    const image = decodeImage(mime, base64);
    return this.insertAsset(chatId, image.mime, image.hash, details, {
      ...image,
      ...(generationMeta ? { generationMeta } : {}),
    });
  }
  writableAsset(chatId: string, assetId: string): Asset {
    this.store.writableChat(chatId);
    const row = this.db
      .prepare('SELECT body FROM assets WHERE id=? AND chat_id=?')
      .get(assetId, chatId) as Row | undefined;
    if (!row || this.isHidden('asset', assetId)) throw new AppError(409, 'REVISION_CONFLICT');
    return parse(row.body) as Asset;
  }

  reuseIllustrationAsset(chatId: string, image: { hash: string; mime: string; caption: string }) {
    const row = this.db
      .prepare(`SELECT body FROM assets a WHERE chat_id=? AND hash=?
      AND NOT EXISTS (SELECT 1 FROM library_hidden WHERE kind='asset' AND id=a.id)
      ORDER BY rowid LIMIT 1`)
      .get(chatId, image.hash);
    if (row) return parse(row.body) as Asset;
    const caption = image.caption.trim();
    const asset = this.insertAsset(chatId, image.mime, image.hash, {
      title: caption.slice(0, 200).replace(/[\uD800-\uDBFF]$/u, '') || '삽화',
      description: caption.slice(0, 2000).replace(/[\uD800-\uDBFF]$/u, ''),
      actor: '',
      outfit: '',
      location: '',
      allowedUse: 'profile',
    });
    this.store.event(chatId, 'asset.created', asset.id);
    return asset;
  }

  private insertAsset(
    chatId: string,
    mime: string,
    hash: string,
    details: ChatAssetDetails,
    upload?: StoredImage
  ) {
    const id = randomUUID();
    const result: Asset = {
      id,
      chatId,
      revision: 1,
      ...details,
      mime,
      hash,
      url: `/api/assets/${id}`,
    };
    if (upload) storeImage(this.db, upload);
    this.db
      .prepare('INSERT INTO assets VALUES(?,?,?,?)')
      .run(id, chatId, json(result), result.hash);
    return result;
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
      assets: summary ? [] : this.assets(),
    };
  }
}

function currentRef(product: ProductStore, kind: string, reference: ContentRef): ContentRef {
  const current = product.db
    .prepare('SELECT id,revision FROM versions WHERE kind=? AND id=?')
    .get(kind, reference.id) as ContentRef | undefined;
  if (!current) throw new HttpError(404, `${kind} revision not found`);
  return { id: current.id, revision: current.revision };
}
type ProfileAttachmentMeta = {
  hasNativeRisu: boolean;
  hasRelated: boolean;
  hasPackageOrNativeWork: boolean;
  nativeWork: import('../../core/content-model.js').NativeWorkContent | null;
  pinnedPresetHasNativeRisu: boolean;
};

const profileAttachmentMeta = new WeakMap<ChatProfile, ProfileAttachmentMeta>();

function currentProfile(
  product: ProductStore,
  saved: ChatProfile,
  options?: {
    modelRoutes?: import('../../core/product.js').ModelWorkspace['routes'];
    botId?: string | null;
    checkPinnedPreset?: boolean;
  }
): ChatProfile {
  const result = {
    ...saved,
    routes: {
      ...(options?.modelRoutes ?? currentModelRoutes(product.store)),
      ...(saved.pinned?.mainModel ? { main: structuredClone(saved.pinned.mainModel) } : {}),
    },
  };
  const attachmentIds = saved.packageAttachments
    ? [...new Set(saved.packageAttachments.map((r) => r.id))]
    : [];
  const queryContentIds = new Set(attachmentIds);
  if (options?.botId) queryContentIds.add(options.botId);
  const pinnedPresetId = options?.checkPinnedPreset ? saved.pinned?.mainPromptPresetId : undefined;
  let hasNativeRisu = false;
  let hasRelated = false;
  let hasPackageOrNativeWork = false;
  let pinnedPresetHasNativeRisu = false;
  let nativeWork: import('../../core/content-model.js').NativeWorkContent | null = null;

  if (saved.packageAttachments && saved.packageAttachments.length === 0) {
    result.packageAttachments = [];
  }

  if (queryContentIds.size > 0 || pinnedPresetId) {
    const contentIdsList = [...queryContentIds];
    const rows = product.db
      .prepare(
        `SELECT kind, id, revision,
          CASE WHEN kind='content' THEN json_extract(body,'$.format') END AS format,
          CASE WHEN kind='content' THEN (json_type(body,'$.package') IS NOT NULL) ELSE 0 END AS hasPackage,
          CASE WHEN kind='content' THEN (json_type(body,'$.package.nativeRisu') IS NOT NULL)
               WHEN kind='prompt-preset' THEN (json_type(body,'$.program.nativeRisuPreset') IS NOT NULL)
               ELSE 0 END AS hasNativeRisu,
          CASE WHEN kind='content' THEN (
            COALESCE(json_array_length(body,'$.relatedIds'),0) > 0 OR
            COALESCE(json_array_length(body,'$.work.modules'),0) > 0 OR
            COALESCE(json_array_length(body,'$.persona.modules'),0) > 0 OR
            COALESCE(json_array_length(body,'$.module.modules'),0) > 0
          ) ELSE 0 END AS hasRelated,
          CASE WHEN kind='content' AND json_extract(body,'$.format')='native-work-v1' THEN body END AS nativeWorkBody
         FROM versions
         WHERE (kind='content' AND id IN (SELECT value FROM json_each(?)))
         ${pinnedPresetId ? "OR (kind='prompt-preset' AND id=?)" : ''}`
      )
      .all(JSON.stringify(contentIdsList), ...(pinnedPresetId ? [pinnedPresetId] : [])) as {
      kind: string;
      id: string;
      revision: number;
      format: string | null;
      hasPackage: number;
      hasNativeRisu: number;
      hasRelated: number;
      nativeWorkBody: string | null;
    }[];
    const contentById = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      if (row.kind === 'content') {
        contentById.set(row.id, row);
      } else if (row.kind === 'prompt-preset' && row.hasNativeRisu) {
        pinnedPresetHasNativeRisu = true;
      }
    }
    if (saved.packageAttachments && saved.packageAttachments.length > 0) {
      result.packageAttachments = saved.packageAttachments.map((r) => {
        const current = contentById.get(r.id);
        if (!current) throw new HttpError(404, 'content revision not found');
        if (current.hasNativeRisu) hasNativeRisu = true;
        if (current.hasRelated) hasRelated = true;
        if (current.format === 'native-work-v1' || current.hasPackage) {
          hasPackageOrNativeWork = true;
        }
        return { ...r, id: current.id, revision: current.revision };
      });
    }
    const tryNativeWork = (id: string | null | undefined) => {
      if (!id) return null;
      const row = contentById.get(id);
      if (!row?.nativeWorkBody) return null;
      try {
        const parsed = { ...JSON.parse(row.nativeWorkBody), id: row.id, revision: row.revision };
        return isNativeWorkContent(parsed) ? parsed : null;
      } catch {
        return null;
      }
    };
    nativeWork =
      tryNativeWork(options?.botId) ??
      tryNativeWork(result.packageAttachments?.find((item) => item.role === 'bot')?.id);
  }
  profileAttachmentMeta.set(result, {
    hasNativeRisu,
    hasRelated,
    hasPackageOrNativeWork,
    nativeWork,
    pinnedPresetHasNativeRisu,
  });
  return result;
}
export function attachableContent(
  product: ProductStore,
  ref: Pick<ContentAttachment, 'id' | 'role'>,
  held: readonly ContentAttachment[]
): Content {
  const kept = held.some((h) => h.id === ref.id && h.role === ref.role);
  const content = product.reference(kept ? 'preserve' : 'library', 'content', ref.id);
  if (isNativeWorkContent(content)) {
    if (ref.role !== 'bot') throw new HttpError(400, 'Native work can only attach as bot');
    return content;
  }
  if (isNativePersonaContent(content)) {
    if (ref.role !== 'persona') {
      throw new HttpError(400, 'Native persona can only attach as persona');
    }
    return content;
  }
  if (isNativeModuleContent(content)) {
    if (ref.role !== 'module') {
      throw new HttpError(400, 'Native module can only attach as module');
    }
    return content;
  }
  if (!content.package) throw new HttpError(400, 'Content is not a package');
  return content;
}
