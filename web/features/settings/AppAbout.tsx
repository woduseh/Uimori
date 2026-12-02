import { personalWorkspaceEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import './app-about.css';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { ExternalLinkIcon } from '../../ui/ui-icons.js';
import license from '../../../LICENSE?raw';
import notices from '../../../THIRD_PARTY_NOTICES.md?raw';

type AppBuild = { version: string; buildId: string };

export function AppAbout({ onOpenGuide }: { onOpenGuide?: () => void } = {}) {
  const query = useQuery<AppBuild>({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => callEndpoint(personalWorkspaceEndpoints.readHealth, undefined, signal),
  });
  const build = query.data ?? null;
  const error = query.isError;
  const retry = () => {
    void query.refetch();
  };
  return (
    <section className="app-about" aria-label={'Uimori 앱 정보'}>
      <div className="recovery-settings-brand app-about-hero">
        <img src="/favicon.svg" width={52} height={52} alt="" aria-hidden="true" />
        <div className="app-about-brand-copy">
          <div className="app-about-brand-title">
            <h3>Uimori</h3>
            {build && <span className="app-about-version-tag">{`v${build.version}`}</span>}
          </div>
          <p className="muted">{'장문 창작과 읽기를 위한 개인용 셀프 호스팅 작업실'}</p>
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
            <div className="settings-row-control">
              <button
                type="button"
                className="secondary"
                data-testid="about-open-guide"
                onClick={onOpenGuide}
              >
                {'안내서 열기'}
              </button>
            </div>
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
          </div>
          <span className="app-about-meta-value">{'GNU Affero General Public License v3'}</span>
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
      <div className="app-about-disclosures">
        <details className="settings-disclosure-panel">
          <summary>
            <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
            <span>{'라이선스 전문'}</span>
          </summary>
          <div className="settings-disclosure-body">
            <pre className="app-about-document">{license}</pre>
          </div>
        </details>
        <details className="settings-disclosure-panel">
          <summary>
            <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
            <span>{'저작권 및 제3자 고지'}</span>
          </summary>
          <div className="settings-disclosure-body">
            <pre className="app-about-document">{notices}</pre>
          </div>
        </details>
      </div>
    </section>
  );
}
