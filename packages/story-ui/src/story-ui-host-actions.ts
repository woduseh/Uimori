import {
  validateWorkStateMutationOps,
  type WorkStateMutationOp,
} from '../../../core/work-state-actions.js';
import {
  collectStoryUiDeclaredActions,
  type StoryUiDeclaredAction,
  type StoryUiDocument,
} from './story-ui-markup.js';
import { record } from './story-ui-scan.js';

export const STORY_UI_RESERVED_EVENT_PREFIX = 'uimori.';
export const STORY_UI_HOST_PANELS = ['work', 'pinned', 'notes'] as const;
export type StoryUiHostPanel = (typeof STORY_UI_HOST_PANELS)[number];
export const STORY_UI_PREFILL_MAX_CHARS = 2_000;

export type StoryUiHostAction =
  | { kind: 'prefillComposer'; text: string }
  | { kind: 'openPanel'; panel: StoryUiHostPanel }
  | { kind: 'state'; operations: WorkStateMutationOp[] };

export function isReservedStoryUiEventName(name: string): boolean {
  return name.startsWith(STORY_UI_RESERVED_EVENT_PREFIX);
}

/** Parses strictly static literal arguments on an authored host action declaration. */
export function parseStaticStoryUiHostAction(
  eventName: string,
  declaredContext: unknown
): StoryUiHostAction | null {
  if (!isReservedStoryUiEventName(eventName)) return null;
  if (!record(declaredContext)) return null;
  const keys = Object.keys(declaredContext);

  if (eventName === 'uimori.prefillComposer') {
    if (keys.length !== 1 || keys[0] !== 'text') return null;
    if (typeof declaredContext.text !== 'string') return null;
    if (!declaredContext.text.trim() || declaredContext.text.length > STORY_UI_PREFILL_MAX_CHARS) {
      return null;
    }
    return { kind: 'prefillComposer', text: declaredContext.text };
  }

  if (eventName === 'uimori.openPanel') {
    if (keys.length !== 1 || keys[0] !== 'panel') return null;
    if (
      typeof declaredContext.panel !== 'string' ||
      !(STORY_UI_HOST_PANELS as readonly string[]).includes(declaredContext.panel)
    ) {
      return null;
    }
    return { kind: 'openPanel', panel: declaredContext.panel as StoryUiHostPanel };
  }

  if (eventName === 'uimori.state') {
    const rawOps = Array.isArray(declaredContext.operations)
      ? declaredContext.operations
      : 'type' in declaredContext
        ? [declaredContext]
        : null;
    if (!rawOps) return null;
    try {
      const operations = validateWorkStateMutationOps(rawOps);
      return { kind: 'state', operations };
    } catch {
      return null;
    }
  }

  return null;
}

function matchesDeclaredHostAction(
  declared: StoryUiDeclaredAction,
  componentId: string | undefined,
  eventName: string,
  runtimeContext: Record<string, unknown>
): StoryUiHostAction | null {
  if (declared.name !== eventName) return null;
  if (componentId !== undefined && declared.componentId !== componentId) return null;
  const parsed = parseStaticStoryUiHostAction(eventName, declared.context);
  if (!parsed) return null;

  const runtimeKeys = Object.keys(runtimeContext);
  if (
    parsed.kind === 'prefillComposer' &&
    runtimeKeys.length === 1 &&
    runtimeKeys[0] === 'text' &&
    runtimeContext.text === parsed.text
  ) {
    return parsed;
  }
  if (
    parsed.kind === 'openPanel' &&
    runtimeKeys.length === 1 &&
    runtimeKeys[0] === 'panel' &&
    runtimeContext.panel === parsed.panel
  ) {
    return parsed;
  }
  if (parsed.kind === 'state') {
    const runtimeRawOps = Array.isArray(runtimeContext.operations)
      ? runtimeContext.operations
      : 'type' in runtimeContext
        ? [runtimeContext]
        : null;
    if (!runtimeRawOps) return null;
    try {
      const runtimeOps = validateWorkStateMutationOps(runtimeRawOps);
      if (JSON.stringify(runtimeOps) === JSON.stringify(parsed.operations)) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Verifies runtime click payload against the ORIGINAL untranslated Story UI document. */
export function resolveVerifiedStoryUiHostAction(
  originalDoc: StoryUiDocument,
  componentId: string | undefined,
  eventName: string,
  runtimeContext: unknown
): StoryUiHostAction | null {
  if (!isReservedStoryUiEventName(eventName) || !record(runtimeContext)) return null;
  const { actions } = collectStoryUiDeclaredActions(originalDoc);
  for (const declared of actions) {
    const verified = matchesDeclaredHostAction(declared, componentId, eventName, runtimeContext);
    if (verified) return verified;
  }
  return null;
}
