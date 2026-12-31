import type { TranslationExecutionInput } from './translation-execution.js';
import type { RunSnapshot } from './types.js';
import {
  isNativePromptProgram,
  isNativeTranslationProgram,
  validateNativeTranslationProgram,
} from './creative-preset.js';
import { renderNativePresetControlDirectives } from './native-preset-controls.js';
import { createDefaultRisuPrompt } from './prompt-defaults.js';
import { DEFAULT_TRANSLATION_PROMPT } from './prompts.js';
import {
  compileRisuPrompt,
  PROMPT_COMPILER_VERSION,
  promptControls,
  resolveControlValues,
  type LogicalMessage,
  type PromptCacheAnchor,
  type PromptCompilation,
  type PromptValue,
} from './risu-prompt.js';
import { packageSlots } from './package-context.js';
import { modelAuthorNotes } from './notes.js';
import { translationSnapshot } from './translation-context.js';
import { formatTranslationGuideForPrompt, type BotTranslationGuide } from './translation-guide.js';

export function translationPromptContext(input: TranslationExecutionInput) {
  return input.contextMode === 'source-only'
    ? {
        ...(input.context.translationGuide
          ? { translationGuide: input.context.translationGuide }
          : {}),
      }
    : input.context;
}

function splitTranslationContext(context: ReturnType<typeof translationPromptContext>): {
  translationGuide?: BotTranslationGuide;
  restContext: Record<string, unknown>;
  staticWorkContext: Record<string, unknown>;
  previousSources: unknown[];
} {
  const { translationGuide, ...restContext } = context as {
    translationGuide?: BotTranslationGuide;
    [key: string]: unknown;
  };
  const { previousSources: rawPreviousSources, ...rawStatic } = restContext;
  const previousSources = Array.isArray(rawPreviousSources) ? rawPreviousSources : [];
  const staticWorkContext = Object.fromEntries(
    Object.entries(rawStatic).filter(([, value]) => {
      if (value === undefined || value === null || value === '') return false;
      if (Array.isArray(value) && value.length === 0) return false;
      return true;
    })
  );
  return { translationGuide, restContext, staticWorkContext, previousSources };
}

function formatTranslationAdditionalInfo(
  context: ReturnType<typeof translationPromptContext>,
  notes: ReturnType<typeof modelAuthorNotes>,
  sourceOnly: boolean
): string {
  const { translationGuide, restContext } = splitTranslationContext(context);
  const sections: string[] = [];
  if (translationGuide) sections.push(formatTranslationGuideForPrompt(translationGuide));
  if (!sourceOnly && Object.keys(restContext).length > 0)
    sections.push(`context:\n${JSON.stringify(restContext)}`);
  if (!sourceOnly && notes.length > 0) sections.push(`notes:\n${JSON.stringify(notes)}`);
  return sections.join('\n\n');
}

function formatNativeTranslationWorkContext(
  context: ReturnType<typeof translationPromptContext>,
  notes: ReturnType<typeof modelAuthorNotes>,
  catalog: TranslationExecutionInput['catalog'],
  sourceOnly: boolean
): string {
  const { translationGuide, staticWorkContext } = splitTranslationContext(context);
  const sections: string[] = [];
  if (translationGuide) {
    sections.push(
      `<translation_guide>\n${formatTranslationGuideForPrompt(translationGuide)}\n</translation_guide>`
    );
  }
  if (!sourceOnly && Object.keys(staticWorkContext).length > 0) {
    sections.push(`<work_reference>\n${JSON.stringify(staticWorkContext)}\n</work_reference>`);
  }
  if (!sourceOnly && catalog.length > 0) {
    sections.push(`<reference_catalog>\n${JSON.stringify(catalog)}\n</reference_catalog>`);
  }
  if (!sourceOnly && notes.length > 0) {
    sections.push(`<author_notes>\n${JSON.stringify(notes)}\n</author_notes>`);
  }
  return sections.length > 0
    ? `<translation_context scope="work">\n${sections.join('\n\n')}\n</translation_context>`
    : '';
}

