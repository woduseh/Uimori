import { toUiMessage } from './api-errors.js';

import { useState } from 'react';
import { downloadArchive } from './archive-download.js';
import { DownloadIcon } from './ui-icons.js';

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
  const [busy, setBusy] = useState(false);
  return (
    <span className="resource-export-action">
      <button
        type="button"
        className="ghost"
        disabled={disabled || busy}
        onClick={async () => {
          setBusy(true);
          try {
            await downloadArchive(
              '/native-transfers/export-archive',
              `uimori-${kind}-${id}.uimori`,
              {
                items: [{ kind, id }],
              }
            );
          } catch (caught) {
            onError(toUiMessage(caught));
          } finally {
            setBusy(false);
          }
        }}
      >
        <DownloadIcon size={16} aria-hidden="true" />
        {busy ? '내보내는 중…' : '자료 백업'}
      </button>
    </span>
  );
}
