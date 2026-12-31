import { validateIllustrationAppearanceProfiles } from '../../core/illustration-profiles.js';
import { validateTranslationGuide } from '../../core/translation-guide.js';
import { isDeepStrictEqual } from 'node:util';
import {
  editableResource,
  nativeExtensionPath,
  resourceListKind,
  type PromptEditModel,
  type ResourceKind,
  type ResourceModel,
  type ContentEditModel,
} from '../../core/resource-editing.js';
import { isNativePromptProgram, validateMainWritingProgram } from '../../core/creative-preset.js';
import {
  promptControls,
  reconcilePromptValues,
  resolveControlValues,
  type PromptControl,
} from '../../core/risu-prompt.js';
import {
  isLegacyRisuContent,
  isNativeWorkContent,
  type LibraryContent,
} from '../../core/content-model.js';
import type { Content } from '../../core/product.js';
import { normalizeLegacyWorkPolicy } from '../../core/native-work-policy-compat.js';
import { exportPortableNarrativeGraph } from '../library/narrative-graph-store.js';
import {
  attachGraphOverlay,
  autoVivifyOptionalIntermediateObjects,
  buildKeyedUpsertObject,
  commitUnifiedWorkPatch,
  emptyPortableGraph,
  resolveStoredWorkReferences,
  ensureKeyedContainerOnModel,
  isArrayIndex,
  isKeyedObjectArray,
  keyedCollectionSpecForSegments,
  pathTouchesUnifiedGraph,
  pathTouchesWorkReferences,
  resolveArrayIndex,
  stripGraphOverlay,
  WORK_POLICY_NOTICE,
} from './unified-work-document.js';
import { ValidationError } from '../../core/validation-error.js';
import type { Store } from '../store.js';
import { AppError, asAppError, HelperToolError } from '../app-errors.js';
import { HttpError } from '../request-validation.js';
import { readResource, saveResource, validateResourceDryRun } from '../library/resource-service.js';
import {
  HelperResourcePatchError,
  type HelperResourcePatchReason,
} from './helper-resource-patch-error.js';
import {
  MAX_PATH,
  isProtectedPatchPath,
  type JsonObject,
  type Change,
  object,
  joined,
  parts,
  locate,
  nativeFormat,
  normalizeUnifiedWorkPath,
  sourceFor,
  safeJsonValue,
  listMatchesResource,
  ensureEditableListContainer,
  validateEditableListItem,
  bindTarget,
  targetPath,
} from './helper-resource-paths.js';

export {
  readHelperResource,
  readHelperEditor,
  readHelperTextPage,
  readResourceDocumentSlice,
} from './helper-resource-reading.js';

function patchFailure(
  changeIndex: number,
  change: unknown,
  error: unknown,
  reason: HelperResourcePatchReason = 'invalid_change',
  matchCount?: number
): never {
  if (error instanceof HelperResourcePatchError) throw error;
  const input = object(change) ? change : {};
  throw new HelperResourcePatchError(
    error instanceof HttpError ? error.statusCode : 400,
    error instanceof Error ? error.message : 'Invalid change',
    {
      changeIndex,
      path: typeof input.path === 'string' ? input.path.slice(0, MAX_PATH) : null,
      op: typeof input.op === 'string' ? input.op.slice(0, 32) : null,
      reason,
      ...(typeof input.target === 'string' ? { target: input.target.slice(0, MAX_PATH) } : {}),
      ...(matchCount === undefined ? {} : { matchCount }),
    }
  );
}
function validationFailure(error: unknown): never {
  throw new HelperResourcePatchError(
    error instanceof HttpError ? error.statusCode : 400,
    error instanceof Error ? error.message : 'Invalid change',
    { stage: 'validation', changeIndex: null, path: null, op: null, reason: 'invalid_change' }
  );
}

export type HelperTextNormalization = 'crlf-lf' | 'line-end-whitespace';
export type HelperTextMatch =
  | { ranges: { start: number; end: number }[]; normalization?: HelperTextNormalization }
  | { ranges?: undefined; count: number };
