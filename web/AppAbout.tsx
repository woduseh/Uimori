import { useState } from 'react';
import { NoticeBanner } from './NoticeBanner.js';
import './app-about.css';
import { api } from './api.js';
import { ExternalLinkIcon } from './ui-icons.js';
import license from '../LICENSE?raw';
import notices from '../THIRD_PARTY_NOTICES.md?raw';
import { useRetryableEffect } from './useRetryableEffect.js';

type AppBuild = { version: string; buildId: string };

export function AppAbout({ onOpenGuide }: { onOpenGuide?: () => void } = {}) {
  const [build, setBuild] = useState<AppBuild | null>(null);
  const [error, setError] = useState(false);
  const retry = useRetryableEffect(() => {
    let active = true;
    setError(false);
    setBuild(null);
    void api<AppBuild>('/health')
      .then((result) => {
        if (active) setBuild(result);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <section className="app-about" aria-label={'Uimori 앱 정보'}>
      <div className="recovery-settings-brand">
        <img src="/favicon.svg" width={56} height={56} alt="" aria-hidden="true" />
        <div>
          <h3>Uimori</h3>
        </div>
      </div>
      <div className="settings-group-body app-about-details">
        {onOpenGuide && (
          <div className="settings-row">
            <div className="settings-row-copy">
              <strong>{'사용 안내 · RisuAI 빠른 시작'}</strong>
              <p className="muted">
                {'Risu 카드·모듈·프리셋 매핑과 원고 작업실 사용법을 한눈에 확인해요.'}
              </p>
            </div>
            <button
              type="button"
              className="secondary"
              data-testid="about-open-guide"
              onClick={onOpenGuide}
            >
              {'안내서 열기'}
            </button>
          </div>
        )}
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{'서버 실행 버전'}</strong>
          </div>
          <code data-testid="app-version">
            {build ? `v${build.version}` : error ? '확인 실패' : '확인 중…'}
          </code>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{'빌드 식별자'}</strong>
          </div>
          <code className="muted app-about-build-id" data-testid="app-build-id">
            {build?.buildId ?? (error ? '확인 실패' : '확인 중…')}
          </code>
        </div>
        {error && (
          <NoticeBanner
            tone="error"
            actions={
              <button type="button" className="secondary" onClick={retry}>
                {'다시 확인'}
              </button>
            }
          >
            {'실행 버전을 확인하지 못했어요.'}
          </NoticeBanner>
        )}
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{'라이선스'}</strong>
            <p className="muted">GNU Affero General Public License v3</p>
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>{'소스 저장소'}</strong>
          </div>
          <a href="https://github.com/woduseh/Uimori" target="_blank" rel="noreferrer">
            <ExternalLinkIcon size={16} aria-hidden="true" /> {'소스 보기'}
          </a>
        </div>
      </div>
      <details className="recovery-settings-disclosure">
        <summary>{'라이선스 전문'}</summary>
        <pre className="app-about-document">{license}</pre>
      </details>
      <details className="recovery-settings-disclosure">
        <summary>{'저작권 및 제3자 고지'}</summary>
        <pre className="app-about-document">{notices}</pre>
      </details>
    </section>
  );
}
