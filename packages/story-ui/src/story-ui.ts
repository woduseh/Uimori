import {
  STORY_UI_CATALOG_ID,
  STORY_UI_LEGACY_ONLY_FUNCTIONS,
  storyUiCatalog,
  storyUiDisplayValues,
  storyUiNestedTextKeys,
  storyUiTextKeys,
  storyUiTextLists,
} from './story-ui-catalog.js';
import { compileStoryUiExpress } from './story-ui-express.js';
import { parseStoryUiExpression, type ExpressionPart } from './story-ui-expression.js';
import {
  isReservedStoryUiEventName,
  parseStaticStoryUiHostAction,
} from './story-ui-host-actions.js';
import { projectCustomViewPlainText } from '../../../core/custom-views.js';
import { record, scanStoryUi, type StoryUiMessage, type StoryUiSegment } from './story-ui-scan.js';
import { storyUiPinSlot } from './story-ui-style.js';

export {
  encodeStoryUi,
  isStoryUiImageUrl,
  storyUiImageName,
  type StoryUiAction,
  type StoryUiMessage,
  type StoryUiSegment,
} from './story-ui-scan.js';

export type StoryUiValidationOptions = {
  allowRegex?: boolean;
};

function expressionPartHasLegacyOnlyCall(part: ExpressionPart, depth = 0): boolean {
  if (depth > 30 || typeof part !== 'object' || part === null) return false;
  if ('call' in part) {
    if (STORY_UI_LEGACY_ONLY_FUNCTIONS.has(part.call)) return true;
    return Object.values(part.args).some((arg) => expressionPartHasLegacyOnlyCall(arg, depth + 1));
  }
  return false;
}

