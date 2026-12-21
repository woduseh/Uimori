import {
  promptCacheIsolateDynamicLoreEnabled,
  promptCacheOptimizePromptEnabled,
} from '../../core/chat-settings.js';
import {
  excludedAssetGuidanceSet,
  isExcludedAssetGuidanceResource,
} from '../../core/bot-assets.js';
import { dynamicPinnedLoreIds } from '../../core/dynamic-cbs.js';
import { applyMessageChanges } from '../../core/message-changes.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { resolveEffectiveMainPreset } from './effective-main-preset.js';
import { nativeCharacterExamples, nativePromptSlots } from './native-prompt-slots.js';
import { effectiveRisuControls } from '../../core/risu-effective-controls.js';
import { loreHistory, type RetainedLore } from '../../core/lore-context.js';
import { placeNativeRisuLore } from '../../core/risu-native-lore.js';
import { createDefaultRisuPrompt } from '../../core/prompt-defaults.js';
import { attachMainHostContext } from '../execution/main-host-context.js';
import { buildMainInput, type MainInput } from '../../core/provider.js';
import {
  compileRisuPrompt,
  type PromptCompilerVersion,
  type PromptHistoryMessage,
  type PromptValue,
} from '../../core/risu-prompt.js';
import type { RunSnapshot, Source } from '../../core/types.js';
import { validateSourceIdentity } from '../../core/source-blocks.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import { DEFAULT_MAIN_PROMPT } from '../../core/prompts.js';
import { compiledPackages, type ResolvedPackage } from '../../core/package-context.js';
import { resolveTemplateVariableContext } from '../../core/template-variables.js';
import {
  projectedLogicalHistory,
  selectLogicalHistory,
  storyUiHistoryMode,
} from '../../core/context-projection.js';
import {
  nativeRisuPresetPending,
  projectNativeRisuPresetProgram,
} from '../risu/risu-native-preset.js';
import {
  isNativePromptProgram,
  resolveWritingEngine,
  type MainWritingProgram,
} from '../../core/creative-preset.js';
import { compileNativePresetToSemanticIr } from './native-pheme-preset.js';
import { compileNativeWorkToSemanticIr } from './native-work-compiler.js';
import { PROMPT_COMPILER_VERSION } from '../../core/risu-prompt.js';
import { projectVisibleLogicalHistory } from '../../core/narrative-visibility.js';

type BatchSourceRow = Pick<Source, 'id' | 'chatId' | 'runId' | 'text' | 'hash'> & {
  requestText: string | null;
  isOpening: number | null;
  ownerRunId: string | null;
  runRequest: string | null;
  startMode: string | null;
  requestImagesJson: string | null;
  messageChangesJson: string | null;
  nativeRisuAuthoredJson: string | null;
  nativeRisuOutputJson: string | null;
  ownerHistoryJson: string | null;
  ownerLogicalHistoryJson: string | null;
  nativeRisuMessagesJson: string | null;
};

type BatchEditRow = {
  sourceId: string;
  text: string;
  hash: string;
};

const BATCH_SOURCES_WITH_RUNS_SQL = `SELECT
  s.id,
  s.chat_id AS chatId,
  s.run_id AS runId,
  s.text,
  s.hash,
  s.request_text AS requestText,
  s.is_opening AS isOpening,
  r.id AS ownerRunId,
  r.request AS runRequest,
  json_extract(r.snapshot, '$.packageStart.mode') AS startMode,
  json_extract(r.snapshot, '$.requestImages') AS requestImagesJson,
  json_extract(r.snapshot, '$.messageChanges') AS messageChangesJson,
  json_extract(r.snapshot, '$.nativeRisuAuthored') AS nativeRisuAuthoredJson,
  json_extract(r.snapshot, '$.nativeRisuExecution.output') AS nativeRisuOutputJson,
  CASE WHEN json_extract(r.snapshot, '$.nativeRisuExecution.output') IS NOT NULL
    THEN json_extract(r.snapshot, '$.history')
  END AS ownerHistoryJson,
  CASE WHEN json_extract(r.snapshot, '$.nativeRisuExecution.output') IS NOT NULL
    THEN json_extract(r.snapshot, '$.logicalHistory')
  END AS ownerLogicalHistoryJson,
  CASE WHEN json_extract(r.snapshot, '$.nativeRisuExecution.output') IS NOT NULL
    THEN json_extract(r.snapshot, '$.nativeRisuExecution.messages')
  END AS nativeRisuMessagesJson
FROM sources s
LEFT JOIN runs r ON r.id = s.run_id
WHERE s.id IN (SELECT value FROM json_each(?))`;

