import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useState } from 'react';
import { Copy } from 'lucide-react';
import type { HelperArtifact } from '../core/helper.js';
import { api } from './api.js';
import { IconButton } from './IconButton.js';
import { PlainProse } from './Prose.js';
import { loadHelperRecovery } from './helper-recovery.js';
import { tryParseJson } from './json.js';
import { useRetryableEffect } from './useRetryableEffect.js';

export type HelperArtifactView = HelperArtifact;
type Draft = { key: string; revision: number; text: string };

function storedDraft(key: string, raw: string): Draft | null {
  const value = tryParseJson(raw, null) as { revision?: unknown; text?: unknown } | null;
  if (
    value &&
    Number.isSafeInteger(value.revision) &&
    Number(value.revision) > 0 &&
    typeof value.text === 'string'
  )
    return { key, revision: Number(value.revision), text: value.text };
  return null;
}

export function HelperArtifactCard({
  id,
  revision,
  conversationId,
}: {
  id: string;
  revision: number;
  conversationId: string;
}) {
  const [selectedRevision, setSelectedRevision] = useState(revision);
  const [latestRevision, setLatestRevision] = useState(revision);
  const [artifact, setArtifact] = useState<HelperArtifactView>();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [readError, setReadError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const path = `/helper/artifacts/${encodeURIComponent(id)}`;

  const retryLatestRevision = useRetryableEffect(() => {
    let current = true;
    setHistoryError(null);
    void api<HelperArtifactView>(path)
      .then((value) => {
        if (current) setLatestRevision(value.revision);
      })
      .catch((cause) => {
        if (current) setHistoryError(toUiMessage(cause));
      });
    return () => {
      current = false;
    };
  }, [path]);

  const retryArtifact = useRetryableEffect(() => {
    let current = true;
    setArtifact(undefined);
    setReadError(null);
    void api<HelperArtifactView>(`${path}?revision=${selectedRevision}`)
      .then((value) => {
        if (current) setArtifact(value);
      })
      .catch((cause) => {
        if (current) setReadError(toUiMessage(cause));
      });
    return () => {
      current = false;
    };
  }, [path, selectedRevision]);

  const retryDrafts = useRetryableEffect(() => {
    let current = true;
    const prefix = `helper-artifact-draft:${id}:`;
    async function readDrafts() {
      const keys = new Set([`${prefix}${revision}`]);
      let failed = false;
      try {
        const index = tryParseJson(
          (await loadHelperRecovery(`helper-artifacts:${conversationId}`)) ?? '[]',
          null
        );
        if (!Array.isArray(index)) throw new Error('Invalid draft index');
        for (const key of index)
          if (typeof key === 'string' && key.startsWith(prefix)) keys.add(key);
      } catch {
        failed = true;
      }
      const stored = await Promise.allSettled(
        [...keys].sort().map(async (key) => {
          const raw = await loadHelperRecovery(key);
          return raw === null ? null : storedDraft(key, raw);
        })
      );
      if (!current) return;
      setDrafts(
        stored.flatMap((result) =>
          result.status === 'fulfilled' && result.value ? [result.value] : []
        )
      );
      setDraftError(
        failed || stored.some((result) => result.status === 'rejected')
          ? '일부 편집 초안을 불러오지 못했어요.'
          : null
      );
    }
    void readDrafts();
    return () => {
      current = false;
    };
  }, [id, revision, conversationId]);

  async function copy(text: string) {
    setCopyError(null);
    setNotice(null);
    try {
      await navigator.clipboard.writeText(text);
      setNotice('복사했어요.');
    } catch {
      setCopyError('복사하지 못했어요.');
    }
  }
  const selected =
    artifact?.id === id && artifact.revision === selectedRevision ? artifact : undefined;
  const retry = () => {
    retryLatestRevision();
    retryArtifact();
    retryDrafts();
  };
  return (
    <section className="helper-artifact" aria-label={'보관된 가정 장면'}>
      <header>
        <strong>{'보관된 가정 장면'}</strong>
        <label>
          {'수정 번호'}
          <select
            aria-label={'가정 장면 수정 번호'}
            value={selectedRevision}
            onChange={(event) => setSelectedRevision(Number(event.target.value))}
          >
            {Array.from(
              { length: Math.max(latestRevision, revision) },
              (_, index) => index + 1
            ).map((value) => (
              <option key={value} value={value}>
                {formatNumber(value)}
              </option>
            ))}
          </select>
        </label>
        {selected && (
          <small>{selected.origin === 'edit' ? '직접 편집한 저장본' : '생성한 저장본'}</small>
        )}
      </header>
      {historyError && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" onClick={retry}>
              {'다시 불러오기'}
            </button>
          }
        >
          {`수정 이력을 확인하지 못했어요. ${historyError}`}
        </NoticeBanner>
      )}
      {selected ? (
        <>
          <div className="helper-prose">
            <PlainProse text={selected.text} />
          </div>
          <details className="helper-artifact-request">
            <summary>{'장면 요청'}</summary>
            <div className="helper-artifact-literal">{selected.request}</div>
            <IconButton
              label={'가정 장면 요청 복사'}
              icon={Copy}
              onClick={() => void copy(selected.request)}
            />
          </details>
          <footer>
            <IconButton
              label={'가정 장면 복사'}
              icon={Copy}
              onClick={() => void copy(selected.text)}
            />
          </footer>
        </>
      ) : (
        <LoadingState
          presentation="placeholder"
          loading={!readError}
          error={readError}
          label={'가정 장면을 불러오는 중이에요…'}
          onRetry={retry}
        />
      )}
      {drafts.length > 0 && (
        <details className="helper-artifact-drafts">
          <summary>{`이 기기에 남은 편집 초안 ${formatNumber(drafts.length)}개`}</summary>
          {drafts.map((draft, index) => (
            <section key={draft.key} aria-label={`보관된 편집 초안 ${index + 1}`}>
              <h4>
                {`초안 ${formatNumber(index + 1)}, ${`수정 번호 ${formatNumber(draft.revision)} 기준`}`}
              </h4>
              <div className="helper-artifact-literal">{draft.text}</div>
              <IconButton
                label={'가정 장면 초안 복사'}
                icon={Copy}
                onClick={() => void copy(draft.text)}
              />
            </section>
          ))}
        </details>
      )}
      {draftError && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" onClick={retry}>
              {'초안 다시 불러오기'}
            </button>
          }
        >
          {draftError}
        </NoticeBanner>
      )}
      {copyError && <NoticeBanner tone="error">{copyError}</NoticeBanner>}
      <TransientNotice content={notice} />
    </section>
  );
}
