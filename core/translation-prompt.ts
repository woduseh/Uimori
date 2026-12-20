import type { AuxiliaryInput } from './auxiliary.js';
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

export function translationPromptContext(input: AuxiliaryInput) {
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
} {
  const { translationGuide, ...restContext } = context as {
    translationGuide?: BotTranslationGuide;
    [key: string]: unknown;
  };
  return { translationGuide, restContext };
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
  const { translationGuide, restContext } = splitTranslationContext(context);
  const guideText = translationGuide ? formatTranslationGuideForPrompt(translationGuide) : '';
  const restText = Object.keys(restContext).length > 0 ? JSON.stringify(restContext) : '';
  return (
    (!guideText || texts.some((text) => text.includes(guideText))) &&
    (!restText || texts.some((text) => text.includes(restText)))
  );
}

export function compileTranslationPrompt(
  input: AuxiliaryInput,
  snapshot: RunSnapshot,
  task: string
): PromptCompilation | undefined {
  if (input.role !== 'translation') return undefined;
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
  const additionalInfo = formatTranslationAdditionalInfo(context, notes, sourceOnly);
  const currentText = additionalInfo
    ? `${task}\n\n<Sample_Text>\n${input.sourceText ?? ''}\n</Sample_Text>\n\n<Additional_Information>\n\n${additionalInfo}\n</Additional_Information>`
    : `${task}\n\n<Sample_Text>\n${input.sourceText ?? ''}\n</Sample_Text>`;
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
    const controlDirectives = [
      ...renderedControls.responseStyleBlocks,
      ...renderedControls.readerPreferenceBlocks,
    ]
      .map((entry) => entry.trim())
      .filter(Boolean)
      .join('\n\n');
    if (controlDirectives) {
      pushPromptMessage('native.translation.controls', 'system', controlDirectives);
    }
    if (messages.length === 0) {
      pushPromptMessage('native.translation.default', 'system', DEFAULT_TRANSLATION_PROMPT);
    }
    cachePlan.push({
      blockId: 'native.translation.cache',
      afterMessageId: messages.at(-1)!.id,
      policy: 'prefer',
    });

    pushPromptMessage('native.translation.handoff', 'user', program.direction.handoffMd);

    messages.push({
      id: 'native.translation.current',
      role: 'user',
      content: [{ type: 'text', text: currentText }],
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
      usedSlots: ['source', 'context', 'notes'],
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
