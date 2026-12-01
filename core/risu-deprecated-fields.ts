const CARD_EXTENSION_FIELDS = ['virtualscript'] as const;
const PRESET_FIELDS = ['useInstructPrompt', 'instructChatTemplate', 'JinjaTemplate'] as const;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function stripDeprecatedRisuCardFields(card: Record<string, unknown>): void {
  const extension = object(object(card.extensions)?.risuai);
  if (extension) for (const key of CARD_EXTENSION_FIELDS) delete extension[key];
}

export function stripDeprecatedRisuModuleFields(module: Record<string, unknown>): void {
  delete module.cjs;
}

export function stripDeprecatedRisuPresetFields(preset: Record<string, unknown>): void {
  for (const key of PRESET_FIELDS) delete preset[key];
}
