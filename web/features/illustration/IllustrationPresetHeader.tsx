import {
  FolderPlus,
  ImagePlus,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  ILLUSTRATION_PRESET_MAX_FOLDERS,
  type IllustrationPresetCatalog,
  type IllustrationPresetScope,
  type ResolvedIllustrationPreset,
} from '../../../core/illustration-presets.js';
import { illustrationPresetTitle } from '../library/builtin-labels.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import {
  type IllustrationPresetOrganizationAction,
  SCOPE_SOURCE_LABELS,
} from './illustration-preset-ui.js';

export function IllustrationPresetHeader({
  presetsCount,
  preferences,
  scope,
  target,
  onTargetChange,
  effective,
  selectedId,
  busy,
  dirty,
  onNewPreset,
  onClickMetaImport,
  onClickFileImport,
  onOpenNewFolder,
  onChooseClear,
  onMutateOrganization,
}: {
  presetsCount: number;
  preferences: IllustrationPresetCatalog['preferences'];
  scope: IllustrationPresetScope;
  target: 'global' | 'bot' | 'chat';
  onTargetChange: (next: 'global' | 'bot' | 'chat') => void;
  effective: ResolvedIllustrationPreset;
  selectedId?: string | null;
  busy: boolean;
  dirty: boolean;
  onNewPreset: () => void;
  onClickMetaImport: () => void;
  onClickFileImport: () => void;
  onOpenNewFolder: () => void;
  onChooseClear: () => void;
  onMutateOrganization: (
    payload: IllustrationPresetOrganizationAction,
    successNotice?: string
  ) => void;
}) {
  return (
    <>
      <div className="illustration-preset-heading">
        <div className="illustration-preset-heading-title">
          <h3>{'프리셋'}</h3>
          <span className="illustration-preset-count">{presetsCount}</span>
        </div>
        <div className="illustration-preset-list-actions">
          <button
            type="button"
            className="primary"
            aria-label={'새 삽화 프리셋'}
            disabled={busy || dirty}
            onClick={onNewPreset}
          >
            <Plus size={16} aria-hidden="true" />
            {'새 프리셋'}
          </button>
          <button
            type="button"
            className="secondary illustration-import-btn"
            aria-label={'이미지에서 화풍 추출'}
            title={'PNG·스텔스 알파 메타데이터에서 화풍 프리셋 추출'}
            disabled={busy || dirty}
            onClick={onClickMetaImport}
          >
            <ImagePlus size={16} aria-hidden="true" />
            <span className="illustration-action-label">{'이미지 메타'}</span>
          </button>
          <button
            type="button"
            className="secondary illustration-import-btn"
            aria-label={'프리셋 가져오기'}
            title={'프리셋 가져오기'}
            disabled={busy || dirty}
            onClick={onClickFileImport}
          >
            <Upload size={16} aria-hidden="true" />
            <span className="illustration-action-label">{'가져오기'}</span>
          </button>
          <ActionMenu label={'프리셋 목록 관리 메뉴'} icon={MoreHorizontal} viewport>
            <div className="action-menu-group">
              <button
                type="button"
                disabled={
                  busy || dirty || preferences.folders.length >= ILLUSTRATION_PRESET_MAX_FOLDERS
                }
                onClick={onOpenNewFolder}
              >
                <FolderPlus size={16} aria-hidden="true" />
                {'새 폴더 만들기'}
              </button>
              {preferences.presetOrder.length > 0 && (
                <button
                  type="button"
                  disabled={busy || dirty}
                  onClick={() =>
                    onMutateOrganization(
                      { action: 'reset-order' },
                      '사용자 지정 순서를 초기화했어요.'
                    )
                  }
                >
                  <RotateCcw size={16} aria-hidden="true" />
                  {'순서 초기화'}
                </button>
              )}
            </div>
            <div className="action-menu-group">
              {preferences.hideBuiltinDefault ? (
                <button
                  type="button"
                  disabled={busy || dirty}
                  onClick={() =>
                    onMutateOrganization(
                      { action: 'set-builtin-hidden', hidden: false },
                      "내장 '기본' 프리셋을 목록에 복원했어요."
                    )
                  }
                >
                  <RotateCcw size={16} aria-hidden="true" />
                  {"내장 '기본' 프리셋 복원"}
                </button>
              ) : (
                <button
                  type="button"
                  className="danger"
                  disabled={busy || dirty}
                  onClick={() =>
                    onMutateOrganization(
                      { action: 'set-builtin-hidden', hidden: true },
                      "내장 '기본' 프리셋을 목록에서 제거했어요. 상단 메뉴에서 언제든 복원할 수 있어요."
                    )
                  }
                >
                  <Trash2 size={16} aria-hidden="true" />
                  {"내장 '기본' 프리셋 제거"}
                </button>
              )}
            </div>
          </ActionMenu>
        </div>
      </div>

      <div className="illustration-scope-bar">
        <div className="illustration-segmented" role="group" aria-label={'삽화 프리셋 적용 범위'}>
          <button
            type="button"
            aria-pressed={target === 'global'}
            disabled={busy}
            onClick={() => onTargetChange('global')}
          >
            {'전체 기본값'}
          </button>
          {scope.botId && (
            <button
              type="button"
              aria-pressed={target === 'bot'}
              disabled={busy}
              onClick={() => onTargetChange('bot')}
            >
              {'현재 봇'}
            </button>
          )}
          {scope.chatId && (
            <button
              type="button"
              aria-pressed={target === 'chat'}
              disabled={busy}
              onClick={() => onTargetChange('chat')}
            >
              {'현재 채팅'}
            </button>
          )}
        </div>
        <div className="illustration-scope-status">
          <span className="illustration-scope-effective">
            {effective.preset ? (
              <>
                <span className="illustration-scope-label">{'현재 적용'}</span>
                <strong>{illustrationPresetTitle(effective.preset)}</strong>
                <small>{SCOPE_SOURCE_LABELS[effective.source]}</small>
              </>
            ) : (
              <span className="illustration-scope-none">{'적용된 기본 프리셋 없음'}</span>
            )}
          </span>
          {selectedId && (
            <button
              type="button"
              className="secondary illustration-scope-clear"
              disabled={busy || dirty}
              onClick={onChooseClear}
            >
              <RotateCcw size={15} aria-hidden="true" />
              {target === 'global' ? '기본값 해제' : '상위 설정 따르기'}
            </button>
          )}
        </div>
      </div>
    </>
  );
}
