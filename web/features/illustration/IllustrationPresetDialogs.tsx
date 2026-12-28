import { illustrationEndpoints } from '#contracts';
import type { Dispatch, SetStateAction } from 'react';
import {
  ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS,
  ILLUSTRATION_PRESET_MAX_FOLDERS,
  type IllustrationPreset,
  type IllustrationPresetFolder,
} from '../../../core/illustration-presets.js';
import { callEndpoint } from '../../lib/api.js';
import { illustrationPresetTitle } from '../library/builtin-labels.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  type IllustrationPresetOrganizationAction,
  postIllustrationPresetOrganization,
} from './illustration-preset-ui.js';

export type FolderDialogState = {
  folder: IllustrationPresetFolder | null;
  title: string;
} | null;

export type MovingPresetState = {
  preset: IllustrationPreset;
  folderId: string;
  newFolderTitle: string;
} | null;

export type PendingPresetSwitch = {
  preset?: IllustrationPreset;
  copy?: boolean;
} | null;

export function IllustrationPresetDialogs({
  folders,
  folderMap,
  hideBuiltinDefault,
  busy,
  error,
  folderDialog,
  onFolderDialogChange,
  deletingFolder,
  onDeletingFolderChange,
  movingPreset,
  onMovingPresetChange,
  discard,
  pendingSwitch,
  onCancelDiscard,
  onConfirmDiscard,
  deleting,
  onDeletingChange,
  activeDraftId,
  onClearActiveDraft,
  onMutateOrganization,
  onRunAction,
  onRefresh,
  onNotice,
}: {
  folders: IllustrationPresetFolder[];
  folderMap: Map<string, IllustrationPresetFolder>;
  hideBuiltinDefault: boolean;
  busy: boolean;
  error: string | null;
  folderDialog: FolderDialogState;
  onFolderDialogChange: Dispatch<SetStateAction<FolderDialogState>>;
  deletingFolder: IllustrationPresetFolder | null;
  onDeletingFolderChange: Dispatch<SetStateAction<IllustrationPresetFolder | null>>;
  movingPreset: MovingPresetState;
  onMovingPresetChange: Dispatch<SetStateAction<MovingPresetState>>;
  discard: boolean;
  pendingSwitch: PendingPresetSwitch;
  onCancelDiscard: () => void;
  onConfirmDiscard: () => void;
  deleting: IllustrationPreset | null;
  onDeletingChange: Dispatch<SetStateAction<IllustrationPreset | null>>;
  activeDraftId: string | null;
  onClearActiveDraft: () => void;
  onMutateOrganization: (
    payload: IllustrationPresetOrganizationAction,
    successNotice?: string
  ) => Promise<boolean>;
  onRunAction: (work: () => Promise<void>) => Promise<boolean>;
  onRefresh: () => Promise<unknown>;
  onNotice: (notice: string | null) => void;
}) {
  return (
    <>
      <Dialog
        open={!!folderDialog}
        title={folderDialog?.folder ? '폴더 이름 변경' : '새 폴더 만들기'}
        onClose={() => {
          if (!busy) onFolderDialogChange(null);
        }}
      >
        <form
          className="illustration-folder-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!folderDialog) return;
            const trimmed = folderDialog.title.trim();
            if (!trimmed) return;
            const current = folderDialog;
            void onMutateOrganization(
              current.folder
                ? { action: 'rename-folder', folderId: current.folder.id, title: trimmed }
                : { action: 'create-folder', title: trimmed },
              current.folder ? '폴더 이름을 바꿨어요.' : `‘${trimmed}’ 폴더를 만들었어요.`
            ).then((ok) => {
              if (ok) onFolderDialogChange(null);
            });
          }}
        >
          <label>
            {'폴더 이름'}
            <input
              aria-label={'삽화 프리셋 폴더 이름'}
              value={folderDialog?.title ?? ''}
              maxLength={ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS}
              required
              autoFocus
              disabled={busy}
              placeholder={'예: 수채화, ComfyUI 실사'}
              onChange={(event) =>
                onFolderDialogChange((current) =>
                  current ? { ...current, title: event.target.value } : current
                )
              }
            />
          </label>
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => onFolderDialogChange(null)}
            >
              {'취소'}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={busy || !folderDialog?.title.trim()}
            >
              {folderDialog?.folder ? '이름 저장' : '폴더 만들기'}
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={!!deletingFolder}
        title={'폴더 삭제'}
        role="alertdialog"
        variant="confirmation"
        onClose={() => {
          if (!busy) onDeletingFolderChange(null);
        }}
      >
        <p>{`‘${deletingFolder?.title ?? ''}’ 폴더를 삭제해요. 폴더 안의 프리셋은 삭제되지 않고 미분류로 옮겨져요.`}</p>
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <div className="form-actions">
          <button
            type="button"
            autoFocus
            disabled={busy}
            onClick={() => onDeletingFolderChange(null)}
          >
            {'취소'}
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => {
              if (!deletingFolder) return;
              const targetFolder = deletingFolder;
              void onMutateOrganization(
                { action: 'delete-folder', folderId: targetFolder.id },
                `‘${targetFolder.title}’ 폴더를 삭제했어요.`
              ).then((ok) => {
                if (ok) onDeletingFolderChange(null);
              });
            }}
          >
            {'폴더 삭제'}
          </button>
        </div>
      </Dialog>

      <Dialog
        open={!!movingPreset}
        title={'폴더로 이동'}
        onClose={() => {
          if (!busy) onMovingPresetChange(null);
        }}
      >
        <form
          className="illustration-folder-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!movingPreset) return;
            const current = movingPreset;
            void onRunAction(async () => {
              let destFolderId: string | null = current.folderId || null;
              let destTitle = '미분류';
              let createdFolder = false;
              if (current.folderId === '__new__') {
                const title = current.newFolderTitle.trim();
                if (!title) return;
                const created = await postIllustrationPresetOrganization({
                  action: 'create-folder',
                  title,
                });
                destFolderId = created.folder?.id ?? null;
                destTitle = title;
                createdFolder = true;
              } else if (destFolderId) {
                destTitle = folderMap.get(destFolderId)?.title ?? '선택한 폴더';
              }
              try {
                await postIllustrationPresetOrganization({
                  action: 'move-preset',
                  presetId: current.preset.id,
                  folderId: destFolderId,
                });
              } catch (cause) {
                if (createdFolder) await onRefresh();
                throw cause;
              }
              await onRefresh();
              onMovingPresetChange(null);
              onNotice(destFolderId ? `‘${destTitle}’ 폴더로 옮겼어요.` : '미분류로 옮겼어요.');
            });
          }}
        >
          <p>{`‘${movingPreset ? illustrationPresetTitle(movingPreset.preset) : ''}’ 프리셋을 옮길 폴더를 골라 주세요.`}</p>
          <label>
            {'이동할 폴더'}
            <select
              aria-label={'프리셋 이동할 폴더'}
              value={movingPreset?.folderId ?? ''}
              disabled={busy}
              onChange={(event) =>
                onMovingPresetChange((current) =>
                  current ? { ...current, folderId: event.target.value } : current
                )
              }
            >
              <option value="">{'미분류'}</option>
              {folders.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {folder.title}
                </option>
              ))}
              {folders.length < ILLUSTRATION_PRESET_MAX_FOLDERS && (
                <option value="__new__">{'+ 새 폴더 만들어서 이동'}</option>
              )}
            </select>
          </label>
          {movingPreset?.folderId === '__new__' && (
            <label>
              {'새 폴더 이름'}
              <input
                aria-label={'이동할 새 폴더 이름'}
                value={movingPreset.newFolderTitle}
                maxLength={ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS}
                required
                autoFocus
                disabled={busy}
                onChange={(event) =>
                  onMovingPresetChange((current) =>
                    current ? { ...current, newFolderTitle: event.target.value } : current
                  )
                }
              />
            </label>
          )}
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => onMovingPresetChange(null)}
            >
              {'취소'}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={
                busy ||
                (movingPreset?.folderId === '__new__' && !movingPreset.newFolderTitle.trim())
              }
            >
              {'이동'}
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={discard}
        title={pendingSwitch ? '다른 프리셋 열기' : '프리셋 편집기 닫기'}
        role="alertdialog"
        variant="confirmation"
        onClose={onCancelDiscard}
      >
        <p>{'저장하지 않은 편집 내용이 사라져요.'}</p>
        <DraftDiscardActions
          open={discard}
          onContinue={onCancelDiscard}
          onDiscard={onConfirmDiscard}
          discardLabel={pendingSwitch ? '변경 내용 버리고 열기' : '변경 내용 버리고 닫기'}
        />
      </Dialog>

      <Dialog
        open={!!deleting}
        title={'삽화 프리셋 삭제'}
        role="alertdialog"
        variant="confirmation"
        onClose={() => {
          if (!busy) onDeletingChange(null);
        }}
      >
        <p>
          {`‘${deleting?.title ?? ''}’ 프리셋을 삭제해요. 이 항목을 선택한 봇과 채팅은 상위 설정을 따르고, 기본값이었다면 ${
            hideBuiltinDefault ? '기본값 지정이 해제돼요.' : '내장 프리셋으로 돌아가요.'
          }`}
        </p>
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <div className="form-actions">
          <button type="button" autoFocus disabled={busy} onClick={() => onDeletingChange(null)}>
            {'취소'}
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => {
              if (deleting)
                void onRunAction(async () => {
                  await callEndpoint(illustrationEndpoints.deletePreset, {
                    id: deleting.id,
                    expectedRevision: deleting.revision,
                  });
                  if (activeDraftId === deleting.id) onClearActiveDraft();
                  onDeletingChange(null);
                  await onRefresh();
                  onNotice('프리셋을 삭제했어요.');
                });
            }}
          >
            {'프리셋 삭제'}
          </button>
        </div>
      </Dialog>
    </>
  );
}
