import { useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from 'react';
import {
  readPresentationChoice,
  readPresentationSetting,
  removePresentationSetting,
  writePresentationSetting,
} from './presentation-settings.js';
import {
  defaultShortcutBindings,
  isApplePlatform,
  normalizeShortcutKey,
  parseShortcutOverrides,
  sameShortcutKey,
  serializeShortcutOverrides,
  shortcutActionIds,
  shortcutActions,
  shortcutKeyLabel,
  validateShortcutBinding,
  type ShortcutAction,
  type ShortcutBindings,
  type ShortcutKey,
  type ShortcutValidation,
} from './shortcut-bindings.js';
import { storageKeys } from './storage-keys.js';

type Registration = {
  run: () => unknown;
  ready?: () => boolean;
  confirmNotice?: string;
  scope?: RefObject<Element | null>;
};
export type ShortcutRegistrationEntry = {
  registration: RefObject<Registration>;
  clearConfirmation?: () => void;
};

const registrations = new Map<ShortcutAction, Set<ShortcutRegistrationEntry>>();

const enabledKey = storageKeys.shortcuts;
const bindingsKey = storageKeys.shortcutBindings;
const enabledListeners = new Set<() => void>();
const bindingListeners = new Set<() => void>();
let enabled = readPresentationChoice(enabledKey, ['true', 'false'], 'true') === 'true';
let currentBindings: ShortcutBindings = parseShortcutOverrides(
  readPresentationSetting(bindingsKey)
);
let capturingCount = 0;

function notifyBindingListeners() {
  for (const listener of bindingListeners) listener();
}

export function setShortcutsEnabled(value: boolean) {
  enabled = value;
  writePresentationSetting(enabledKey, String(value));
  for (const listener of enabledListeners) listener();
}

export function useShortcutsEnabled() {
  return useSyncExternalStore(
    (listener) => {
      enabledListeners.add(listener);
      return () => enabledListeners.delete(listener);
    },
    () => enabled
  );
}

export function useShortcutBindings() {
  return useSyncExternalStore(
    (listener) => {
      bindingListeners.add(listener);
      return () => bindingListeners.delete(listener);
    },
    () => currentBindings
  );
}

function saveBindings(next: ShortcutBindings) {
  currentBindings = next;
  const serialized = serializeShortcutOverrides(next);
  if (serialized) writePresentationSetting(bindingsKey, serialized);
  else removePresentationSetting(bindingsKey);
  notifyBindingListeners();
}

export function setShortcutBinding(action: ShortcutAction, key: ShortcutKey): ShortcutValidation {
  const result = validateShortcutBinding(action, key, currentBindings);
  if (!result.ok) return result;
  saveBindings({ ...currentBindings, [action]: normalizeShortcutKey(key) });
  return result;
}

export function resetShortcutBinding(action: ShortcutAction) {
  if (!shortcutActions[action].when.rebindable) return;
  const defaults = defaultShortcutBindings();
  const next = { ...currentBindings };
  const visited = new Set<ShortcutAction>();
  let current: ShortcutAction | null = action;
  while (current && !visited.has(current)) {
    const activeAction: ShortcutAction = current;
    visited.add(activeAction);
    const target: ShortcutKey = defaults[activeAction];
    const conflict: ShortcutAction | undefined = shortcutActionIds.find(
      (other) => other !== activeAction && sameShortcutKey(next[other], target)
    );
    next[activeAction] = target;
    current = conflict ?? null;
  }
  saveBindings(next);
}

export function resetAllShortcutBindings() {
  saveBindings(defaultShortcutBindings());
}

export function setShortcutCapturing(active: boolean) {
  capturingCount = Math.max(0, capturingCount + (active ? 1 : -1));
}

export function useShortcutLabel(action: ShortcutAction) {
  const bindings = useShortcutBindings();
  return shortcutKeyLabel(bindings[action], isApplePlatform());
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === enabledKey) {
      enabled = readPresentationChoice(enabledKey, ['true', 'false'], 'true') === 'true';
      for (const listener of enabledListeners) listener();
    } else if (event.key === bindingsKey) {
      currentBindings = parseShortcutOverrides(readPresentationSetting(bindingsKey));
      notifyBindingListeners();
    }
  });
}

export function areShortcutsEnabled() {
  return enabled;
}

export function getCurrentShortcutBindings() {
  return currentBindings;
}

export function isShortcutCapturing() {
  return capturingCount > 0;
}

export function useShortcut(
  action: ShortcutAction,
  run: Registration['run'],
  options: Omit<Registration, 'run'> & { active?: boolean; confirmTarget?: string } = {}
) {
  const registration = useRef<Registration>({ run });
  // Never expose a new run's callback to the old target during a pending render.
  useLayoutEffect(() => {
    registration.current = { ...options, run };
  });
  const { active = true, confirmTarget } = options;
  useLayoutEffect(() => {
    if (!active || (shortcutActions[action].when.confirmByRepeat && !confirmTarget)) return;
    // A second key press must confirm the same run, even when the owning component stays mounted.
    const entry: ShortcutRegistrationEntry = { registration };
    const entries = registrations.get(action) ?? new Set<ShortcutRegistrationEntry>();
    registrations.set(action, entries);
    entries.add(entry);
    return () => {
      entry.clearConfirmation?.();
      entries.delete(entry);
    };
  }, [action, active, confirmTarget]);
}

const ownDialog = (element: Element) => element.closest('dialog');

export function findShortcutRegistration(action: ShortcutAction, target: Element | null) {
  let scoped: { entry: ShortcutRegistrationEntry; root: Element } | null = null;
  let global: ShortcutRegistrationEntry | null = null;
  for (const entry of registrations.get(action) ?? []) {
    const scope = entry.registration.current.scope;
    if (!scope) {
      global = entry;
      continue;
    }
    const root = scope.current;
    if (!root || !target || !root.contains(target) || ownDialog(root) !== ownDialog(target))
      continue;
    if (!scoped || scoped.root.contains(root)) scoped = { entry, root };
  }
  return scoped?.entry ?? global;
}