export function isTranslationContextDelivered(
  compilation: PromptCompilation | undefined,
  context: ReturnType<typeof translationPromptContext>
): boolean {
  if (!compilation?.usedSlots?.includes('context')) return false;
  const texts = compilation.messages.flatMap((message) =>
    message.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
  );
  const rawContext = JSON.stringify(context);
  if (texts.some((text) => text.includes(rawContext))) return true;
  const { translationGuide, restContext, staticWorkContext, previousSources } =
    splitTranslationContext(context);
  const guideText = translationGuide ? formatTranslationGuideForPrompt(translationGuide) : '';
  if (guideText && !texts.some((text) => text.includes(guideText))) return false;
  const restText = Object.keys(restContext).length > 0 ? JSON.stringify(restContext) : '';
  if (!restText || texts.some((text) => text.includes(restText))) return true;
  const staticText =
    Object.keys(staticWorkContext).length > 0 ? JSON.stringify(staticWorkContext) : '';
  const previousText = previousSources.length > 0 ? JSON.stringify(previousSources) : '';
  return (
    (!staticText || texts.some((text) => text.includes(staticText))) &&
    (!previousText || texts.some((text) => text.includes(previousText)))
  );
}

export function compileTranslationPrompt(
  input: TranslationExecutionInput,
  snapshot: RunSnapshot,
  task: string
): PromptCompilation | undefined {
  snapshot = translationSnapshot(snapshot, input.contextMode ?? 'full');
  const context = translationPromptContext(input);
  const notes = modelAuthorNotes(snapshot.story?.notes ?? []);
  const preset = snapshot.profile?.promptPresets?.translation;
  if (
    preset &&
    (preset.role !== 'translation' ||
      input.context.instructionRevision !== `prompt:${preset.id}@${preset.revision}`)
  )
    throw new Error('SOURCE_PROMPT_REVISION_MISMATCH');
  const description = input.contextMode === 'source-only' ? '' : (input.context.bot?.text ?? '');
  const slots: Record<string, string> = {
    char: 'Character',
    bot: description,
    description,
    persona: input.contextMode === 'source-only' ? '' : (input.context.persona?.text ?? ''),
    lore: '',
    lorebook: '',
    glossary: '',
    notes: notes.length ? JSON.stringify(notes) : '',
    source: input.sourceText ?? JSON.stringify(input.blocks),
    context: JSON.stringify(context),
    outputSchema: JSON.stringify(input.outputSchema),
    catalog: JSON.stringify(input.catalog),
    controls: '{}',
    globalNote: '',
    authorNote: '',
    authornote: '',
    postEverything: '',
    slot: '',
  };
  const packageSlot = packageSlots(snapshot, 'translation');
  if (packageSlot.char) slots.char = packageSlot.char;
  for (const key of ['bot', 'persona', 'lore'] as const)
    if (packageSlot[key]) slots[key] = [slots[key], packageSlot[key]].filter(Boolean).join('\n\n');
  slots.description = slots.bot;
  slots.lorebook = slots.lore;
  const sourceOnly = input.contextMode === 'source-only';
  const dynamicGuidance = input.dynamicGuidance?.trim() ?? '';
  const risuTaskHeader = [task, dynamicGuidance].filter(Boolean).join('\n\n');
  const additionalInfo = formatTranslationAdditionalInfo(context, notes, sourceOnly);
  const currentText = additionalInfo
    ? `${risuTaskHeader}\n\n<Sample_Text>\n${input.sourceText ?? ''}\n</Sample_Text>\n\n<Additional_Information>\n\n${additionalInfo}\n</Additional_Information>`
    : `${risuTaskHeader}\n\n<Sample_Text>\n${input.sourceText ?? ''}\n</Sample_Text>`;
  const rawValues = preset
    ? (snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values ??
      preset.values)
    : undefined;
  if (preset && isNativeTranslationProgram(preset.program)) {
    const program = validateNativeTranslationProgram(preset.program);
    const declaredControls = promptControls(program);
    const declaredIds = new Set(declaredControls.map((control) => control.id));
    const scopedValues: Record<string, PromptValue> = {};
    if (rawValues) {
      for (const [key, val] of Object.entries(rawValues)) {
        if (declaredIds.has(key)) scopedValues[key] = val;
      }
    }
    const resolvedValues = resolveControlValues(declaredControls, scopedValues);
    const renderedControls = renderNativePresetControlDirectives(program.controls, resolvedValues);

    const messages: LogicalMessage[] = [];
    const cachePlan: PromptCacheAnchor[] = [];
    const trace: PromptCompilation['trace'] = [];
    const pushPromptMessage = (
      blockId: string,
      role: 'system' | 'user',
      textValue: string | undefined
    ) => {
      const trimmed = textValue?.trim() ?? '';
      if (!trimmed) {
        trace.push({ blockId, included: false, messageIds: [], reason: 'empty-block' });
        return;
      }
      messages.push({
        id: blockId,
        role,
        content: [{ type: 'text', text: trimmed }],
        completion: 'complete',
        provenance: { blockId, origin: 'prompt' },
      });
      trace.push({ blockId, included: true, messageIds: [blockId] });
    };

    pushPromptMessage('native.translation.welcome', 'system', program.constitution.welcomeMd);
    pushPromptMessage('native.translation.principles', 'system', program.constitution.principlesMd);
    pushPromptMessage(
      'native.translation.prose-craft',
      'system',
      program.constitution.proseCraftMd
    );
    pushPromptMessage('native.translation.contract', 'system', program.constitution.contractMd);
    const foundationalControls = renderedControls.responseStyleBlocks
      .map((entry) => entry.trim())
      .filter(Boolean)
      .join('\n\n');
    if (foundationalControls) {
      pushPromptMessage('native.translation.controls', 'system', foundationalControls);
    }
    if (messages.length === 0) {
      pushPromptMessage('native.translation.default', 'system', DEFAULT_TRANSLATION_PROMPT);
    }
    cachePlan.push({
      blockId: 'native.translation.cache',
      afterMessageId: messages.at(-1)!.id,
      policy: 'prefer',
    });

    const workContextText = formatNativeTranslationWorkContext(
      context,
      notes,
      input.catalog,
      sourceOnly
    );
    pushPromptMessage('native.translation.work-context', 'user', workContextText);
    if (workContextText) {
      cachePlan.push({
        blockId: 'native.translation.work-cache',
        afterMessageId: 'native.translation.work-context',
        policy: 'prefer',
      });
    }

    const { previousSources } = splitTranslationContext(context);
    const volatileControls = renderedControls.readerPreferenceBlocks
      .map((entry) => entry.trim())
      .filter(Boolean)
      .join('\n\n');
    const handoffText = program.direction.handoffMd?.trim() ?? '';
    if (handoffText) {
      trace.push({
        blockId: 'native.translation.handoff',
        included: true,
        messageIds: ['native.translation.current'],
      });
    } else {
      trace.push({
        blockId: 'native.translation.handoff',
        included: false,
        messageIds: [],
        reason: 'empty-block',
      });
    }
    const nativeCurrentSections = [
      ...(!sourceOnly && previousSources.length > 0
        ? [`<recent_scenes>\n${JSON.stringify(previousSources)}\n</recent_scenes>`]
        : []),
      ...(volatileControls ? [volatileControls] : []),
      ...(dynamicGuidance ? [dynamicGuidance] : []),
      ...(handoffText ? [handoffText] : []),
      `${task}\n\n<Sample_Text>\n${input.sourceText ?? ''}\n</Sample_Text>`,
    ];

    messages.push({
      id: 'native.translation.current',
      role: 'user',
      content: [{ type: 'text', text: nativeCurrentSections.join('\n\n') }],
      completion: 'complete',
      provenance: {
        blockId: 'native.translation.current',
        origin: 'current',
        sourceMessageId: `translation-current:${input.sourceRevision}`,
        ...(input.sourceRevision ? { sourceRevision: input.sourceRevision } : {}),
        ...(input.sourceHash ? { sourceHash: input.sourceHash } : {}),
      },
    });
    trace.push({
      blockId: 'native.translation.current',
      included: true,
      messageIds: ['native.translation.current'],
    });

    return {
      compilerVersion: PROMPT_COMPILER_VERSION,
      values: resolvedValues,
      messages,
      cachePlan,
      trace,
      historyScope: 'm2-recent-or-full',
      warnings: [],
      usedSlots: ['source', 'context', 'notes', 'catalog'],
    };
  }
  const compilation = compileRisuPrompt(
    preset && !isNativePromptProgram(preset.program)
      ? preset.program
      : createDefaultRisuPrompt(DEFAULT_TRANSLATION_PROMPT, 'translation'),
    {
      values: rawValues,
      slots,
      history: [
        {
          id: `translation-current:${input.sourceRevision}`,
          role: 'user',
          text: currentText,
          sourceRevision: input.sourceRevision,
          sourceHash: input.sourceHash,
          current: true,
        },
      ],
    }
  );
  if (
    compilation.messages.some(
      (message) =>
        message.provenance.origin === 'current' &&
        message.content.some((part) => part.type === 'text' && part.text === currentText)
    )
  )
    compilation.usedSlots = [
      ...new Set([...(compilation.usedSlots ?? []), 'source', 'context', 'notes']),
    ];
  return compilation;
}
