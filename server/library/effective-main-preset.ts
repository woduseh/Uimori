import { phemeValuesFromCreativePolicy } from '../../core/creative-policy.js';
import {
  isNativeCreativeProgram,
  resolvePhemeAdapter,
  type MainWritingProgram,
  type PhemeAdapterMatch,
} from '../../core/creative-preset.js';
import { promptControls, type PromptValue } from '../../core/risu-prompt.js';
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
 * - Native Creative Presets (`kind: 'native-semantic'`): returned directly as 1st-class semantic
 *   programs along with their effective declarative control values.
 * - Legacy / non-narrative chats: returns the workspace main preset & values verbatim.
 * - Arbitrary user RISUP presets (not a Phēmē V6.1.1 skeleton): NEVER rewritten.
 * - User-modified Phēmē V6.1.1 presets (`adapter.verifiedBuiltin === false`): NEVER silently
 *   swapped to a bundled builtin template even on mode mismatch; user edits and custom toggles
 *   are preserved verbatim, and only policy keys actually declared on the preset are projected.
 * - Verified unmodified builtin Phēmē V6.1.1 presets (`adapter.verifiedBuiltin === true`) with
 *   an active `snapshot.narrative.effectivePolicy`: selects the mode-matching canonical builtin
 *   program (RP vs Novel) and projects policy-controlled fields into its exact toggle semantics
 *   while preserving all non-policy literary craft, genre, register, length, and auxiliary toggles.
 */
export function resolveEffectiveMainPreset(snapshot: RunSnapshot): EffectiveMainPreset | undefined {
  const preset = snapshot.profile?.promptPresets?.main;
  if (!preset) return undefined;

  const rawValues: Record<string, PromptValue> = {
    ...(snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values ??
      preset.values),
  };

  if (isNativeCreativeProgram(preset.program)) {
    return {
      preset,
      program: preset.program,
      values: rawValues,
      swappedDialect: false,
      adapter: null,
    };
  }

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
  // Critical safety guard: only swap dialect to bundled builtin when the preset is an exact
  // unmodified builtin hash. User-modified Phēmē presets must NEVER be silently replaced!
  const swappedDialect = baseAdapter.verifiedBuiltin && policy.mode !== baseAdapter.dialect;
  const effectiveProgram = swappedDialect
    ? (builtinPromptTemplate(policy.mode === 'novel' ? 'pheme-novel' : 'pheme')?.program ??
      preset.program)
    : preset.program;
  const effectiveAdapter = swappedDialect
    ? (resolvePhemeAdapter(effectiveProgram) ?? baseAdapter)
    : baseAdapter;
  const projected = phemeValuesFromCreativePolicy(effectiveAdapter.dialect, policy, rawValues, {
    hasAuthoritativePerspective: snapshot.narrative.hasAuthoritativePerspective,
    swappedDialect,
  });

  // For user-modified Phēmē presets, avoid introducing toggle keys the user may have removed.
  const effectiveValues = effectiveAdapter.verifiedBuiltin
    ? projected
    : (() => {
        const declared = new Set(promptControls(effectiveProgram).map((c) => c.id));
        const filtered: Record<string, PromptValue> = {};
        for (const [key, val] of Object.entries(projected)) {
          if (declared.has(key) || Object.hasOwn(rawValues, key)) {
            filtered[key] = val;
          }
        }
        return filtered;
      })();

  return {
    preset,
    program: effectiveProgram,
    values: effectiveValues,
    swappedDialect,
    adapter: effectiveAdapter,
  };
}
