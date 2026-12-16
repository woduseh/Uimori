import { phemeValuesFromCreativePolicy } from '../../core/creative-policy.js';
import {
  isNativeCreativeProgram,
  resolvePhemeAdapter,
  type MainWritingProgram,
  type PhemeAdapterMatch,
} from '../../core/creative-preset.js';
import type { PromptValue } from '../../core/risu-prompt.js';
import type { RunSnapshot } from '../../core/types.js';
import { builtinPromptTemplate } from './builtin-prompts.js';

export type EffectiveMainPreset = {
  preset: NonNullable<NonNullable<NonNullable<RunSnapshot['profile']>['promptPresets']>['main']>;
  program: MainWritingProgram;
  values: Record<string, PromptValue>;
  swappedDialect: boolean;
  adapter: PhemeAdapterMatch | null;
};

/**
 * Single authoritative main-preset resolver (Sia #2).
 *
 * - Native Creative Presets (`kind: 'native-semantic'`): returned directly as 1st-class semantic programs.
 * - Legacy / non-narrative chats: returns the workspace main preset & values verbatim.
 * - Arbitrary user RISUP presets (not a verified builtin Phēmē V6.1.1 program): NEVER rewritten.
 * - Verified builtin Phēmē V6.1.1 presets with an active `snapshot.narrative.effectivePolicy`:
 *   selects the mode-matching canonical builtin program (RP vs Novel) and projects policy-controlled
 *   fields into its exact toggle semantics (accounting for RP vs Novel inverted '0' defaults) while
 *   preserving all non-policy literary craft, genre, register, length, and auxiliary toggles.
 *   CBS evaluates ONCE cleanly — zero contradictory RP/Novel directives or bolted-on patches.
 */
export function resolveEffectiveMainPreset(snapshot: RunSnapshot): EffectiveMainPreset | undefined {
  const preset = snapshot.profile?.promptPresets?.main;
  if (!preset) return undefined;

  if (isNativeCreativeProgram(preset.program)) {
    return {
      preset,
      program: preset.program,
      values: {},
      swappedDialect: false,
      adapter: null,
    };
  }

  const rawValues: Record<string, PromptValue> = {
    ...(snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values ??
      preset.values),
  };

  const baseAdapter = resolvePhemeAdapter(preset.program);
  if (!snapshot.narrative?.effectivePolicy || !baseAdapter) {
    return {
      preset,
      program: preset.program,
      values: rawValues,
      swappedDialect: false,
      adapter: baseAdapter ?? null,
    };
  }

  const policy = snapshot.narrative.effectivePolicy;
  const swappedDialect = policy.mode !== baseAdapter.dialect;
  const effectiveProgram = swappedDialect
    ? (builtinPromptTemplate(policy.mode === 'novel' ? 'pheme-novel' : 'pheme')?.program ??
      preset.program)
    : preset.program;
  const effectiveAdapter = swappedDialect
    ? (resolvePhemeAdapter(effectiveProgram) ?? baseAdapter)
    : baseAdapter;
  const effectiveValues = phemeValuesFromCreativePolicy(policy.mode, policy, rawValues, {
    hasAuthoritativePerspective: snapshot.narrative.hasAuthoritativePerspective,
    swappedDialect,
  });

  return {
    preset,
    program: effectiveProgram,
    values: effectiveValues,
    swappedDialect,
    adapter: effectiveAdapter,
  };
}
