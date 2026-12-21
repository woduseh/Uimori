import { useSyncExternalStore } from 'react';
import { draftLocation, subscribeDraftStorage } from '../lib/draft-recovery.js';

export function DraftStorageNotice({
  draftKey,
  composer = false,
}: {
  draftKey: string;
  composer?: boolean;
}) {
  const location = useSyncExternalStore(
    subscribeDraftStorage,
    () => draftLocation(draftKey),
    () => 'local' as const
  );
  if (location === 'local' || location === 'pending') return null;
  return (
    <p className={composer ? 'composer-status fork-notice' : 'error'} role="alert">
      <span>
        {location === 'session'
          ? '초안을 이 탭에만 보관했어요. 탭을 닫기 전에 저장하거나 복사해 주세요.'
          : '초안을 보관하지 못했어요. 새로고침하거나 창을 닫기 전에 내용을 복사해 주세요.'}
      </span>
    </p>
  );
}
