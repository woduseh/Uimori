import type { AgentCliToolUpdateStatus } from '#contracts';
import { cliStateNote } from '../lib/agent-quota-format.js';
import './agent-cli-version-meta.css';

export function AgentCliVersionMeta({
  version,
  title,
  cliUpdate,
  updating = false,
  onUpdate,
}: {
  version: string;
  title?: string;
  cliUpdate?: AgentCliToolUpdateStatus;
  updating?: boolean;
  onUpdate?: () => void;
}) {
  const note = cliStateNote(cliUpdate);

  return (
    <span className="agent-cli-version-meta">
      <code title={title}>{version}</code>
      {note && <span className="agent-cli-version-note">{note}</span>}
      {cliUpdate?.state === 'update-available' &&
        cliUpdate.latestVersion &&
        cliUpdate.canAutoUpdate &&
        onUpdate && (
          <button
            type="button"
            className="link-button agent-cli-inline-action"
            disabled={updating}
            onClick={onUpdate}
          >
            {`${cliUpdate.latestVersion} 업데이트`}
          </button>
        )}
    </span>
  );
}
