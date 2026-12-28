import { sceneInContext } from './scene-context.js';
import { KNOWLEDGE_TOOL_NAMES, SKILL_TOOL_NAMES } from './read-tools.js';
import { STORY_READ_TOOLS } from './story-read-tools.js';
import { TRANSLATION_READ_NAMES } from './translation-context.js';
import type { Resource, RunSnapshot } from './types.js';

export const CATALOG_READ_GUIDANCE =
  'Use knowledge.read with reference IDs to read full entries, or knowledge.search to search and browse lore.';

export const READ_FAMILIES = ['knowledge', 'skills', 'story', 'translation'] as const;
export type ReadFamily = (typeof READ_FAMILIES)[number];
const FAMILY_TOOLS: Record<ReadFamily, readonly string[]> = {
  knowledge: KNOWLEDGE_TOOL_NAMES,
  skills: SKILL_TOOL_NAMES,
  story: STORY_READ_TOOLS.map((tool) => tool.name),
  translation: TRANSLATION_READ_NAMES,
};

export type ReadScope = {
  references: readonly Resource[];
  deliveredReferences: ReadonlySet<string>;
  retainedReferences?: ReadonlySet<string>;
  scenes: RunSnapshot['history'];
  deliveredScenes: ReadonlySet<string>;
  translations?: number;
};
export type ReadAccess = {
  families: ReadFamily[];
  tools: string[];
  catalog: Resource[];
  guidance: string[];
};

export type ReadAccessOptions = {
  /**
   * Keep tool availability invariant across turns regardless of whether all scenes or lore entries
   * currently fit inline, preventing provider prefix-cache invalidation on first compaction.
   */
  sessionInvariantTools?: boolean;
};

export function readAccess(
  scope: ReadScope,
  requested: readonly ReadFamily[],
  options: ReadAccessOptions = {}
): ReadAccess {
  const unread = scope.references.filter((item) => !scope.deliveredReferences.has(item.id));
  const accessible = scope.retainedReferences?.size
    ? scope.references.filter(
        (item) => !scope.deliveredReferences.has(item.id) || scope.retainedReferences!.has(item.id)
      )
    : unread;
  const invariant = options.sessionInvariantTools === true;
  const available: Record<ReadFamily, boolean> = {
    knowledge: invariant ? true : accessible.some((item) => item.kind !== 'skill'),
    skills: (invariant ? scope.references : accessible).some((item) => item.kind === 'skill'),
    story: invariant
      ? true
      : scope.scenes.some(
          (scene) => sceneInContext(scene) && !scope.deliveredScenes.has(scene.revision)
        ),
    translation: invariant || (scope.translations ?? 0) > 0,
  };
  const families = READ_FAMILIES.filter(
    (family) => requested.includes(family) && available[family]
  );
  return {
    families,
    tools: families.flatMap((family) => FAMILY_TOOLS[family]),
    catalog: unread.filter((item) =>
      families.includes(item.kind === 'skill' ? 'skills' : 'knowledge')
    ),
    guidance: families.includes('knowledge') ? [CATALOG_READ_GUIDANCE] : [],
  };
}
