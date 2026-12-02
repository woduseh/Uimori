import { toUiMessage } from '../web/lib/api-errors.js';

export async function shownRejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (cause: unknown) => cause
  );
  return toUiMessage(error);
}

export function shownThrow(run: () => unknown): string {
  try {
    run();
  } catch (cause) {
    return toUiMessage(cause);
  }
  throw new Error('expected a throw');
}
