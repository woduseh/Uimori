import { useEffect } from 'react';
import type { StoryUiStyle, StoryUiStyleSetting } from '../core/story-ui-style.js';

type SplitStoryUiStyle = Exclude<StoryUiStyle, 'default'>;

const styleLoaders: Record<SplitStoryUiStyle, () => Promise<unknown>> = {
  tactical: () => import('./story-ui-styles/tactical.css'),
  'east-asian': () => import('./story-ui-styles/east-asian.css'),
  horror: () => import('./story-ui-styles/horror.css'),
  period: () => import('./story-ui-styles/period.css'),
  pop: () => import('./story-ui-styles/pop.css'),
  neon: () => import('./story-ui-styles/neon.css'),
  idol: () => import('./story-ui-styles/idol.css'),
  romance: () => import('./story-ui-styles/romance.css'),
  fantasy: () => import('./story-ui-styles/fantasy.css'),
  'blue-archive': () => import('./story-ui-styles/blue-archive.css'),
  modern: () => import('./story-ui-styles/modern.css'),
};

const loadedStyles = new Set<SplitStoryUiStyle>();
const inflightStyles = new Map<SplitStoryUiStyle, Promise<void>>();

function isSplitStyle(style: string | undefined): style is SplitStoryUiStyle {
  return !!style && Object.hasOwn(styleLoaders, style);
}

export function loadStoryUiStyle(style: StoryUiStyleSetting | string | undefined): Promise<void> {
  if (!isSplitStyle(style) || loadedStyles.has(style)) return Promise.resolve();
  const existing = inflightStyles.get(style);
  if (existing) return existing;
  const task = styleLoaders[style]()
    .then(() => {
      loadedStyles.add(style);
    })
    .catch(() => {})
    .finally(() => {
      inflightStyles.delete(style);
    });
  inflightStyles.set(style, task);
  return task;
}

export function useStoryUiStyleSheet(style: StoryUiStyleSetting | string | undefined) {
  useEffect(() => {
    void loadStoryUiStyle(style);
  }, [style]);
}
