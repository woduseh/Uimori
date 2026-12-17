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
  type RisuPrompt,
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
import { isNativeCreativeProgram, type MainWritingProgram } from '../../core/creative-preset.js';
import {
  compilePhemeToSemanticIr,
  resolvePhemeAdapter,
  resolveWritingEngine,
} from './pheme-semantic-adapter.js';
import { compileNativePresetToSemanticIr } from './native-pheme-preset.js';
import { compileNativeWorkToSemanticIr } from './native-work-compiler.js';
import { PROMPT_COMPILER_VERSION } from '../../core/risu-prompt.js';
import { projectVisibleLogicalHistory } from '../../core/narrative-visibility.js';

export function captureManuscriptHistory(
  store: Store,
  entries: RunSnapshot['history']
): PromptHistoryMessage[] {
  if (!entries.length) return [];
  const sourceMessages = new Set<string>();
  const readSource = store.db.prepare(
    'SELECT id,chat_id AS chatId,run_id AS runId,text,hash,request_text AS requestText,is_opening AS isOpening FROM sources WHERE id=?'
  );
  const readEdit = store.db.prepare(
    'SELECT text,hash FROM source_edits WHERE source_id=? AND hash=? ORDER BY revision DESC LIMIT 1'
  );
  const readOwner = store.db.prepare(
    "SELECT request,snapshot,json_extract(snapshot,'$.packageStart.mode') AS startMode FROM runs WHERE id=?"
  );
  return entries.reduce<PromptHistoryMessage[]>((accumulated, entry) => {
    const source = readSource.get(entry.revision) as
      | (Pick<Source, 'id' | 'chatId' | 'runId' | 'text' | 'hash'> & {
          requestText?: string | null;
          isOpening?: number | null;
        })
      | undefined;
    if (!source) throw new HttpError(404, 'Source not found');
    validateSourceIdentity(source);
    if (entry.contentHash && entry.contentHash !== source.hash) {
      const edit = readEdit.get(entry.revision, entry.contentHash) as
        | Pick<Source, 'text' | 'hash'>
        | undefined;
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
        ...(isOpening || !reqText.trim()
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
    const row = readOwner.get(source.runId) as
      | { request: string; snapshot: string; startMode: string | null }
      | undefined;
    if (!row) throw new Error('PROMPT_HISTORY_REQUEST_MISSING');
    const provenance = {
      sourceRevision: entry.revision,
      sourceHash: entry.contentHash ?? source.hash,
      runId: source.runId,
    };
    const owner = JSON.parse(row.snapshot) as RunSnapshot;
    const native = owner.nativeRisuAuthored;
    const output = owner.nativeRisuExecution?.output;
    if (native)
      native.messages.forEach((message, index) => {
        if (message.role === 'char') sourceMessages.add(`native:${entry.revision}:${index}`);
      });
    else sourceMessages.add(`source:${entry.revision}`);
    if (output) {
      const prior = new Map(accumulated.map((message) => [message.id, message]));
      const capturedHashes = new Map(
        owner.history.map((item) => [
          item.revision,
          item.contentHash ?? store.sourceOriginal(item.revision).hash,
        ])
      );
      const capturedMessages = new Map(
        owner.logicalHistory?.map((message) => [message.id, message.text]) ??
          owner.nativeRisuExecution!.messages.map((message) => [message.id, message.data])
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
                  ? owner.requestImages
                  : existing?.requestImages
                : undefined,
          };
        }),
      ];
    }
    if (native) {
      accumulated.push(
        ...native.messages.map((message, index) => ({
          id: `native:${entry.revision}:${index}`,
          role: message.role === 'user' ? ('user' as const) : ('assistant' as const),
          text: message.role === 'char' ? entry.text : message.data,
          ...(message.role === 'user' && message.requestImageIndexes?.length
            ? {
                requestImages: message.requestImageIndexes.map((index) => {
                  const image = owner.requestImages?.[index];
                  if (!image) throw new Error('PROMPT_HISTORY_REQUEST_IMAGE_MISSING');
                  return image;
                }),
              }
            : {}),
          ...provenance,
          ...(native.greeting ? { sourceKind: 'authored-start' as const } : {}),
        }))
      );
      return applyMessageChanges(accumulated, owner.messageChanges);
    }
    accumulated.push(
      ...(row.startMode === 'authored'
        ? []
        : [
            {
              id: `request:${entry.revision}`,
              role: 'user' as const,
              text: row.request,
              ...(owner.requestImages?.length ? { requestImages: owner.requestImages } : {}),
              ...provenance,
            },
          ]),
      {
        id: `source:${entry.revision}`,
        role: 'assistant' as const,
        text: entry.text,
        ...provenance,
        ...(row.startMode === 'authored' ? { sourceKind: 'authored-start' as const } : {}),
      }
    );
    return applyMessageChanges(accumulated, owner.messageChanges);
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
  const decision = resolveWritingEngine(snapshot, authored, packages, input, effectiveOptions);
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
    if (decision.nativeProgram) {
      const preset = snapshot.profile?.promptPresets?.main;
      const presetControlValues =
        values !== undefined
          ? values
          : !program && effectiveMain
            ? effectiveMain.values
            : preset && (!program || program === preset.program)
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
    const selected = projectNativeRisuPresetProgram(snapshot, authored as RisuPrompt);
    const preset = snapshot.profile?.promptPresets?.main;
    const samePreset =
      preset !== undefined &&
      (!program ||
        program === preset.program ||
        resolvePhemeAdapter(preset.program)?.normalizedHash === decision.adapter.normalizedHash);
    const presetControlValues =
      !program && effectiveMain
        ? effectiveMain.values
        : samePreset
          ? (snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values ??
            preset.values)
          : undefined;
    const promptCompilation = compilePhemeToSemanticIr({
      snapshot,
      adapter: decision.adapter,
      evaluatedProgram: selected,
      packages,
      input: semanticInput,
      ...(snapshot.profile ? { controls: effectiveRisuControls(snapshot.profile, selected) } : {}),
      ...(values !== undefined
        ? { values }
        : presetControlValues !== undefined
          ? { values: presetControlValues }
          : {}),
    });
    if (
      resolveTemplateVariableContext(snapshot.profile).variableDefaultsError ===
      'TEMPLATE_VARIABLE_DEFAULTS_LIMIT'
    )
      promptCompilation.warnings.push('TEMPLATE_VARIABLE_DEFAULTS_LIMIT');
    return stampCompilerVersion(snapshot, promptCompilation);
  }
  const selected = projectNativeRisuPresetProgram(snapshot, authored as RisuPrompt);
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
  if (isNativeCreativeProgram(authored)) {
    throw new Error('NATIVE_CREATIVE_PROGRAM_REQUIRES_SEMANTIC_IR');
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