const NORMALIZATIONS: readonly HelperTextNormalization[] = ['crlf-lf', 'line-end-whitespace'];
function exactMatches(value: string, needle: string): number[] {
  const starts: number[] = [];
  for (let index = value.indexOf(needle); index >= 0; index = value.indexOf(needle, index + 1))
    starts.push(index);
  return starts;
}
function normalizedText(value: string, level: HelperTextNormalization) {
  let text = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (let index = 0; index < value.length; ) {
    if (level === 'line-end-whitespace' && (value[index] === ' ' || value[index] === '\t')) {
      let end = index;
      while (value[end] === ' ' || value[end] === '\t') end++;
      if (value[end] === '\n' || (value[end] === '\r' && value[end + 1] === '\n')) {
        index = end;
        continue;
      }
    }
    if (value[index] === '\r' && value[index + 1] === '\n') {
      text += '\n';
      starts.push(index);
      ends.push(index + 2);
      index += 2;
      continue;
    }
    text += value[index];
    starts.push(index);
    ends.push(++index);
  }
  return { text, starts, ends };
}
export function matchHelperText(value: string, needle: string, expectedCount = 1): HelperTextMatch {
  const exact = exactMatches(value, needle);
  if (exact.length === expectedCount)
    return { ranges: exact.map((start) => ({ start, end: start + needle.length })) };
  if (exact.length || expectedCount !== 1 || !needle.includes('\n')) return { count: exact.length };
  for (const level of NORMALIZATIONS) {
    const normalized = normalizedText(value, level);
    const target = normalizedText(needle, level).text;
    const found = exactMatches(normalized.text, target);
    if (found.length > 1) return { count: found.length };
    if (found.length === 1)
      return {
        ranges: [
          {
            start: normalized.starts[found[0]!]!,
            end: normalized.ends[found[0]! + target.length - 1]!,
          },
        ],
        normalization: level,
      };
  }
  return { count: 0 };
}

