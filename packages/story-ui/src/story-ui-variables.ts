import { record, type StoryUiMessage } from './story-ui-scan.js';

export type StoryUiInputWidgetKind = 'TextField' | 'CheckBox' | 'ChoicePicker' | 'Slider';

export type StoryUiVariableBinding = {
  componentId: string;
  kind: StoryUiInputWidgetKind;
  variant?: string;
  pointer: string;
  segments: string[];
  variableName: string;
};

const STORY_UI_INPUT_WIDGET_KINDS = new Set<StoryUiInputWidgetKind>([
  'TextField',
  'CheckBox',
  'ChoicePicker',
  'Slider',
]);

function staticRootPointer(value: unknown): string | undefined {
  if (!record(value)) return undefined;
  const raw =
    typeof value['@path'] === 'string'
      ? value['@path']
      : typeof value.path === 'string'
        ? value.path
        : undefined;
  return raw && raw.startsWith('/') && raw.length > 1 ? raw : undefined;
}

function pointerSegments(pointer: string): string[] | null {
  const parts = pointer
    .slice(1)
    .split('/')
    .map((part) => part.replace(/~1/gu, '/').replace(/~0/gu, '~'));
  if (!parts.length || parts[0] === '_uimori') return null;
  if (parts.some((part) => !part.trim())) return null;
  return parts;
}

export type StoryUiVariableBindingOptions = {
  disableVariableSync?: boolean;
};

export function extractStoryUiVariableBindings(
  messages: readonly StoryUiMessage[],
  options?: StoryUiVariableBindingOptions
): StoryUiVariableBinding[] {
  if (options?.disableVariableSync) return [];
  const surface = messages[0]?.createSurface;
  if (!surface || !Array.isArray(surface.components)) return [];
  const seen = new Set<string>();
  const bindings: StoryUiVariableBinding[] = [];
  for (const component of surface.components) {
    if (!record(component) || typeof component.id !== 'string') continue;
    const kind = component.component;
    if (
      typeof kind !== 'string' ||
      !STORY_UI_INPUT_WIDGET_KINDS.has(kind as StoryUiInputWidgetKind)
    )
      continue;
    const pointer = staticRootPointer(component.value);
    if (!pointer) continue;
    const segments = pointerSegments(pointer);
    if (!segments) continue;
    const variableName = segments.join('.');
    if (!variableName || variableName.length > 120 || seen.has(variableName)) continue;
    seen.add(variableName);
    bindings.push({
      componentId: component.id,
      kind: kind as StoryUiInputWidgetKind,
      ...(typeof component.variant === 'string' ? { variant: component.variant } : {}),
      pointer,
      segments,
      variableName,
    });
  }
  return bindings;
}

export function serializeStoryUiVariableValue(
  kind: StoryUiInputWidgetKind,
  variant: string | undefined,
  rawValue: unknown
): string {
  switch (kind) {
    case 'TextField':
      return typeof rawValue === 'string' ? rawValue : rawValue == null ? '' : String(rawValue);
    case 'CheckBox':
      return rawValue ? 'true' : 'false';
    case 'Slider': {
      if (typeof rawValue === 'number' && Number.isFinite(rawValue)) return String(rawValue);
      if (typeof rawValue === 'string' && rawValue.trim()) {
        const parsed = Number(rawValue);
        if (Number.isFinite(parsed)) return String(parsed);
      }
      return '0';
    }
    case 'ChoicePicker': {
      if (Array.isArray(rawValue)) {
        const items = rawValue.filter((item): item is string => typeof item === 'string');
        return variant === 'multipleSelection' ? items.join(',') : (items[0] ?? '');
      }
      return typeof rawValue === 'string' ? rawValue : '';
    }
  }
}

export function hydrateStoryUiVariableValue(
  kind: StoryUiInputWidgetKind,
  variant: string | undefined,
  storedValue: string
): unknown {
  switch (kind) {
    case 'TextField':
      return storedValue;
    case 'CheckBox':
      return storedValue === 'true' || storedValue === '1';
    case 'Slider': {
      const parsed = Number(storedValue);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    case 'ChoicePicker': {
      if (!storedValue) return [];
      if (variant === 'multipleSelection') {
        return storedValue
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
      }
      return [storedValue];
    }
  }
}

export function readStoryUiPointerValue(
  rootDataModel: unknown,
  segments: readonly string[]
): unknown {
  let current: unknown = rootDataModel;
  for (const segment of segments) {
    if ((!record(current) && !Array.isArray(current)) || !Object.hasOwn(current, segment))
      return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

export function collectStoryUiBoundVariables(
  messages: readonly StoryUiMessage[],
  rootDataModel: unknown,
  options?: StoryUiVariableBindingOptions
): Record<string, string> {
  const bindings = extractStoryUiVariableBindings(messages, options);
  const values: Record<string, string> = {};
  for (const binding of bindings) {
    const rawValue = readStoryUiPointerValue(rootDataModel, binding.segments);
    if (rawValue === undefined) continue;
    values[binding.variableName] = serializeStoryUiVariableValue(
      binding.kind,
      binding.variant,
      rawValue
    );
  }
  return values;
}
