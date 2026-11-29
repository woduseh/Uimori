import { Component, type ReactNode } from 'react';

type State = { error: Error | null };

export class RootErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  render() {
    if (!this.state.error) return this.props.children;
    const message = this.state.error.message.trim();
    return (
      <main
        role="alert"
        style={{
          minHeight: '100dvh',
          display: 'grid',
          placeItems: 'center',
          padding: '24px',
          background: 'var(--bg, #14141b)',
          color: 'var(--ink, #ececf2)',
        }}
      >
        <section
          style={{
            width: 'min(480px, 100%)',
            display: 'grid',
            gap: '14px',
            padding: '24px',
            borderRadius: '14px',
            border: '1px solid var(--border, rgba(255, 255, 255, 0.14))',
            background: 'var(--surface, #1d1e28)',
          }}
        >
          <h1 style={{ margin: 0, fontSize: '1.125rem' }}>
            {'화면을 표시하는 중 문제가 생겼어요.'}
          </h1>
          <p style={{ margin: 0, color: 'var(--muted, #b5b7c6)', lineHeight: 1.6 }}>
            {
              '저장된 글과 설정은 그대로 보관되어 있어요. 다시 시도하거나 페이지를 새로고침해 주세요.'
            }
          </p>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="primary"
              onClick={() => this.setState({ error: null })}
            >
              {'다시 시도'}
            </button>
            <button type="button" className="secondary" onClick={() => window.location.reload()}>
              {'새로고침'}
            </button>
          </div>
          {message && (
            <details>
              <summary style={{ cursor: 'pointer', color: 'var(--muted, #b5b7c6)' }}>
                {'오류 내용 보기'}
              </summary>
              <pre
                style={{
                  margin: '8px 0 0',
                  padding: '10px',
                  overflowX: 'auto',
                  fontSize: '0.8125rem',
                  borderRadius: '8px',
                  background: 'var(--bg, #14141b)',
                }}
              >
                {message}
              </pre>
            </details>
          )}
        </section>
      </main>
    );
  }
}
