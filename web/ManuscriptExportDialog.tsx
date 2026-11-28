import { formatNumber } from './format.js';
import { toUiMessage } from './api-errors.js';

import { LoadingState } from './LoadingState.js';
import { useRef, useState } from 'react';
import type { ManuscriptExportMetadata, ManuscriptExportMode } from '../core/manuscript-export.js';
import { transferEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { Dialog } from './Dialog.js';
import { useRetryableEffect } from './useRetryableEffect.js';

export function ManuscriptExportDialog({
  open,
  chatId,
  onClose,
}: {
  open: boolean;
  chatId: string;
  onClose: () => void;
}) {
  const [metadata, setMetadata] = useState<ManuscriptExportMetadata | null>(null);
  const [mode, setMode] = useState<ManuscriptExportMode>('source');
  const [range, setRange] = useState(false);
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = useRef(0);
  const retryRead = useRetryableEffect(() => {
    const generation = ++active.current;
    if (!open) return;
    const controller = new AbortController();
    setMetadata(null);
    setMode('source');
    setRange(false);
    setBusy(false);
    setError(null);
    void callEndpoint(transferEndpoints.readManuscript, { id: chatId }, controller.signal)
      .then((next) => {
        if (active.current !== generation) return;
        setMetadata(next);
        setFrom(next.scenes[0]?.number ?? 0);
        setTo(next.scenes.at(-1)?.number ?? 0);
      })
      .catch((cause) => {
        if (!controller.signal.aborted && active.current === generation)
          setError(toUiMessage(cause));
      });
    return () => {
      controller.abort();
      active.current++;
    };
  }, [open, chatId]);
  async function download() {
    if (!metadata || busy) return;
    const generation = active.current;
    setBusy(true);
    setError(null);
    try {
      const result = await callEndpoint(transferEndpoints.exportManuscript, {
        id: chatId,
        mode,
        expectedHeadRevision: metadata.headRevision,
        ...(range ? { fromScene: from, toScene: to } : {}),
      });
      if (active.current !== generation) return;
      const url = URL.createObjectURL(
        new Blob([result.markdown], { type: 'text/markdown;charset=utf-8' })
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `${result.title || '원고'}${result.range}-${mode === 'source' ? '원문' : '번역'}.md`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onClose();
    } catch (cause) {
      if (active.current === generation) setError(toUiMessage(cause));
    } finally {
      if (active.current === generation) setBusy(false);
    }
  }
  return (
    <Dialog
      open={open}
      title={'원고 내보내기'}
      headerTitle={'원고 내보내기'}
      onClose={onClose}
      scopeKey={chatId}
    >
      <fieldset className="editor-fields" disabled={busy || !metadata}>
        <label className="full">
          {'내보낼 본문'}
          <select
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as ManuscriptExportMode);
              setError(null);
            }}
          >
            <option value="source">{'원문'}</option>
            <option value="translation">{'저장된 번역'}</option>
          </select>
        </label>
        <label className="full">
          {'장면 범위'}
          <select
            value={range ? 'range' : 'all'}
            onChange={(event) => {
              setRange(event.target.value === 'range');
              setError(null);
            }}
          >
            <option value="all">{'전체 채팅'}</option>
            <option value="range">{'장면 범위 선택'}</option>
          </select>
        </label>
        {range && (
          <>
            <label>
              {'시작 장면'}
              <select
                value={from}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setFrom(next);
                  if (next > to) setTo(next);
                  setError(null);
                }}
              >
                {metadata?.scenes.map((scene) => (
                  <option key={scene.number} value={scene.number}>
                    {scene.number === 0
                      ? '첫 메시지'
                      : `장면 ${formatNumber(Number(scene.number))}`}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {'끝 장면'}
              <select
                value={to}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setTo(next);
                  if (next < from) setFrom(next);
                  setError(null);
                }}
              >
                {metadata?.scenes.map((scene) => (
                  <option key={scene.number} value={scene.number}>
                    {scene.number === 0
                      ? '첫 메시지'
                      : `장면 ${formatNumber(Number(scene.number))}`}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
      </fieldset>
      <p className="muted">{'이미지는 제외돼요.'}</p>
      {mode === 'translation' && (
        <p className="muted">
          {'선택한 범위에 아직 번역되지 않은 장면이 있으면 내보낼 수 없어요.'}
        </p>
      )}
      {!metadata && (
        <LoadingState
          presentation="inline"
          loading={!error}
          error={error}
          label={'원고 목록을 불러오는 중이에요…'}
          onRetry={retryRead}
        />
      )}
      {metadata && !metadata.scenes.length && <p role="status">{'내보낼 원고가 아직 없어요.'}</p>}
      {metadata && error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions">
        <button type="button" className="secondary" onClick={onClose}>
          {'취소'}
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || !metadata?.scenes.length}
          onClick={() => void download()}
        >
          {busy ? '원고 준비 중…' : 'Markdown 다운로드'}
        </button>
      </div>
    </Dialog>
  );
}
