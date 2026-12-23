import { RISU_AGGREGATE_IMAGES_MAX } from './risu-limits.js';
import {
  validateAttachmentPackage,
  validateLegacyRisuPackage,
  type AttachmentPackage,
} from './risu-content.js';
import {
  contentModuleRefs,
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativeWorkContent,
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
  projectContentAttachmentPackage,
} from './content-model.js';
import { validateNativeModule } from './native-module.js';
import { validateNativePersona } from './native-persona.js';
import {
  usesNativeWorkV4Fields,
  usesNativeWorkV5Fields,
  usesNativeWorkV6Fields,
  usesNativeWorkV7Fields,
  usesNativeWorkV9Fields,
  validateNativeWork,
} from './native-work.js';
import { collectProjectionImageIds, validatePortableNarrativeGraph } from './narrative-entities.js';
import { SOURCE_TEXT_MAX_CHARS } from './content-limits.js';
import { IDENTITY_PATTERN } from './identity.js';
import { resolvePackageGraph } from './package-graph.js';
import { PACKAGE_IMAGE_MIMES } from './package-images.js';
import { PACKAGE_AUDIO_MIMES, PACKAGE_FONT_MIMES } from './package-media.js';
import {
  isNativeCreativeProgram,
  isNativePromptProgram,
  isNativeTranslationProgram,
  validateNativeCreativeProgram,
  validateNativeTranslationProgram,
} from './creative-preset.js';
import {
  resolveEditablePromptValues,
  resolveControlValues,
  validateEditableRisuPrompt,
  validateControlDefinitions,
} from './risu-prompt.js';
import { matchesPromptCombination } from './prompt-combinations.js';
import {
  NATIVE_TRANSFER_FORMAT,
  NATIVE_TRANSFER_VERSION,
  NATIVE_TRANSFER_VERSION_V2,
  NATIVE_TRANSFER_VERSION_V3,
  NATIVE_TRANSFER_VERSION_V4,
  NATIVE_TRANSFER_VERSION_V5,
  NATIVE_TRANSFER_VERSION_V6,
  NATIVE_TRANSFER_VERSION_V7,
  NATIVE_TRANSFER_VERSION_V8,
  NATIVE_TRANSFER_VERSION_V9,
  type NativeTransferFile,
  type NativeTransferMedia,
  type NativeTransferPrepare,
} from './native-transfer.js';

export class NativeTransferError extends Error {
  readonly statusCode = 400;
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}
function fail(code: string): never {
  throw new NativeTransferError(`NATIVE_TRANSFER_${code}`);
}
function object(value: unknown, fields: string[]): Record<string, any> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).some(
      (key) =>
        typeof key !== 'string' ||
        !fields.includes(key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value')
    )
  )
    fail('FIELDS');
  return value as Record<string, any>;
}
function text(value: unknown, max: number, empty = false): asserts value is string {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim())) fail('TEXT');
}
function list(value: unknown, max: number): any[] {
  if (!Array.isArray(value) || value.length > max) fail('LIST');
  return value as any[];
}
function identity(value: unknown) {
  text(value, 100);
  if (!IDENTITY_PATTERN.test(value)) fail('IDENTITY');
}
function revision(value: unknown) {
  if (!Number.isSafeInteger(value) || Number(value) < 1) fail('REVISION');
}
function unique(values: string[]) {
  if (new Set(values).size !== values.length) fail('DUPLICATE');
}
function origin(value: unknown) {
  if (value === undefined) return;
  const item = object(value, ['format', 'digest', 'entryKey', 'sourceId', 'sourceRevision']);
  if (item.format !== NATIVE_TRANSFER_FORMAT || !/^[a-f0-9]{64}$/u.test(item.digest))
    fail('ORIGIN');
  identity(item.entryKey);
  identity(item.sourceId);
  revision(item.sourceRevision);
}

export type ValidatedNativeTransfer = {
  file: NativeTransferFile;
  packages: Map<string, AttachmentPackage>;
  persistOrder: string[];
  entries: NativeTransferPrepare['entries'];
  warnings: NativeTransferPrepare['warnings'];
};

