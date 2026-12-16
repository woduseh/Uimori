import type { AuxiliaryInput } from './auxiliary.js';
import type { RunSnapshot } from './types.js';
import { isNativeCreativeProgram } from './creative-preset.js';
import { createDefaultRisuPrompt } from './prompt-defaults.js';
import { DEFAULT_TRANSLATION_PROMPT } from './prompts.js';
import { compileRisuPrompt, type PromptCompilation } from './risu-prompt.js';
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
  const compilation = compileRisuPrompt(
    preset && !isNativeCreativeProgram(preset.program)
      ? preset.program
      : createDefaultRisuPrompt(DEFAULT_TRANSLATION_PROMPT, 'translation'),
    {
      values: preset
        ? snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values
        : undefined,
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
