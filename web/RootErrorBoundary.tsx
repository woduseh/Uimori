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
          height: '100%',
          overflowY: 'auto',
          display: 'grid',
          placeItems: 'center',
          padding: '24px',
          background: 'var(--bg, #171920)',
          color: 'var(--text, #ebe7df)',
        }}
      >
        <section
          style={{
            width: 'min(480px, 100%)',
            display: 'grid',
            gap: '14px',
            padding: '24px',
            borderRadius: '14px',
            border: '1px solid var(--border, #353a47)',
            background: 'var(--panel, #20232d)',
          }}
        >
          <h1 style={{ margin: 0, fontSize: '1.125rem' }}>
            {'화면을 표시하는 중 문제가 생겼어요.'}
          </h1>
          <p style={{ margin: 0, color: 'var(--muted, #aaa6a0)', lineHeight: 1.6 }}>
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
              <summary style={{ cursor: 'pointer', color: 'var(--muted, #aaa6a0)' }}>
                {'오류 내용 보기'}
              </summary>
              <pre
                style={{
                  margin: '8px 0 0',
                  padding: '10px',
                  overflowX: 'auto',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontSize: '0.8125rem',
                  borderRadius: '8px',
                  background: 'var(--surface, #262a36)',
                  color: 'var(--text, #ebe7df)',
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