export function patchHelperResource(
  store: Store,
  kind: ResourceKind,
  id: string,
  revision: number | undefined,
  rawChanges: unknown,
  options: { dryRun?: boolean } = {}
) {
  if (
    kind !== 'content' &&
    kind !== 'prompt-preset' &&
    kind !== 'theme' &&
    kind !== 'illustration-preset'
  )
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'kind must be content, prompt-preset, theme or illustration-preset'
    );
  if (!Array.isArray(rawChanges) || !rawChanges.length)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'changes must be a non-empty list');
  const current = readResource(store, kind, id);
  if (revision !== undefined && current.revision !== revision)
    throw new HelperToolError(
      409,
      'REVISION_CONFLICT',
      `expected revision ${revision}, current revision ${current.revision}`
    );
  const effectiveRevision = current.revision;
  const original = editableResource(kind, current);
  const model = structuredClone(original) as ResourceModel;
  const contentFormat = nativeFormat(kind, current);
  const isNativeWork = contentFormat === 'native-work-v1' && isNativeWorkContent(model);
  if (kind === 'content' && !contentFormat && !sourceFor(current as Content))
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'This resource has no native source');
  const rawInputChanges = rawChanges as Change[];
  const changes: Change[] = rawInputChanges.map((change) =>
    object(change) && typeof change.path === 'string' && kind === 'content'
      ? {
          ...change,
          path: normalizeUnifiedWorkPath(change.path, contentFormat),
          ...(typeof change.from === 'string'
            ? { from: normalizeUnifiedWorkPath(change.from, contentFormat) }
            : {}),
        }
      : change
  );
  const graphTouched =
    kind === 'content' &&
    changes.some(
      (change) =>
        object(change) &&
        (pathTouchesUnifiedGraph(change.path) || pathTouchesUnifiedGraph(change.from))
    );
  const initialGraph = graphTouched ? exportPortableNarrativeGraph(store.db, id) : undefined;
  if (graphTouched) {
    attachGraphOverlay(model, initialGraph);
  }
  const targets = changes.map((change, changeIndex) => {
    if (
      !object(change) ||
      typeof change.path !== 'string' ||
      !['set', 'replaceText', 'insert', 'remove', 'move'].includes(change.op)
    )
      patchFailure(
        changeIndex,
        change,
        new HttpError(
          400,
          'Each change needs a path and an op: set, replaceText, insert, remove or move'
        )
      );
    try {
      parts(change.path);
    } catch (error) {
      patchFailure(changeIndex, change, error);
    }
    try {
      return bindTarget(model, kind, change);
    } catch (error) {
      return patchFailure(
        changeIndex,
        change,
        error,
        error instanceof HttpError && error.statusCode === 404 ? 'target_missing' : 'invalid_target'
      );
    }
  });
  const changedPaths: string[] = [];
  const receipt: { id: string; warnings?: string[] } = { id };
  const matches: { changeIndex: number; path: string; normalization: HelperTextNormalization }[] =
    [];
  const explicitValues = new Map<string, number>();
  for (const [changeIndex, input] of changes.entries()) {
    let path = input.path;
    const bound = targets[changeIndex];
    if (bound) {
      try {
        path = targetPath(model, kind, bound, input.path);
      } catch (error) {
        patchFailure(changeIndex, input, error, 'target_removed');
      }
    }
    const change = { ...input, path };
    try {
      const segments = parts(change.path);
      if (kind === 'prompt-preset' && segments[0] === 'values' && segments[1])
        explicitValues.set(segments[1], changeIndex);
      if (isProtectedPatchPath(model, kind, segments, change.op, change.value))
        throw new HttpError(400, 'This path is protected and cannot be patched');
      if (
        isNativeWork &&
        segments[0] === 'work' &&
        (segments[1] === 'defaultPolicy' || segments[1] === 'policyInheritance')
      ) {
        receipt.warnings = [WORK_POLICY_NOTICE];
        if (segments[1] === 'defaultPolicy') {
          // A leaf edit is explicit. Reconstructing a complete old policy here
          // would also erase unrelated overrides that equal the old defaults.
          if (change.op === 'set' && safeJsonValue(change.value)) {
            if (segments[2] === 'mode' || segments[2] === 'authorship') continue;
            if (segments.length === 2) {
              // Include earlier edits in this batch when preserving unchanged pins.
              const normalized = normalizeLegacyWorkPolicy(
                { defaultPolicy: change.value },
                model.work?.policy
              );
              change.value = (normalized as JsonObject).policy ?? {};
            }
          }
          segments[1] = 'policy';
          change.path = segments.reduce(joined, '');
        }
      }
      if (kind === 'content' && segments[0] === 'package') {
        if (!isLegacyRisuContent(current))
          throw new HttpError(400, 'This content does not have a native Risu package');
        if (
          segments[1] === 'nativeRisu' &&
          segments[2] === 'module' &&
          !current.package.nativeRisu.module
        )
          throw new HttpError(400, 'Only an existing module can be patched');
      }
      if (change.op === 'insert' || change.op === 'remove' || change.op === 'move') {
        const lastSegment = segments.at(-1)!;
        const parentSegments = segments.slice(0, -1);
        if (isProtectedPatchPath(model, kind, parentSegments, change.op, change.value))
          throw new HttpError(400, 'This path is protected and cannot be patched');
        const list = resourceListKind(parentSegments);
        const structuredList = list && listMatchesResource(kind, list) ? list : null;
        const keyedSpec = keyedCollectionSpecForSegments(kind, parentSegments);
        if (change.op === 'insert' && structuredList)
          ensureEditableListContainer(model, parentSegments, structuredList);
        if (change.op === 'insert' && keyedSpec && object(model))
          ensureKeyedContainerOnModel(model as JsonObject, parentSegments);
        const parent = locate(model, kind, parentSegments);
        if (!parent.exists || !Array.isArray(parent.value))
          throw new HttpError(400, 'The list does not exist');
        const isNumericLast = isArrayIndex(lastSegment);
        const canResolveByKey = keyedSpec !== null || isKeyedObjectArray(parent.value);
        const index = isNumericLast
          ? Number(lastSegment)
          : change.op === 'insert' && lastSegment === '-'
            ? parent.value.length
            : (change.op === 'remove' || change.op === 'move') && canResolveByKey
              ? resolveArrayIndex(parent.value, lastSegment, keyedSpec)
              : -1;
        if (index < 0) {
          if (!isNumericLast && !(change.op === 'insert' && lastSegment === '-')) {
            if ((change.op === 'remove' || change.op === 'move') && canResolveByKey) {
              throw new HttpError(404, 'Target item does not exist');
            }
            throw new HttpError(400, 'A list change needs an item index');
          }
        }
        if (change.op === 'move') {
          const from = parts(change.from);
          const fromLast = from.at(-1) ?? '';
          const isNumericFrom = isArrayIndex(fromLast);
          if (
            from.length !== segments.length ||
            from.slice(0, -1).some((part, offset) => part !== parentSegments[offset]) ||
            (!isNumericFrom && !canResolveByKey)
          )
            throw new HttpError(400, 'move needs a from index in the same list');
          const sourceIndex = resolveArrayIndex(parent.value, fromLast, keyedSpec);
          if (sourceIndex < 0) throw new HttpError(404, 'Source item does not exist');
          // https://www.rfc-editor.org/rfc/rfc6902.html#section-4.4 (2026-11-20): "move" is
          // functionally identical to "remove" at "from" followed immediately by "add" at "path".
          if (sourceIndex >= parent.value.length || index >= parent.value.length)
            throw new HttpError(400, 'List index is out of range');
          if (sourceIndex === index) continue;
          const [moved] = parent.value.splice(sourceIndex, 1);
          parent.value.splice(index, 0, moved);
          changedPaths.push(change.from!, change.path);
          continue;
        }
        if (
          index > parent.value.length ||
          (change.op === 'remove' && index === parent.value.length)
        )
          throw new HttpError(400, 'List index is out of range');
        if (change.op === 'insert') {
          if (structuredList) {
            if (!object(change.value) || !safeJsonValue(change.value))
              throw new HttpError(400, 'insert needs a valid JSON object value');
            validateEditableListItem(structuredList, change.value);
          } else if (!Object.hasOwn(change, 'value') || !safeJsonValue(change.value)) {
            throw new HttpError(400, 'insert needs a valid JSON value');
          }
          parent.value.splice(index, 0, structuredClone(change.value));
        } else {
          parent.value.splice(index, 1);
        }
        changedPaths.push(change.path);
        continue;
      }
      const wholeList = change.op === 'set' ? resourceListKind(segments) : null;
      if (wholeList && listMatchesResource(kind, wholeList)) {
        if (!Array.isArray(change.value) || !safeJsonValue(change.value))
          throw new HttpError(400, 'Replacing an editable list needs an array of object items');
        for (const entry of change.value) validateEditableListItem(wholeList, entry);
        ensureEditableListContainer(model, segments, wholeList);
        const listTarget = locate(model, kind, segments);
        if (!isDeepStrictEqual(listTarget.value, change.value)) {
          (listTarget.parent as JsonObject)[segments.at(-1)!] = structuredClone(change.value);
          changedPaths.push(change.path);
        }
        continue;
      }
      if (
        kind === 'content' &&
        change.op === 'set' &&
        (nativeExtensionPath(segments, 'translationGuide') ||
          nativeExtensionPath(segments, 'illustrationProfiles'))
      ) {
        const field = segments[5]!;
        if (field === 'illustrationProfiles') validateIllustrationAppearanceProfiles(change.value);
        else validateTranslationGuide(change.value);
        if (!isLegacyRisuContent(model as Content))
          throw new HttpError(400, 'Target native Risu document does not exist');
        const legacyModel = model as import('../../core/content-model.js').LegacyRisuContent;
        const document =
          segments[2] === 'card'
            ? legacyModel.package.nativeRisu.card
            : legacyModel.package.nativeRisu.module;
        if (!document) throw new HttpError(400, 'Target native Risu document does not exist');
        if (document.extensions != null && !object(document.extensions))
          throw new HttpError(400, 'The existing extensions field is not an object');
        const extensions = object(document.extensions) ? document.extensions : {};
        if (extensions.uimori != null && !object(extensions.uimori))
          throw new HttpError(400, 'The existing extensions.uimori field is not an object');
        const uimori = object(extensions.uimori) ? extensions.uimori : {};
        if (isDeepStrictEqual(uimori[field], change.value)) continue;
        document.extensions = {
          ...extensions,
          uimori: { ...uimori, [field]: structuredClone(change.value) },
        };
        changedPaths.push(change.path);
        continue;
      }
      if (change.op === 'set' && object(model)) {
        autoVivifyOptionalIntermediateObjects(model as JsonObject, segments, kind);
      }
      const target = locate(model, kind, segments);
      if (kind === 'theme' && change.path === '/storyUi' && change.op === 'set') {
        if (!object(change.value)) throw new HttpError(400, 'storyUi must be an object');
        if (!isDeepStrictEqual(target.value, change.value)) {
          (target.parent as JsonObject).storyUi = structuredClone(change.value);
          changedPaths.push(change.path);
        }
        continue;
      }
      if (Array.isArray(target.parent)) {
        const parentSegments = segments.slice(0, -1);
        const lastSegment = segments.at(-1)!;
        const keyedSpec = keyedCollectionSpecForSegments(kind, parentSegments);
        const isNumericLast = isArrayIndex(lastSegment);
        if (!target.exists) {
          if (!isNumericLast && keyedSpec && change.op === 'set' && object(change.value)) {
            if (!safeJsonValue(change.value))
              throw new HttpError(400, 'set requires a valid JSON value without protected keys');
            target.parent.push(buildKeyedUpsertObject(keyedSpec, lastSegment, change.value));
            changedPaths.push(change.path);
            continue;
          }
          throw new HttpError(400, 'set cannot create a new array item; use insert');
        }
        if (change.op === 'set') {
          if (!Object.hasOwn(change, 'value') || !safeJsonValue(change.value))
            throw new HttpError(400, 'set requires a valid JSON value without protected keys');
          const arrayIdx = resolveArrayIndex(target.parent, lastSegment, keyedSpec);
          const nextItem =
            !isNumericLast && keyedSpec && object(change.value)
              ? buildKeyedUpsertObject(
                  keyedSpec,
                  lastSegment,
                  change.value,
                  object(target.value) ? (target.value as JsonObject) : undefined
                )
              : structuredClone(change.value);
          if (!isDeepStrictEqual(target.value, nextItem)) {
            target.parent[arrayIdx] = nextItem;
            changedPaths.push(change.path);
          }
          continue;
        }
      }
      if (change.op === 'set') {
        if (!Object.hasOwn(change, 'value') || !safeJsonValue(change.value))
          throw new HttpError(400, 'set requires a valid JSON value without protected keys');
        if (!isDeepStrictEqual(target.value, change.value)) {
          (target.parent as JsonObject)[segments.at(-1)!] = structuredClone(change.value);
          changedPaths.push(change.path);
        }
      } else {
        if (
          !target.exists ||
          typeof target.value !== 'string' ||
          typeof change.oldText !== 'string' ||
          !change.oldText ||
          typeof change.newText !== 'string'
        )
          throw new HttpError(
            400,
            'replaceText needs a string field, a non-empty oldText and a newText'
          );
        if (change.replaceAll === true) {
          const starts = exactMatches(target.value, change.oldText);
          if (!starts.length)
            patchFailure(
              changeIndex,
              input,
              new HttpError(409, 'oldText was not found'),
              'text_not_found',
              0
            );
          const next = target.value.split(change.oldText).join(change.newText);
          if (next !== target.value) {
            (target.parent as JsonObject)[segments.at(-1)!] = next;
            changedPaths.push(change.path);
          }
        } else {
          const match = matchHelperText(target.value, change.oldText);
          if (!match.ranges)
            patchFailure(
              changeIndex,
              input,
              new HttpError(409, 'oldText must appear exactly once'),
              match.count === 0 ? 'text_not_found' : 'text_ambiguous',
              match.count
            );
          const [{ start, end }] = match.ranges as [{ start: number; end: number }];
          if (match.normalization)
            matches.push({ changeIndex, path: change.path, normalization: match.normalization });
          const next = target.value.slice(0, start) + change.newText + target.value.slice(end);
          if (next !== target.value) {
            (target.parent as JsonObject)[segments.at(-1)!] = next;
            changedPaths.push(change.path);
          }
        }
      }
    } catch (error) {
      patchFailure(changeIndex, input, error);
    }
  }
  if (isNativeWork) {
    try {
      // Apply inheritance to the completed batch, independent of patch order.
      model.work = normalizeLegacyWorkPolicy(model.work) as typeof model.work;
      if (object(model.work.policy) && !Object.keys(model.work.policy).length)
        delete model.work.policy;
    } catch (error) {
      validationFailure(error);
    }
  }
  const resetKeys: string[] = [];
  let reconciledValues: { removedKeys: string[]; resetKeys: string[] } | undefined;
  if (kind === 'prompt-preset') {
    const preset = model as PromptEditModel;
    const oldPreset = original as PromptEditModel;
    const values = preset.values ?? {};
    const programChanged = changes.some((change) =>
      (change.target ?? change.path).startsWith('/program/')
    );
    let controls: PromptControl[] | undefined;
    if (programChanged) {
      try {
        validateMainWritingProgram(preset.program, preset.role, { editable: true });
        controls = promptControls(preset.program);
        resolveControlValues(controls);
      } catch (error) {
        validationFailure(error);
      }
    }
    for (const [key, changeIndex] of explicitValues) {
      try {
        resolveControlValues((controls ??= promptControls(preset.program)), {
          [key]: values[key]!,
        });
      } catch (error) {
        patchFailure(changeIndex, changes[changeIndex], error, 'invalid_value');
      }
    }
    const nextToggle = isNativePromptProgram(preset.program)
      ? preset.program.controls
      : preset.program.nativeRisuPreset.preset.customPromptTemplateToggle;
    const oldToggle = isNativePromptProgram(oldPreset.program)
      ? oldPreset.program.controls
      : oldPreset.program.nativeRisuPreset.preset.customPromptTemplateToggle;
    if (!isDeepStrictEqual(nextToggle, oldToggle)) {
      const inherited = Object.fromEntries(
        Object.entries(values).filter(([key]) => !explicitValues.has(key))
      );
      const reconciled = reconcilePromptValues(
        (controls ??= promptControls(preset.program)),
        inherited
      );
      resetKeys.push(...reconciled.resetKeys);
      const removedKeys = reconciled.resetKeys.filter(
        (key) => !Object.hasOwn(reconciled.values, key)
      );
      const resetValueKeys = reconciled.resetKeys.filter((key) =>
        Object.hasOwn(reconciled.values, key)
      );
      for (const key of explicitValues.keys()) reconciled.values[key] = values[key]!;
      if (!isDeepStrictEqual(preset.values, reconciled.values)) changedPaths.push('/values');
      preset.values = reconciled.values;
      if (removedKeys.length || resetValueKeys.length)
        reconciledValues = { removedKeys, resetKeys: resetValueKeys };
    }
  }
  const result = (revision: number, paths = [...new Set(changedPaths)]) => ({
    ...receipt,
    revision,
    ...(options.dryRun === true ? { dryRun: true, valid: true } : {}),
    changedPaths: paths,
    ...(matches.length ? { matches } : {}),
    ...(paths.length && resetKeys.length ? { resetKeys } : {}),
    ...(paths.length && reconciledValues ? { reconciledValues } : {}),
  });
  let saveModel = model;
  if (kind === 'content' && (graphTouched || isNativeWork)) {
    try {
      if (graphTouched) {
        const { cleanModel, overlayGraph } = stripGraphOverlay(model);
        if (!isDeepStrictEqual(initialGraph ?? emptyPortableGraph(), overlayGraph)) {
          const committed = commitUnifiedWorkPatch(
            store,
            id,
            current as LibraryContent,
            original as ContentEditModel,
            cleanModel,
            initialGraph ?? null,
            overlayGraph,
            options.dryRun === true
          );
          return result(committed.revision);
        }
        saveModel = cleanModel;
      }
      if (isNativeWorkContent(saveModel) && changedPaths.some(pathTouchesWorkReferences)) {
        saveModel.work = resolveStoredWorkReferences(store, id, saveModel.work, initialGraph);
      }
    } catch (error) {
      if (
        (error instanceof HttpError && error.statusCode === 400) ||
        error instanceof ValidationError
      ) {
        validationFailure(asAppError(error));
      }
      throw error;
    }
  }

  if (!changedPaths.length || isDeepStrictEqual(original, saveModel))
    return result(effectiveRevision, []);
  const edit = { kind, id, expectedRevision: effectiveRevision, model: saveModel };
  try {
    if (options.dryRun === true) {
      validateResourceDryRun(store, edit);
      return result(effectiveRevision);
    }
    return result(saveResource(store, edit).saved.revision);
  } catch (error) {
    if (
      error instanceof ValidationError ||
      (error instanceof HttpError && error.statusCode === 400) ||
      (options.dryRun === true && error instanceof AppError && error.statusCode === 400)
    )
      validationFailure(asAppError(error));
    throw error;
  }
}
