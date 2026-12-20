import { projectCustomViewPlainText } from '../../../core/custom-views.js';
import {
  isReservedStoryUiEventName,
  parseStaticStoryUiHostAction,
} from './story-ui-host-actions.js';
import {
  collectStoryUiDeclaredActions,
  extractCanvasVisibleText,
  type StoryUiDocument,
  type StoryUiNode,
} from './story-ui-markup.js';
import {
  record,
  scanStoryUi,
  type ScanStoryUiOptions,
  type StoryUiBlockSegment,
  type StoryUiSegment,
} from './story-ui-scan.js';
import { storyUiPinSlot } from './story-ui-style.js';

export {
  encodeStoryUi,
  hasStoryUiMarkup,
  isStoryUiImageUrl,
  storyUiImageName,
  type StoryUiAction,
  type StoryUiBlockSegment,
  type StoryUiSegment,
} from './story-ui-scan.js';

export function parseStoryUi(text: string, options?: ScanStoryUiOptions): StoryUiSegment[] {
  return scanStoryUi(text, options);
}

const PROJECTED_ATTR_KEYS = [
  'title',
  'subtitle',
  'tag',
  'sender',
  'author',
  'time',
  'label',
  'value',
  'unit',
  'hint',
  'status',
  'meta',
  'caption',
] as const;

function projectDocPlainText(doc: StoryUiDocument): string {
  const lines: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) lines.push(trimmed);
  };
  const walk = (nodes: readonly StoryUiNode[]) => {
    for (const node of nodes) {
      if (node.kind === 'text') {
        push(node.text);
      } else if (node.kind === 'canvas') {
        push(node.attrs.title);
        push(node.attrs.subtitle);
        push(extractCanvasVisibleText(node.html));
      } else {
        for (const key of PROJECTED_ATTR_KEYS) {
          push(node.attrs[key]);
        }
        walk(node.children);
      }
    }
  };
  walk(doc.nodes);
  return lines.join('\n');
}

export function projectStoryUiText(text: string, mode: 'text' | 'expression' = 'text'): string {
  return parseStoryUi(text)
    .map((segment) => {
      if (segment.kind === 'prose') return projectCustomViewPlainText(segment.text);
      if (segment.kind !== 'ui') return '';
      if (mode === 'expression') return segment.markup;
      return projectDocPlainText(segment.doc);
    })
    .join('');
}

export function validateStoryUiAction(
  text: string,
  blockId: string,
  eventName: string,
  context: unknown,
  componentId?: string
): {
  name: string;
  context: Record<string, unknown>;
  label?: string;
  roll?: { sides: number; count: number; modifier?: number };
} | null {
  const segment = parseStoryUi(text).find((item) => item.kind === 'ui' && item.id === blockId);
  if (
    !segment ||
    segment.kind !== 'ui' ||
    !record(context) ||
    JSON.stringify(context).length > 10_000
  ) {
    return null;
  }

  const { actions, fieldNames } = collectStoryUiDeclaredActions(segment.doc);
  for (const declared of actions) {
    if (declared.name !== eventName) continue;
    if (componentId !== undefined && declared.componentId !== componentId) continue;

    if (isReservedStoryUiEventName(eventName)) {
      const declaredParsed = parseStaticStoryUiHostAction(eventName, declared.context);
      const runtimeParsed = parseStaticStoryUiHostAction(eventName, context);
      if (!declaredParsed || !runtimeParsed || declaredParsed.kind !== runtimeParsed.kind) continue;
      if (
        declaredParsed.kind === 'prefillComposer' &&
        runtimeParsed.kind === 'prefillComposer' &&
        runtimeParsed.text === declaredParsed.text
      ) {
        return { name: eventName, context };
      }
      if (
        declaredParsed.kind === 'openPanel' &&
        runtimeParsed.kind === 'openPanel' &&
        runtimeParsed.panel === declaredParsed.panel
      ) {
        return { name: eventName, context };
      }
      continue;
    }

    if (eventName === 'roll') {
      const roll = declared.roll;
      if (!roll) continue;
      if (context.sides !== roll.sides) continue;
      if (context.count !== undefined && context.count !== roll.count) continue;
      return {
        name: eventName,
        context: {
          ...declared.context,
          ...context,
          sides: roll.sides,
          count: roll.count,
          ...(roll.modifier !== undefined ? { modifier: roll.modifier } : {}),
        },
        label: declared.label,
        roll,
      };
    }

    // For normal story actions: verify declared static keys match, plus allow declared Field/form inputs
    const declaredKeys = Object.keys(declared.context);
    const contextKeys = Object.keys(context);
    if (declared.acceptsFormInputs) {
      // Canvas <form data-action>: static declared keys must be preserved; form inputs may add extra keys
      const staticPreserved = declaredKeys.every(
        (key) =>
          Object.hasOwn(context, key) &&
          JSON.stringify(context[key]) === JSON.stringify(declared.context[key])
      );
      if (!staticPreserved || contextKeys.length > 50) continue;
      return { name: eventName, context, label: declared.label };
    }

    const keysValid =
      declaredKeys.every((key) => Object.hasOwn(context, key)) &&
      contextKeys.every((key) => Object.hasOwn(declared.context, key) || fieldNames.has(key));
    if (!keysValid) continue;

    return { name: eventName, context, label: declared.label };
  }

  return null;
}

export type StoryUiPin = {
  slot: string;
  sourceId: string;
  segment: StoryUiBlockSegment;
  index: number;
};

const STORY_UI_PIN_HINT_RE = /\bpin\s*=/iu;

export function latestStoryUiPins(
  scenes: readonly { id: string; text: string }[],
  limit = 16
): StoryUiPin[] {
  const pins = new Map<string, StoryUiPin>();
  for (let scene = scenes.length - 1; scene >= 0 && pins.size < limit; scene--) {
    if (!STORY_UI_PIN_HINT_RE.test(scenes[scene]!.text)) continue;
    const blocks = parseStoryUi(scenes[scene]!.text).filter(
      (part): part is StoryUiBlockSegment => part.kind === 'ui'
    );
    for (let index = blocks.length - 1; index >= 0 && pins.size < limit; index--) {
      const segment = blocks[index]!;
      const slot = storyUiPinSlot(segment.doc);
      if (slot && !pins.has(slot)) {
        pins.set(slot, { slot, sourceId: scenes[scene]!.id, segment, index });
      }
    }
  }
  return [...pins.values()].sort((left, right) => left.slot.localeCompare(right.slot));
}

export type StoryPinHeader = {
  title: string;
  subtitle?: string;
};

export function extractStoryPinHeaderFromDoc(
  slot: string,
  doc: StoryUiDocument | undefined
): StoryPinHeader {
  if (!doc) return { title: slot };
  const rootTitle = doc.attrs.title?.replace(/\s+/gu, ' ').trim();
  const rootSubtitle = doc.attrs.subtitle?.replace(/\s+/gu, ' ').trim();
  if (rootTitle)
    return rootSubtitle ? { title: rootTitle, subtitle: rootSubtitle } : { title: rootTitle };
  const first = doc.nodes.find((node) => node.kind === 'element' || node.kind === 'canvas');
  if (first && (first.kind === 'element' || first.kind === 'canvas')) {
    const title = first.attrs.title?.replace(/\s+/gu, ' ').trim();
    const subtitle = first.attrs.subtitle?.replace(/\s+/gu, ' ').trim();
    if (title) return subtitle ? { title, subtitle } : { title };
  }
  return { title: slot };
}