export type PreparedNativeTransferFile = Omit<NativeTransferFile, 'images' | 'media'> & {
  images: Omit<NativeTransferFile['images'][number], 'base64'>[];
  media?: Omit<NativeTransferMedia, 'base64'>[];
};
export type ValidatedPreparedNativeTransfer = Omit<ValidatedNativeTransfer, 'file'> & {
  file: PreparedNativeTransferFile;
};
export function validateNativeTransfer(value: unknown): ValidatedNativeTransfer {
  return validateTransfer<NativeTransferFile>(value, false);
}
export function validatePreparedNativeTransfer(value: unknown): ValidatedPreparedNativeTransfer {
  return validateTransfer<PreparedNativeTransferFile>(value, true);
}
const LEGACY_STAGE_VIEW_PLACEMENTS = new Set(['dock', 'pin', 'overlay']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

function normalizeLegacyNativeWorkForTransfer(
  rawWork: unknown,
  entryKey: string
): {
  workInput: unknown;
  warnings: NativeTransferPrepare['warnings'];
  migratedLegacyPlacementToStage: boolean;
  hadNativeV7Field: boolean;
} {
  if (!isPlainRecord(rawWork)) {
    return {
      workInput: rawWork,
      warnings: [],
      migratedLegacyPlacementToStage: false,
      hadNativeV7Field: false,
    };
  }
  const cloned = structuredClone(rawWork) as Record<string, unknown>;
  const warnings: NativeTransferPrepare['warnings'] = [];
  let migratedLegacyPlacementToStage = false;
  let hadNativeV7Field = false;

  if (Object.hasOwn(cloned, 'startSetup')) {
    delete cloned.startSetup;
    warnings.push({
      code: 'NATIVE_WORK_LEGACY_START_SETUP_DROPPED',
      key: entryKey,
      message: '구버전 시작 마법사(startSetup) 설정은 현재 작품 옵션 체계로 대체되어 제외했어요.',
    });
  }

  if (isPlainRecord(cloned.presentation) && Object.hasOwn(cloned.presentation, 'storyUi')) {
    delete cloned.presentation.storyUi;
    if (Object.keys(cloned.presentation).length === 0) {
      delete cloned.presentation;
    }
    warnings.push({
      code: 'NATIVE_WORK_LEGACY_STORY_UI_DROPPED',
      key: entryKey,
      message: '네이티브 작품의 구버전 Story UI 설정(presentation.storyUi)은 제외했어요.',
    });
  }

  if (isPlainRecord(cloned.audio) && isPlainRecord(cloned.audio.themes)) {
    let droppedAudioFields = false;
    for (const theme of Object.values(cloned.audio.themes)) {
      if (!isPlainRecord(theme)) continue;
      if (Object.hasOwn(theme, 'dailyFirstTrack')) {
        delete theme.dailyFirstTrack;
        droppedAudioFields = true;
      }
      if (Object.hasOwn(theme, 'followUpThemeIds')) {
        delete theme.followUpThemeIds;
        droppedAudioFields = true;
      }
    }
    if (droppedAudioFields) {
      warnings.push({
        code: 'NATIVE_WORK_LEGACY_AUDIO_THEME_FIELDS_DROPPED',
        key: entryKey,
        message: '구버전 오디오 테마의 폐기된 재생 규칙을 정리했어요.',
      });
    }
  }

  if (Array.isArray(cloned.views)) {
    const droppedTemplateTags: string[] = [];
    const migratedPlacementTags: string[] = [];
    for (const rawView of cloned.views) {
      if (!isPlainRecord(rawView)) continue;
      const tagLabel = typeof rawView.tag === 'string' && rawView.tag ? rawView.tag : 'view';
      const hadTemplateMarkup =
        typeof rawView.htmlTemplate === 'string' && rawView.htmlTemplate.trim().length > 0;
      const wasTemplateMode = rawView.renderMode === 'template';
      if (Object.hasOwn(rawView, 'htmlTemplate')) delete rawView.htmlTemplate;
      if (Object.hasOwn(rawView, 'renderMode')) delete rawView.renderMode;
      if (hadTemplateMarkup || wasTemplateMode) {
        droppedTemplateTags.push(tagLabel);
      }
      if (Object.hasOwn(rawView, 'pinSlot')) delete rawView.pinSlot;
      if (Object.hasOwn(rawView, 'dock')) delete rawView.dock;

      if (rawView.placement === 'stage' || rawView.frameless !== undefined) {
        hadNativeV7Field = true;
      } else if (
        typeof rawView.placement === 'string' &&
        LEGACY_STAGE_VIEW_PLACEMENTS.has(rawView.placement)
      ) {
        if (rawView.placement === 'dock') {
          hadNativeV7Field = true;
        } else {
          migratedLegacyPlacementToStage = true;
        }
        migratedPlacementTags.push(`${tagLabel}(${rawView.placement})`);
        rawView.placement = 'stage';
      }
    }
    if (droppedTemplateTags.length > 0) {
      warnings.push({
        code: 'NATIVE_WORK_LEGACY_HTML_TEMPLATE_DROPPED',
        key: entryKey,
        message: `구버전 Mustache 템플릿 뷰(${droppedTemplateTags.join(', ')})의 htmlTemplate 본문은 제외하고 뷰 정의만 가져왔어요. 필요하면 QuickJS renderView 스크립트로 옮겨 사용할 수 있어요.`,
      });
    }
    if (migratedPlacementTags.length > 0) {
      warnings.push({
        code: 'NATIVE_WORK_LEGACY_VIEW_PLACEMENT_MIGRATED',
        key: entryKey,
        message: `구버전 커스텀 뷰 배치(${migratedPlacementTags.join(', ')})를 상시 스테이지(stage) 배치로 변환했어요.`,
      });
    }
  }

  return {
    workInput: cloned,
    warnings,
    migratedLegacyPlacementToStage,
    hadNativeV7Field,
  };
}

function validateTransfer<T extends NativeTransferFile | PreparedNativeTransferFile>(
  value: unknown,
  preparedImages: boolean
): Omit<ValidatedNativeTransfer, 'file'> & { file: T } {
  const raw = object(value, [
    'format',
    'version',
    'roots',
    'contents',
    'prompts',
    'images',
    'media',
  ]);
  if (
    raw.format !== NATIVE_TRANSFER_FORMAT ||
    (raw.version !== NATIVE_TRANSFER_VERSION &&
      raw.version !== NATIVE_TRANSFER_VERSION_V2 &&
      raw.version !== NATIVE_TRANSFER_VERSION_V3 &&
      raw.version !== NATIVE_TRANSFER_VERSION_V4 &&
      raw.version !== NATIVE_TRANSFER_VERSION_V5 &&
      raw.version !== NATIVE_TRANSFER_VERSION_V6 &&
      raw.version !== NATIVE_TRANSFER_VERSION_V7 &&
      raw.version !== NATIVE_TRANSFER_VERSION_V8 &&
      raw.version !== NATIVE_TRANSFER_VERSION_V9)
  )
    fail('FORMAT');
  if (raw.media !== undefined && raw.version < NATIVE_TRANSFER_VERSION_V6) fail('FORMAT');
  const contents = list(raw.contents, 1000),
    prompts = list(raw.prompts, 1000);
  if (contents.length + prompts.length > 1000) fail('ENTRY_LIMIT');
  const roots = list(raw.roots, 1000);
  if (!roots.length) fail('ROOTS');
  const images = list(raw.images, RISU_AGGREGATE_IMAGES_MAX);
  const warnings: NativeTransferPrepare['warnings'] = [];
  const normalizedNativeWorks = new Map<string, ReturnType<typeof validateNativeWork>>();
  for (const entry of contents) {
    object(
      entry,
      raw.version === NATIVE_TRANSFER_VERSION
        ? ['key', 'source', 'modules', 'origin']
        : ['key', 'source', 'modules', 'origin', 'narrativeGraph']
    );
    identity(entry.key);
    origin(entry.origin);
    const rawFormat =
      entry.source && typeof entry.source === 'object' && !Array.isArray(entry.source)
        ? (entry.source as Record<string, unknown>).format
        : undefined;
    let contentImageIds: Set<string>;
    if (rawFormat === NATIVE_WORK_FORMAT) {
      if (raw.version < NATIVE_TRANSFER_VERSION_V2) fail('FORMAT');
      const source = object(entry.source, [
        'id',
        'revision',
        'kind',
        'format',
        'title',
        'description',
        'work',
      ]);
      identity(source.id);
      revision(source.revision);
      if (source.kind !== 'bot' || source.format !== NATIVE_WORK_FORMAT) fail('CONTENT');
      text(source.title, 200);
      text(source.description, 4000, true);
      const modules = list(entry.modules, 100);
      modules.forEach(identity);
      unique(modules);
      const legacyNormalized = normalizeLegacyNativeWorkForTransfer(source.work, entry.key);
      let work: ReturnType<typeof validateNativeWork> | undefined;
      try {
        work = validateNativeWork(legacyNormalized.workInput);
      } catch {
        fail('CONTENT');
      }
      if (usesNativeWorkV9Fields(work!) && raw.version < NATIVE_TRANSFER_VERSION_V9) {
        fail('FORMAT');
      }
      if ((work!.modules?.length ?? 0) !== modules.length) fail('MODULE_BINDINGS');
      const hasV7WithoutMigratedStage =
        legacyNormalized.hadNativeV7Field ||
        (work!.scripts !== undefined && work!.scripts.modules.length > 0) ||
        work!.openings.some((opening) => opening.hidden === true);
      const requiresV7 = legacyNormalized.migratedLegacyPlacementToStage
        ? hasV7WithoutMigratedStage
        : usesNativeWorkV7Fields(work!);
      if (requiresV7 && raw.version < NATIVE_TRANSFER_VERSION_V7) {
        fail('FORMAT');
      }
      if (usesNativeWorkV6Fields(work!) && raw.version < NATIVE_TRANSFER_VERSION_V6) {
        fail('FORMAT');
      }
      if (usesNativeWorkV5Fields(work!) && raw.version < NATIVE_TRANSFER_VERSION_V5) {
        fail('FORMAT');
      }
      if (usesNativeWorkV4Fields(work!) && raw.version < NATIVE_TRANSFER_VERSION_V4) {
        fail('FORMAT');
      }
      if (legacyNormalized.warnings.length > 0) {
        warnings.push(...legacyNormalized.warnings);
      }
      normalizedNativeWorks.set(entry.key, work!);
      contentImageIds = new Set(work!.images.map((img) => img.id));
    } else if (rawFormat === NATIVE_PERSONA_FORMAT) {
      if (raw.version < NATIVE_TRANSFER_VERSION_V8) fail('FORMAT');
      const source = object(entry.source, [
        'id',
        'revision',
        'kind',
        'format',
        'title',
        'description',
        'persona',
      ]);
      identity(source.id);
      revision(source.revision);
      if (source.kind !== 'persona' || source.format !== NATIVE_PERSONA_FORMAT) fail('CONTENT');
      text(source.title, 200);
      text(source.description, 4000, true);
      const modules = list(entry.modules, 100);
      modules.forEach(identity);
      unique(modules);
      let persona: ReturnType<typeof validateNativePersona> | undefined;
      try {
        persona = validateNativePersona(source.persona);
      } catch {
        fail('CONTENT');
      }
      if ((persona!.modules?.length ?? 0) !== modules.length) fail('MODULE_BINDINGS');
      contentImageIds = new Set(persona!.images.map((img) => img.id));
    } else if (rawFormat === NATIVE_MODULE_FORMAT) {
      if (raw.version < NATIVE_TRANSFER_VERSION_V8) fail('FORMAT');
      const source = object(entry.source, [
        'id',
        'revision',
        'kind',
        'format',
        'title',
        'description',
        'module',
      ]);
      identity(source.id);
      revision(source.revision);
      if (source.kind !== 'module' || source.format !== NATIVE_MODULE_FORMAT) fail('CONTENT');
      text(source.title, 200);
      text(source.description, 4000, true);
      const modules = list(entry.modules, 100);
      modules.forEach(identity);
      unique(modules);
      let mod: ReturnType<typeof validateNativeModule> | undefined;
      try {
        mod = validateNativeModule(source.module);
      } catch {
        fail('CONTENT');
      }
      if ((mod!.modules?.length ?? 0) !== modules.length) fail('MODULE_BINDINGS');
      contentImageIds = new Set(mod!.images.map((img) => img.id));
    } else if (rawFormat !== undefined) {
      fail('FORMAT');
    } else {
      const source = object(entry.source, [
        'id',
        'revision',
        'kind',
        'title',
        'description',
        'text',
        'loading',
        'relatedIds',
        'package',
      ]);
      identity(source.id);
      revision(source.revision);
      if (
        !['bot', 'persona', 'module'].includes(source.kind) ||
        !['pinned', 'discoverable'].includes(source.loading)
      )
        fail('CONTENT');
      text(source.title, 200);
      text(source.description, 4000, true);
      text(source.text, SOURCE_TEXT_MAX_CHARS, true);
      const related = list(source.relatedIds, 100);
      related.forEach(identity);
      unique(related);
      const modules = list(entry.modules, 100);
      modules.forEach(identity);
      unique(modules);
      const pkg = validateLegacyRisuPackage(source.package);
      if (
        pkg.id !== source.id ||
        pkg.revision !== source.revision ||
        pkg.title !== source.title ||
        pkg.description !== source.description ||
        pkg.body !== source.text
      )
        fail('CONTENT_IDENTITY');
      if ((pkg.modules?.length ?? 0) !== modules.length) fail('MODULE_BINDINGS');
      contentImageIds = new Set((pkg.images ?? []).map((img) => img.id));
    }
    if (entry.narrativeGraph !== undefined) {
      let graph: ReturnType<typeof validatePortableNarrativeGraph> | undefined;
      try {
        graph = validatePortableNarrativeGraph(entry.narrativeGraph);
      } catch {
        fail('CONTENT');
      }
      for (const entity of graph!.entities) {
        for (const imageId of collectProjectionImageIds(entity.projection)) {
          if (!contentImageIds.has(imageId)) fail('IMAGE_REFERENCES');
        }
      }
    }
  }
  let combinationCount = 0;
  for (const entry of prompts) {
    object(entry, ['key', 'source', 'combinations', 'origin']);
    identity(entry.key);
    origin(entry.origin);
    const source = object(entry.source, ['id', 'revision', 'title', 'role', 'program', 'values']);
    identity(source.id);
    revision(source.revision);
    text(source.title, 200);
    if (!['main', 'translation'].includes(source.role)) fail('PROMPT_ROLE');
    const isNativeCreative = isNativeCreativeProgram(source.program);
    const isNativeTranslation = isNativeTranslationProgram(source.program);
    if (
      (isNativeCreative && (raw.version < NATIVE_TRANSFER_VERSION_V3 || source.role !== 'main')) ||
      (isNativeTranslation &&
        (raw.version < NATIVE_TRANSFER_VERSION_V3 || source.role !== 'translation'))
    ) {
      fail('FORMAT');
    }
    let program:
      | ReturnType<typeof validateEditableRisuPrompt>
      | ReturnType<typeof validateNativeCreativeProgram>
      | ReturnType<typeof validateNativeTranslationProgram>;
    try {
      program = isNativeCreative
        ? validateNativeCreativeProgram(source.program)
        : isNativeTranslation
          ? validateNativeTranslationProgram(source.program)
          : validateEditableRisuPrompt(source.program);
    } catch {
      fail('PROMPT');
    }
    resolveEditablePromptValues(program, source.values ?? {});
    for (const combination of list(entry.combinations, 1000)) {
      if (++combinationCount > 1000) fail('COMBINATION_LIMIT');
      object(combination, ['id', 'revision', 'title', 'role', 'values', 'owner', 'controls']);
      identity(combination.id);
      revision(combination.revision);
      text(combination.title, 200);
      const owner = object(combination.owner, ['kind', 'id']);
      if (owner.kind !== 'preset' || owner.id !== source.id || combination.role !== source.role)
        fail('COMBINATION_OWNER');
      resolveControlValues(validateControlDefinitions(combination.controls), combination.values);
      if (
        !matchesPromptCombination(
          combination,
          owner as { kind: 'preset'; id: string },
          source.role,
          program
        )
      )
        warnings.push({
          code: 'COMBINATION_INACTIVE',
          key: entry.key,
          message: `옵션 조합 “${combination.title}”은 이전 옵션 정의를 보존하며 현재 프롬프트에는 적용되지 않아요.`,
        });
    }
  }
  unique([...contents, ...prompts].map((entry) => entry.key));
  unique(contents.map((entry) => entry.source.id));
  unique(prompts.map((entry) => entry.source.id));
  unique(prompts.flatMap((entry) => entry.combinations.map((item: any) => item.id)));
  const contentByKey = new Map(contents.map((entry) => [entry.key as string, entry]));
  const contentById = new Map(contents.map((entry) => [entry.source.id as string, entry]));
  const packages = new Map<string, AttachmentPackage>();
  for (const entry of contents) {
    const declaredModules = contentModuleRefs(entry.source);
    if (entry.modules.length !== declaredModules.length) {
      fail('MODULE_BINDINGS');
    }
    for (const [index, key] of entry.modules.entries()) {
      const dependency = contentByKey.get(key);
      const isValidDep =
        Boolean(dependency) &&
        (isNativeModuleContent(dependency.source) ||
          (isLegacyRisuContent(dependency.source) && Boolean(dependency.source.package)));
      if (!isValidDep || dependency!.source.id !== declaredModules[index]?.id) {
        fail('MODULE_BINDINGS');
      }
    }
    if (isNativeWorkContent(entry.source)) continue;
    const basePkg = projectContentAttachmentPackage(entry.source);
    packages.set(
      entry.key,
      validateAttachmentPackage({
        ...basePkg,
        ...(declaredModules.length > 0
          ? {
              modules: entry.modules.map((key: string) => {
                const source = contentByKey.get(key)!.source;
                return { id: source.id, revision: source.revision };
              }),
            }
          : {}),
      })
    );
    if (
      isLegacyRisuContent(entry.source) &&
      entry.source.relatedIds.some((id: string) => !contentById.has(id))
    )
      warnings.push({
        code: 'EXTERNAL_RELATED_IDS',
        key: entry.key,
        message: '파일에 없는 관련 자료는 자동 연결하지 않아요.',
      });
  }
  const reached = new Set<string>(),
    persistOrder: string[] = [];
  const rootKeys = new Set<string>();
  for (const root of roots) {
    object(root, ['kind', 'key']);
    identity(root.key);
    if (rootKeys.has(root.key)) fail('DUPLICATE_ROOT');
    rootKeys.add(root.key);
    if (root.kind === 'prompt-preset') {
      if (!prompts.some((entry) => entry.key === root.key)) fail('ROOTS');
      reached.add(root.key);
    } else if (root.kind === 'content') {
      const entry = contentByKey.get(root.key);
      if (!entry) fail('ROOTS');
      if (isNativeWorkContent(entry.source)) {
        if (entry.modules.length > 0) {
          const modRoots = entry.modules.map((modKey: string) => {
            const mod = contentByKey.get(modKey);
            if (!mod) fail('MODULE_BINDINGS');
            return { id: mod.source.id, revision: mod.source.revision, role: 'module' as const };
          });
          const graph = resolvePackageGraph(
            {
              read: (ref) => {
                const item = contentById.get(ref.id);
                const pkg = item && packages.get(item.key);
                if (!pkg || pkg.revision !== ref.revision) fail('MODULE_BINDINGS');
                return pkg;
              },
            },
            modRoots
          );
          for (const ref of graph.persistOrder) {
            const key = contentById.get(ref.id)!.key;
            if (!reached.has(key)) persistOrder.push(key);
            reached.add(key);
          }
        }
        if (!reached.has(root.key)) persistOrder.push(root.key);
        reached.add(root.key);
      } else {
        const graph = resolvePackageGraph(
          {
            read: (ref) => {
              const item = contentById.get(ref.id);
              const pkg = item && packages.get(item.key);
              if (!pkg || pkg.revision !== ref.revision) fail('MODULE_BINDINGS');
              return pkg;
            },
          },
          [{ id: entry.source.id, revision: entry.source.revision, role: entry.source.kind }]
        );
        for (const ref of graph.persistOrder) {
          const key = contentById.get(ref.id)!.key;
          if (!reached.has(key)) persistOrder.push(key);
          reached.add(key);
        }
      }
    } else fail('ROOTS');
  }
  if (reached.size !== contents.length + prompts.length) fail('UNUSED_ENTRIES');
  const expectedImages = new Map<string, string>();
  for (const pkg of packages.values())
    for (const image of pkg.images ?? []) {
      if (expectedImages.has(image.blobHash) && expectedImages.get(image.blobHash) !== image.mime)
        fail('IMAGE_REFERENCES');
      expectedImages.set(image.blobHash, image.mime);
    }
  for (const entry of contents) {
    if (!isNativeWorkContent(entry.source)) continue;
    for (const image of entry.source.work.images ?? []) {
      if (expectedImages.has(image.blobHash) && expectedImages.get(image.blobHash) !== image.mime)
        fail('IMAGE_REFERENCES');
      expectedImages.set(image.blobHash, image.mime);
    }
  }
  for (const image of images) {
    object(
      image,
      preparedImages
        ? ['id', 'revision', 'hash', 'mime']
        : ['id', 'revision', 'hash', 'mime', 'base64']
    );
    if (
      typeof image.hash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(image.hash) ||
      image.id !== image.hash ||
      image.revision !== 1 ||
      !PACKAGE_IMAGE_MIMES.includes(image.mime) ||
      (expectedImages.has(image.hash) && expectedImages.get(image.hash) !== image.mime)
    )
      fail('IMAGE_REFERENCES');
    if (!preparedImages) text(image.base64, 90 * 1024 * 1024);
  }
  unique(images.map((image) => image.hash));
  const includedImages = new Set(images.map((image) => image.hash));
  if ([...expectedImages.keys()].some((hash) => !includedImages.has(hash)))
    fail('IMAGE_REFERENCES');

  const expectedMedia = new Map<string, { kind: 'font' | 'audio'; mime: string }>();
  for (const entry of contents) {
    if (!isNativeWorkContent(entry.source)) continue;
    for (const font of entry.source.work.fonts ?? []) {
      const prev = expectedMedia.get(font.blobHash);
      if (prev && (prev.kind !== 'font' || prev.mime !== font.mime)) fail('MEDIA_REFERENCES');
      expectedMedia.set(font.blobHash, { kind: 'font', mime: font.mime });
    }
    for (const track of entry.source.work.audio?.tracks ?? []) {
      const prev = expectedMedia.get(track.blobHash);
      if (prev && (prev.kind !== 'audio' || prev.mime !== track.mime)) fail('MEDIA_REFERENCES');
      expectedMedia.set(track.blobHash, { kind: 'audio', mime: track.mime });
    }
  }
  const mediaList = raw.media !== undefined ? list(raw.media, 1000) : [];
  for (const item of mediaList) {
    object(
      item,
      preparedImages
        ? ['id', 'revision', 'hash', 'kind', 'mime']
        : ['id', 'revision', 'hash', 'kind', 'mime', 'base64']
    );
    const validMime =
      item.kind === 'font'
        ? (PACKAGE_FONT_MIMES as readonly string[]).includes(item.mime)
        : item.kind === 'audio'
          ? (PACKAGE_AUDIO_MIMES as readonly string[]).includes(item.mime)
          : false;
    const exp = expectedMedia.get(item.hash);
    if (
      typeof item.hash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(item.hash) ||
      item.id !== item.hash ||
      item.revision !== 1 ||
      !validMime ||
      (exp && (exp.kind !== item.kind || exp.mime !== item.mime))
    ) {
      fail('MEDIA_REFERENCES');
    }
    if (!preparedImages) text(item.base64, 72 * 1024 * 1024);
  }
  unique(mediaList.map((m) => m.hash));
  const includedMedia = new Set(mediaList.map((m) => m.hash));
  if ([...expectedMedia.keys()].some((hash) => !includedMedia.has(hash))) {
    fail('MEDIA_REFERENCES');
  }
  const file = structuredClone(raw) as T;
  for (const entry of file.contents) {
    const normalizedWork = normalizedNativeWorks.get(entry.key);
    if (normalizedWork && isNativeWorkContent(entry.source)) {
      entry.source.work = normalizedWork;
      if (usesNativeWorkV7Fields(normalizedWork) && file.version < NATIVE_TRANSFER_VERSION_V7) {
        file.version = NATIVE_TRANSFER_VERSION_V7;
      }
    }
  }
  for (const entry of file.prompts) {
    if (!isNativePromptProgram(entry.source.program)) {
      delete (entry.source.program as Record<string, unknown>).collaboration;
    }
  }
  const entries: NativeTransferPrepare['entries'] = [
    ...file.contents.map((entry) => ({
      key: entry.key,
      kind: 'content' as const,
      title: entry.source.title,
      category: entry.source.kind,
      root: rootKeys.has(entry.key),
    })),
    ...file.prompts.map((entry) => ({
      key: entry.key,
      kind: 'prompt-preset' as const,
      title: entry.source.title,
      category: entry.source.role,
      root: rootKeys.has(entry.key),
    })),
  ];
  return { file, packages, persistOrder, entries, warnings };
}
