import { sceneInContext } from '../../core/scene-context.js';
import { visibleStoryHistory } from '../../core/narrative-visibility.js';
import { createIndexedEntityCatalogFilter } from '../../core/entity-projection.js';
import { resolveWorkVisualPresentation } from '../../core/native-visual-scene.js';
import { renderNativeWorkVisualGuide } from '../../core/native-visuals.js';
import {
  botAssetsEnabled,
  promptCacheIsolateDynamicLoreEnabled,
} from '../../core/chat-settings.js';
import { stripBotAssetTagsForModel } from '../../core/bot-assets.js';
import { dynamicPinnedLoreIds } from '../../core/dynamic-cbs.js';
import { RISU_SOURCE_GUIDANCE } from '../../core/risu-context-source.js';
import { CONTEXT_DERIVED_GUIDANCE } from '../../core/context-summary-policy.js';
import {
  buildMainInput,
  pinnedSlotSources,
  resolveWriterImagePlacement,
  resourceCatalog,
  type MainInput,
} from '../../core/provider.js';
import { nativeWorkDescriptionSlot } from '../library/native-prompt-slots.js';
import type { RunSnapshot } from '../../core/types.js';
import { renderWorkDirection } from '../../core/work-fields.js';
import {
  PROMPT_COMPILER_VERSIONS,
  validateProviderPrompt,
  type LogicalMessage,
} from '../../core/risu-prompt.js';
import { SEMANTIC_PROMPT_IR_VERSION } from '../../core/semantic-prompt-ir.js';
import { providerPromptFromCompilation } from '../../core/provider-prompt.js';
import {
  insertStaticNativeHostContext,
  NATIVE_HOST_CONTEXT_ID,
  NATIVE_STATIC_HOST_CONTEXT_ID,
  splitNativeHostContext,
} from '../../core/provider-messages.js';
import { ProviderContractError, type ProviderRequest, type Json } from '../../core/transport.js';
import { modelAuthorNotes } from '../../core/notes.js';
import { latestStoryUiPins, parseStoryUi, projectStoryUiText } from '#story-ui';
import { storyUiHistoryMode } from '../../core/context-projection.js';
import { STORY_UI_CATALOG_ID } from '#story-ui';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
function writerHistory(snapshot: RunSnapshot, input: MainInput): MainInput['history'] {
  const mode = storyUiHistoryMode(snapshot);
  const stripAssets = !botAssetsEnabled(snapshot.settings);
  if (mode === 'text' && !stripAssets) return input.history;
  const sources = new Map(
    visibleStoryHistory(snapshot).map((entry) => [entry.revision, entry.text])
  );
  return input.history.map((entry) => {
    const source = sources.get(entry.revision);
    const base = source === undefined ? entry.text : projectStoryUiText(source, mode);
    return { ...entry, text: stripAssets ? stripBotAssetTagsForModel(base) : base };
  });
}
function writerStoryUi(
  snapshot: RunSnapshot,
  history?: MainInput['history'],
  deliveredMessages?: readonly LogicalMessage[]
) {
  const scenes = visibleStoryHistory(snapshot)
    .filter(sceneInContext)
    .map((entry) => ({ id: entry.revision, text: entry.text }));
  const pins = latestStoryUiPins(scenes);
  const action = snapshot.storyUiAction;
  const delivered = (revision: string, expression: string) => {
    if (history)
      return history.find((entry) => entry.revision === revision && entry.text.includes(expression))
        ?.text;
    for (const { role, provenance, content } of deliveredMessages ??
      snapshot.promptCompilation?.messages ??
      []) {
      if (
        role !== 'assistant' ||
        provenance.origin !== 'history' ||
        provenance.sourceRevision !== revision
      )
        continue;
      for (const part of content)
        if (part.type === 'text' && part.text.includes(expression)) return part.text;
    }
    return undefined;
  };
  const workLooks = Object.keys(
    snapshot.profile?.nativeWork?.work.presentation?.storyUi?.looks ?? {}
  );
  const context = {
    catalogId: STORY_UI_CATALOG_ID,
    ...(workLooks.length > 0 ? { workLooks } : {}),
    ...(snapshot.storyUiThemeChoices ? { themeChoices: snapshot.storyUiThemeChoices } : {}),
    ...(pins.length
      ? {
          pinned: Object.fromEntries(
            pins.map(({ slot, sourceId, segment }) => [
              slot,
              delivered(sourceId, segment.expression)
                ? 'Latest board with this pin in scene history.'
                : segment.expression,
            ])
          ),
        }
      : {}),
  };
  if (!action) return context;
  const pin = pins.find(
    (entry) => entry.sourceId === action.sourceRevision && entry.segment.id === action.blockId
  );
  const source = scenes.find((entry) => entry.id === action.sourceRevision);
  const selected =
    source && !pin
      ? parseStoryUi(source.text).find((part) => part.id === action.blockId)
      : undefined;
  let referenceLayout = pin ? `storyUi.pinned.${pin.slot}` : undefined;
  if (selected?.kind === 'ui') {
    const text = delivered(action.sourceRevision, selected.expression);
    const before = text?.slice(0, text.indexOf(selected.expression));
    referenceLayout =
      before === undefined
        ? selected.expression
        : `A2UI block ${1 + (before.match(/^<a2ui>/gm)?.length ?? 0)} in the latest scene.`;
  }
  return {
    ...context,
    ...(referenceLayout ? { referenceLayout } : {}),
    submittedAction: {
      name: action.name,
      context: action.context,
      ...(action.roll ? { roll: action.roll } : {}),
    },
    actionGuidance:
      action.mode === 'short'
        ? 'Short UI interaction: continue only this exchange concisely, preserving the submitted action and any recorded roll.'
        : 'Continue the story from the submitted action, preserving its content and any recorded roll.',
  };
}
export type SemanticHostContextParts = {
  staticHost: Record<string, Json> | null;
  dynamicHost: Record<string, Json> | null;
  storyGuideBriefText: string | null;
};

