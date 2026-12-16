import { createHash } from 'node:crypto';
import { isNativeCreativeProgram } from '../../core/creative-preset.js';
import {
  nativeRisuPresetFields,
  evaluatedNativeRisuPreset,
} from '../../core/risu-native-preset.js';
import { validateRisuPrompt, type RisuPrompt } from '../../core/risu-prompt.js';
import type { RunSnapshot } from '../../core/types.js';
import { packageIdentityFromProfile } from '../../core/package-identity.js';
import { resolveTemplateVariableContext } from '../../core/template-variables.js';
import type { RisuContentSource } from '../../core/risu-native.js';
import { nativeRisuContext, nativeRisuPromptContext } from './risu-native-context.js';
import { evaluateNativeRisuFields } from './risu-native-cbs.js';
import { assetGuidancePhiId, excludedAssetGuidanceSet } from '../../core/bot-assets.js';
import { resolveEffectiveMainPreset } from '../library/effective-main-preset.js';
import { nativePromptSlots } from '../library/native-prompt-slots.js';
const string = (value: unknown) => (typeof value === 'string' ? value : '');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fieldContext(snapshot: RunSnapshot) {
  const bot = snapshot.profile?.packageAttachments?.find((item) => item.role === 'bot');
  const pkg = snapshot.profile?.packages?.find(
    (item) => item.id === bot?.id && item.revision === bot.revision
  );
  const excludePhi = pkg
    ? excludedAssetGuidanceSet(snapshot.settings).has(assetGuidancePhiId(pkg.id))
    : false;
  return {
    slots: nativePromptSlots(snapshot),
    globalNoteReplacement: excludePhi
      ? ''
      : string(pkg?.nativeRisu?.card.post_history_instructions),
  };
}

export function nativeRisuPresetPending(snapshot: RunSnapshot): boolean {
  const effective = resolveEffectiveMainPreset(snapshot);
  return (
    !!effective &&
    !isNativeCreativeProgram(effective.program) &&
    !!effective.program.nativeRisuPreset &&
    !snapshot.nativeRisuPresetProgram
  );
}
export async function prepareNativeRisuPreset(snapshot: RunSnapshot): Promise<RunSnapshot> {
  const effective = resolveEffectiveMainPreset(snapshot);
  const program = effective?.program;
  if (!program || isNativeCreativeProgram(program)) return snapshot;
  const source = program.nativeRisuPreset;
  if (!source) return snapshot;
  if (snapshot.nativeRisuPresetProgram) {
    projectNativeRisuPresetProgram(snapshot, program);
    return snapshot;
  }
  const identity = packageIdentityFromProfile(snapshot.profile!);
  const base = nativeRisuContext(snapshot);
  const native: RisuContentSource = base?.native ?? {
    version: 1,
    sourceHash: hash(source),
    assets: [],
    card: { name: identity.bot.name, extensions: { risuai: {} } },
  };
  const context = fieldContext(snapshot);
  const fieldPlan = nativeRisuPresetFields(source, context);
  const result = await evaluateNativeRisuFields({
    native,
    fields: fieldPlan,
    fieldRoles: Object.fromEntries(
      (source.preset.promptTemplate as Record<string, unknown>[]).flatMap((raw, index) =>
        raw.type === 'plain'
          ? [
              [
                `block:${index}:text`,
                raw.role === 'user'
                  ? 'user'
                  : raw.role === 'bot' || raw.role === 'assistant'
                    ? 'assistant'
                    : 'system',
              ],
            ]
          : []
      )
    ),
    context: {
      variables: {
        ...resolveTemplateVariableContext(snapshot.profile).variables,
        ...base?.variables,
      },
      globalVariables: base?.globalVariables ?? {},
      messages:
        snapshot.nativeRisuExecution?.messages ??
        base?.messages ??
        (snapshot.logicalHistory ?? []).map((message) => ({
          role: message.role === 'user' ? 'user' : 'char',
          data: message.text,
        })),
      ...nativeRisuPromptContext(snapshot),
      ...(base?.modules ? { modules: base.modules } : {}),
      ...(base?.modelName ? { modelName: base.modelName } : {}),
      ...(base?.maxContext !== undefined ? { maxContext: base.maxContext } : {}),
      ...(base?.mainPrompt ? { mainPrompt: base.mainPrompt } : {}),
      ...(base?.jailbreak ? { jailbreak: base.jailbreak } : {}),
      ...(base?.jailbreakToggle !== undefined ? { jailbreakToggle: base.jailbreakToggle } : {}),
      globalNote: context.globalNoteReplacement,
      authorNote: base?.authorNote ?? '',
      templateDefaultVariables: string(source.preset.templateDefaultVariables),
    },
  });
  const next = {
    ...snapshot,
    nativeRisuPresetProgram: {
      version: 2 as const,
      sourceHash: hash(source),
      contextHash: hash(fieldPlan),
      ...result,
    },
    promptCompilation: undefined,
  };
  projectNativeRisuPresetProgram(next, program);
  return next;
}
export function projectNativeRisuPresetProgram(
  snapshot: RunSnapshot,
  program: RisuPrompt
): RisuPrompt {
  const source = program.nativeRisuPreset,
    receipt = snapshot.nativeRisuPresetProgram;
  if (!source || !receipt) return program;
  if (
    receipt.version !== 2 ||
    receipt.sourceHash !== hash(source) ||
    !receipt.fields ||
    typeof receipt.fields !== 'object' ||
    Array.isArray(receipt.fields) ||
    Object.values(receipt.fields).some((value) => typeof value !== 'string')
  )
    throw new Error('RISU_NATIVE_PRESET_RECEIPT_MISMATCH');
  const context = fieldContext(snapshot);
  const fieldPlan = nativeRisuPresetFields(source, context);
  if (receipt.contextHash !== hash(fieldPlan))
    throw new Error('RISU_NATIVE_PRESET_RECEIPT_MISMATCH');
  const expected = Object.keys(fieldPlan).sort();
  if (JSON.stringify(expected) !== JSON.stringify(Object.keys(receipt.fields).sort()))
    throw new Error('RISU_NATIVE_PRESET_RECEIPT_MISMATCH');
  return validateRisuPrompt({
    ...program,
    nativeRisuPreset: evaluatedNativeRisuPreset(source, receipt.fields),
  });
}

export async function prepareNativeRisuTranslationPrompt(
  snapshot: RunSnapshot
): Promise<RunSnapshot> {
  const preset = snapshot.profile?.promptPresets?.translation;
  if (!preset || isNativeCreativeProgram(preset.program)) return snapshot;
  const prepared = await prepareNativeRisuPreset({
    ...snapshot,
    narrative: undefined,
    nativeRisuPresetProgram: undefined,
    profile: {
      ...snapshot.profile!,
      authorNote: undefined,
      promptPresets: { ...snapshot.profile!.promptPresets, main: preset },
    },
  });
  const program = projectNativeRisuPresetProgram(prepared, preset.program);
  return {
    ...snapshot,
    profile: {
      ...snapshot.profile!,
      promptPresets: { ...snapshot.profile!.promptPresets, translation: { ...preset, program } },
    },
  };
}
