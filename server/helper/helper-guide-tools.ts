import { listAppGuides, readAppGuide, searchAppGuides } from '../app-guides.js';
import { HelperToolError } from '../app-errors.js';
import { fields, number, text } from '../request-validation.js';

export function invokeHelperGuideTool(args: Record<string, unknown>): unknown {
  fields(args, ['name', 'query', 'offset', 'limit']);
  if (args.name !== undefined && args.query !== undefined)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'pass name or query, not both');
  if (args.query !== undefined) return searchAppGuides(text(args.query, 'guide query', 200));
  if (args.name === undefined) return { guides: listAppGuides() };
  return readAppGuide(
    text(args.name, 'guide name', 100),
    args.offset === undefined ? undefined : number(args.offset, 'guide offset', 0),
    args.limit === undefined ? undefined : number(args.limit, 'guide limit', 1, 100_000)
  );
}