const BATCH_SOURCE_EDITS_SQL = `WITH requested(source_id, hash) AS (
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
  FROM json_each(?)
)
SELECT e.source_id AS sourceId, e.text, e.hash
FROM source_edits e
JOIN requested req ON req.source_id = e.source_id AND req.hash = e.hash
WHERE e.revision = (
  SELECT MAX(e2.revision)
  FROM source_edits e2
  WHERE e2.source_id = e.source_id AND e2.hash = e.hash
)`;

const BATCH_SOURCE_HASHES_SQL =
  'SELECT id, hash FROM sources WHERE id IN (SELECT value FROM json_each(?))';

function parseJsonColumn<T>(raw: string | null): T | undefined {
  return raw === null ? undefined : (JSON.parse(raw) as T);
}

export function captureManuscriptHistory(
  store: Store,
  entries: RunSnapshot['history']
): PromptHistoryMessage[] {
  if (!entries.length) return [];
  const sourceMessages = new Set<string>();
  const revisionIds = [...new Set(entries.map((entry) => entry.revision))];
  const sourceRows = store
    .stmt(BATCH_SOURCES_WITH_RUNS_SQL)
    .all(JSON.stringify(revisionIds)) as unknown as BatchSourceRow[];
  const sourcesById = new Map<string, BatchSourceRow>();
  for (const row of sourceRows) sourcesById.set(row.id, row);

  const editPairsByKey = new Map<string, [string, string]>();
  for (const entry of entries) {
    const source = sourcesById.get(entry.revision);
    if (source && entry.contentHash && entry.contentHash !== source.hash) {
      const key = `${entry.revision}\0${entry.contentHash}`;
      if (!editPairsByKey.has(key)) editPairsByKey.set(key, [entry.revision, entry.contentHash]);
    }
  }
  const editsByKey = new Map<string, Pick<Source, 'text' | 'hash'>>();
  if (editPairsByKey.size > 0) {
    const editRows = store
      .stmt(BATCH_SOURCE_EDITS_SQL)
      .all(JSON.stringify([...editPairsByKey.values()])) as unknown as BatchEditRow[];
    for (const edit of editRows) {
      editsByKey.set(`${edit.sourceId}\0${edit.hash}`, { text: edit.text, hash: edit.hash });
    }
  }

  const parsedOwnerHistoryById = new Map<string, RunSnapshot['history']>();
  const missingOriginalIds = new Set<string>();
  for (const entry of entries) {
    const source = sourcesById.get(entry.revision);
    if (
      !source ||
      source.runId === null ||
      source.ownerRunId === null ||
      source.nativeRisuOutputJson === null ||
      parsedOwnerHistoryById.has(source.id)
    )
      continue;
    const ownerHistory = parseJsonColumn<RunSnapshot['history']>(source.ownerHistoryJson) ?? [];
    parsedOwnerHistoryById.set(source.id, ownerHistory);
    for (const item of ownerHistory) {
      if (item.contentHash == null && !sourcesById.has(item.revision)) {
        missingOriginalIds.add(item.revision);
      }
    }
  }
  const fallbackHashesById = new Map<string, string>();
  if (missingOriginalIds.size > 0) {
    const hashRows = store
      .stmt(BATCH_SOURCE_HASHES_SQL)
      .all(JSON.stringify([...missingOriginalIds])) as unknown as { id: string; hash: string }[];
    for (const row of hashRows) fallbackHashesById.set(row.id, row.hash);
  }

  return entries.reduce<PromptHistoryMessage[]>((accumulated, entry) => {
    const source = sourcesById.get(entry.revision);
    if (!source) throw new HttpError(404, 'Source not found');
    validateSourceIdentity(source);
    if (entry.contentHash && entry.contentHash !== source.hash) {
      const edit = editsByKey.get(`${entry.revision}\0${entry.contentHash}`);
      if (!edit) throw new HttpError(400, 'Unknown source content hash');
      validateSourceIdentity({ ...source, ...edit });
    }
    if (source.runId === null) {
      const provenance = {
        sourceRevision: entry.revision,
        sourceHash: entry.contentHash ?? source.hash,
      };
      const isOpening = Boolean(source.isOpening);
      const reqText = source.requestText ?? '';
      sourceMessages.add(`source:${entry.revision}`);
      accumulated.push(
        ...(isOpening
          ? []
          : [
              {
                id: `request:${entry.revision}`,
                role: 'user' as const,
                text: reqText,
                ...provenance,
              },
            ]),
        {
          id: `source:${entry.revision}`,
          role: 'assistant' as const,
          text: entry.text,
          ...provenance,
          ...(isOpening ? { sourceKind: 'authored-start' as const } : {}),
        }
      );
      return accumulated;
    }
    if (source.ownerRunId === null) throw new Error('PROMPT_HISTORY_REQUEST_MISSING');
    const provenance = {
      sourceRevision: entry.revision,
      sourceHash: entry.contentHash ?? source.hash,
      runId: source.runId,
    };
    const requestImages = parseJsonColumn<RunSnapshot['requestImages']>(source.requestImagesJson);
    const native = parseJsonColumn<RunSnapshot['nativeRisuAuthored']>(
      source.nativeRisuAuthoredJson
    );
    const output = parseJsonColumn<NonNullable<RunSnapshot['nativeRisuExecution']>['output']>(
      source.nativeRisuOutputJson
    );
    if (native)
      native.messages.forEach((message, index) => {
        if (message.role === 'char') sourceMessages.add(`native:${entry.revision}:${index}`);
      });
    else sourceMessages.add(`source:${entry.revision}`);
    if (output) {
      const prior = new Map(accumulated.map((message) => [message.id, message]));
      const ownerHistory = parsedOwnerHistoryById.get(source.id) ?? [];
      const capturedHashes = new Map(
        ownerHistory.map((item) => {
          const hash =
            item.contentHash ??
            sourcesById.get(item.revision)?.hash ??
            fallbackHashesById.get(item.revision);
          if (hash === undefined) throw new HttpError(404, 'Source not found');
          return [item.revision, hash] as const;
        })
      );
      const ownerLogicalHistory = parseJsonColumn<RunSnapshot['logicalHistory']>(
        source.ownerLogicalHistoryJson
      );
      const capturedMessages = new Map(
        ownerLogicalHistory?.map((message) => [message.id, message.text]) ??
          (
            parseJsonColumn<NonNullable<RunSnapshot['nativeRisuExecution']>['messages']>(
              source.nativeRisuMessagesJson
            ) ?? []
          ).map((message) => [message.id, message.data])
      );
      return [
        ...accumulated.filter((message) => message.sourceKind === 'authored-start'),
        ...output.messages.map((message, index) => {
          const existing = message.id ? prior.get(message.id) : undefined;
          const current = message.id === 'current-output';
          const preserveSource =
            existing?.sourceRevision !== undefined &&
            sourceMessages.has(existing.id) &&
            ((capturedHashes.has(existing.sourceRevision) &&
              capturedHashes.get(existing.sourceRevision) !== existing.sourceHash) ||
              capturedMessages.get(message.id) === message.data);
          return {
            ...(existing ?? provenance),
            id:
              existing?.id ??
              (current
                ? `source:${entry.revision}`
                : message.id === 'current-input'
                  ? `request:${entry.revision}`
                  : `native:${entry.revision}:${index}`),
            role: message.role === 'user' ? ('user' as const) : ('assistant' as const),
            text: current ? entry.text : preserveSource ? existing!.text : message.data,
            requestImages:
              message.role === 'user'
                ? message.id === 'current-input'
                  ? requestImages
                  : existing?.requestImages
                : undefined,
          };
        }),
      ];
    }
    const messageChanges = parseJsonColumn<RunSnapshot['messageChanges']>(
      source.messageChangesJson
    );
    if (native) {
      accumulated.push(
        ...native.messages.map((message, index) => ({
          id: `native:${entry.revision}:${index}`,
          role: message.role === 'user' ? ('user' as const) : ('assistant' as const),
          text: message.role === 'char' ? entry.text : message.data,
          ...(message.role === 'user' && message.requestImageIndexes?.length
            ? {
                requestImages: message.requestImageIndexes.map((index) => {
                  const image = requestImages?.[index];
                  if (!image) throw new Error('PROMPT_HISTORY_REQUEST_IMAGE_MISSING');
                  return image;
                }),
              }
            : {}),
          ...provenance,
          ...(native.greeting ? { sourceKind: 'authored-start' as const } : {}),
        }))
      );
      return applyMessageChanges(accumulated, messageChanges);
    }
    accumulated.push(
      ...(source.startMode === 'authored'
        ? []
        : [
            {
              id: `request:${entry.revision}`,
              role: 'user' as const,
              text: source.runRequest ?? '',
              ...(requestImages?.length ? { requestImages } : {}),
              ...provenance,
            },
          ]),
      {
        id: `source:${entry.revision}`,
        role: 'assistant' as const,
        text: entry.text,
        ...provenance,
        ...(source.startMode === 'authored' ? { sourceKind: 'authored-start' as const } : {}),
      }
    );
    return applyMessageChanges(accumulated, messageChanges);
  }, []);
}

