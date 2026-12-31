import {
  editableResource,
  resourceListKind,
  type PromptEditModel,
  type ResourceKind,
  type ResourceModel,
} from '../../core/resource-editing.js';
import { isNativeCreativeProgram, isNativePromptProgram } from '../../core/creative-preset.js';
import { isLegacyRisuContent } from '../../core/content-model.js';
import type { Content } from '../../core/product.js';
import {
  exportPortableNarrativeGraph,
  hasNarrativeGraph,
  readNarrativeGraph,
} from '../library/narrative-graph-store.js';
import {
  attachGraphOverlay,
  UNIFIED_GRAPH_ROOT_KEYS,
  indexCollectionKeys,
  keyedCollectionSpecForSegments,
  pathTouchesUnifiedGraph,
  type ResourceDocumentKind,
} from './unified-work-document.js';
import { splitsSurrogatePair, textPageEnd } from '../../core/text-pages.js';
import type { AcpEditorPayload } from '../../core/acp.js';
import type { Store } from '../store.js';
import { HelperToolError } from '../app-errors.js';
import { HttpError, number, text } from '../request-validation.js';
import { readPreviousResource, readResource } from '../library/resource-service.js';
import {
  DEFAULT_READ_FIT,
  DEFAULT_TEXT_PAGE_CHARS,
  fitTextPageEnd,
  type HelperReadFit,
} from './helper-read-fit.js';
import {
  MAX_PATH,
  MAX_PATH_SEGMENT_LENGTH,
  MAX_TEXT,
  PROTOTYPE_KEYS,
  type JsonObject,
  object,
  valueType,
  joined,
  parts,
  member,
  locate,
  nativeFormat,
  nativeDocumentPaths,
  normalizeUnifiedWorkPath,
  sourceFor,
  scalar,
  listMatchesResource,
} from './helper-resource-paths.js';

function bounded(result: unknown, fits: HelperReadFit = DEFAULT_READ_FIT): unknown {
  if (!fits(result))
    throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a smaller range');
  return result;
}
function optionalInt(value: unknown, name: string, maximum: number, defaultValue: number): number {
  return value === undefined ? defaultValue : number(value, name, 0, maximum);
}
function descriptor(path: string, value: unknown, exists = true) {
  if (!exists) return { path, exists: false };
  const result: JsonObject = { path, exists: true, type: valueType(value) };
  if (typeof value === 'string') result.length = value.length;
  if (Array.isArray(value)) result.count = value.length;
  if (object(value)) {
    result.count = Object.keys(value).length;
    const preview = Object.fromEntries(
      [
        'id',
        'slug',
        'tag',
        'holderEntityId',
        'comment',
        'title',
        'name',
        'key',
        'keys',
        'secondkey',
        'secondary_keys',
      ]
        .filter((key) => {
          const item = value[key];
          return (
            (typeof item === 'string' && item.length <= 200) ||
            (Array.isArray(item) &&
              item.length <= 5 &&
              item.every(scalar) &&
              JSON.stringify(item).length <= 200)
          );
        })
        .map((key) => [key, value[key]])
    );
    if (Object.keys(preview).length) result.preview = preview;
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    (typeof value === 'string' && JSON.stringify(value).length <= 1_000) ||
    (Array.isArray(value) && value.every(scalar) && JSON.stringify(value).length <= 1_000)
  )
    result.value = value;
  return result;
}
function fieldSummary(value: unknown): JsonObject {
  if (!object(value)) return {};
  return {
    fields: Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        typeof item === 'string'
          ? item.length
          : Array.isArray(item)
            ? `array(${item.length})`
            : object(item)
              ? `object(${Object.keys(item).length})`
              : (item as JsonObject[string]),
      ])
    ),
  };
}

