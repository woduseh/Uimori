import type { ResourceKind } from '../../core/resource-editing.js';
import { readHelperResource } from './helper-resource-editing.js';
import { DEFAULT_READ_FIT, type HelperReadFit } from './helper-read-fit.js';
import { HelperToolError } from '../app-errors.js';
import { fields, HttpError, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

const selectionFields = [
  'kind',
  'id',
  'version',
  'path',
  'fields',
  'offset',
  'limit',
  'textOffset',
  'textLimit',
  'includeBodies',
];

export function readHelperResources(
  store: Store,
  rawItems: unknown,
  fits: HelperReadFit = DEFAULT_READ_FIT
) {
  if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 64)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'items must list 1 to 64 selections');
  const items: unknown[] = [];
  for (const [requestIndex, raw] of rawItems.entries()) {
    let item: unknown;
    try {
      const selection = record(raw);
      fields(selection, selectionFields);
      const kind = selection.kind as ResourceKind;
      if (
        !['content', 'prompt-preset', 'prompt-workspace', 'theme', 'illustration-preset'].includes(
          kind
        )
      )
        throw new HelperToolError(
          400,
          'INVALID_ARGUMENTS',
          'kind must be content, prompt-preset, prompt-workspace, theme or illustration-preset'
        );
      const id = text(selection.id, 'resource ID', 100);
      item = {
        requestIndex,
        result: readHelperResource(store, kind, id, selection, (result) =>
          fits({ items: [{ requestIndex, result }], nextIndex: rawItems.length })
        ),
      };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      item = { requestIndex, error: error.message, status: error.statusCode };
    }
    const candidate = {
      items: [...items, item],
      nextIndex: requestIndex + 1 < rawItems.length ? requestIndex + 1 : null,
    };
    if (!fits(candidate)) {
      if (!items.length)
        throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a smaller range');
      break;
    }
    items.push(item);
  }
  return { items, nextIndex: items.length < rawItems.length ? items.length : null };
}
