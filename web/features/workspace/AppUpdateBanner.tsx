import { useState } from 'react';
import { useDeployedUpdate } from '../../lib/app-update.js';
import { useHasAnyDirtyWork } from '../../lib/dirty-registry.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useComposerDraftEmpty } from '../story/composer-draft.js';
import { useStoryEditorFlags } from './StoryContext.js';
import { useWorkspaceNavState } from './WorkspaceNavContext.js';
import './app-update-banner.css';

export function AppUpdateBanner({ floating = false }: { floating?: boolean }) {
  const { available, version, reason, dismiss } = useDeployedUpdate();
  const { composerDraft, sourceEditing, optionsDirty, profileDirty } = useStoryEditorFlags();
  const { state } = useWorkspaceNavState();
  const hasAnyDirty = useHasAnyDirtyWork();
  const composerEmpty = useComposerDraftEmpty(composerDraft);
  const [confirmOpen, setConfirmOpen] = useState(false);

  if (!available) return null;

  const hasUnsavedWork =
    !composerEmpty ||
    hasAnyDirty ||
    sourceEditing ||
    optionsDirty ||
    profileDirty ||
    state.library.dirty;

  const headline =
    reason === 'preload-error'
      ? '새 버전이 배포되어 일부 화면을 불러오지 못했어요. 새로고침해 주세요.'
      : version
        ? `새 버전(v${version})이 적용됐어요.`
        : '새 버전이 적용됐어요.';

  const reload = () => {
    window.location.reload();
  };

  return (
    <>
      <NoticeBanner
        compact
        label={'새 버전 적용 안내'}
        className={`app-update-banner${floating ? ' is-floating' : ''}`}
        actions={
          <>
            <button
              type="button"
              className="primary"
              data-testid="app-update-reload"
              onClick={() => {
                if (hasUnsavedWork) setConfirmOpen(true);
                else reload();
              }}
            >
              {'새로고침'}
            </button>
            <button
              type="button"
              className="secondary"
              data-testid="app-update-dismiss"
              onClick={dismiss}
            >
              {'나중에'}
            </button>
          </>
        }
      >
        <strong>{headline}</strong>
        {hasUnsavedWork && <span>{' 작성 중인 내용을 저장한 뒤 새로고침하는 편이 안전해요.'}</span>}
      </NoticeBanner>
      <ConfirmDialog
        open={confirmOpen}
        title={'지금 새로고침할까요?'}
        body={
          '저장하지 않은 편집 내용이 있어요. 먼저 저장한 뒤 새로고침하거나, 지금 바로 새 버전으로 다시 불러올 수 있어요.'
        }
        action={'그래도 새로고침'}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          reload();
        }}
      />
    </>
  );
}
