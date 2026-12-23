import type { AppErrorCode, AppErrorParamsArgument } from '#contracts';
import { ValidationError } from './validation-error.ts';

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
      Reflect.ownKeys(value).every((key) => typeof key === 'string')
  );
}

export function assertPlainRecord<C extends AppErrorCode>(
  value: unknown,
  allowed: readonly string[],
  statusCode: 400 | 409,
  code: C,
  reason: string,
  ...params: AppErrorParamsArgument<C>
): Record<string, unknown> {
  if (
    !isPlainRecord(value) ||
    Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.includes(key))
  ) {
    throw new ValidationError(statusCode, code, reason, ...params);
  }
  return value;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
