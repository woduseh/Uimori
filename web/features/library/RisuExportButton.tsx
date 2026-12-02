import { ResourceExportButton } from './ResourceExportButton.js';
import { useEffect, useRef } from 'react';
import { DownloadIcon } from '../../ui/ui-icons.js';
import { throwApiError } from '../../lib/api.js';
import { useAction } from '../../lib/useAction.js';

export function RisuExportButton({
  kind,
  format: requestedFormat,
  id,
  revision,
  title,
  disabled,
  onError,
}: {
  kind: 'content' | 'prompt-presets';
  format?: 'CHARX' | 'RISUM';
  id: string;
  revision: number;
  title: string;
  disabled?: boolean;
  linkedModules?: boolean;
  onError: (error: string | null) => void;
}) {
  const controller = useRef<AbortController | null>(null);
  const exportAction = useAction({
    onError: (message) => {
      if (!controller.current?.signal.aborted) onError(message);
    },
  });
  const busy = exportAction.busy;
  useEffect(() => () => controller.current?.abort(), []);
  const format = kind === 'content' ? (requestedFormat ?? 'CHARX') : 'RISUP';
  return (
    <>
      <ResourceExportButton
        kind={kind === 'content' ? 'content' : 'prompt-preset'}
        id={id}
        disabled={disabled || busy}
        onError={onError}
      />
      <button
        type="button"
        className="secondary"
        disabled={disabled || busy}
        title={
          disabled
            ? '편집 내용을 저장한 뒤 내보내 주세요.'
            : `이 자료의 현재 저장본만 ${format} 파일로 내보내요. 연결한 자료는 각각 내보내 주세요.`
        }
        onClick={() => {
          void exportAction.run(async () => {
            const request = new AbortController();
            controller.current = request;
            try {
              const response = await fetch(
                '/api/' +
                  kind +
                  '/' +
                  encodeURIComponent(id) +
                  '/risu-export?expectedRevision=' +
                  revision,
                { signal: request.signal }
              );
              if (!response.ok)
                await throwApiError(response, {
                  emptyMessage: '파일을 내보내지 못했어요. 저장본을 확인한 뒤 다시 시도해 주세요.',
                });
              const blob = await response.blob();
              request.signal.throwIfAborted();
              const header = response.headers.get('Content-Disposition') ?? '';
              const name = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
              const url = URL.createObjectURL(blob);
              const link = document.createElement('a');
              link.href = url;
              link.download = name ? decodeURIComponent(name) : title + '.' + format.toLowerCase();
              link.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            } catch (caught) {
              if (!request.signal.aborted) throw caught;
            } finally {
              controller.current = null;
            }
          });
        }}
      >
        <DownloadIcon size={18} aria-hidden="true" />
        {busy ? '내보내는 중…' : `${format} 내보내기`}
      </button>
    </>
  );
}