const PRESET_TEMPLATE_PATH = '/program/nativeRisuPreset/preset/promptTemplate';
const PRESET_NAME_PATH = '/program/nativeRisuPreset/preset/name';
const BODY_FIELDS = ['text', 'innerFormat', 'defaultText'];
function promptBlock(value: unknown, path: string, includeBodies = false): JsonObject | undefined {
  if (!object(value)) return undefined;
  const block: JsonObject = {};
  const previews: JsonObject = {};
  for (const field of ['id', 'name', 'type', 'role', 'role2']) {
    const text = value[field];
    if (typeof text !== 'string') continue;
    if (text.length <= 200) block[field] = text;
    else
      previews[field] = {
        text: text.slice(0, 200).replace(/[\uD800-\uDBFF]$/u, ''),
        length: text.length,
        path: joined(path, field),
      };
  }
  return {
    ...block,
    ...(Object.keys(previews).length ? { previews } : {}),
    textLengths: Object.fromEntries(
      BODY_FIELDS.flatMap((field) =>
        typeof value[field] === 'string' ? [[field, value[field].length]] : []
      )
    ),
    ...(includeBodies
      ? {
          bodies: Object.fromEntries(
            BODY_FIELDS.flatMap((field) =>
              typeof value[field] === 'string' ? [[field, value[field]]] : []
            )
          ),
        }
      : {}),
  };
}
export function readHelperResource(
  store: Store,
  kind: ResourceKind,
  id: string,
  args: JsonObject,
  fits: HelperReadFit = DEFAULT_READ_FIT
) {
  const paths = args.paths;
  if (args.includeBodies !== undefined && typeof args.includeBodies !== 'boolean')
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'includeBodies must be a boolean');
  if (paths !== undefined) {
    if (args.path !== undefined)
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'Pass path or paths, not both');
    if (
      !Array.isArray(paths) ||
      !paths.length ||
      paths.length > 64 ||
      paths.some((path) => typeof path !== 'string' || path.length > MAX_PATH)
    )
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'paths must list 1 to 64 paths');
  }
  const saved = readResource(store, kind, id);
  let model = editableResource(kind, saved);
  const contentFormat = nativeFormat(kind, saved);
  if (args.includeBodies) {
    const requestedPath = typeof args.path === 'string' ? args.path : null;
    const normalizedRequested =
      kind === 'content' && requestedPath
        ? normalizeUnifiedWorkPath(requestedPath, contentFormat ?? 'native-work-v1')
        : requestedPath;
    const requestedSegments =
      normalizedRequested !== null && normalizedRequested.startsWith('/')
        ? parts(normalizedRequested)
        : null;
    const requestedList = requestedSegments ? resourceListKind(requestedSegments) : null;
    const isKeyedCollection =
      requestedSegments !== null &&
      keyedCollectionSpecForSegments(kind, requestedSegments) !== null;
    const supported =
      paths === undefined &&
      ((kind === 'prompt-preset' && requestedPath === PRESET_TEMPLATE_PATH) ||
        isKeyedCollection ||
        (requestedList !== null && listMatchesResource(kind, requestedList)));
    if (!supported)
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'includeBodies only applies to a single path read of a prompt, lore, terms, regex, trigger, or keyed work/graph list'
      );
  }
  if (args.version !== undefined && args.version !== 'current' && args.version !== 'previous')
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', "version must be 'current' or 'previous'");
  const previous = args.version === 'previous';
  if (previous) {
    const row = readPreviousResource(store, kind, id);
    if (row.savedRevision !== saved.revision)
      throw new HelperToolError(
        409,
        'REVISION_CONFLICT',
        'The resource was saved again after its previous version was recorded'
      );
    model = row.model;
  }
  const activeContentFormat = nativeFormat(kind, model);
  const needsGraphOverlay =
    kind === 'content' &&
    !previous &&
    (pathTouchesUnifiedGraph(typeof args.path === 'string' ? args.path : undefined) ||
      (Array.isArray(paths) &&
        paths.some((p) => typeof p === 'string' && pathTouchesUnifiedGraph(p))));
  if (needsGraphOverlay) {
    model = attachGraphOverlay(model, exportPortableNarrativeGraph(store.db, id));
  }
  const normalizeSelection = (sel: JsonObject): JsonObject => {
    if (typeof sel.path !== 'string') return sel;
    return { ...sel, path: normalizeUnifiedWorkPath(sel.path, activeContentFormat) };
  };
  const summary =
    kind === 'content' && !previous && args.path === undefined && paths === undefined
      ? graphSummary(store, id)
      : undefined;
  const read = (selection: JsonObject, limit = fits) =>
    readResourceDocumentSlice(
      kind,
      id,
      previous ? null : saved.revision,
      'title' in model ? String(model.title) : 'current',
      model,
      normalizeSelection(selection),
      undefined,
      limit,
      previous ? saved.revision : undefined,
      summary
    );
  if (paths === undefined) return read(args);
  const items: unknown[] = [];
  const pageFits: HelperReadFit = (result) => fits({ items: [result], nextIndex: paths.length });
  for (const path of paths) {
    let item: unknown;
    try {
      item = read({ ...args, path }, pageFits);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      item = { path, error: error.message };
    }
    const candidate = {
      items: [...items, item],
      nextIndex: items.length + 1 < paths.length ? items.length + 1 : null,
    };
    if (!fits(candidate)) {
      if (!items.length)
        throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a smaller range');
      break;
    }
    items.push(item);
  }
  return bounded({ items, nextIndex: items.length < paths.length ? items.length : null }, fits);
}

