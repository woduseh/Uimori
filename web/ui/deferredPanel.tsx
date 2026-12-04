import { Component, lazy, Suspense, type ComponentType, type ReactNode } from 'react';
import { LoadingState } from './LoadingState.js';

export class PanelErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) return this.props.fallback;
    return this.props.children;
  }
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
  const Panel = lazy(load);
  const DeferredPanel = function DeferredPanel(props: Props) {
    const wrap = (content: ReactNode) => (wrapFallback ? wrapFallback(content, props) : content);
    return (
      <PanelErrorBoundary
        fallback={wrap(
          <LoadingState
            presentation="region"
            loading={false}
            error={'작성 중인 내용은 먼저 보관하고 연결을 확인한 뒤 새로고침해 주세요.'}
            errorLabel={'화면을 불러오지 못했어요.'}
          />
        )}
      >
        <Suspense
          fallback={wrap(
            <LoadingState presentation="region" label={`${label} 화면을 불러오는 중이에요…`} />
          )}
        >
          <Panel {...props} />
        </Suspense>
      </PanelErrorBoundary>
    );
  } as DeferredPanelComponent<Props>;
  DeferredPanel.preload = () => {
    void load().catch(() => {});
  };
  return DeferredPanel;
}
