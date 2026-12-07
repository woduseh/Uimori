import { AppError } from '../app-errors.js';
import { HttpError } from '../request-validation.js';

export const RISU_FAILURE_CODE = /^(RISU_[A-Z0-9_]{1,100})(?=:|$)/u;

export function extractRisuFailureCode(message: string): string | undefined {
  return RISU_FAILURE_CODE.exec(message)?.[1];
}

const timeouts = new Set([
  'RISU_NATIVE_TIMEOUT',
  'RISU_NATIVE_CBS_TIMEOUT',
  'RISU_LUA_PROGRAM_TIMEOUT',
]);
const luaFailures = new Set([
  'RISU_NATIVE_LUA_FAILED',
  'RISU_LUA_PROGRAM_FAILED',
  'RISU_LUA_PROGRAM_RUNTIME_FAILED',
  'RISU_LUA_PROGRAM_RESULT_VALUE',
  'RISU_LUA_PROGRAM_OUTPUT_SIZE',
]);

export async function withRisuFailureCode<T>(
  work: () => Promise<T>,
  route: 'presentation' | 'action'
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = error instanceof Error && extractRisuFailureCode(error.message);
    if (!code) throw error;
    if (timeouts.has(code))
      throw new AppError(route === 'action' ? 400 : 500, 'RISU_NATIVE_TIMEOUT');
    if (luaFailures.has(code))
      throw new AppError(route === 'action' ? 400 : 500, 'RISU_NATIVE_LUA_FAILED');
    if (route === 'presentation') throw new HttpError(500, code);
    throw error;
  }
}