export function readHelperEditor(
  editor: AcpEditorPayload | undefined,
  args: JsonObject,
  fits: HelperReadFit = DEFAULT_READ_FIT
) {
  if (!editor?.model) return null;
  return readResourceDocumentSlice(
    editor.kind,
    editor.targetId ?? 'unsaved',
    editor.revision,
    editor.title,
    editor.model as ResourceModel,
    args,
    editor.source === 'saved' ? 'saved-editor-reservation' : 'unsaved-device-editor',
    fits
  );
}

export function readHelperTextPage(
  head: JsonObject,
  value: string,
  args: JsonObject,
  fits: HelperReadFit
) {
  let start = optionalInt(args.textOffset, 'text offset', value.length, 0);
  if (splitsSurrogatePair(value, start)) start--;
  const limit = optionalInt(args.textLimit, 'text limit', MAX_TEXT, DEFAULT_TEXT_PAGE_CHARS);
  if (limit === 0)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'textLimit must be at least 1');
  const page = (end: number) => ({
    ...head,
    length: value.length,
    text: value.slice(start, end),
    textOffset: start,
    nextOffset: end < value.length ? end : null,
  });
  if (start === value.length) return bounded(page(start), fits);
  const best = fitTextPageEnd(value, start, textPageEnd(value, start, limit), (end) =>
    fits(page(end))
  );
  if (best === start)
    throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a narrower path');
  return bounded(page(best), fits);
}

