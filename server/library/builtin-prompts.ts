import { validateMainWritingProgram } from '../../core/creative-preset.js';
import type { CurrentPrompt, PromptRole } from '../../core/product.js';
import { resolvePromptValues } from '../../core/risu-prompt.js';
import hermeneia from './builtin-prompts/hermeneia.json' with { type: 'json' };
import novel from './builtin-prompts/pheme-novel.json' with { type: 'json' };
import pheme from './builtin-prompts/pheme.json' with { type: 'json' };

const templates = [
  {
    id: 'pheme',
    title: 'Phēmē RP',
    role: 'main',
  },
  {
    id: 'pheme-novel',
    title: 'Phēmē 소설',
    role: 'main',
  },
  {
    id: 'hermeneia',
    title: 'Hermēneía',
    role: 'translation',
  },
] as const;

export function builtinPromptTemplates() {
  return templates.map((template) => ({ ...template }));
}

export function builtinPromptTemplate(id: string) {
  const metadata = templates.find((template) => template.id === id);
  if (!metadata) return undefined;
  const raw = id === 'hermeneia' ? hermeneia : id === 'pheme-novel' ? novel : pheme;
  const program = validateMainWritingProgram(structuredClone(raw), metadata.role, {
    editable: true,
  });
  const defaults = 'defaultControlValues' in program ? (program.defaultControlValues ?? {}) : {};
  return {
    ...metadata,
    program,
    values: resolvePromptValues(program, defaults),
  };
}

export function builtinCurrentPrompt(role: PromptRole): CurrentPrompt {
  const { title, program, values } = builtinPromptTemplate(
    role === 'main' ? 'pheme' : 'hermeneia'
  )!;
  return { title, program, values };
}
