import { sceneInContext } from '../../core/scene-context.js';
import {
  botAssetsEnabled,
  promptCacheIsolateDynamicLoreEnabled,
} from '../../core/chat-settings.js';
import { stripBotAssetTagsForModel } from '../../core/bot-assets.js';
import { nativePackageUsesCardImageSyntax, nativeRisuLore } from '../../core/risu-native.js';
import { dynamicPinnedLoreIds } from '../../core/dynamic-cbs.js';
import { RISU_SOURCE_GUIDANCE } from '../../core/risu-context-source.js';
import { CONTEXT_DERIVED_GUIDANCE } from '../../core/context-summary-policy.js';
import { buildMainInput, pinnedSlotSources, type MainInput } from '../../core/provider.js';
import type { RunSnapshot } from '../../core/types.js';
import { PROMPT_COMPILER_VERSIONS, validateProviderPrompt } from '../../core/risu-prompt.js';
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
import {
  CARD_NAMED_IMAGES_GUIDANCE,
  FACTORED_IMAGE_NAMES_GUIDANCE,
  IMAGE_NAME_TREE_GUIDANCE,
  cardDefinesImageNames,
  compressImageNames,
} from '../../core/image-names.js';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

const CARD_IMAGE_GUIDANCE_RE =
  /(?:<img\b|\{\{\s*(?:img|image|asset|emotion|raw|path)::|\b(?:image|sprite|portrait|illustration|standing|expression|cg|scene|vn)\b|이미지|에셋|표정|스탠딩|일러스트|삽화)/iu;

function staticPackageLoreTexts(
  pkg: NonNullable<NonNullable<RunSnapshot['profile']>['packages']>[number]
): string[] {
  const texts: string[] = [];
  if (pkg.body) texts.push(pkg.body);
  for (const entry of pkg.lore) if (entry.text) texts.push(entry.text);
  const native = pkg.nativeRisu;
  if (native) {
    if (
      typeof native.card.post_history_instructions === 'string' &&
      native.card.post_history_instructions
    )
      texts.push(native.card.post_history_instructions);
    for (const entry of nativeRisuLore(native)) {
      if (typeof entry.content === 'string' && entry.content) texts.push(entry.content);
    }
  }
  return texts;
}

function hasAuthoredCardImageGuidance(snapshot: RunSnapshot, leadingText: string): boolean {
  const cardSyntaxPackages = (snapshot.profile?.packages ?? []).filter(
    (pkg) => pkg.nativeRisu && nativePackageUsesCardImageSyntax(pkg.nativeRisu)
  );
  if (!cardSyntaxPackages.length) return CARD_IMAGE_GUIDANCE_RE.test(leadingText);
  return cardSyntaxPackages.some((pkg) =>
    staticPackageLoreTexts(pkg).some((text) => CARD_IMAGE_GUIDANCE_RE.test(text))
  );
}

function cardText(snapshot: RunSnapshot, input: MainInput): string {
  const messages = snapshot.promptCompilation?.messages ?? [];
  const leadingEnd = messages.findIndex((message) => message.role !== 'system');
  const leadingMessages = leadingEnd < 0 ? messages : messages.slice(0, leadingEnd);
  const dynamicIds = promptCacheIsolateDynamicLoreEnabled(snapshot.settings)
    ? dynamicPinnedLoreIds(snapshot)
    : undefined;
  return [
    ...leadingMessages
      .filter(
        (message) =>
          message.provenance.origin === 'prompt' &&
          message.provenance.blockId !== NATIVE_HOST_CONTEXT_ID &&
          message.provenance.blockId !== NATIVE_STATIC_HOST_CONTEXT_ID
      )
      .flatMap((message) => message.content.map((part) => (part.type === 'text' ? part.text : ''))),
    ...(input.pinnedSources ?? [])
      .filter((item) => !dynamicIds?.has(item.id))
      .map((item) => item.text),
    ...(snapshot.profile?.packages ?? []).flatMap((pkg) => staticPackageLoreTexts(pkg)),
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
  const authoredText = cardSyntax.length > 0 ? cardText(snapshot, input) : '';
  const cardNamed =
    cardSyntax.length > 0 &&
    hasAuthoredCardImageGuidance(snapshot, authoredText) &&
    cardDefinesImageNames(names(cardSyntax), authoredText);
  const cardCompressed =
    !cardNamed && cardSyntax.length > 0 ? compressImageNames(names(cardSyntax)) : undefined;
  const appCompressed = appSyntax.length > 0 ? compressImageNames(names(appSyntax)) : undefined;
  const cardFolded = cardNamed || (cardCompressed !== undefined && cardCompressed.kind !== 'flat');
  const appFolded = appCompressed !== undefined && appCompressed.kind !== 'flat';
  if (!cardFolded && !appFolded) return placement;
  const folded = new Set([...(cardFolded ? cardSyntax : []), ...(appFolded ? appSyntax : [])]);
  const catalog = placement.catalog.filter((entry) => !folded.has(entry));
  const cardFactored = cardCompressed?.kind === 'factored' ? cardCompressed.catalog : undefined;
  const appFactored = appCompressed?.kind === 'factored' ? appCompressed.catalog : undefined;
  const cardTree = cardCompressed?.kind === 'tree' ? cardCompressed.tree : undefined;
  const appTree = appCompressed?.kind === 'tree' ? appCompressed.tree : undefined;
  return {
    owner: placement.owner,
    ...(catalog.length ? { catalog } : {}),
    ...(cardNamed
      ? { cardNamedImages: { count: cardSyntax.length, guidance: CARD_NAMED_IMAGES_GUIDANCE } }
      : {}),
    ...(cardFactored || appFactored
      ? {
          factoredNames: {
            guidance: FACTORED_IMAGE_NAMES_GUIDANCE,
            ...(cardFactored ? { cardSyntax: cardFactored } : {}),
            ...(appFactored ? { tag: '{{img::NAME}}', appSyntax: appFactored } : {}),
          },
        }
      : {}),
    ...(cardTree || appTree
      ? {
          nameTrees: {
            guidance: IMAGE_NAME_TREE_GUIDANCE,
            ...(cardTree ? { cardSyntax: cardTree } : {}),
            ...(appTree ? { tag: '{{img::NAME}}', appSyntax: appTree } : {}),
          },
        }
      : {}),
  };
}
function writerHistory(snapshot: RunSnapshot, input: MainInput): MainInput['history'] {
  const mode = storyUiHistoryMode(snapshot);
  const stripAssets = !botAssetsEnabled(snapshot.settings);
  if (mode === 'text' && !stripAssets) return input.history;
  const sources = new Map(snapshot.history.map((entry) => [entry.revision, entry.text]));
  return input.history.map((entry) => {
    const source = sources.get(entry.revision);
    const base = source === undefined ? entry.text : projectStoryUiText(source, mode);
    return { ...entry, text: stripAssets ? stripBotAssetTagsForModel(base) : base };
  });
}
function writerStoryUi(snapshot: RunSnapshot, history?: MainInput['history']) {
  const scenes = snapshot.history
    .filter(sceneInContext)
    .map((entry) => ({ id: entry.revision, text: entry.text }));
  const pins = latestStoryUiPins(scenes);
  const action = snapshot.storyUiAction;
  const delivered = (revision: string, expression: string) => {
    if (history)
      return history.find((entry) => entry.revision === revision && entry.text.includes(expression))
        ?.text;
    for (const { role, provenance, content } of snapshot.promptCompilation?.messages ?? []) {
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
  const context = {
    catalogId: STORY_UI_CATALOG_ID,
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
export function requestInput(snapshot: RunSnapshot, input: MainInput): ProviderRequest['input'] {
  const controls: ProviderRequest['input']['controls'] = {};
  const structured = !!snapshot.promptCompilation;
  const history = structured ? undefined : writerHistory(snapshot, input);
  const used = new Set(snapshot.promptCompilation?.usedSlots ?? []);
  return {
    task: input.task,
    controls,
    source: json({
      parentRevision: snapshot.parentRevision,
      ...(snapshot.settings.storyUi ? { storyUi: writerStoryUi(snapshot, history) } : {}),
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
      ...(input.imagePlacement ? { imagePlacement: writerImagePlacement(snapshot, input) } : {}),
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
