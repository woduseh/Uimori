import { readAccess, type ReadAccess, type ReadFamily } from './read-access.js';
import { projectStoryUiText } from '#story-ui';
export {
  compileTranslationPrompt,
  isTranslationContextDelivered,
  translationPromptContext,
} from './translation-prompt.js';
import { TRANSLATION_GUIDE_POLICY, type BotTranslationGuide } from './translation-guide.js';
import { imageCatalogPage, type ImageMetadata } from './image-catalog.js';
import { createHash } from 'node:crypto';
import { TRANSLATION_TEXT_MAX_CHARS } from './content-limits.js';
import { collectRoleResources, executeTool, resourceCatalog, type ToolAction } from './provider.js';
import type { TranslationContextMode } from './translation-settings.js';
import { toolCorrectionOutcome, toolResultChars } from './tool-outcome.js';
import type { Resource, RunSnapshot, ToolEvent, ToolEventTiming } from './types.js';
import { translationSnapshot } from './translation-context.js';
import { AUTHOR_NOTE_GUIDANCE } from './notes.js';
import {
  compiledPackages,
  packageContext,
  packageContextFromCompiled,
  type ContentRoleContext,
} from './package-context.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export type AuxiliarySource = { id: string; chatId: string; text: string; hash: string };
export type VersionedText = { id: string; revision: string | number; text: string };
export type SourceTimeContext = {
  translationGuide?: BotTranslationGuide;
  packages?: ContentRoleContext;
  revision: string;
  bot: VersionedText | null;
  persona: VersionedText | null;
  references: VersionedText[];
  scene: string;
  previousSources: { revision: string; text: string }[];
  instructionRevision: string;
  modelPresetRevision: string;
};
export type SourceBlock = {
  anchor: string;
  index: number;
  start: number;
  end: number;
  text: string;
};
export type ReaderBlockRange = Omit<SourceBlock, 'text'>;
export function validateSourceIdentity(source: AuxiliarySource) {
  if (!source.id || !source.chatId || !source.text.trim() || digest(source.text) !== source.hash)
    throw new Error('SOURCE_IDENTITY_INVALID');
}
const SPLIT_SOURCE_CACHE_LIMIT = 256;
const splitSourceCache = new Map<string, { text: string; hash: string; blocks: SourceBlock[] }>();

