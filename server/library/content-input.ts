import { createHash, randomUUID } from 'node:crypto';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import {
  contentModuleRefs,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
  type NativeModuleContent,
  type NativePersonaContent,
  type NativeWorkContent,
} from '../../core/content-model.js';
import type { NativeContentDocument } from '../../core/native-content-document.js';
import { validateNativeModule } from '../../core/native-module.js';
import { validateNativePersona } from '../../core/native-persona.js';
import { validateNativeWork } from '../../core/native-work.js';
import { normalizeLegacyWorkPolicy } from '../../core/native-work-policy-compat.js';
import { mapNativeWorkPortableTexts } from '../../core/portable-media-refs.js';
import type { Content } from '../../core/product.js';
import { assertLegacyRisuPackage, validateLegacyRisuPackage } from '../../core/risu-content.js';
import { assertRisuContentSource } from '../../core/risu-native.js';
import { ValidationError } from '../../core/validation-error.js';
import { AppError, validationAppError } from '../app-errors.js';
import { independentTextMedia } from '../chat/chat-media.js';
import { assertPackageImageReferences } from '../illustration/package-image-references.js';
import { choice, fields, HttpError, number, record, text } from '../request-validation.js';
import { projectNativeRisuPackage } from '../risu/risu-native-projection.js';
import type { Store } from '../store.js';
import { assertContentModuleReferences, assertPackageReferences } from './package-features.js';
import { assertPackageMediaReferences } from './package-media.js';
import type { ProductKindValue, ProductStore } from './product-store.js';

export function assertContentFormat(prior: Content | null, format: unknown) {
  if (!prior || prior.format === format) return;
  const code =
    prior.format === NATIVE_PERSONA_FORMAT || format === NATIVE_PERSONA_FORMAT
      ? 'NATIVE_PERSONA_INVALID'
      : prior.format === NATIVE_MODULE_FORMAT || format === NATIVE_MODULE_FORMAT
        ? 'NATIVE_MODULE_INVALID'
        : 'NATIVE_WORK_INVALID';
  throw new AppError(400, code);
}

function validateNative<T>(validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    if (error instanceof ValidationError) throw validationAppError(error);
    throw error;
  }
}

type NativeInput =
  | Omit<NativeWorkContent, 'id' | 'revision'>
  | Omit<NativePersonaContent, 'id' | 'revision'>
  | Omit<NativeModuleContent, 'id' | 'revision'>;

function prepareNative(b: Record<string, unknown>, store: Store, id?: string): NativeInput {
  const common = ['format', 'kind', 'title', 'description', 'expectedRevision'];
  const labels = () => ({
    title: text(b.title, 'title', 200),
    description: text(b.description ?? '', 'description', 4000, true),
  });
  switch (b.format) {
    case NATIVE_WORK_FORMAT: {
      fields(b, [...common, 'work']);
      const previous =
        id && b.work && typeof b.work === 'object' && Object.hasOwn(b.work, 'defaultPolicy')
          ? store.product.stored('content', id)
          : undefined;
      return {
        format: b.format,
        kind: choice(b.kind ?? 'bot', ['bot'], 'content kind'),
        work: validateNativeWork(
          normalizeLegacyWorkPolicy(
            b.work,
            isNativeWorkContent(previous) ? previous.work.policy : undefined
          )
        ),
        ...labels(),
      };
    }
    case NATIVE_PERSONA_FORMAT:
      fields(b, [...common, 'persona']);
      return {
        format: b.format,
        kind: choice(b.kind ?? 'persona', ['persona'], 'content kind'),
        persona: validateNativePersona(b.persona),
        ...labels(),
      };
    case NATIVE_MODULE_FORMAT:
      fields(b, [...common, 'module']);
      return {
        format: b.format,
        kind: choice(b.kind ?? 'module', ['module'], 'content kind'),
        module: validateNativeModule(b.module),
        ...labels(),
      };
    default:
      throw new HttpError(400, 'Unsupported content format');
  }
}

export function prepareContentInput(
  store: Store,
  value: unknown,
  id?: string,
  createId?: string
): { body: ProductKindValue<'content'>; expected?: number; prevalidatedNative: boolean } {
  const b = record(value);
  const expected =
    id && b.expectedRevision !== undefined ? number(b.expectedRevision, 'revision') : undefined;
  if (b.format !== undefined) {
    return {
      body: validateNative(() => prepareNative(b, store, id)),
      expected,
      prevalidatedNative: true,
    };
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
    store.stmt('SELECT 1 FROM chat_organization WHERE bot_id=? LIMIT 1').get(id)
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
    return { body, expected: undefined, prevalidatedNative: true };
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
  return { body: body as ProductKindValue<'content'>, expected, prevalidatedNative: false };
}

// Chat-local image URLs must remain usable after copying a library item or restoring a backup.
// Revalidate a prechecked draft only when promotion changed its text.
export function finalizeContentRecord(
  product: ProductStore,
  result: Content,
  prior: Content | null,
  prevalidated = false
) {
  assertContentFormat(prior, result.format);
  const keptModuleIds = prior ? new Set(contentModuleRefs(prior).map((ref) => ref.id)) : undefined;
  const { store } = product;

  if (isNativeWorkContent(result)) {
    result.work = validateNative(() => {
      const original = prevalidated ? result.work : validateNativeWork(result.work);
      const { work, changed } = mapNativeWorkPortableTexts(original, (value) =>
        independentTextMedia(store, value)
      );
      return changed ? validateNativeWork(work) : work;
    });
    assertPackageImageReferences(store.db, result.work.images);
    assertPackageMediaReferences(store.db, result.work);
    if (result.work.modules?.length)
      assertContentModuleReferences(product, [], result.work.modules, keptModuleIds);
    return;
  }

  let mediaChanged = false;
  const promote = (value: string) => {
    const next = independentTextMedia(store, value);
    if (next !== value) mediaChanged = true;
    return next;
  };
  const promoteDocument = (doc: NativeContentDocument) => ({ ...doc, textMd: promote(doc.textMd) });
  if (isNativePersonaContent(result)) {
    result.persona = validateNative(() => {
      const persona = prevalidated ? result.persona : validateNativePersona(result.persona);
      const promoted = {
        ...persona,
        profileMd: promote(persona.profileMd),
        ...(persona.documents ? { documents: persona.documents.map(promoteDocument) } : {}),
      };
      return mediaChanged ? validateNativePersona(promoted) : promoted;
    });
    assertContentModuleReferences(
      product,
      result.persona.images,
      result.persona.modules,
      keptModuleIds
    );
  } else if (isNativeModuleContent(result)) {
    result.module = validateNative(() => {
      const mod = prevalidated ? result.module : validateNativeModule(result.module);
      const promoted = { ...mod, documents: mod.documents.map(promoteDocument) };
      return mediaChanged ? validateNativeModule(promoted) : promoted;
    });
    assertContentModuleReferences(
      product,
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
    assertPackageReferences(product, result.package, keptModuleIds);
  }
}
