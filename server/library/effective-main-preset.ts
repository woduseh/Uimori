import type { MainWritingProgram } from '../../core/creative-preset.js';
import type { PromptValue } from '../../core/risu-prompt.js';
import type { RunSnapshot } from '../../core/types.js';

export type EffectiveMainPreset = {
  preset: NonNullable<NonNullable<NonNullable<RunSnapshot['profile']>['promptPresets']>['main']>;
  program: MainWritingProgram;
  values: Record<string, PromptValue>;
};

/**
 * Single authoritative main-preset resolver.
 *
 * Returns the active main preset program (`NativeCreativeProgramV1` or arbitrary 3rd-party
 * `RisuPrompt`) and its effective control values directly without dialect swapping.
 */
export function resolveEffectiveMainPreset(snapshot: RunSnapshot): EffectiveMainPreset | undefined {
  const preset = snapshot.profile?.promptPresets?.main;
  if (!preset) return undefined;

  const rawValues: Record<string, PromptValue> = {
    ...(snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values ??
      preset.values),
  };

  return {
    preset,
    program: preset.program,
    values: rawValues,
  };
}