export function captureLogicalHistory(store: Store, snapshot: RunSnapshot): PromptHistoryMessage[] {
  const entries = snapshot.history;
  const folded = captureManuscriptHistory(store, entries);
  const controls = new Map(entries.map((entry) => [entry.revision, entry.sceneContext]));
  const requestImages = new Map<string, NonNullable<PromptHistoryMessage['requestImages']>>();
  for (const message of folded) {
    if (message.role !== 'user' || !message.sourceRevision) continue;
    const existing = requestImages.get(message.sourceRevision) ?? [];
    requestImages.set(message.sourceRevision, [...existing, ...(message.requestImages ?? [])]);
  }
  const replaced = new Set<string>();
  return folded.flatMap((message) => {
    const revision = message.sourceRevision;
    const control = revision ? controls.get(revision) : undefined;
    if (
      control?.sceneEnabled === false ||
      (message.role === 'user' && control?.requestEnabled === false)
    )
      return [];
    if (
      revision &&
      message.role === 'user' &&
      control?.requestText !== null &&
      control?.requestText !== undefined
    ) {
      if (replaced.has(revision)) return [];
      replaced.add(revision);
      return [
        { ...message, text: control.requestText, requestImages: requestImages.get(revision) },
      ];
    }
    return [message];
  });
}
function contextFromPackages(
  snapshot: RunSnapshot,
  packages: readonly ResolvedPackage[],
  input: MainInput
) {
  const slots = nativePromptSlots(snapshot, input);
  const logical = selectLogicalHistory(snapshot, input.history, storyUiHistoryMode(snapshot));
  const current = {
    id: 'current-input',
    role: 'user' as const,
    text: snapshot.nativeRisuExecution?.request ?? snapshot.request,
    current: true,
    ...(snapshot.requestImages?.length ? { requestImages: snapshot.requestImages } : {}),
  };
  const historyInput = projectVisibleLogicalHistory(snapshot, [...structuredClone(logical)]);
  const history = [
    ...projectedLogicalHistory(snapshot, historyInput),
    ...(snapshot.nativeRisuExecution?.requestPresent === false ? [] : [current]),
  ];
  const fixedIds = new Set(input.pinnedSources?.map((resource) => resource.id));
  const selected: RetainedLore[] = packages
    .flatMap((pkg) => pkg.selectedLore)
    .filter((resource) => !resource.nativeRisuPosition && resource.text)
    .map((resource) => ({
      id: resource.id,
      revision: resource.revision,
      hash: '',
      title: resource.title,
      start: 0,
      end: resource.text.length,
      text: resource.text,
      retention: 'selection',
      ...(resource.risuSource ? { risuSource: resource.risuSource } : {}),
      origin: {
        sourceRevision: 'current-input',
        sourceHash: '',
        runId: '',
        callId: 'lore-selection',
      },
      lastUsed: '',
    }));
  for (const entry of selected) entry.hash = createHash('sha256').update(entry.text).digest('hex');
  const excludedGuidance = excludedAssetGuidanceSet(snapshot.settings);
  const entries = [
    ...(snapshot.loreContext?.entries ?? []).filter(
      (entry) =>
        !fixedIds.has(entry.id) &&
        !selected.some((item) => item.id === entry.id) &&
        !isExcludedAssetGuidanceResource(entry.id, excludedGuidance)
    ),
    ...selected,
  ];
  const expanded = loreHistory(history, { entries });
  const references = expanded.flatMap((message, index) =>
    message.id.startsWith('lore-reference:')
      ? [
          {
            message,
            beforeMessageId: expanded
              .slice(index + 1)
              .find((item) => !item.id.startsWith('lore-reference:'))?.id,
            afterMessageId: expanded
              .slice(0, index)
              .findLast((item) => !item.id.startsWith('lore-reference:'))?.id,
          },
        ]
      : []
  );
  const preset = snapshot.profile?.promptPresets?.main;
  return {
    examples: nativeCharacterExamples(snapshot, packages)?.messages ?? [],
    slots,
    history,
    references,
    values: preset
      ? snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values
      : undefined,
  };
}
export function compileSnapshotPrompt(
  snapshot: RunSnapshot,
  program?: MainWritingProgram,
  values?: Record<string, PromptValue>,
  options: { compilerVersion?: PromptCompilerVersion } = {}
): RunSnapshot {
  if (snapshot.contextPlan?.status === 'pending') return snapshot;
  const effectiveMain = !program ? resolveEffectiveMainPreset(snapshot) : undefined;
  const authored: MainWritingProgram =
    program ??
    effectiveMain?.program ??
    snapshot.profile?.promptPresets?.main?.program ??
    createDefaultRisuPrompt(DEFAULT_MAIN_PROMPT);
  const packages = compiledPackages(snapshot, 'main');
  const input = buildMainInput(snapshot, [], packages);
  const effectiveOptions =
    options.compilerVersion !== undefined
      ? options
      : snapshot.promptCompilerVersion !== undefined
        ? { ...options, compilerVersion: snapshot.promptCompilerVersion }
        : options;
  const decision = resolveWritingEngine(authored, effectiveOptions);
  const stampCompilerVersion = (
    next: RunSnapshot,
    promptCompilation: RunSnapshot['promptCompilation']
  ): RunSnapshot => ({
    ...next,
    promptCompilation,
    ...(next.narrativeReceipt && promptCompilation
      ? {
          narrativeReceipt: {
            ...next.narrativeReceipt,
            compilerVersion: promptCompilation.compilerVersion,
          },
        }
      : {}),
  });
  if (decision.engine === 'semantic-ir') {
    const semanticInput = snapshot.narrative?.canonEntityIndexMd.trim()
      ? buildMainInput(snapshot, [], packages, { excludeIndexedEntityCatalog: true })
      : input;
    const preset = snapshot.profile?.promptPresets?.main;
    const presetControlValues =
      values !== undefined
        ? values
        : !program && effectiveMain
          ? effectiveMain.values
          : preset &&
              (!program || program === preset.program || isDeepStrictEqual(program, preset.program))
            ? (snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values ??
              preset.values)
            : undefined;
    const promptCompilation = compileNativePresetToSemanticIr({
      snapshot,
      program: decision.nativeProgram,
      packages,
      input: semanticInput,
      ...(presetControlValues !== undefined ? { values: presetControlValues } : {}),
    });
    if (
      resolveTemplateVariableContext(snapshot.profile).variableDefaultsError ===
      'TEMPLATE_VARIABLE_DEFAULTS_LIMIT'
    )
      promptCompilation.warnings.push('TEMPLATE_VARIABLE_DEFAULTS_LIMIT');
    return stampCompilerVersion(snapshot, promptCompilation);
  }
  if (isNativePromptProgram(authored)) {
    throw new Error('NATIVE_CREATIVE_PROGRAM_REQUIRES_SEMANTIC_IR');
  }
  const selected = projectNativeRisuPresetProgram(snapshot, authored);
  const useNativeWorkSemanticIr =
    Boolean(snapshot.profile?.nativeWork) &&
    !program &&
    !snapshot.profile?.promptPresets?.main &&
    effectiveOptions.compilerVersion !== PROMPT_COMPILER_VERSION;
  if (useNativeWorkSemanticIr) {
    const semanticInput = snapshot.narrative?.canonEntityIndexMd.trim()
      ? buildMainInput(snapshot, [], packages, { excludeIndexedEntityCatalog: true })
      : input;
    const promptCompilation = compileNativeWorkToSemanticIr({
      snapshot,
      packages,
      input: semanticInput,
    });
    return stampCompilerVersion(snapshot, promptCompilation);
  }
  const context = contextFromPackages(snapshot, packages, input);
  const promptCompilation = compileRisuPrompt(selected, {
    ...context,
    ...(snapshot.profile ? { controls: effectiveRisuControls(snapshot.profile, selected) } : {}),
    ...(values ? { values } : {}),
    compilerVersion: decision.compilerVersion,
    normalizeChatSplit: promptCacheOptimizePromptEnabled(snapshot.settings),
  });
  if (nativeRisuPresetPending(snapshot))
    promptCompilation.warnings.push('RISU_NATIVE_PRESET_PENDING');
  if (
    resolveTemplateVariableContext(snapshot.profile).variableDefaultsError ===
    'TEMPLATE_VARIABLE_DEFAULTS_LIMIT'
  )
    promptCompilation.warnings.push('TEMPLATE_VARIABLE_DEFAULTS_LIMIT');
  const hosted = attachMainHostContext({ ...snapshot, promptCompilation }, input);
  const isolateDynamicLore = promptCacheIsolateDynamicLoreEnabled(snapshot.settings);
  const dynamicIds = isolateDynamicLore ? dynamicPinnedLoreIds(snapshot) : undefined;
  const isolatedDynamicLore = dynamicIds?.size
    ? (input.pinnedSources ?? []).filter(
        (item) => !item.nativeRisuPosition && dynamicIds.has(item.id)
      )
    : [];
  const finalCompilation = placeNativeRisuLore(
    hosted.promptCompilation!,
    input.pinnedSources ?? [],
    {
      isolateToTail: isolateDynamicLore,
      isolatedDynamicLore,
    }
  );
  return stampCompilerVersion(hosted, finalCompilation);
}
