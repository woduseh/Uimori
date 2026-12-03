import { personalWorkspaceEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import './app-about.css';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { ExpandIcon, ExternalLinkIcon } from '../../ui/ui-icons.js';
import license from '../../../LICENSE?raw';
import notices from '../../../THIRD_PARTY_NOTICES.md?raw';

const REPO_URL = 'https://github.com/woduseh/Uimori';

type AppBuild = { version: string; buildId: string };

type NoticeBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'code'; text: string };

function parseNoticeBlocks(markdown: string): NoticeBlock[] {
  const blocks: NoticeBlock[] = [];
  const lines = markdown.split(/\r?\n/u);
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('# ')) {
      i += 1;
      continue;
    }
    if (trimmed.startsWith('## ')) {
      blocks.push({ kind: 'heading', text: trimmed.slice(3).trim() });
      i += 1;
      continue;
    }
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      i += 1;
      blocks.push({ kind: 'code', text: codeLines.join('\n') });
      continue;
    }
    if (trimmed.startsWith('- ')) {
      const items: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('- ')) {
        items.push(lines[i]!.trim().slice(2).trim());
        i += 1;
      }
      blocks.push({ kind: 'list', items });
      continue;
    }
    const paragraph: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !lines[i]!.trim().startsWith('#') &&
      !lines[i]!.trim().startsWith('- ') &&
      !lines[i]!.trim().startsWith('```')
    ) {
      paragraph.push(lines[i]!.trim());
      i += 1;
    }
    blocks.push({ kind: 'paragraph', text: paragraph.join(' ') });
  }
  return blocks;
}

const INLINE_TOKEN = /\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`/gu;

function renderNoticeInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE_TOKEN)) {
    const index = match.index ?? 0;
    if (index > cursor) out.push(text.slice(cursor, index));
    if (match[1] !== undefined) {
      out.push(<strong key={key++}>{renderNoticeInline(match[1])}</strong>);
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2];
      const href = match[3];
      const resolvedHref = /^https?:\/\//u.test(href)
        ? href
        : `${REPO_URL}/blob/main/${href.replace(/^\.\//u, '')}`;
      out.push(
        <a key={key++} href={resolvedHref} target="_blank" rel="noreferrer">
          {label}
        </a>
      );
    } else if (match[4] !== undefined) {
      out.push(<code key={key++}>{match[4]}</code>);
    }
    cursor = index + match[0].length;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}

const NOTICE_BLOCKS = parseNoticeBlocks(notices);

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
      <div className="app-about-hero">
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
              <strong>{'RisuAI 빠른 시작 안내'}</strong>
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
          <a href={REPO_URL} target="_blank" rel="noreferrer">
            <ExternalLinkIcon size={16} aria-hidden="true" /> {'소스 보기'}
          </a>
        </div>
      </div>
      <div className="app-about-disclosures">
        <details className="settings-disclosure-panel">
          <summary>
            <ExpandIcon size={16} className="settings-disclosure-chevron" aria-hidden="true" />
            <span>{'라이선스 전문'}</span>
          </summary>
          <div className="settings-disclosure-body">
            <pre className="app-about-document">{license}</pre>
          </div>
        </details>
        <details className="settings-disclosure-panel">
          <summary>
            <ExpandIcon size={16} className="settings-disclosure-chevron" aria-hidden="true" />
            <span>{'저작권 및 제3자 고지'}</span>
          </summary>
          <div className="settings-disclosure-body">
            <div className="app-about-notices">
              {NOTICE_BLOCKS.map((block, index) => {
                if (block.kind === 'heading') {
                  return <h4 key={index}>{block.text}</h4>;
                }
                if (block.kind === 'paragraph') {
                  return <p key={index}>{renderNoticeInline(block.text)}</p>;
                }
                if (block.kind === 'list') {
                  return (
                    <ul key={index}>
                      {block.items.map((item, itemIndex) => (
                        <li key={itemIndex}>{renderNoticeInline(item)}</li>
                      ))}
                    </ul>
                  );
                }
                return (
                  <pre key={index} className="app-about-notice-license">
                    {block.text}
                  </pre>
                );
              })}
            </div>
          </div>
        </details>
      </div>
    </section>
  );
}
