import { Component, lazy, memo, Suspense, type ComponentProps, type ReactNode } from 'react';
import { InvalidStoryUi } from './InvalidStoryUi.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { loadStoryUiStyle } from './story-ui-style-loader.js';

const Surface = lazy(() => import('./StoryUi.js').then((module) => ({ default: module.StoryUi })));

type BoundaryProps = {
  resetKey: string;
  text: string;
  allowRegex?: boolean;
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
    if (props.resetKey !== state.lastResetKey)
      return { failed: false, lastResetKey: props.resetKey };
    return null;
  }

  render() {
    if (this.state.failed)
      return <InvalidStoryUi text={this.props.text} allowRegex={this.props.allowRegex} />;
    return this.props.children;
  }
}

export const StoryUi = memo(function StoryUi(props: ComponentProps<typeof Surface>) {
  void loadStoryUiStyle(props.customTheme?.baseStyle ?? props.style);
  const resetKey = `${props.segment.id}:${props.segment.expression}`;
  return (
    <StoryUiErrorBoundary
      resetKey={resetKey}
      text={props.segment.expression}
      allowRegex={props.allowRegex}
    >
      <Suspense fallback={<LoadingState presentation="placeholder" label={'결과 불러오는 중…'} />}>
        <Surface {...props} />
      </Suspense>
    </StoryUiErrorBoundary>
  );
});
