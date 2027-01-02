import { type SourceTextRecord, validateSourceIdentity } from './source-blocks.js';
import { readAccess, type ReadAccess, type ReadFamily } from './read-access.js';
import { botAssetsEnabled } from './chat-settings.js';
import { projectStoryUiText } from '#story-ui';
export {
  compileTranslationPrompt,
  isTranslationContextDelivered,
  translationPromptContext,
} from './translation-prompt.js';
import { TRANSLATION_GUIDE_POLICY, type BotTranslationGuide } from './translation-guide.js';
import { TRANSLATION_TEXT_MAX_CHARS } from './content-limits.js';
import { visibleStoryHistory } from './narrative-visibility.js';
import { collectRoleResources, resourceCatalog } from './writer-input.js';
import { executeTool, type ToolAction } from './writer-tools.js';
import type { TranslationContextMode } from './translation-settings.js';
import { toolCorrectionOutcome, toolResultChars } from './tool-outcome.js';
import type { Resource, RunSnapshot, ToolEvent, ToolEventTiming } from './types.js';
import { translationSnapshot } from './translation-context.js';
import { USER_NOTES_GUIDANCE } from './user-notes.js';
import {
  compiledPackages,
  packageContextFromCompiled,
  type ContentRoleContext,
} from './package-context.js';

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
export type TranslationExecutionInput = {
  role: 'translation';
  contract: string;
  dynamicGuidance?: string;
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
  source: SourceTextRecord,
  context: SourceTimeContext,
  snapshot: RunSnapshot,
  mode: TranslationContextMode = 'full',
  translations = 0,
  sourceText?: string
): TranslationExecutionInput {
  validateSourceIdentity(source);
  if (snapshot.chatId !== source.chatId) throw new Error('SOURCE_SCOPE_MISMATCH');
  const effectiveSourceText = sourceText ?? source.text;
  const assetsEnabled = botAssetsEnabled(snapshot.settings);
  const packageHasImages =
    assetsEnabled &&
    Boolean(
      snapshot.profile?.packages?.some((pkg) =>
        pkg.images?.some(
          (image) => image.allowedUse !== 'profile' && image.id !== pkg.portraitImageId
        )
      ) ||
        snapshot.profile?.nativeWork?.work.images.some(
          (image) =>
            image.allowedUse !== 'profile' &&
            image.id !== snapshot.profile?.nativeWork?.work.portraitImageId
        )
    );
  const sourceHasImages = assetsEnabled
    ? !packageHasImages &&
      /!\[[^\]\r\n]*\]\(|<\s*img(?:\s|=)|\{\{(?:img|image|emotion|asset)::/iu.test(
        effectiveSourceText
      )
    : /!\[[^\]\r\n]*\]\(\/api\/(?:assets|illustration-images)\//u.test(effectiveSourceText);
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
  const visibleHistory = visibleStoryHistory(snapshot);
  const access = readAccess(
    {
      references: collectRoleResources(snapshot, compiled, { narrativeAudience: 'reader' }),
      deliveredReferences: new Set(packages?.pinned.map((item) => item.id)),
      scenes: visibleHistory,
      deliveredScenes: new Set(
        visibleHistory
          .filter((item) => previous.get(item.revision) === projectStoryUiText(item.text))
          .map((item) => item.revision)
      ),
      translations,
    },
    mode === 'source-only' ? [] : TRANSLATION_READ_FAMILIES,
    { sessionInvariantTools: mode === 'full' }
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
  const imageTagPreservationRule =
    'Preserve existing image tags and their positions while translating the surrounding prose.';
  return {
    ...base,
    role: 'translation',
    sourceText: effectiveSourceText,
    blocks: [],
    ...(mode === 'source-only' ? { contextMode: mode } : {}),
    context: {
      ...base.context,
      ...(snapshot.translationGuide
        ? { translationGuide: structuredClone(snapshot.translationGuide) }
        : {}),
    },
    contract: packageHasImages ? imageTagPreservationRule : '',
    ...(sourceHasImages ? { dynamicGuidance: imageTagPreservationRule } : {}),
    referencePolicy: [
      ...(notes
        ? [
            USER_NOTES_GUIDANCE +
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
export function parseStructuredTranslation(source: SourceTextRecord, output: unknown): string {
  const value = parsed(output);
  only(value, ['sourceRevision', 'sourceHash', 'text']);
  identity(value, source.id, source.hash);
  return textField(value.text, TRANSLATION_TEXT_MAX_CHARS);
}

export type TranslationExecutionRequest = (
  input: TranslationExecutionInput,
  signal?: AbortSignal
) => Promise<unknown>;
export async function executeTranslationLoop(
  input: TranslationExecutionInput,
  snapshot: RunSnapshot,
  request: TranslationExecutionRequest,
  hooks: {
    signal?: AbortSignal;
    maxCalls?: number;
    captureInputs?: boolean;
    replayToolEvents?: readonly ToolEvent[];
    onInput?: (input: TranslationExecutionInput) => void | Promise<void>;
    onToolStart?: (event: Pick<ToolEvent, 'callId' | 'name' | 'args'>) => void | Promise<void>;
    onToolEvent?: (event: ToolEvent, timing?: ToolEventTiming) => void | Promise<void>;
    prepareToolEvent?: (
      event: ToolEvent,
      nextInput: TranslationExecutionInput,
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
  inputs: TranslationExecutionInput[];
  toolEvents: ToolEvent[];
}> {
  const fixedInput = structuredClone(input);
  const fixedScope = structuredClone(snapshot);
  const inputs: TranslationExecutionInput[] = [];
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

export const scriptedTranslationRequest: TranslationExecutionRequest = async (input) =>
  input.sourceText ?? '';
