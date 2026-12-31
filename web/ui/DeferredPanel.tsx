import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { LoadingState } from './LoadingState.js';

export class PanelErrorBoundary extends Component<
  {
    children: ReactNode;
    fallback: ReactNode | ((retry: () => void) => ReactNode);
    onReset?: () => void;
    resetKey?: string | number;
  },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(prevProps: { resetKey?: string | number }) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  private retry = () => {
    this.props.onReset?.();
    this.setState({ failed: false });
  };

  render() {
    if (this.state.failed) {
      return typeof this.props.fallback === 'function'
        ? this.props.fallback(this.retry)
        : this.props.fallback;
    }
    return this.props.children;
  }
}

export function RegionErrorBoundary({
  label,
  resetKey,
  presentation = 'region',
  children,
}: {
  label: string;
  resetKey?: string | number;
  presentation?: 'region' | 'inline' | 'placeholder';
  children: ReactNode;
}) {
  return (
    <PanelErrorBoundary
      resetKey={resetKey}
      fallback={(retry) => (
        <LoadingState
          presentation={presentation}
          loading={false}
          error={'예기치 못한 화면 오류가 발생했어요. 다른 작업과 초안은 그대로 유지돼요.'}
          errorLabel={`${label} 화면을 표시하지 못했어요.`}
          onRetry={retry}
        />
      )}
    >
      {children}
    </PanelErrorBoundary>
  );
}

export type DeferredPanelComponent<Props extends object> = ((props: Props) => ReactNode) & {
  preload: () => void;
};

export function deferredPanel<Props extends object>(
  label: string,
  loader: () => Promise<{ default: ComponentType<Props> }>,
  wrapFallback?: (content: ReactNode, props: Props) => ReactNode
): DeferredPanelComponent<Props> {
  let pending: Promise<{ default: ComponentType<Props> }> | null = null;
  const load = () => {
    if (!pending) {
      pending = loader().catch((error) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
  let Panel = lazy(load);
  const DeferredPanel = function DeferredPanel(props: Props) {
    const [attempt, setAttempt] = useState(0);
    const wrap = (content: ReactNode) => (wrapFallback ? wrapFallback(content, props) : content);
    const handleReset = useCallback(() => {
      pending = null;
      Panel = lazy(load);
      setAttempt((value) => value + 1);
    }, []);
    const CurrentPanel = Panel;
    return (
      <PanelErrorBoundary
        resetKey={attempt}
        onReset={handleReset}
        fallback={(retry) =>
          wrap(
            <LoadingState
              presentation="region"
              loading={false}
              error={'작성 중인 내용은 그대로 보관돼 있어요. 연결을 확인한 뒤 다시 불러와 보세요.'}
              errorLabel={`${label} 화면을 불러오지 못했어요.`}
              onRetry={retry}
            />
          )
        }
      >
        <Suspense
          fallback={wrap(
            <LoadingState presentation="region" label={`${label} 화면을 불러오는 중이에요…`} />
          )}
        >
          <CurrentPanel {...props} />
        </Suspense>
      </PanelErrorBoundary>
    );
  } as DeferredPanelComponent<Props>;
  DeferredPanel.preload = () => {
    void load().catch(() => {});
  };
  return DeferredPanel;
}