export function buildSemanticHostContext(
  snapshot: RunSnapshot,
  input: MainInput,
  options: {
    deliveredAssistantMessages?: readonly LogicalMessage[];
    leadingMessages?: readonly LogicalMessage[];
    hasCanonEntityIndex?: boolean;
  } = {}
): SemanticHostContextParts {
  const staticHost: Record<string, Json> = {};
  if (input.pinnedSources?.some((item) => item.risuSource)) {
    staticHost.risuSourceGuide = RISU_SOURCE_GUIDANCE;
  }
  if (input.imagePlacement) {
    const placement = resolveWriterImagePlacement(snapshot, input, {
      leadingMessages: options.leadingMessages,
    });
    if (placement) staticHost.imagePlacement = json(placement);
  }
  const dynamicHost: Record<string, Json> = {};
  if (snapshot.settings.storyUi) {
    const workLooks = Object.keys(
      snapshot.profile?.nativeWork?.work.presentation?.storyUi?.looks ?? {}
    );
    staticHost.storyUi = {
      catalogId: STORY_UI_CATALOG_ID,
      ...(workLooks.length > 0 ? { workLooks } : {}),
    };
    const fullStoryUi = writerStoryUi(snapshot, undefined, options.deliveredAssistantMessages);
    const { catalogId: _catalogId, workLooks: _workLooks, ...dynamicStoryUi } = fullStoryUi;
    if (Object.keys(dynamicStoryUi).length > 0) {
      dynamicHost.storyUi = json(dynamicStoryUi);
    }
  }
  const storyGuideBriefText =
    snapshot.storyGuide?.config.enabled && snapshot.storyGuide.brief?.text
      ? snapshot.storyGuide.brief.text
      : null;
  if (input.contextSummary || storyGuideBriefText !== null) {
    dynamicHost.derivedContextGuidance = CONTEXT_DERIVED_GUIDANCE;
  }
  const indexedEntityFilter = options.hasCanonEntityIndex
    ? createIndexedEntityCatalogFilter(snapshot.narrative)
    : null;
  if (indexedEntityFilter) {
    // Bench #113 + PR 9: <entity_index> already lives in cached static canon; avoid re-serializing
    // ONLY the entity:* entries actually rendered inside <entity_index> while keeping overflow
    // secondary entities, ledger:*, and non-entity lore/skills visible (and knowledge.* 100% active!).
    const filteredCatalog = input.catalog.filter(indexedEntityFilter);
    const listedIds = new Set(filteredCatalog.map((item) => item.id));
    const loadedIds = new Set(snapshot.narrative?.loadedResourceIds ?? []);
    const extraLedgerResources = (snapshot.narrative?.visibleResources ?? []).filter(
      (res) =>
        res.sourceKind === 'narrative-entity' &&
        !res.id.startsWith('entity:') &&
        !listedIds.has(res.id) &&
        !loadedIds.has(res.id)
    );
    const combinedCatalog = [
      ...filteredCatalog,
      ...(extraLedgerResources.length > 0 ? resourceCatalog(extraLedgerResources).catalog : []),
    ];
    if (combinedCatalog.length > 0) {
      dynamicHost.catalog = json(combinedCatalog);
    }
    // Emit catalogPage whenever catalog overflowed and no indexed entities were stripped here.
    if (
      input.catalogPage &&
      filteredCatalog.length === input.catalog.length &&
      filteredCatalog.length > 0
    ) {
      dynamicHost.catalogPage = json(input.catalogPage);
    }
  } else {
    if (input.catalog.length > 0) {
      dynamicHost.catalog = json(input.catalog);
    }
    if (input.catalogPage) {
      dynamicHost.catalogPage = json(input.catalogPage);
    }
  }
  if (input.matchingReferences?.length) {
    dynamicHost.matchingReferences = json(input.matchingReferences);
  }
  if (input.prefetch.length > 0) {
    dynamicHost.prefetch = json(input.prefetch);
  }
  return {
    staticHost: Object.keys(staticHost).length > 0 ? staticHost : null,
    dynamicHost: Object.keys(dynamicHost).length > 0 ? dynamicHost : null,
    storyGuideBriefText,
  };
}

