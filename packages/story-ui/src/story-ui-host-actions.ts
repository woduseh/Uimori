import {
  validateWorkStateMutationOps,
  type WorkStateMutationOp,
} from '../../../core/work-state-actions.js';
import { record, type StoryUiMessage } from './story-ui-scan.js';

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

/** Parses strictly static literal arguments on an authored Button action.event. */
export function parseStaticStoryUiHostAction(
  eventName: string,
  declaredEvent: Record<string, unknown>
): StoryUiHostAction | null {
  if (!isReservedStoryUiEventName(eventName)) return null;
  if (declaredEvent.userMessage !== undefined) return null;
  if (Object.keys(declaredEvent).some((key) => key !== 'name' && key !== 'context')) return null;
  const expected = declaredEvent.context;
  if (!record(expected)) return null;
  const keys = Object.keys(expected);

  if (eventName === 'uimori.prefillComposer') {
    if (keys.length !== 1 || keys[0] !== 'text') return null;
    // Rejects {@path} / {@call} objects automatically because typeof !== 'string'.
    if (typeof expected.text !== 'string') return null;
    if (!expected.text.trim() || expected.text.length > STORY_UI_PREFILL_MAX_CHARS) return null;
    return { kind: 'prefillComposer', text: expected.text };
  }

  if (eventName === 'uimori.openPanel') {
    if (keys.length !== 1 || keys[0] !== 'panel') return null;
    if (
      typeof expected.panel !== 'string' ||
      !(STORY_UI_HOST_PANELS as readonly string[]).includes(expected.panel)
    )
      return null;
    return { kind: 'openPanel', panel: expected.panel as StoryUiHostPanel };
  }

  if (eventName === 'uimori.state') {
    const rawOps = Array.isArray(expected.operations)
      ? expected.operations
      : 'type' in expected
        ? [expected]
        : null;
    if (!rawOps) return null;
    try {
      const operations = validateWorkStateMutationOps(rawOps);
      return { kind: 'state', operations };
    } catch {
      return null;
    }
  }

  // All other uimori.* names (eval, fetch, openUrl, etc.) are rejected.
  return null;
}

/** Verifies runtime click payload against the ORIGINAL untranslated surface definition. */
export function resolveVerifiedStoryUiHostAction(
  originalMessages: readonly StoryUiMessage[],
  componentId: string | undefined,
  eventName: string,
  runtimeContext: unknown,
  runtimeUserMessage?: unknown
): StoryUiHostAction | null {
  if (
    !isReservedStoryUiEventName(eventName) ||
    !record(runtimeContext) ||
    runtimeUserMessage !== undefined
  )
    return null;
  const components = originalMessages[0]?.createSurface?.components;
  if (!Array.isArray(components)) return null;
  const runtimeKeys = Object.keys(runtimeContext);
  for (const component of components) {
    if (
      !record(component) ||
      component.component !== 'Button' ||
      (componentId !== undefined && component.id !== componentId) ||
      !record(component.action) ||
      !record(component.action.event) ||
      component.action.event.name !== eventName
    )
      continue;
    const parsed = parseStaticStoryUiHostAction(eventName, component.action.event);
    if (!parsed) continue;
    if (
      parsed.kind === 'prefillComposer' &&
      runtimeKeys.length === 1 &&
      runtimeKeys[0] === 'text' &&
      Object.hasOwn(runtimeContext, 'text') &&
      runtimeContext.text === parsed.text
    )
      return parsed;
    if (
      parsed.kind === 'openPanel' &&
      runtimeKeys.length === 1 &&
      runtimeKeys[0] === 'panel' &&
      Object.hasOwn(runtimeContext, 'panel') &&
      runtimeContext.panel === parsed.panel
    )
      return parsed;
    if (parsed.kind === 'state') {
      const runtimeRawOps = Array.isArray(runtimeContext.operations)
        ? runtimeContext.operations
        : 'type' in runtimeContext
          ? [runtimeContext]
          : null;
      if (!runtimeRawOps) continue;
      try {
        const runtimeOps = validateWorkStateMutationOps(runtimeRawOps);
        if (JSON.stringify(runtimeOps) === JSON.stringify(parsed.operations)) {
          return parsed;
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}