export function splitSource(source: AuxiliarySource): SourceBlock[] {
  const cacheKey = `${source.id}\0${source.hash}`;
  const cached = splitSourceCache.get(cacheKey);
  if (cached && cached.hash === source.hash && cached.text === source.text) {
    splitSourceCache.delete(cacheKey);
    splitSourceCache.set(cacheKey, cached);
    return cached.blocks;
  }
  validateSourceIdentity(source);
  const blocks: SourceBlock[] = [];
  const lines = source.text.match(/.*(?:\r\n|\n|\r|$)/g)?.filter(Boolean) ?? [];
  let offset = 0;
  let start: number | null = null;
  let end = 0;
  let fence: string | null = null;
  const emit = () => {
    if (start === null) return;
    const text = source.text.slice(start, end);
    if (text.trim())
      blocks.push({
        anchor: `b-${digest(source.id).slice(0, 10)}-${blocks.length}-${digest(text).slice(0, 10)}`,
        index: blocks.length,
        start,
        end,
        text,
      });
    start = null;
  };
  for (const line of lines) {
    const body = line.replace(/(?:\r\n|\n|\r)$/, '');
    const marker = body.match(/^\s*(`{3,}|~{3,})/u)?.[1];
    if (!fence && !body.trim()) emit();
    else {
      if (start === null) start = offset;
      end = offset + body.length;
      if (marker && !fence) fence = marker;
      else if (marker && fence && marker[0] === fence[0] && marker.length >= fence.length)
        fence = null;
    }
    offset += line.length;
  }
  emit();
  splitSourceCache.set(cacheKey, { text: source.text, hash: source.hash, blocks });
  if (splitSourceCache.size > SPLIT_SOURCE_CACHE_LIMIT)
    splitSourceCache.delete(splitSourceCache.keys().next().value!);
  return blocks;
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('OUTPUT_SCHEMA_INVALID');
  return value as Record<string, unknown>;
};
const parsed = (value: unknown) => {
  try {
    if (typeof value !== 'string') return object(value);
    const text = value.trim();
    const fence = /^```(?:json)?[\t ]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(text);
    return object(JSON.parse(fence ? fence[1] : text));
  } catch {
    throw new Error('OUTPUT_SCHEMA_INVALID');
  }
};
const only = (value: Record<string, unknown>, fields: string[]) => {
  if (Object.keys(value).some((key) => !fields.includes(key)))
    throw new Error('OUTPUT_SCHEMA_INVALID');
};
const textField = (value: unknown, maximum = 50000) => {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum)
    throw new Error('OUTPUT_SCHEMA_INVALID');
  return value;
};
function identity(value: Record<string, unknown>, sourceRevision: string, sourceHash: string) {
  if (value.sourceRevision !== sourceRevision || value.sourceHash !== sourceHash)
    throw new Error('SOURCE_DEPENDENCY_MISMATCH');
}

type CatalogEntry = Omit<Resource, 'text' | 'chatId'>;
export type AssetEntry = {
  ref: string;
  revision: number;
  hash: string;
  url: string;
  alt: string;
  caption: string;
  actorId: string | null;
  clothing: string | null;
  location: string | null;
  uses: ('profile' | 'inline')[];
};
export type PresentationAnnotation = {
  sourceRevision: string;
  sourceHash: string;
  entries: {
    blockAnchor: string;
    assetRef: string;
    assetRevision: number;
    assetHash: string;
    presentationIntent: 'inline' | 'profile';
  }[];
};
export type AuxiliaryInput = {
  role: 'translation' | 'presentation';
  contract: string;
  customPrompt?: boolean;
  contextMode?: TranslationContextMode;
  sourceRevision: string;
  sourceHash: string;
  context: SourceTimeContext;
  catalog: CatalogEntry[];
  catalogPage?: { total: number; listed: number; remaining: string };
  tools: string[];
  results: ToolEvent[];
  outputSchema: Record<string, unknown>;
  blocks: { anchor: string; text: string }[];
  sourceText?: string;
  assets?: ImageMetadata[];
  referencePolicy?: string;
};
const baseInput = (
  sourceRevision: string,
  sourceHash: string,
  context: SourceTimeContext,
  access: Pick<ReadAccess, 'tools' | 'catalog'>
) => ({
  sourceRevision,
  sourceHash,
  context: structuredClone(context),
  ...resourceCatalog(access.catalog),
  tools: access.tools,
  results: [] as ToolEvent[],
});
const TRANSLATION_READ_FAMILIES: readonly ReadFamily[] = [
  'knowledge',
  'skills',
  'story',
  'translation',
];
export function translationInput(
  source: AuxiliarySource,
  context: SourceTimeContext,
  snapshot: RunSnapshot,
  mode: TranslationContextMode = 'full',
  translations = 0
): AuxiliaryInput {
  validateSourceIdentity(source);
  if (snapshot.chatId !== source.chatId) throw new Error('SOURCE_SCOPE_MISMATCH');
  const imagePolicyRelevant =
    snapshot.profile?.image === true ||
    !!snapshot.imageCatalog?.length ||
    snapshot.profile?.packages?.some((pkg) =>
      pkg.images?.some(
        (image) => image.allowedUse !== 'profile' && image.id !== pkg.portraitImageId
      )
    ) ||
    /!\[[^\]\r\n]*\]\(|<\s*img(?:\s|=)|\{\{(?:img|image|emotion|asset)::/iu.test(source.text);
  snapshot = translationSnapshot(snapshot, mode);
  if (mode === 'source-only')
    context = {
      ...context,
      bot: null,
      persona: null,
      references: [],
      previousSources: [],
      packages: undefined,
      scene: '',
    };
  const compiled = compiledPackages(snapshot, 'translation');
  const packages = packageContextFromCompiled(compiled);
  const previous = new Map(context.previousSources.map((item) => [item.revision, item.text]));
  const access = readAccess(
    {
      references: collectRoleResources(snapshot, compiled),
      deliveredReferences: new Set(packages?.pinned.map((item) => item.id)),
      scenes: snapshot.history,
      deliveredScenes: new Set(
        snapshot.history
          .filter((item) => previous.get(item.revision) === projectStoryUiText(item.text))
          .map((item) => item.revision)
      ),
      translations,
    },
    mode === 'source-only' ? [] : TRANSLATION_READ_FAMILIES
  );
  const base = baseInput(
    source.id,
    source.hash,
    packages ? { ...context, packages } : context,
    access
  );
  const story = access.families.includes('story'),
    prior = access.families.includes('translation'),
    notes = mode !== 'source-only' && !!snapshot.story?.notes.length;
  return {
    ...base,
    role: 'translation',
    sourceText: source.text,
    blocks: [],
    ...(mode === 'source-only' ? { contextMode: mode } : {}),
    context: {
      ...base.context,
      ...(snapshot.translationGuide
        ? { translationGuide: structuredClone(snapshot.translationGuide) }
        : {}),
    },
    contract: !imagePolicyRelevant
      ? ''
      : snapshot.profile?.image
        ? 'JEV adds catalog images separately; translate the prose and preserve structural delimiters without adding image tags.'
        : 'Preserve existing image tags and their positions while translating the surrounding prose.',
    referencePolicy: [
      ...(notes
        ? [
            AUTHOR_NOTE_GUIDANCE +
              ' Explicit source-time notes are already supplied as context evidence.',
          ]
        : []),
      ...access.guidance,
      ...(snapshot.translationGuide ? [TRANSLATION_GUIDE_POLICY] : []),
      ...(story || prior
        ? [
            [
              ...(story ? ['story.search/read retrieves prior originals.'] : []),
              ...(prior
                ? ['translation.search/read checks prior Korean wording (not new facts).']
                : []),
            ].join(' '),
          ]
        : []),
      ...(access.tools.length
        ? ['Current source and translationGuide override prior translations.']
        : []),
    ].join('\n'),
    ...(snapshot.profile?.promptPresets?.translation ? { customPrompt: true } : {}),
    outputSchema: {},
  };
}
export function parseStructuredTranslation(source: AuxiliarySource, output: unknown): string {
  const value = parsed(output);
  only(value, ['sourceRevision', 'sourceHash', 'text']);
  identity(value, source.id, source.hash);
  return textField(value.text, TRANSLATION_TEXT_MAX_CHARS);
}
export function presentationInput(
  source: AuxiliarySource,
  context: SourceTimeContext,
  snapshot: RunSnapshot,
  assets: readonly AssetEntry[] = []
): AuxiliaryInput {
  if (source.chatId !== snapshot.chatId) throw new Error('SOURCE_SCOPE_MISMATCH');
  const packages = packageContext(snapshot, 'image');
  const page = imageCatalogPage(assets);
  return {
    ...baseInput(source.id, source.hash, packages ? { ...context, packages } : context, {
      tools: [],
      catalog: [],
    }),
    role: 'presentation',
    blocks: splitSource(source),
    assets: page.items,
    contract:
      'Select up to 4 optional existing images for matching source blocks in one JSON response, using exact supplied source and asset manifest values.',
    outputSchema: {
      sourceRevision: 'exact input value',
      sourceHash: 'exact input value',
      entries: [
        {
          blockAnchor: 'existing source anchor',
          assetRef: 'existing host manifest ref',
          assetRevision: 'exact manifest revision',
          assetHash: 'exact manifest hash',
          presentationIntent: 'inline or profile',
        },
      ],
    },
  };
}
export function validatePresentation(
  source: AuxiliarySource,
  output: unknown,
  assets: readonly AssetEntry[] = [],
  maximum = 4
): PresentationAnnotation {
  const blocks = splitSource(source);
  const value = parsed(output);
  only(value, ['sourceRevision', 'sourceHash', 'entries']);
  identity(value, source.id, source.hash);
  if (!Array.isArray(value.entries) || value.entries.length > maximum)
    throw new Error('PRESENTATION_LIMIT_INVALID');
  const seen = new Set<string>();
  const entries = value.entries.map((raw) => {
    const item = object(raw);
    only(item, ['blockAnchor', 'assetRef', 'assetRevision', 'assetHash', 'presentationIntent']);
    const anchor = textField(item.blockAnchor, 200);
    const ref = textField(item.assetRef, 200);
    const candidates = assets.filter((asset) => asset.ref === ref);
    const selected = candidates.length === 1 ? candidates[0] : undefined;
    if (!blocks.some((block) => block.anchor === anchor))
      throw new Error('ANNOTATION_ANCHOR_INVALID');
    if (
      !selected ||
      selected.revision !== item.assetRevision ||
      selected.hash !== item.assetHash ||
      !['inline', 'profile'].includes(String(item.presentationIntent)) ||
      !selected.uses.includes(item.presentationIntent as 'inline' | 'profile')
    )
      throw new Error('ASSET_REFERENCE_INVALID');
    if (seen.has(`${anchor}:${ref}`)) throw new Error('DUPLICATE_PRESENTATION');
    seen.add(`${anchor}:${ref}`);
    return {
      blockAnchor: anchor,
      assetRef: ref,
      assetRevision: selected.revision,
      assetHash: selected.hash,
      presentationIntent: item.presentationIntent as 'inline' | 'profile',
    };
  });
  return { sourceRevision: source.id, sourceHash: source.hash, entries };
}

export type AuxiliaryRequest = (input: AuxiliaryInput, signal?: AbortSignal) => Promise<unknown>;
export async function executeAuxiliary(
  input: AuxiliaryInput,
  snapshot: RunSnapshot,
  request: AuxiliaryRequest,
  hooks: {
    signal?: AbortSignal;
    maxCalls?: number;
    captureInputs?: boolean;
    replayToolEvents?: readonly ToolEvent[];
    onInput?: (input: AuxiliaryInput) => void | Promise<void>;
    onToolStart?: (event: Pick<ToolEvent, 'callId' | 'name' | 'args'>) => void | Promise<void>;
    onToolEvent?: (event: ToolEvent, timing?: ToolEventTiming) => void | Promise<void>;
    prepareToolEvent?: (
      event: ToolEvent,
      nextInput: AuxiliaryInput,
      remainingActions: readonly ToolAction[]
    ) => ToolEvent;
    localTools?: {
      names: readonly string[];
      execute: (action: ToolAction) => ToolEvent;
    };
  } = {}
): Promise<{
  output: unknown;
  modelCalls: number;
  inputs: AuxiliaryInput[];
  toolEvents: ToolEvent[];
}> {
  if (input.role === 'presentation') throw new Error('JEV_JUDGMENT_REQUIRED');
  const fixedInput = structuredClone(input);
  const fixedScope = structuredClone(snapshot);
  const inputs: AuxiliaryInput[] = [];
  let modelCalls = 0;
  const toolEvents: ToolEvent[] = [];
  const replayEvents = new Map<string, ToolEvent>();
  for (const event of hooks.replayToolEvents ?? []) {
    const key = JSON.stringify([event.callId, event.name]);
    if (replayEvents.has(key)) throw new Error('BATCH_RECOVERY_TOOL_MISMATCH');
    replayEvents.set(key, structuredClone(event));
  }
  const takeReplay = (callId: string, name: string) => {
    const key = JSON.stringify([callId, name]);
    const event = replayEvents.get(key);
    if (event) replayEvents.delete(key);
    return event ? structuredClone(event) : undefined;
  };
  const limit = hooks.maxCalls ?? snapshot.settings.maxCalls;
  const check = () => {
    if (hooks.signal?.aborted)
      throw Object.assign(new Error('Auxiliary cancelled'), { name: 'AbortError' });
  };
  while (true) {
    check();
    if (!Number.isSafeInteger(limit) || limit < 1 || modelCalls >= limit)
      throw Object.assign(new Error('Auxiliary call budget exhausted'), { name: 'BudgetError' });
    const current = { ...fixedInput, results: toolEvents };
    if (hooks.captureInputs !== false) inputs.push(structuredClone(current));
    await hooks.onInput?.(structuredClone(current));
    check();
    modelCalls++;
    const output = await request(structuredClone(current), hooks.signal);
    check();
    if (
      !output ||
      typeof output !== 'object' ||
      !['tool', 'tools'].includes(String((output as { kind?: string }).kind))
    )
      return {
        output:
          output && typeof output === 'object' && (output as { kind?: string }).kind === 'output'
            ? (output as { output?: unknown }).output
            : output,
        modelCalls,
        inputs,
        toolEvents,
      };
    const actions =
      (output as { kind: string }).kind === 'tools'
        ? (output as { actions?: ToolAction[] }).actions
        : [(output as { action?: ToolAction }).action!];
    if (!Array.isArray(actions) || !actions.length || actions.length > 32)
      throw new Error('TOOL_CALL_INVALID');
    for (const [actionIndex, action] of actions.entries()) {
      check();
      if (
        !action ||
        typeof action.callId !== 'string' ||
        !action.callId ||
        typeof action.name !== 'string' ||
        !action.args ||
        typeof action.args !== 'object' ||
        Array.isArray(action.args) ||
        toolEvents.some((event) => event.callId === action.callId)
      )
        throw new Error('TOOL_CALL_INVALID');
      const saved = takeReplay(action.callId, action.name);
      const started = performance.now();
      if (!saved) await hooks.onToolStart?.(action);
      let event: ToolEvent;
      if (saved) {
        event = saved;
      } else {
        if (!fixedInput.tools.includes(action.name))
          event = {
            callId: action.callId,
            name: 'unapproved',
            args: {},
            result: { code: 'TOOL_NOT_ALLOWED' },
            denied: true,
          };
        else if (hooks.localTools?.names.includes(action.name)) {
          event = hooks.localTools.execute(structuredClone(action));
          if (event.callId !== action.callId || event.name !== action.name)
            throw new Error('TOOL_CALL_INVALID');
        } else
          event = executeTool(
            fixedScope,
            action,
            hooks.signal,
            'translation',
            undefined,
            fixedInput.tools
          );
        const originalResultChars = toolResultChars(event.result);
        event =
          hooks.prepareToolEvent?.(
            event,
            {
              ...structuredClone(fixedInput),
              results: [...structuredClone(toolEvents), structuredClone(event)],
            },
            structuredClone(actions.slice(actionIndex + 1))
          ) ?? event;
        toolEvents.push(structuredClone(event));
        await hooks.onToolEvent?.(structuredClone(event), {
          elapsedMs: performance.now() - started,
          originalResultChars,
          diagnosticArgs: action.args,
        });
      }
      if (saved) toolEvents.push(structuredClone(event));
      check();
      const decision = toolCorrectionOutcome(event);
      if (decision === 'denied') throw new Error('Auxiliary read tool denied');
    }
  }
}

export const scriptedAuxiliary: AuxiliaryRequest = async (input) => {
  if (input.role === 'translation') return input.sourceText ?? '';
  throw new Error('JEV_JUDGMENT_REQUIRED');
};
