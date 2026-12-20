import {
  nativeRisuPresetVariableDefaults,
  nativeRisuToggleItems,
  type NativeRisuPreset,
  type NativeRisuToggleItem,
} from './risu-native-preset.js';
import { nativeRisuSources } from './risu-native.js';
import type { ProfileSnapshot } from './product.js';
import type { ContentRole } from './risu-content.js';
import type { PromptControl } from './risu-prompt.js';
import { PromptEvaluationError } from './prompt-values.js';
import { validateChatVariableValues, validateChatVariableState } from './chat-variables.js';

export type TemplateVariableProfile = Pick<
  ProfileSnapshot,
  'packageAttachments' | 'packages' | 'variableState'
> & {
  promptPresets?: {
    main?: {
      title?: string;
      program:
        | { nativeRisuPreset?: NativeRisuPreset }
        | { kind: 'native-semantic' | 'native-translation-v1' };
    };
  };
};

export type TemplateVariableOrigin =
  | { kind: 'package'; role: ContentRole; title: string }
  | { kind: 'preset'; title: string };

function templateVariableSources(profile: TemplateVariableProfile | undefined) {
  const sources: { origin: TemplateVariableOrigin; values: Record<string, string> }[] = [];
  for (const ref of profile?.packageAttachments ?? []) {
    const content = profile?.packages?.find(
      (pkg) => pkg.id === ref.id && pkg.revision === ref.revision
    );
    const declaration = content?.variableDefaults;
    if (!content || !declaration) continue;
    if (declaration.attachmentRoles && !declaration.attachmentRoles.includes(ref.role)) continue;
    sources.push({
      origin: { kind: 'package', role: ref.role, title: content.title },
      values: declaration.values,
    });
  }
  const preset = profile?.promptPresets?.main;
  const presetNative =
    preset && 'nativeRisuPreset' in preset.program ? preset.program.nativeRisuPreset : undefined;
  const presetDefaults = presetNative && nativeRisuPresetVariableDefaults(presetNative);
  if (preset && presetDefaults)
    sources.push({
      origin: { kind: 'preset', title: preset.title ?? '' },
      values: presetDefaults,
    });
  return sources;
}

export function templateVariableOrigins(
  profile: TemplateVariableProfile | undefined
): Record<string, TemplateVariableOrigin> {
  const origins: Record<string, TemplateVariableOrigin> = {};
  for (const { origin, values } of templateVariableSources(profile))
    for (const key of Object.keys(values)) if (!Object.hasOwn(origins, key)) origins[key] = origin;
  return origins;
}

export function templateVariableGroupId(origin?: TemplateVariableOrigin): string {
  if (!origin) return 'chat';
  return origin.kind === 'preset'
    ? `preset:${origin.title}`
    : `package:${origin.role}:${origin.title}`;
}

export function templateVariableGroupTitle(id: string): string {
  if (id.startsWith('preset:')) return `프롬프트 프리셋: ${id.slice('preset:'.length)}`;
  if (id.startsWith('package:')) {
    const rest = id.slice('package:'.length);
    const separator = rest.indexOf(':');
    return `사용 자료: ${separator >= 0 ? rest.slice(separator + 1) : rest}`;
  }
  return '이 채팅에만 있는 변수';
}

export function templateVariableToggleDeclarations(
  profile: TemplateVariableProfile | undefined
): Record<string, string> {
  const declarations: Record<string, string> = {};
  const preset = profile?.promptPresets?.main;
  const presetDeclaration =
    preset && 'nativeRisuPreset' in preset.program
      ? preset.program.nativeRisuPreset?.preset.customPromptTemplateToggle
      : undefined;
  if (preset && typeof presetDeclaration === 'string' && presetDeclaration.trim()) {
    declarations[templateVariableGroupId({ kind: 'preset', title: preset.title ?? '' })] =
      presetDeclaration;
  }
  for (const ref of profile?.packageAttachments ?? []) {
    const content = profile?.packages?.find(
      (pkg) => pkg.id === ref.id && pkg.revision === ref.revision
    );
    if (!content?.nativeRisu) continue;
    const text = nativeRisuSources(content.nativeRisu).toggles.text;
    if (!text.trim()) continue;
    const id = templateVariableGroupId({ kind: 'package', role: ref.role, title: content.title });
    if (!Object.hasOwn(declarations, id)) declarations[id] = text;
  }
  return declarations;
}

export const rawToggleKey = (control: PromptControl): string => control.nativeKey ?? control.id;

export type TemplateVariableToggleCatalog = {
  items: NativeRisuToggleItem[];
  byKey: Map<string, PromptControl>;
};

