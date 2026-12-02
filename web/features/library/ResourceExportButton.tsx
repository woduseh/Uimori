import { downloadArchive } from '../settings/archive-download.js';
import { DownloadIcon } from '../../ui/ui-icons.js';
import { useAction } from '../../lib/useAction.js';

export function ResourceExportButton({
  kind,
  id,
  disabled = false,
  onError,
}: {
  kind: 'content' | 'prompt-preset';
  id: string;
  disabled?: boolean;
  onError: (error: string | null) => void;
}) {
  const exportAction = useAction({ onError });
  const busy = exportAction.busy;
  return (
    <span className="resource-export-action">
      <button
        type="button"
        className="ghost"
        disabled={disabled || busy}
        onClick={() => {
          void exportAction.run(() =>
            downloadArchive('/native-transfers/export-archive', `uimori-${kind}-${id}.uimori`, {
              items: [{ kind, id }],
            })
          );
        }}
      >
        <DownloadIcon size={16} aria-hidden="true" />
        {busy ? '내보내는 중…' : '자료 백업'}
      </button>
    </span>
  );
}
