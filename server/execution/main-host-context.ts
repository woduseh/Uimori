import { promptCacheIsolateDynamicLoreEnabled } from '../../core/chat-settings.js';
import { dynamicPinnedLoreIds } from '../../core/dynamic-cbs.js';
import { RISU_SOURCE_GUIDANCE } from '../../core/risu-context-source.js';
import { CONTEXT_DERIVED_GUIDANCE } from '../../core/context-summary-policy.js';
import { buildMainInput, pinnedSlotSources, type MainInput } from '../../core/provider.js';
import type { RunSnapshot } from '../../core/types.js';
import { PROMPT_COMPILER_VERSIONS, validateProviderPrompt } from '../../core/risu-prompt.js';
import { nativeHostContextText, NATIVE_HOST_CONTEXT_ID } from '../../core/provider-messages.js';
import { ProviderContractError, type ProviderRequest, type Json } from '../../core/transport.js';
import { modelAuthorNotes } from '../../core/notes.js';
import { latestStoryUiPins, parseStoryUi, projectStoryUiText } from '#story-ui';
import { storyUiHistoryMode } from '../../core/context-projection.js';
import { STORY_UI_CATALOG_ID } from '#story-ui';
import {
  CARD_NAMED_IMAGES_GUIDANCE,
  IMAGE_NAME_TREE_GUIDANCE,
  IMAGE_NAME_TREE_MINIMUM,
  cardDefinesImageNames,
  imageNameTree,
} from '../../core/image-names.js';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

function cardText(snapshot: RunSnapshot, input: MainInput): string {
  return [
    ...(snapshot.promptCompilation?.messages ?? [])
      .filter(
        (message) =>
          message.provenance.origin === 'prompt' &&
          message.provenance.blockId !== NATIVE_HOST_CONTEXT_ID
      )
      .flatMap((message) => message.content.map((part) => (part.type === 'text' ? part.text : ''))),
    ...(input.pinnedSources ?? []).map((item) => item.text),
    ...(snapshot.profile?.packages ?? []).flatMap((pkg) => [
      pkg.body ?? '',
      ...pkg.lore.map((entry) => entry.text),
    ]),
  ].join('\n');
}