export function parseTemplateVariableToggleCatalog(
  declaration: string | undefined
): TemplateVariableToggleCatalog {
  if (!declaration?.trim()) return { items: [], byKey: new Map() };
  let parsed: NativeRisuToggleItem[];
  try {
    parsed = nativeRisuToggleItems(declaration);
  } catch {
    return { items: [], byKey: new Map() };
  }
  const items: NativeRisuToggleItem[] = [];
  for (const item of parsed) {
    const previous = items.at(-1);
    if (
      item.type === 'caption' &&
      previous?.type === 'control' &&
      item.group === previous.control.group
    ) {
      previous.control = {
        ...previous.control,
        description: [previous.control.description, item.label].filter(Boolean).join('\n'),
      };
    } else if (item.type === 'control') {
      items.push({ type: 'control', control: { ...item.control } });
    } else if (item.type === 'divider') {
      items.push(item);
    }
  }
  const byKey = new Map<string, PromptControl>();
  for (const item of items) {
    if (item.type === 'control') byKey.set(rawToggleKey(item.control), item.control);
  }
  return { items, byKey };
}

export type TemplateVariableSubgroupItem =
  | { type: 'control'; key: string; control: PromptControl }
  | { type: 'divider'; label: string };

export type TemplateVariableSubgroup = {
  name: string;
  items: TemplateVariableSubgroupItem[];
  keys: string[];
};

export type TemplateVariableGroupLayout = {
  hasControls: boolean;
  subgroups: TemplateVariableSubgroup[];
  unmatchedKeys: string[];
};

export function groupTemplateVariablesByDeclaration(
  keys: readonly string[],
  declaration: string | undefined
): TemplateVariableGroupLayout {
  const catalog = parseTemplateVariableToggleCatalog(declaration);
  if (catalog.byKey.size === 0) {
    return { hasControls: false, subgroups: [], unmatchedKeys: [...keys] };
  }
  const keySet = new Set(keys);
  const matchedKeys = new Set<string>();
  const buckets: { name: string; items: TemplateVariableSubgroupItem[] }[] = [];

  for (const item of catalog.items) {
    const name = (item.type === 'control' ? item.control.group : item.group)?.trim() ?? '';
    const last = buckets.at(-1);
    const bucket = last && last.name === name ? last : { name, items: [] };
    if (bucket !== last) buckets.push(bucket);
    if (item.type === 'control') {
      const key = rawToggleKey(item.control);
      if (keySet.has(key)) {
        matchedKeys.add(key);
        bucket.items.push({ type: 'control', key, control: item.control });
      }
    } else if (item.type === 'divider') {
      bucket.items.push({ type: 'divider', label: item.label });
    }
  }

  if (matchedKeys.size === 0) {
    return { hasControls: false, subgroups: [], unmatchedKeys: [...keys] };
  }

  const subgroups: TemplateVariableSubgroup[] = [];
  for (const bucket of buckets) {
    const pruned: TemplateVariableSubgroupItem[] = [];
    for (let i = 0; i < bucket.items.length; i++) {
      const item = bucket.items[i]!;
      if (item.type === 'control') {
        pruned.push(item);
        continue;
      }
      let hasFollowingControl = false;
      for (let j = i + 1; j < bucket.items.length; j++) {
        const next = bucket.items[j]!;
        if (next.type === 'divider') break;
        if (next.type === 'control') {
          hasFollowingControl = true;
          break;
        }
      }
      if (hasFollowingControl && (item.label.trim().length > 0 || pruned.length > 0)) {
        pruned.push(item);
      }
    }
    const subgroupKeys = pruned.flatMap((item) => (item.type === 'control' ? [item.key] : []));
    if (subgroupKeys.length > 0) {
      subgroups.push({
        name: bucket.name || '기본 설정',
        items: pruned,
        keys: subgroupKeys,
      });
    }
  }

  return {
    hasControls: true,
    subgroups,
    unmatchedKeys: keys.filter((key) => !matchedKeys.has(key)),
  };
}

export const validateTemplateVariableDefaults = validateChatVariableValues;

export type TemplateVariableContext = {
  variables?: Record<string, string>;
  variableStateRevision?: number;
  variableDefaultsError?: 'TEMPLATE_VARIABLE_DEFAULTS_LIMIT';
};

export function resolveTemplateVariableContext(
  profile: TemplateVariableProfile | undefined
): TemplateVariableContext {
  const state =
    profile?.variableState === undefined
      ? undefined
      : validateChatVariableState(profile.variableState);
  const revision = state ? { variableStateRevision: state.revision } : {};
  let result: Record<string, string> | undefined;
  let overflow = false;
  const append = (defaults: Record<string, string> | undefined) => {
    if (defaults === undefined || overflow) return;
    const values = validateTemplateVariableDefaults(defaults);
    result ??= {};
    for (const [key, value] of Object.entries(values))
      if (!Object.hasOwn(result, key)) result[key] = value;
    try {
      validateTemplateVariableDefaults(result);
    } catch (error) {
      if (!(error instanceof PromptEvaluationError)) throw error;
      overflow = true;
      result = undefined;
    }
  };
  if (state) append(state.values);
  for (const { values } of templateVariableSources(profile)) append(values);
  return overflow
    ? { ...revision, variableDefaultsError: 'TEMPLATE_VARIABLE_DEFAULTS_LIMIT' }
    : result === undefined
      ? {}
      : { ...revision, variables: result };
}
