import { Component, lazy, memo, Suspense, type ComponentProps, type ReactNode } from 'react';
import { LoadingState } from '../../ui/LoadingState.js';

const Surface = lazy(() => import('./StoryUi.js').then((module) => ({ default: module.StoryUi })));

type BoundaryProps = {
  resetKey: string;
  text: string;
  children: ReactNode;
};
type BoundaryState = { failed: boolean; lastResetKey: string };

class StoryUiErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false, lastResetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: BoundaryProps,
    state: BoundaryState
  ): Partial<BoundaryState> | null {
    if (props.resetKey !== state.lastResetKey) {
      return { failed: false, lastResetKey: props.resetKey };
    }
    return null;
  }

  render() {
    if (this.state.failed) {
      return (
        <details className="story-ui-legacy">
          <summary>{'이야기 화면을 표시하지 못했어요.'}</summary>
          <pre>{this.props.text}</pre>
        </details>
      );
    }
    return this.props.children;
  }
}

export const LazyStoryUi = memo(function LazyStoryUi(props: ComponentProps<typeof Surface>) {
  const resetKey = `${props.segment.id}:${props.segment.markup}`;
  return (
    <StoryUiErrorBoundary resetKey={resetKey} text={props.segment.markup}>
      <Suspense fallback={<LoadingState presentation="placeholder" label={'화면 불러오는 중…'} />}>
        <Surface {...props} />
      </Suspense>
    </StoryUiErrorBoundary>
  );
});

export function LegacyStoryUi({ text }: { text: string }) {
  return (
    <details className="story-ui-legacy" data-testid="story-ui-legacy">
      <summary>{'이전 버전(A2UI) 이야기 화면 블록이에요.'}</summary>
      <pre>{text}</pre>
    </details>
  );
}
