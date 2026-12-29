import { ApiError } from '../../lib/api.js';

// Older servers reject unknown GET query fields. Keep their full-list response
// usable by the existing client filters, without retrying other failures.
export async function readTaskList<F extends string, T>(
  filter: F | undefined,
  load: (value?: F) => Promise<T>
) {
  try {
    return await load(filter);
  } catch (error) {
    if (
      !filter ||
      !(error instanceof ApiError) ||
      error.status !== 400 ||
      error.code !== 'INVALID_REQUEST'
    )
      throw error;
    return load();
  }
}
