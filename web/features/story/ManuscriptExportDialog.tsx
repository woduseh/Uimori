import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { transferEndpoints } from '#contracts';
import type {
  ManuscriptExportFormat,
  ManuscriptExportMetadata,
  ManuscriptExportMode,
  ManuscriptMissingTranslation,
} from '../../../core/manuscript-export.js';
import { callEndpoint, throwApiError } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { Dialog } from '../../ui/Dialog.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { useAction } from '../../lib/useAction.js';

export function ManuscriptExportDialog({
  open,
  chatId,
  onClose,
}: {
  open: boolean;
  chatId: string;
  onClose: () => void;
}) {
  const [format, setFormat] = useState<ManuscriptExportFormat>('markdown');
  const [mode, setMode] = useState<ManuscriptExportMode>('source');
  const [missingTranslation, setMissingTranslation] =
    useState<ManuscriptMissingTranslation>('fallback-source');
  const [includeIllustrations, setIncludeIllustrations] = useState(true);
  const [range, setRange] = useState(false);
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(0);
  const exportAction = useAction();
  const { busy, reset: resetExport } = exportAction;
  const active = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const query = useQuery<ManuscriptExportMetadata>({
    queryKey: queryKeys.manuscript(chatId),
    queryFn: ({ signal }) => callEndpoint(transferEndpoints.readManuscript, { id: chatId }, signal),
    enabled: open,
    staleTime: 0,
  });
  const metadata = open ? (query.data ?? null) : null;
  const error = exportAction.error ?? (open && query.error ? toUiMessage(query.error) : null);

  useEffect(() => {
    active.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    if (!open || !chatId) return;
    setFormat('markdown');
    setMode('source');
    setMissingTranslation('fallback-source');
    setIncludeIllustrations(true);
    setRange(false);
    resetExport();
    return () => {
      active.current++;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open, chatId, resetExport]);

  useEffect(() => {
    if (!metadata) return;
    setFrom(metadata.scenes[0]?.number ?? 0);
    setTo(metadata.scenes.at(-1)?.number ?? 0);
  }, [metadata]);

  const retryRead = () => {
    resetExport();
    void query.refetch();
  };

  async function download() {
    if (!metadata) return;
    const generation = active.current;
    await exportAction.run(async () => {
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        if (format === 'markdown') {
          const result = await callEndpoint(
            transferEndpoints.exportManuscript,
            {
              id: chatId,
              mode,
              ...(mode === 'translation' ? { missingTranslation } : {}),
              expectedHeadRevision: metadata.headRevision,
              ...(range ? { fromScene: from, toScene: to } : {}),
            },
            controller.signal
          );
          if (active.current !== generation || controller.signal.aborted) return;
          const url = URL.createObjectURL(
            new Blob([result.markdown], { type: 'text/markdown;charset=utf-8' })
          );
          const link = document.createElement('a');
          link.href = url;
          link.download = `${result.title || '원고'}${result.range}-${mode === 'source' ? '원문' : '번역'}.md`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          onClose();
          return;
        }

        const response = await fetch(
          `/api/chats/${encodeURIComponent(chatId)}/manuscript-export/download`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              format,
              mode,
              ...(mode === 'translation' ? { missingTranslation } : {}),
              includeIllustrations,
              expectedHeadRevision: metadata.headRevision,
              ...(range ? { fromScene: from, toScene: to } : {}),
            }),
            signal: controller.signal,
          }
        );
        if (!response.ok) await throwApiError(response);
        const blob = await response.blob();
        if (active.current !== generation || controller.signal.aborted) return;
        const encodedName = response.headers.get('X-Export-Filename');
        const fallbackName = `${metadata.title || '원고'}-${mode === 'source' ? '원문' : '번역'}.${format}`;
        const filename = encodedName ? decodeURIComponent(encodedName) : fallbackName;
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        onClose();
      } catch (cause) {
        if (active.current === generation && !controller.signal.aborted) throw cause;
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    });
  }

  const downloadLabel =
    format === 'markdown'
      ? 'Markdown 다운로드'
      : format === 'html'
        ? 'HTML 책자 다운로드'
        : 'EPUB 3.0 다운로드';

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
          {'파일 형식'}
          <select
            value={format}
            onChange={(event) => {
              setFormat(event.target.value as ManuscriptExportFormat);
              resetExport();
            }}
          >
            <option value="markdown">{'Markdown (.md)'}</option>
            <option value="html">{'단일 HTML 책자 (.html) — 테마 전환과 공유용'}</option>
            <option value="epub">{'전자책 EPUB 3.0 (.epub)'}</option>
          </select>
        </label>
        <label className="full">
          {'내보낼 본문'}
          <select
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as ManuscriptExportMode);
              resetExport();
            }}
          >
            <option value="source">{'원문'}</option>
            <option value="translation">{'저장된 번역'}</option>
          </select>
        </label>
        {mode === 'translation' && (
          <label className="full">
            {'미번역 장면 처리'}
            <select
              value={missingTranslation}
              onChange={(event) => {
                setMissingTranslation(event.target.value as ManuscriptMissingTranslation);
                resetExport();
              }}
            >
              <option value="fallback-source">{'원문으로 대신 채우기'}</option>
              <option value="skip">{'미번역 장면 건너뛰기'}</option>
              <option value="error">{'미번역 장면이 있으면 중단'}</option>
            </select>
          </label>
        )}
        <label className="full">
          {'장면 범위'}
          <select
            value={range ? 'range' : 'all'}
            onChange={(event) => {
              setRange(event.target.value === 'range');
              resetExport();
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
                  resetExport();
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
                  resetExport();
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
        {format !== 'markdown' && (
          <label className="full" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <SelectionCheckbox
              checked={includeIllustrations}
              onChange={(event) => setIncludeIllustrations(event.target.checked)}
            />
            <span>{'생성된 장면 삽화 포함'}</span>
          </label>
        )}
      </fieldset>
      {format === 'markdown' ? (
        <p className="muted">{'Markdown 형식에서는 이미지가 제외돼요.'}</p>
      ) : (
        <p className="muted">
          {format === 'html'
            ? '외부 링크 없이 단일 파일로 저장되며 밝게, 종이, 어둡게 테마 전환을 지원해요.'
            : '표준 전자책 뷰어에서 바로 열 수 있는 EPUB 3.0 형식으로 묶어 내려받아요.'}
        </p>
      )}
      {mode === 'translation' && missingTranslation === 'error' && (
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
          {busy ? '원고 준비 중…' : downloadLabel}
        </button>
      </div>
    </Dialog>
  );
}
