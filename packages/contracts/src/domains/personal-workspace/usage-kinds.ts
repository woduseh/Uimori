/**
 * Usage ledger kinds stored in `attempts.usage_kind`.
 *
 * @remarks
 * Legacy 1st-gen kinds (`'story-guide'`, `'advisor'`, `'helper'`, `'helper-artifact'`, `'status'`)
 * and deprecated UI kinds (`'selection-revision'`, `'input-translation'`) are retained for 1.x
 * historical usage ledger aggregation (`@deprecated` for new calls; scheduled for v2.0 review).
 */
export const USAGE_KINDS = [
  'writing',
  'web-search',
  'translation',
  'input-translation',
  'input-suggestion',
  'story-guide',
  'summary',
  'advisor',
  'selection-revision',
  'helper',
  'helper-artifact',
  'judgment',
  'image',
  'status',
  'script',
  'title',
  'connection-test',
  'unclassified',
] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];
