import { libraryEndpoints, readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { toUiMessage } from '../../lib/api-errors.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ListRestart } from 'lucide-react';
import { isNativeWorkContent, type Content } from '../../../core/product.js';
import type { PackageStartRef } from '../../../core/package-start.js';
import type { Source } from '../../../core/types.js';
import { callEndpoint, definiteRejection } from '../../lib/api.js';
import { Dialog } from '../../ui/Dialog.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { RisuStartPreview } from './RisuStartPreview.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { useAction } from '../../lib/useAction.js';
import './package-start-picker.css';

export type PackageStartSelection = Omit<PackageStartRef, 'startId'> & {
  startId: string | null;
  expectedSettingsRevision: number;
  expectedProfileRevision: number;
  userName?: string;
};
type Command = Omit<PackageStartSelection, 'userName' | 'startId'> & {
  startId: string | null;
  expectedRevision?: string;
  expectedSourceHash?: string;
  idempotencyKey: string;
};

export function PackageStartPicker({
  open,
  onClose,
  chatId,
  source,
  selection,
  disabled,
  refresh,
  onError,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  chatId?: string;
  source?: Source;
  selection: PackageStartSelection;
  disabled?: boolean;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  onChanged?: () => void;
}) {
  const targetChatId = chatId ?? source?.chatId ?? '';
  const initialStartId = selection.startId ?? '';
  const [selected, setSelected] = useState(initialStartId);
  const [expanded, setExpanded] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const applyAction = useAction();
  const { busy, error } = applyAction;
  const submitted = useRef<Command | null>(null);
  const reviewed = useRef({ source, selection, targetChatId });
  const captureReviewed = useEffectEvent(() => {
    if (!submitted.current) {
      reviewed.current = { source, selection, targetChatId };
      setSelected(selection.startId ?? '');
      setExpanded(false);
      applyAction.reset();
    }
  });
  useEffect(() => {
    if (open) captureReviewed();
  }, [open]);
  const contentQuery = useQuery<Content>({
    queryKey: queryKeys.contentRevision(selection.packageId, selection.packageRevision),
    queryFn: ({ signal }) =>
      callEndpoint(
        libraryEndpoints.readRevision,
        { kind: 'content', id: selection.packageId, revision: selection.packageRevision },
        signal
      ) as Promise<Content>,
    enabled: open,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const content = contentQuery.data ?? null;
  const readError = contentQuery.error ? toUiMessage(contentQuery.error) : null;
  const retryRead = () => {
    void contentQuery.refetch();
  };
  const starts = !content
    ? []
    : isNativeWorkContent(content)
      ? (content.work?.openings ?? []).map((opening) => ({
          id: opening.id,
          title: opening.title,
          mode: 'authored' as const,
          text: opening.textMd,
        }))
      : (content.package?.starts ?? []);
  async function apply() {
    if (disabled) return;
    await applyAction.run(
      async () => {
        const captured = reviewed.current;
        const command = (submitted.current ??= {
          packageId: captured.selection.packageId,
          packageRevision: captured.selection.packageRevision,
          startId: selected || null,
          expectedSettingsRevision: captured.selection.expectedSettingsRevision,
          expectedProfileRevision: captured.selection.expectedProfileRevision,
          ...(captured.source
            ? {
                expectedRevision: captured.source.id,
                expectedSourceHash: captured.source.hash,
              }
            : {}),
          idempotencyKey: crypto.randomUUID(),
        });
        const result = await callEndpoint(readerEndpoints.applyPackageStart, {
          chatId: captured.targetChatId,
          ...command,
        });
        submitted.current = null;
        if (!applyAction.isMounted()) return;
        setUncertain(false);
        onChanged?.();
        onClose();
        try {
          await refresh();
          requestAnimationFrame(() => {
            const target = result.run
              ? document
                  .getElementById('source-' + result.run.sourceRevision)
                  ?.querySelector<HTMLElement>('.action-menu > summary')
              : document.querySelector<HTMLElement>('[data-uimori-part="composer-input"]');
            target?.focus({ preventScroll: true });
          });
        } catch (cause) {
          onError(`첫 메시지는 바꿨지만 화면을 갱신하지 못했어요. ${toUiMessage(cause)}`);
        }
      },
      {
        formatError: (cause) =>
          !uncertain && definiteRejection(cause)
            ? toUiMessage(cause)
            : '시작 장면을 바꾸지 못했어요. 다시 시도해 주세요.',
        onError: (_shown, cause) => {
          if (!uncertain && definiteRejection(cause)) {
            submitted.current = null;
            setUncertain(false);
          } else {
            setUncertain(true);
          }
        },
      }
    );
  }
  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!applyAction.isRunning()) onClose();
      }}
      title={'첫 메시지 바꾸기'}
    >
      {!content || readError ? (
        <LoadingState
          label={'첫 메시지를 불러오는 중이에요…'}
          error={readError}
          errorLabel={'첫 메시지를 불러오지 못했어요.'}
          onRetry={retryRead}
        />
      ) : (
        <>
          <label>
            {'첫 메시지 선택'}
            <select
              value={selected}
              disabled={busy || uncertain || disabled}
              onChange={(event) => {
                setSelected(event.target.value);
                applyAction.reset();
              }}
            >
              <option value="">{'첫 메시지 없이 시작'}</option>
              {starts.map((start) => (
                <option key={start.id} value={start.id}>
                  {start.title}
                </option>
              ))}
            </select>
          </label>
          {selected && (
            <details
              className="package-start-preview"
              open={expanded}
              onToggle={(event) => setExpanded(event.currentTarget.open)}
            >
              <summary>{'미리보기'}</summary>
              {expanded && (
                <div className="package-start-preview-body" aria-label={'첫 메시지 전체 미리보기'}>
                  <RisuStartPreview
                    content={content}
                    startId={selected}
                    userName={selection.userName}
                  />
                </div>
              )}
            </details>
          )}
        </>
      )}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>
          {'취소'}
        </button>
        <SaveButton
          type="button"
          label={uncertain ? '첫 메시지 변경 결과 확인' : '첫 메시지 바꾸기'}
          text={uncertain ? '결과 확인' : '바꾸기'}
          icon={ListRestart}
          aria-busy={busy}
          disabled={
            disabled ||
            (!uncertain &&
              (!content ||
                !!readError ||
                selected === (selection.startId ?? '') ||
                (!source && selected === '') ||
                (selected !== '' && !starts.some((start) => start.id === selected))))
          }
          onClick={() => void apply()}
        />
      </div>
    </Dialog>
  );
}
