import { isNativeCreativeProgram, type MainWritingProgram } from './native-creative-program.js';
import { nativeRisuToggleControls } from './risu-native-preset.js';
import { nativeRisuSources } from './risu-native.js';
import type { ProfileSnapshot } from './product.js';
import { promptControls, type PromptControl, type PromptValue } from './risu-prompt.js';

function namespaceCollidingRisuToggle(
  control: PromptControl,
  occupiedIds: ReadonlySet<string>
): PromptControl {
  const rawKey = control.nativeKey ?? control.id;
  const encoded = encodeURIComponent(rawKey);
  let id = `risu-toggle:${encoded}`;
  let suffix = 2;
  while (occupiedIds.has(id)) {
    id = `risu-toggle:${suffix++}:${encoded}`;
  }
  return {
    ...control,
    id,
    nativeKey: rawKey,
  };
}

export function risuPackageToggleControls(
  profile: Pick<ProfileSnapshot, 'packages' | 'packageAttachments'>,
  program?: MainWritingProgram
): PromptControl[] {
  const result: PromptControl[] = [];
  const seen = new Set<string>();
  const attachments = profile.packageAttachments ?? [];
  const ordered = [
    ...attachments.filter((item) => item.role !== 'bot'),
    ...attachments.filter((item) => item.role === 'bot'),
  ];
  for (const ref of ordered) {
    const native = profile.packages?.find(
      (item) => item.id === ref.id && item.revision === ref.revision
    )?.nativeRisu;
    if (!native) continue;
    for (const control of nativeRisuToggleControls(nativeRisuSources(native).toggles.text)) {
      if (seen.has(control.id)) continue;
      seen.add(control.id);
      result.push(control);
    }
  }
  if (!program || !isNativeCreativeProgram(program)) return result;
  const occupied = new Set(promptControls(program).map((item) => item.id));
  return result.map((control) => {
    if (!occupied.has(control.id)) {
      occupied.add(control.id);
      return control;
    }
    const isolated = namespaceCollidingRisuToggle(control, occupied);
    occupied.add(isolated.id);
    return isolated;
  });
}

export function effectiveRisuControls(
  profile: Pick<ProfileSnapshot, 'packages' | 'packageAttachments'>,
  program?: MainWritingProgram
): PromptControl[] {
  const result = program ? promptControls(program) : [];
  const seen = new Set(result.map((item) => item.id));
  for (const control of risuPackageToggleControls(profile, program)) {
    if (seen.has(control.id)) continue;
    seen.add(control.id);
    result.push(control);
  }
  return result;
}

export function declaredToggleVariables(
  declaration: string,
  valuesByKey: Record<string, string>
): Record<string, string> {
  const controls = nativeRisuToggleControls(declaration);
  return nativeToggleVariables(
    controls,
    Object.fromEntries(
      controls.flatMap((control) => {
        const key = control.nativeKey ?? control.id;
        return Object.hasOwn(valuesByKey, key) ? [[control.id, valuesByKey[key]!]] : [];
      })
    )
  );
}

export function nativeToggleVariables(
  controls: PromptControl[],
  values: Record<string, PromptValue>
): Record<string, string> {
  return Object.fromEntries(
    controls.map((control) => [
      `toggle_${control.nativeKey ?? control.id}`,
      String(
        Object.hasOwn(values, control.id)
          ? (values[control.id] ?? control.default)
          : control.default
      ),
    ])
  );
}
