import { lazy, Suspense, type ComponentProps } from 'react';
import { LoadingState } from './LoadingState.js';

const Surface = lazy(() => import('./StoryUi.js').then((module) => ({ default: module.StoryUi })));

export function StoryUi(props: ComponentProps<typeof Surface>) {
  return (
    <Suspense fallback={<LoadingState presentation="placeholder" label={'결과 불러오는 중…'} />}>
      <Surface {...props} />
    </Suspense>
  );
}
