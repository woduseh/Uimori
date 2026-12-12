import { useState } from 'react';
import { IconButton } from '../../ui/IconButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useTransientNotice } from '../../ui/TransientNotice.js';
import { CopyIcon } from '../../ui/ui-icons.js';

export function AcpLoginCommand({
  command,
  className = 'acp-settings-command',
}: {
  command: string;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const notify = useTransientNotice();

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setFailed(false);
      notify('로그인 명령을 복사했어요.');
    } catch {
      setFailed(true);
    }
  }

  return (
    <>
      <div className={className}>
        <code>{command}</code>
        <IconButton
          icon={CopyIcon}
          size={16}
          label={'로그인 명령 복사'}
          onClick={() => void copy()}
        />
      </div>
      {failed && <NoticeBanner tone="error">{'로그인 명령을 복사하지 못했어요.'}</NoticeBanner>}
    </>
  );
}