function findForbiddenLegacyOnlyCall(value: unknown, depth = 0): string | null {
  if (depth > 35 || value === null || value === undefined || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenLegacyOnlyCall(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (!record(value)) return null;
  const callName =
    typeof value['@call'] === 'string'
      ? value['@call']
      : typeof value.call === 'string'
        ? value.call
        : undefined;
  if (callName && STORY_UI_LEGACY_ONLY_FUNCTIONS.has(callName)) return callName;
  if (callName === 'formatString' && record(value.args) && typeof value.args.value === 'string') {
    try {
      const parts = parseStoryUiExpression(value.args.value);
      if (parts.some((part) => expressionPartHasLegacyOnlyCall(part))) return 'regex';
    } catch {
      // Malformed formatString expression falls back to empty string at runtime.
    }
  }
  for (const child of Object.values(value)) {
    const hit = findForbiddenLegacyOnlyCall(child, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function validateStoryUiMessages(
  value: unknown,
  options?: StoryUiValidationOptions
): value is StoryUiMessage[] {
  return storyUiMessagesProblem(value, options) === null;
}

export function storyUiMessagesProblem(
  value: unknown,
  options?: StoryUiValidationOptions
): string | null {
  if (!Array.isArray(value) || value.length !== 1 || !record(value[0]))
    return 'A block must define exactly one surface.';
  const message = value[0];
  if (
    Object.keys(message).some((key) => key !== 'version' && key !== 'createSurface') ||
    message.version !== '1.0' ||
    !record(message.createSurface)
  )
    return 'A block may only create its surface.';
  const surface = message.createSurface;
  if (
    Object.keys(surface).some(
      (key) => !['surfaceId', 'catalogId', 'components', 'dataModel'].includes(key)
    ) ||
    surface.catalogId !== STORY_UI_CATALOG_ID ||
    surface.surfaceId !== 'main'
  )
    return 'A block must use the default surface and the story catalog.';
  if (!Array.isArray(surface.components) || !surface.components.length)
    return 'A block needs at least one component.';
  if (surface.components.length > 200) return 'A block may have at most 200 components.';
  const components = new Map<string, Record<string, unknown>>();
  for (const component of surface.components) {
    if (
      !record(component) ||
      typeof component.id !== 'string' ||
      !component.id ||
      component.id.length > 200 ||
      typeof component.component !== 'string'
    )
      return 'Every component needs a name and a type.';
    if (components.has(component.id)) return `Component '${component.id}' is defined twice.`;
    const api = storyUiCatalog.components.get(component.component);
    if (!api) return `Component '${component.id}' uses unknown type '${component.component}'.`;
    const { id: _id, component: _component, ...properties } = component;
    const parsed = api.schema.safeParse(properties);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path.join('.');
      return `${component.component} '${component.id}'${path ? ` property '${path}'` : ''}: ${issue?.message ?? 'invalid value'}`;
    }
    components.set(component.id, component);
  }
  if (!components.has('root')) return "A block needs a component named 'root'.";
  function safe(value: unknown, depth: number): boolean {
    if (depth > 30) return false;
    if (Array.isArray(value))
      return value.length <= 200 && value.every((item) => safe(item, depth + 1));
    if (record(value))
      return (
        Object.keys(value).length <= 200 &&
        Object.values(value).every((item) => safe(item, depth + 1))
      );
    return typeof value !== 'string' || value.length <= 10_000;
  }
  if (
    !safe(surface.components, 0) ||
    (surface.dataModel !== undefined && (!record(surface.dataModel) || !safe(surface.dataModel, 0)))
  )
    return 'A block exceeds the size limits for nesting, lists or text.';
  const visited = new Set<string>();
  const active = new Set<string>();
  let broken = '';
  function walk(id: string): boolean {
    if (active.has(id)) {
      broken = `Component '${id}' contains itself.`;
      return false;
    }
    if (visited.has(id)) return true;
    const component = components.get(id);
    if (!component) {
      broken = `Component '${id}' is used but not defined.`;
      return false;
    }
    active.add(id);
    const refs: unknown[] = [];
    if (typeof component.child === 'string') refs.push(component.child);
    if (typeof component.trigger === 'string') refs.push(component.trigger);
    if (typeof component.content === 'string') refs.push(component.content);
    if (Array.isArray(component.children)) refs.push(...component.children);
    else if (record(component.children) && typeof component.children.componentId === 'string')
      refs.push(component.children.componentId);
    else if (component.children !== undefined) {
      broken = `Component '${id}' has invalid children.`;
      return false;
    }
    if (Array.isArray(component.tabs))
      for (const tab of component.tabs) if (record(tab)) refs.push(tab.child);
    const valid = refs.every((ref) => {
      if (typeof ref === 'string') return walk(ref);
      broken = `Component '${id}' refers to a child without a name.`;
      return false;
    });
    active.delete(id);
    visited.add(id);
    return valid;
  }
  if (!walk('root')) return broken;
  const unused = [...components.keys()].find((id) => !visited.has(id));
  if (unused) return `Component '${unused}' is defined but not placed under root.`;
  if (options?.allowRegex === false) {
    const forbidden = findForbiddenLegacyOnlyCall(surface.components);
    if (forbidden) return `Function '${forbidden}' is not allowed in Native Work Story UI.`;
  }
  return null;
}

export function parseStoryUi(text: string): StoryUiSegment[] {
  return scanStoryUi(text, validateStoryUiMessages);
}

const projectedKeys = storyUiTextKeys.filter(
  (key) => key !== 'placeholder' && key !== 'description'
);

export function projectStoryUiText(text: string, mode: 'text' | 'expression' = 'text'): string {
  return parseStoryUi(text)
    .map((segment) => {
      if (segment.kind !== 'ui') return projectCustomViewPlainText(segment.text);
      if (mode === 'expression') return segment.expression;
      const message = segment.messages[0] as unknown as {
        createSurface: { components: Record<string, unknown>[] };
      };
      const components = message.createSurface.components;
      const values: string[] = [];
      const dataModel = (message.createSurface as { dataModel?: unknown }).dataModel;
      if (dataModel !== undefined) {
        if (record(dataModel) && record(dataModel._uimori)) {
          const { style: _style, css: _css, pin: _pin, ...metadata } = dataModel._uimori;
          const { _uimori: _original, ...rest } = dataModel;
          if (Object.keys(metadata).length) rest._uimori = metadata;
          if (Object.keys(rest).length) values.push(JSON.stringify(rest));
        } else values.push(JSON.stringify(dataModel));
      }
      const append = (value: unknown) => {
        if (typeof value === 'string' || typeof value === 'number') values.push(String(value));
        else if (Array.isArray(value)) value.forEach(append);
        else if (
          record(value) &&
          (value['@call'] ?? value.call) === 'formatString' &&
          record(value.args) &&
          typeof value.args.value === 'string'
        )
          append(value.args.value);
      };
      for (const component of components) {
        for (const key of projectedKeys) append(component[key]);
        if (storyUiDisplayValues.has(String(component.component))) append(component.value);
        const calendar = component.component === 'Calendar';
        for (const [collection, keys] of Object.entries(storyUiNestedTextKeys)) {
          const items = component[collection];
          if (collection === 'edges' || (calendar && collection === 'items')) continue;
          if (Array.isArray(items))
            for (const item of items) if (record(item)) for (const key of keys) append(item[key]);
        }
        if (calendar) {
          append(component.month);
          if (Array.isArray(component.items))
            for (const item of component.items.filter(record))
              values.push([item.date, item.time, item.title, item.text].filter(Boolean).join(' '));
        }
        if (Array.isArray(component.edges) && Array.isArray(component.nodes)) {
          const names = new Map<unknown, string>();
          for (const node of component.nodes.filter(record))
            if (!names.has(node.id)) names.set(node.id, String(node.label));
          for (const edge of component.edges.filter(record)) {
            if (edge.from === edge.to || !names.has(edge.from) || !names.has(edge.to)) continue;
            const ends = `${names.get(edge.from)} → ${names.get(edge.to)}`;
            values.push(edge.label === undefined ? ends : `${ends}: ${edge.label}`);
          }
        }
        for (const list of [...storyUiTextLists, 'rows'])
          if (Array.isArray(component[list])) append(component[list]);
      }
      return values.join('\n');
    })
    .join('');
}

export function validateStoryUiAction(
  text: string,
  blockId: string,
  eventName: string,
  context: unknown,
  componentId?: string
): { name: string; context: Record<string, unknown> } | null {
  const segment = parseStoryUi(text).find((item) => item.kind === 'ui' && item.id === blockId);
  if (
    !segment ||
    segment.kind !== 'ui' ||
    !record(context) ||
    JSON.stringify(context).length > 10_000
  )
    return null;
  const { createSurface } = segment.messages[0] as unknown as {
    createSurface: { components: Record<string, unknown>[] };
  };
  const matches = createSurface.components.some((component) => {
    if (
      component.component !== 'Button' ||
      (componentId !== undefined && component.id !== componentId) ||
      !record(component.action) ||
      !record(component.action.event) ||
      component.action.event.name !== eventName
    )
      return false;
    const expected = component.action.event.context ?? {};
    if (
      !record(expected) ||
      Object.keys(expected).length !== Object.keys(context).length ||
      !Object.keys(expected).every((key) => Object.hasOwn(context, key))
    )
      return false;
    if (isReservedStoryUiEventName(eventName)) {
      const parsed = parseStaticStoryUiHostAction(eventName, component.action.event);
      if (!parsed) return false;
      if (parsed.kind === 'prefillComposer') return context.text === parsed.text;
      if (parsed.kind === 'openPanel') return context.panel === parsed.panel;
      return false;
    }
    if (eventName !== 'roll') return true;
    const { sides, count = 1 } = expected;
    return (
      typeof sides === 'number' &&
      Number.isInteger(sides) &&
      sides >= 2 &&
      sides <= 1000 &&
      typeof count === 'number' &&
      Number.isInteger(count) &&
      count >= 1 &&
      count <= 20 &&
      context.sides === sides &&
      (expected.count === undefined || context.count === count)
    );
  });
  return matches ? { name: eventName, context } : null;
}

export type StoryUiPin = {
  slot: string;
  sourceId: string;
  segment: Extract<StoryUiSegment, { kind: 'ui' }>;
  index: number;
};

const STORY_UI_PIN_HINT_RE = /"pin"\s*:\s*"|\/_uimori\/pin\b/u;

export type StarterStoryUiPin = {
  slot: string;
  segment: Extract<StoryUiSegment, { kind: 'ui' }>;
};

export type ValidatedStarterStoryUiPin = {
  slot: string;
  expression: string;
  messages: StoryUiMessage[];
};

export type MergedStoryUiPin =
  | (StoryUiPin & { starter?: undefined })
  | {
      slot: string;
      sourceId: null;
      starter: true;
      segment: Extract<StoryUiSegment, { kind: 'ui' }>;
      index: number;
    };

export function mergeStoryUiPinsWithStarters(
  scenePins: readonly StoryUiPin[],
  starterPins: readonly StarterStoryUiPin[],
  limit = 16
): MergedStoryUiPin[] {
  const merged = new Map<string, MergedStoryUiPin>();
  for (const pin of scenePins.slice(0, limit)) merged.set(pin.slot, pin);
  for (let i = 0; i < starterPins.length && merged.size < limit; i++) {
    const starter = starterPins[i]!;
    if (!merged.has(starter.slot)) {
      merged.set(starter.slot, {
        slot: starter.slot,
        sourceId: null,
        starter: true,
        segment: starter.segment,
        index: i,
      });
    }
  }
  return [...merged.values()].sort((left, right) => left.slot.localeCompare(right.slot));
}

export function validateNativeWorkStarterPins(
  starterPins: readonly string[],
  maxPins = 8
): ValidatedStarterStoryUiPin[] {
  if (starterPins.length > maxPins) {
    throw new Error(`Starter pins exceed limit of ${maxPins}.`);
  }
  const seenSlots = new Set<string>();
  const compiled: ValidatedStarterStoryUiPin[] = [];
  for (let index = 0; index < starterPins.length; index++) {
    const raw = starterPins[index];
    if (typeof raw !== 'string') {
      throw new Error(`starterPins[${index}]: expected an <a2ui> string.`);
    }
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.length > 100_000 ||
      !trimmed.startsWith('<a2ui>') ||
      !trimmed.endsWith('</a2ui>') ||
      trimmed.indexOf('</a2ui>') !== trimmed.length - '</a2ui>'.length
    ) {
      throw new Error(`starterPins[${index}]: must be a single <a2ui>...</a2ui> block.`);
    }
    const messages = compileStoryUiExpress(trimmed, { allowRegex: false });
    const problem = storyUiMessagesProblem(messages, { allowRegex: false });
    if (problem) {
      throw new Error(`starterPins[${index}]: ${problem}`);
    }
    const slot = storyUiPinSlot(messages);
    if (!slot) {
      throw new Error(
        `starterPins[${index}]: starter pin must declare a valid $/_uimori/pin = "slot" name.`
      );
    }
    if (seenSlots.has(slot)) {
      throw new Error(`starterPins[${index}]: duplicate starter pin slot '${slot}'.`);
    }
    seenSlots.add(slot);
    compiled.push({ slot, expression: trimmed, messages });
  }
  return compiled;
}

export function latestStoryUiPins(
  scenes: readonly { id: string; text: string }[],
  limit = 16
): StoryUiPin[] {
  const pins = new Map<string, StoryUiPin>();
  for (let scene = scenes.length - 1; scene >= 0 && pins.size < limit; scene--) {
    if (!STORY_UI_PIN_HINT_RE.test(scenes[scene].text)) continue;
    const blocks = parseStoryUi(scenes[scene].text).filter((part) => part.kind === 'ui');
    for (let index = blocks.length - 1; index >= 0 && pins.size < limit; index--) {
      const segment = blocks[index];
      const slot = segment.kind === 'ui' ? storyUiPinSlot(segment.messages) : undefined;
      if (slot && segment.kind === 'ui' && !pins.has(slot))
        pins.set(slot, { slot, sourceId: scenes[scene].id, segment, index });
    }
  }
  return [...pins.values()].sort((left, right) => left.slot.localeCompare(right.slot));
}