export function readResourceDocumentSlice(
  kind: ResourceDocumentKind,
  id: string,
  revision: number | null,
  title: string,
  model: ResourceModel | JsonObject,
  args: JsonObject,
  inputOrigin?: string,
  fits: HelperReadFit = DEFAULT_READ_FIT,
  previousCurrentRevision?: number,
  narrativeGraphSummary?: ReturnType<typeof graphSummary>
) {
  const base = {
    kind,
    id,
    revision,
    ...(inputOrigin ? { inputOrigin } : {}),
    ...(previousCurrentRevision === undefined
      ? {}
      : { version: 'previous', currentRevision: previousCurrentRevision }),
  };
  const path = args.path === undefined ? undefined : text(args.path, 'path', MAX_PATH, true);
  if (path === undefined) {
    const format = nativeFormat(kind, model);
    const source = kind === 'content' ? sourceFor(model as Content) : null;
    const promptProgram = kind === 'prompt-preset' ? (model as PromptEditModel).program : null;
    let readyPaths: string[];
    if (format) {
      readyPaths = [...nativeDocumentPaths[format]];
      if (format === 'native-work-v1') readyPaths.push(...graphPaths);
    } else if (source) {
      readyPaths = [
        source.path,
        source.lorePath,
        source.regexPath,
        source.triggerPath,
        source.translationGuidePath,
        source.appearanceProfilesPath,
        '/package/images',
        '/package/modules',
        ...(narrativeGraphSummary ? graphPaths : []),
      ];
    } else if (isNativePromptProgram(promptProgram)) {
      readyPaths = [
        ...(isNativeCreativeProgram(promptProgram) ? ['/program/defaultPolicy'] : []),
        '/program/constitution',
        '/program/direction',
        '/program/controls',
        '/program/defaultControlValues',
        '/values',
      ];
    } else if (kind === 'prompt-preset') {
      readyPaths = [
        PRESET_TEMPLATE_PATH,
        PRESET_NAME_PATH,
        '/program/nativeRisuPreset/preset/customPromptTemplateToggle',
        '/program/nativeRisuPreset/preset/templateDefaultVariables',
        '/program/nativeRisuPreset/preset/regex',
        '/values',
      ];
    } else {
      readyPaths = Object.keys(model).map((key) => joined('', key));
    }
    const regions = Object.keys(model).map((key) =>
      descriptor(joined('', key), (model as JsonObject)[key])
    );
    if (source && isLegacyRisuContent(model)) {
      const native = model.package.nativeRisu;
      const document = source.path.endsWith('/module') ? native.module : native.card;
      regions.push({ ...descriptor(source.path, document), ...fieldSummary(document) });
      try {
        const lore = locate(model, kind, parts(source.lorePath));
        if (lore.exists) regions.push(descriptor(source.lorePath, lore.value));
      } catch (error) {
        if (!(error instanceof HttpError && [400, 404].includes(error.statusCode))) throw error;
      }
    }
    const nativeName =
      promptProgram && !isNativePromptProgram(promptProgram)
        ? promptProgram.nativeRisuPreset.preset.name
        : undefined;
    return bounded(
      {
        ...base,
        title,
        ...(typeof nativeName !== 'string'
          ? {}
          : nativeName.length <= 200
            ? { nativeName }
            : {
                nativeNamePreview: {
                  text: nativeName.slice(0, 200).replace(/[\uD800-\uDBFF]$/u, ''),
                  length: nativeName.length,
                  path: PRESET_NAME_PATH,
                },
              }),
        ...(source ? { source } : {}),
        ...(narrativeGraphSummary ? { narrativeGraphSummary } : {}),
        regions,
        readyPaths,
      },
      fits
    );
  }
  const segments = parts(path);
  const found = locate(model, kind, segments);
  if (!found.exists) return bounded({ ...base, path, exists: false }, fits);
  const value = found.value;
  const head = { ...base, path, exists: true, type: valueType(value) };
  if (typeof value === 'string') return readHelperTextPage(head, value, args, fits);
  if (!object(value) && !Array.isArray(value)) return bounded({ ...head, value }, fits);
  const fields = args.fields;
  if (
    fields !== undefined &&
    (!object(value) ||
      !Array.isArray(fields) ||
      fields.length > 100 ||
      fields.some((field) => typeof field !== 'string' || !field || field.length > 300))
  )
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'fields must list up to 100 field names of an object value'
    );
  const keys = Array.isArray(value)
    ? value.map((_item, index) => String(index))
    : fields === undefined
      ? Object.keys(value)
      : (fields as string[]);
  const offset = optionalInt(args.offset, 'offset', keys.length, 0);
  const limit = optionalInt(args.limit, 'limit', 200, 20);
  if (limit === 0) throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'limit must be at least 1');
  const entries: unknown[] = [];
  const isPresetTemplate = kind === 'prompt-preset' && path === PRESET_TEMPLATE_PATH;
  const listKind = Array.isArray(value) ? resourceListKind(segments) : null;
  const keyedListSpec = Array.isArray(value)
    ? keyedCollectionSpecForSegments(kind, segments)
    : null;
  const byKey = Array.isArray(value) ? indexCollectionKeys(value, keyedListSpec) : null;
  const withBodies =
    args.includeBodies === true &&
    (isPresetTemplate ||
      keyedListSpec !== null ||
      (listKind !== null && listMatchesResource(kind, listKind)));
  let index = offset;
  for (; index < Math.min(keys.length, offset + limit); index++) {
    const key = keys[index]!;
    const item = member(value, key, keyedListSpec);
    const entry = item.value;
    const stableItemKey =
      byKey && object(entry)
        ? [
            entry.slug,
            entry.id,
            entry.tag,
            entry.holderEntityId,
            keyedListSpec?.keyField === 'name' ? entry.name : undefined,
          ].find(
            (candidate): candidate is string =>
              typeof candidate === 'string' &&
              candidate.length <= MAX_PATH_SEGMENT_LENGTH &&
              !PROTOTYPE_KEYS.has(candidate) &&
              byKey.get(candidate) === index &&
              joined(path, candidate).length <= MAX_PATH
          )
        : undefined;
    let next: Record<string, unknown> = {
      name: key,
      ...descriptor(joined(path, key), item.value, item.exists),
      ...(stableItemKey ? { idPath: joined(path, stableItemKey) } : {}),
      ...(previousCurrentRevision === undefined &&
      inputOrigin === undefined &&
      Array.isArray(value) &&
      listKind &&
      object(item.value)
        ? { target: joined(path, key) }
        : {}),
      ...(isPresetTemplate && Array.isArray(value)
        ? { block: promptBlock(item.value, joined(path, key), withBodies) }
        : {}),
      ...(!isPresetTemplate && withBodies ? { value: item.value } : {}),
    };
    const candidate = {
      ...head,
      count: keys.length,
      [Array.isArray(value) ? 'items' : 'fields']: [...entries, next],
      nextOffset: index + 1 < keys.length ? index + 1 : null,
    };
    if (!fits(candidate)) {
      if (!withBodies || entries.length) {
        if (entries.length) break;
        throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a narrower path');
      }
      if (isPresetTemplate) {
        const omittedBodyPaths = Object.fromEntries(
          BODY_FIELDS.flatMap((field) =>
            object(item.value) && typeof item.value[field] === 'string'
              ? [[field, joined(joined(path, key), field)]]
              : []
          )
        );
        next = {
          ...next,
          block: { ...promptBlock(item.value, joined(path, key)), omittedBodyPaths },
        };
      } else {
        const { value: _omitted, ...withoutBody } = next;
        next = { ...withoutBody, omittedBodyPath: joined(path, key) };
      }
      if (!fits({ ...candidate, items: [next] }))
        throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a narrower path');
    }
    entries.push(next);
  }
  return bounded(
    {
      ...head,
      count: keys.length,
      [Array.isArray(value) ? 'items' : 'fields']: entries,
      nextOffset: index < keys.length ? index : null,
    },
    fits
  );
}

const graphPaths = Array.from(UNIFIED_GRAPH_ROOT_KEYS, (key) => `/${key}`);
function graphSummary(store: Store, id: string) {
  if (!hasNarrativeGraph(store.db, id)) return undefined;
  const { entities, relations, voiceSeeds, epistemics } = readNarrativeGraph(store.db, id);
  return {
    entityCount: entities.length,
    relationCount: relations.length,
    voiceSeedCount: voiceSeeds.length,
    epistemicCount: epistemics.length,
    entities: entities.slice(0, 20).map(({ id, slug, kind, name }) => ({ id, slug, kind, name })),
    hint: 'Read or patch /entities/<slug>, /relations/<id>, /voiceSeeds/<id>, /epistemics/<slug> directly via resource_read/resource_patch or entity_manage.',
  };
}