export function requestInput(snapshot: RunSnapshot, input: MainInput): ProviderRequest['input'] {
  const controls: ProviderRequest['input']['controls'] = {};
  const structured = !!snapshot.promptCompilation;
  const history = structured ? undefined : writerHistory(snapshot, input);
  const used = new Set(snapshot.promptCompilation?.usedSlots ?? []);
  const workFields = snapshot.profile?.workSession?.fields;
  const workValues = snapshot.workDirection?.values;
  const workDirectionText =
    workFields?.length && workValues ? renderWorkDirection(workFields, workValues) : '';
  const isSemantic = snapshot.promptCompilation?.compilerVersion === SEMANTIC_PROMPT_IR_VERSION;
  const workStoryUiGuide =
    !isSemantic && snapshot.settings.storyUi === true
      ? snapshot.profile?.nativeWork?.work.presentation?.storyUi?.guideMd?.trim()
      : undefined;
  const workVisualGuide =
    !isSemantic && botAssetsEnabled(snapshot.settings) && snapshot.profile?.nativeWork
      ? (() => {
          const nativeWork = snapshot.profile.nativeWork.work;
          const effectiveVisualDensity = resolveWorkVisualPresentation({
            presentation: nativeWork.presentation,
            visuals: nativeWork.visuals,
            workValues: snapshot.workDirection?.values,
          }).defaultDensity;
          return renderNativeWorkVisualGuide(nativeWork, {
            ...(effectiveVisualDensity ? { effectiveDensity: effectiveVisualDensity } : {}),
          });
        })()
      : undefined;
  return {
    task: input.task,
    controls,
    source: json({
      parentRevision: snapshot.parentRevision,
      ...(snapshot.settings.storyUi ? { storyUi: writerStoryUi(snapshot, history) } : {}),
      ...(workStoryUiGuide ? { workStoryUiGuide } : {}),
      ...(workVisualGuide ? { workVisualGuide } : {}),
      ...(workDirectionText ? { workDirection: workDirectionText } : {}),
      ...(input.contextSummary || (snapshot.storyGuide?.config.enabled && snapshot.storyGuide.brief)
        ? { derivedContextGuidance: CONTEXT_DERIVED_GUIDANCE }
        : {}),
      ...(input.pinnedSources?.some((item) => item.risuSource)
        ? { risuSourceGuide: RISU_SOURCE_GUIDANCE }
        : {}),
      ...(!structured && input.contextSummary ? { contextSummary: input.contextSummary } : {}),
      facts: structured || input.pinnedSources?.length ? [] : input.facts,
      pinnedSources: structured ? [] : (input.pinnedSources ?? []),
      prefetch: input.prefetch,
      ...(input.imagePlacement
        ? { imagePlacement: resolveWriterImagePlacement(snapshot, input) }
        : {}),
      ...(input.notes && !used.has('notes') ? { notes: modelAuthorNotes(input.notes) } : {}),
      ...(snapshot.storyGuide?.config.enabled && snapshot.storyGuide.brief
        ? {
            storyGuide: {
              kind: 'derived-story-guide',
              text: snapshot.storyGuide.brief.text,
              guidance:
                'Optional scene brief separating original-work references, current-branch facts, and ideas; author notes and actual story text take precedence.',
            },
          }
        : {}),
      ...(input.catalogPage ? { catalogPage: input.catalogPage } : {}),
    }),
    catalog: json(input.catalog),
    ...(input.matchingReferences ? { matchingReferences: json(input.matchingReferences) } : {}),
    ...(history ? { history: json(history) } : {}),
    results: json(input.results),
  };
}
export function attachMainHostContext(snapshot: RunSnapshot, input?: MainInput): RunSnapshot {
  if (!snapshot.promptCompilation) return snapshot;
  if (!PROMPT_COMPILER_VERSIONS.has(snapshot.promptCompilation.compilerVersion))
    throw new Error('PROMPT_INVALID_COMPILED');
  if (snapshot.promptCompilation.compilerVersion === SEMANTIC_PROMPT_IR_VERSION) return snapshot;
  const existing = snapshot.promptCompilation.messages.find(
    (message) => message.id === NATIVE_HOST_CONTEXT_ID
  );
  const existingStatic = snapshot.promptCompilation.messages.find(
    (message) => message.id === NATIVE_STATIC_HOST_CONTEXT_ID
  );
  if (
    existingStatic &&
    (existingStatic.provenance.blockId !== NATIVE_STATIC_HOST_CONTEXT_ID ||
      existingStatic.provenance.origin !== 'prompt' ||
      existingStatic.role !== 'system' ||
      existingStatic.content.length !== 1 ||
      existingStatic.content[0].type !== 'text')
  )
    throw new ProviderContractError('NATIVE_HOST_CONTEXT_COLLISION');
  if (existing) {
    if (
      existing.provenance.blockId !== NATIVE_HOST_CONTEXT_ID ||
      existing.provenance.origin !== 'prompt' ||
      existing.role !== 'user' ||
      existing.content.length !== 1 ||
      existing.content[0].type !== 'text'
    )
      throw new ProviderContractError('NATIVE_HOST_CONTEXT_COLLISION');
    return snapshot;
  }
  if (existingStatic) throw new ProviderContractError('NATIVE_HOST_CONTEXT_COLLISION');
  input ??= buildMainInput(snapshot);
  const { staticText, dynamicText } = splitNativeHostContext({
    input: requestInput(snapshot, input),
  });
  const compilation = structuredClone(snapshot.promptCompilation);
  let index = compilation.messages.findIndex((message) => message.provenance.origin === 'current');
  if (index < 0) {
    if (snapshot.nativeRisuExecution?.requestPresent !== false)
      throw new ProviderContractError('NATIVE_HOST_CONTEXT_BOUNDARY_MISSING');
    index = compilation.messages.length;
  }
  compilation.messages.splice(index, 0, {
    id: NATIVE_HOST_CONTEXT_ID,
    role: 'user',
    content: [{ type: 'text', text: dynamicText }],
    completion: 'complete',
    provenance: { blockId: NATIVE_HOST_CONTEXT_ID, origin: 'prompt' },
  });
  if (staticText !== undefined) {
    compilation.cachePlan = insertStaticNativeHostContext(
      compilation.messages,
      compilation.cachePlan,
      staticText
    );
    compilation.trace.push({
      blockId: NATIVE_STATIC_HOST_CONTEXT_ID,
      included: true,
      messageIds: [NATIVE_STATIC_HOST_CONTEXT_ID],
    });
  }
  const used = new Set(compilation.usedSlots ?? []);
  const delivered = new Set(
    [...used]
      .flatMap((slot) => pinnedSlotSources(input, slot))
      .map((item) => `${item.id}@${item.revision}:${item.hash}`)
  );
  const dynamicIds = promptCacheIsolateDynamicLoreEnabled(snapshot.settings)
    ? dynamicPinnedLoreIds(snapshot)
    : undefined;
  const uncovered = (input.pinnedSources ?? []).filter(
    (item) =>
      !item.nativeRisuPosition &&
      !dynamicIds?.has(item.id) &&
      !delivered.has(`${item.id}@${item.revision}:${item.hash}`)
  );
  const addFallback = (items: typeof uncovered, scene: boolean) => {
    if (!items.length) return;
    const id = scene ? '__host_scene_lore__' : '__host_background_lore__';
    if (compilation.messages.some((message) => message.id === id))
      throw new ProviderContractError('NATIVE_HOST_CONTEXT_COLLISION');
    const boundary = compilation.messages.findIndex((message) =>
      scene
        ? message.provenance.origin === 'current'
        : message.provenance.origin === 'history' || message.provenance.origin === 'current'
    );
    compilation.messages.splice(boundary < 0 ? compilation.messages.length : boundary, 0, {
      id,
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'Reference lore:\n' + JSON.stringify(items),
        },
      ],
      completion: 'complete',
      provenance: { blockId: id, origin: 'prompt' },
    });
    compilation.trace.push({ blockId: id, included: true, messageIds: [id] });
  };
  addFallback(
    uncovered.filter((item) => item.loreContext?.placement !== 'scene'),
    false
  );
  addFallback(
    uncovered.filter((item) => item.loreContext?.placement === 'scene'),
    true
  );
  // Sia P1-2: When a custom RISUP lacks `description` or `postEverything` slots, backfill
  // omitted Native Work canon and/or Narrative Turn Frame once into host context (leaving RISUP intact).
  const nativeDescFallback = !used.has('description') ? nativeWorkDescriptionSlot(snapshot) : '';
  if (nativeDescFallback.trim().length > 0) {
    const id = '__host_native_work_canon__';
    if (!compilation.messages.some((message) => message.id === id)) {
      const boundary = compilation.messages.findIndex(
        (message) =>
          message.provenance.origin === 'history' || message.provenance.origin === 'current'
      );
      compilation.messages.splice(boundary < 0 ? compilation.messages.length : boundary, 0, {
        id,
        role: 'user',
        content: [{ type: 'text', text: nativeDescFallback }],
        completion: 'complete',
        provenance: { blockId: id, origin: 'prompt' },
      });
      compilation.trace.push({ blockId: id, included: true, messageIds: [id] });
    }
  }
  const turnFrameFallback = !used.has('postEverything')
    ? (snapshot.narrative?.turnFrameMd.trim() ?? '')
    : '';
  if (turnFrameFallback.length > 0) {
    const id = '__host_narrative_turn_frame__';
    if (!compilation.messages.some((message) => message.id === id)) {
      const boundary = compilation.messages.findIndex(
        (message) => message.provenance.origin === 'current'
      );
      compilation.messages.splice(boundary < 0 ? compilation.messages.length : boundary, 0, {
        id,
        role: 'user',
        content: [{ type: 'text', text: turnFrameFallback }],
        completion: 'complete',
        provenance: { blockId: id, origin: 'prompt' },
      });
      compilation.trace.push({ blockId: id, included: true, messageIds: [id] });
    }
  }
  compilation.trace.push({
    blockId: NATIVE_HOST_CONTEXT_ID,
    included: true,
    messageIds: [NATIVE_HOST_CONTEXT_ID],
  });
  compilation.warnings.push(
    'NATIVE_HOST_CONTEXT_BEFORE_CURRENT: dynamic reference data is a separate user message; provider role limits still apply.'
  );
  validateProviderPrompt(providerPromptFromCompilation(compilation));
  return { ...snapshot, promptCompilation: compilation };
}
