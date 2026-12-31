import { patchHelperResource } from './helper-resource-editing.js';
import { HelperToolError } from '../app-errors.js';
import { HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

type PatchItem = {
  kind: 'content' | 'prompt-preset' | 'theme' | 'illustration-preset';
  id: string;
  expectedRevision?: number;
  changes: unknown[];
  dryRun?: boolean;
};

export class HelperResourceBatchError extends HttpError {
  readonly itemIndex: number;
  readonly kind: PatchItem['kind'] | undefined;
  readonly id: string | undefined;
  override readonly cause: HttpError;
  constructor(
    itemIndex: number,
    kind: PatchItem['kind'] | undefined,
    id: string | undefined,
    cause: HttpError
  ) {
    super(cause.statusCode, cause.message);
    this.itemIndex = itemIndex;
    this.kind = kind;
    this.id = id;
    this.cause = cause;
  }
}

export function helperResourceBatchItems(rawItems: unknown): PatchItem[] {
  if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 64)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'items must list 1 to 64 resources');
  const seen = new Set<string>();
  return rawItems.map((raw, itemIndex): PatchItem => {
    let kind: PatchItem['kind'] | undefined;
    let id: string | undefined;
    try {
      const item = record(raw);
      const inputKind: unknown = item.kind;
      if (
        inputKind !== 'content' &&
        inputKind !== 'prompt-preset' &&
        inputKind !== 'theme' &&
        inputKind !== 'illustration-preset'
      )
        throw new HelperToolError(
          400,
          'INVALID_ARGUMENTS',
          'kind must be content, prompt-preset, theme or illustration-preset'
        );
      kind = inputKind;
      id = text(item.id, 'id', 200);
      const expectedRevision =
        item.expectedRevision === undefined ? undefined : number(item.expectedRevision, 'revision');
      if (item.dryRun !== undefined && typeof item.dryRun !== 'boolean') {
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'dryRun must be a boolean');
      }
      if (!Array.isArray(item.changes) || !item.changes.length)
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'changes must be a non-empty list');
      const key = JSON.stringify([kind, id]);
      if (seen.has(key))
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'Each resource may appear only once');
      seen.add(key);
      return {
        kind,
        id,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        changes: item.changes,
        ...(item.dryRun === true ? { dryRun: true } : {}),
      };
    } catch (error) {
      if (error instanceof HttpError)
        throw new HelperResourceBatchError(itemIndex, kind, id, error);
      throw error;
    }
  });
}

export function patchHelperResources(store: Store, rawItems: unknown, defaultDryRun = false) {
  const items = helperResourceBatchItems(rawItems);
  const execute = () => ({
    items: items.map((item, itemIndex) => {
      try {
        return {
          kind: item.kind,
          ...patchHelperResource(store, item.kind, item.id, item.expectedRevision, item.changes, {
            dryRun: item.dryRun === true || defaultDryRun,
          }),
        };
      } catch (error) {
        if (error instanceof HttpError)
          throw new HelperResourceBatchError(itemIndex, item.kind, item.id, error);
        throw error;
      }
    }),
  });
  const allDryRun = defaultDryRun || items.every((item) => item.dryRun === true);
  return allDryRun ? execute() : store.transaction(execute);
}
