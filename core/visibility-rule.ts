import type { VisibilityRule } from './narrative-entities.js';

export type VisibilityRuleScope = {
  audience: 'writer' | 'translator' | 'illustrator' | 'story-guide' | 'extractor';
  narration: 'limited' | 'omniscient' | 'objective';
  focalEntityId?: string;
};

export function isVisibilityRuleAllowed(
  rule: VisibilityRule,
  scope: VisibilityRuleScope,
  truthVisibleSet: ReadonlySet<string>
): boolean {
  switch (rule.kind) {
    case 'public':
      return true;
    case 'author-only':
      return false;
    case 'known-by': {
      if (
        scope.audience === 'translator' ||
        scope.audience === 'illustrator' ||
        scope.audience === 'extractor'
      ) {
        return false;
      }
      if (rule.entityIds.length === 0) return false;
      if (scope.narration === 'omniscient') return true;
      return scope.focalEntityId !== undefined && rule.entityIds.includes(scope.focalEntityId);
    }
    case 'requires-secret':
      return truthVisibleSet.has(rule.secretId);
  }
}
