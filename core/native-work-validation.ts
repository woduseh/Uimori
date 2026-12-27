import { validateVisibilityRule, type VisibilityRule } from './narrative-entities.js';
import { ValidationError } from './validation-error.js';

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;
export const FORBIDDEN_IDS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export function fail(reason: string): never {
  throw new ValidationError(400, 'NATIVE_WORK_INVALID', reason);
}

export function plainRecord(value: unknown, reason: string): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    fail(reason);
  return value as Record<string, unknown>;
}

export function plainObject(
  value: unknown,
  allowed: readonly string[],
  reason: string
): Record<string, unknown> {
  const raw = plainRecord(value, reason);
  if (Reflect.ownKeys(raw).some((key) => typeof key !== 'string' || !allowed.includes(key)))
    fail(reason);
  return raw;
}

export function isValidNativeWorkId(value: string): boolean {
  return SAFE_ID_PATTERN.test(value) && !FORBIDDEN_IDS.has(value);
}

export function validId(value: unknown, reason: string): string {
  if (typeof value !== 'string' || !isValidNativeWorkId(value)) fail(reason);
  return value;
}

export function uniqueIdList(value: unknown, max: number, reason: string): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const out = value.map((item) => validId(item, reason));
  if (new Set(out).size !== out.length) fail(`${reason}:duplicate`);
  return out;
}

export function trimmedText(value: unknown, maxLength: number, reason: string): string {
  if (typeof value !== 'string') fail(reason);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) fail(reason);
  return trimmed;
}

export function uniqueTagList(
  value: unknown,
  max: number,
  reason: string,
  maxLength = 80
): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const tags = new Set<string>();
  for (const item of value) {
    const tag = trimmedText(item, maxLength, reason);
    if (tags.has(tag)) fail(reason);
    tags.add(tag);
  }
  return [...tags];
}

export function choice<T extends string>(value: unknown, options: readonly T[], reason: string): T {
  if (typeof value !== 'string' || !(options as readonly string[]).includes(value)) fail(reason);
  return value as T;
}

export function numberInRange(value: unknown, min: number, max: number, reason: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    fail(reason);
  return value;
}

export function workVisibility(value: unknown, reason: string): VisibilityRule {
  try {
    return validateVisibilityRule(value);
  } catch {
    fail(reason);
  }
}

export function validBlobHash(value: unknown, reason: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) fail(reason);
  return value;
}
