import { isDeepStrictEqual } from 'node:util';
import { AppError } from '../app-errors.js';

type State = Record<string, unknown>;

function isMap(value: unknown): value is State {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Apply only the script's changes to the live checkpoint. A replay replaces the previous
 * hook result, never subsequent user choices. Concurrent actions must either commit all
 * their changes together or surface a conflict without retrying a possible paid call.
 * Nested maps (e.g. outfits) merge by key. Array positions are not stable identities.
 */
export function mergeScriptChanges<T extends State>(
  previous: T,
  proposed: T,
  live: T,
  conflict: 'keep-live' | 'reject'
): { merged: T; applied: T } {
  if (isDeepStrictEqual(previous, live)) return { merged: proposed, applied: proposed };
  const merged = new Map(Object.entries(live));
  // Keep the old comparison value for a user override, even if one edit happens
  // to produce that same value. A later edit must still respect the override.
  const applied = new Map(Object.entries(previous));
  for (const key of new Set([...Object.keys(previous), ...Object.keys(proposed)])) {
    const before = Object.hasOwn(previous, key) ? previous[key] : undefined;
    const next = Object.hasOwn(proposed, key) ? proposed[key] : undefined;
    if (isDeepStrictEqual(before, next)) continue;
    const current = Object.hasOwn(live, key) ? live[key] : undefined;
    if (isDeepStrictEqual(before, current)) {
      if (next === undefined) {
        merged.delete(key);
        applied.delete(key);
      } else {
        merged.set(key, next);
        applied.set(key, next);
      }
    } else if ((before === undefined || isMap(before)) && isMap(next) && isMap(current)) {
      const child = mergeScriptChanges(before ?? {}, next, current, conflict);
      merged.set(key, child.merged);
      applied.set(key, child.applied);
    } else if (conflict === 'reject') {
      throw new AppError(409, 'REVISION_CONFLICT');
    }
  }
  return { merged: Object.fromEntries(merged) as T, applied: Object.fromEntries(applied) as T };
}