function writerImagePlacement(snapshot: RunSnapshot, input: MainInput) {
  const placement = input.imagePlacement;
  if (!placement?.catalog) return placement;
  const bare = (entry: NonNullable<typeof placement.catalog>[number]) =>
    entry.name !== undefined && entry.title === undefined && entry.description === undefined;
  const cardSyntax = placement.catalog.filter((entry) => bare(entry) && entry.tag === undefined);
  const appSyntax = placement.catalog.filter(
    (entry) => bare(entry) && entry.tag === `{{img::${entry.name}}}`
  );
  const names = (entries: typeof cardSyntax) => entries.map((entry) => entry.name!);
  const cardNamed =
    cardSyntax.length > 0 && cardDefinesImageNames(names(cardSyntax), cardText(snapshot, input));
  const cardTree = !cardNamed && cardSyntax.length > IMAGE_NAME_TREE_MINIMUM;
  const appTree = appSyntax.length > IMAGE_NAME_TREE_MINIMUM;
  if (!cardNamed && !cardTree && !appTree) return placement;
  const folded = new Set([
    ...(cardNamed || cardTree ? cardSyntax : []),
    ...(appTree ? appSyntax : []),
  ]);
  const catalog = placement.catalog.filter((entry) => !folded.has(entry));
  return {
    owner: placement.owner,
    ...(catalog.length ? { catalog } : {}),
    ...(cardNamed
      ? { cardNamedImages: { count: cardSyntax.length, guidance: CARD_NAMED_IMAGES_GUIDANCE } }
      : {}),
    ...(cardTree || appTree
      ? {
          nameTrees: {
            guidance: IMAGE_NAME_TREE_GUIDANCE,
            ...(cardTree ? { cardSyntax: imageNameTree(names(cardSyntax)) } : {}),
            ...(appTree
              ? { tag: '{{img::NAME}}', appSyntax: imageNameTree(names(appSyntax)) }
              : {}),
          },
        }
      : {}),
  };
}
function writerHistory(snapshot: RunSnapshot, input: MainInput): MainInput['history'] {
  const mode = storyUiHistoryMode(snapshot);
  if (mode === 'text') return input.history;
  const sources = new Map(snapshot.history.map((entry) => [entry.revision, entry.text]));
  return input.history.map((entry) => {
    const source = sources.get(entry.revision);
    return source === undefined ? entry : { ...entry, text: projectStoryUiText(source, mode) };
  });
}
export function requestInput(snapshot: RunSnapshot, input: MainInput): ProviderRequest['input'] {
  const controls: ProviderRequest['input']['controls'] = {};
  const structured = !!snapshot.promptCompilation;
  const used = new Set(snapshot.promptCompilation?.usedSlots ?? []);
  const selectedUi = snapshot.storyUiAction
    ? parseStoryUi(
        snapshot.history.find((entry) => entry.revision === snapshot.storyUiAction!.sourceRevision)
          ?.text ?? ''
      ).find((part) => part.kind === 'ui' && part.id === snapshot.storyUiAction!.blockId)
    : undefined;
  const pinned = snapshot.settings.storyUi
    ? latestStoryUiPins(snapshot.history.map((entry) => ({ id: entry.revision, text: entry.text })))
    : [];
  return {
    task: input.task,
    controls,
    source: json({
      parentRevision: snapshot.parentRevision,
      ...(snapshot.settings.storyUi
        ? {
            storyUi: {
              catalogId: STORY_UI_CATALOG_ID,
              ...(snapshot.storyUiThemeChoices
                ? { themeChoices: snapshot.storyUiThemeChoices }
                : {}),
              ...(pinned.length
                ? {
                    pinned: Object.fromEntries(
                      pinned.map((pin) => [pin.slot, pin.segment.expression])
                    ),
                  }
                : {}),
              ...(snapshot.storyUiAction
                ? {
                    ...(selectedUi?.kind === 'ui'
                      ? { referenceLayout: selectedUi.expression }
                      : {}),
                    submittedAction: {
                      name: snapshot.storyUiAction.name,
                      context: snapshot.storyUiAction.context,
                      ...(snapshot.storyUiAction.roll ? { roll: snapshot.storyUiAction.roll } : {}),
                    },
                    actionGuidance:
                      snapshot.storyUiAction.mode === 'short'
                        ? 'Short UI interaction: continue only this exchange concisely using submittedAction and referenceLayout in host context, keeping the submitted input and recorded roll as-is.'
                        : 'Continue the story from submittedAction in host context, preserving its content and any recorded roll.',
                  }
                : {}),
            },
          }
        : {}),
      ...(input.contextSummary ||
      (snapshot.storyGuide?.config.enabled && snapshot.storyGuide.brief) ||
      snapshot.worldState
        ? { derivedContextGuidance: CONTEXT_DERIVED_GUIDANCE }
        : {}),
      ...(input.pinnedSources?.some((item) => item.risuSource)
        ? { risuSourceGuide: RISU_SOURCE_GUIDANCE }
        : {}),
      ...(!structured && input.contextSummary ? { contextSummary: input.contextSummary } : {}),
      facts: structured || input.pinnedSources?.length ? [] : input.facts,
      pinnedSources: structured ? [] : (input.pinnedSources ?? []),
      prefetch: input.prefetch,
      ...(input.imagePlacement ? { imagePlacement: writerImagePlacement(snapshot, input) } : {}),
      ...(input.notes && !used.has('notes') ? { notes: modelAuthorNotes(input.notes) } : {}),
      ...(input.outline && !used.has('outline') ? { outline: input.outline } : {}),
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
      ...(snapshot.worldState
        ? {
            worldState: {
              kind: 'current-world-state',
              ...snapshot.worldState,
            },
          }
        : {}),
      ...(snapshot.sceneMemos?.length ? { sceneMemos: snapshot.sceneMemos } : {}),
      ...(input.catalogPage ? { catalogPage: input.catalogPage } : {}),
    }),
    catalog: json(input.catalog),
    ...(!snapshot.promptCompilation ? { history: json(writerHistory(snapshot, input)) } : {}),
    results: json(input.results),
  };
}
export function attachMainHostContext(snapshot: RunSnapshot, input?: MainInput): RunSnapshot {
  if (!snapshot.promptCompilation) return snapshot;
  if (!PROMPT_COMPILER_VERSIONS.has(snapshot.promptCompilation.compilerVersion))
    throw new Error('PROMPT_INVALID_COMPILED');
  const existing = snapshot.promptCompilation.messages.find(
    (message) => message.id === NATIVE_HOST_CONTEXT_ID
  );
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
  input ??= buildMainInput(snapshot);
  const text = nativeHostContextText({ input: requestInput(snapshot, input) });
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
    content: [{ type: 'text', text }],
    completion: 'complete',
    provenance: { blockId: NATIVE_HOST_CONTEXT_ID, origin: 'prompt' },
  });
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
  compilation.trace.push({
    blockId: NATIVE_HOST_CONTEXT_ID,
    included: true,
    messageIds: [NATIVE_HOST_CONTEXT_ID],
  });
  compilation.warnings.push(
    'NATIVE_HOST_CONTEXT_BEFORE_CURRENT: dynamic reference data is a separate user message; provider role limits still apply.'
  );
  validateProviderPrompt({
    compilerVersion: compilation.compilerVersion,
    messages: compilation.messages,
    cachePlan: compilation.cachePlan,
    values: compilation.values,
  });
  return { ...snapshot, promptCompilation: compilation };
}
