import {
  AddIcon,
  DeleteIcon,
  ImageAddIcon,
  MoreIcon,
  ResetIcon,
  UploadIcon,
} from '../../ui/ui-icons.js';
import {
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
import { SegmentedControl } from '../../ui/SegmentedControl.js';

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
          <h3 data-setting="illustrationPresets">{'프리셋'}</h3>
          <span className="illustration-preset-count">{presetsCount}</span>
        </div>
        <div className="illustration-preset-list-actions">
          <button
            type="button"
            className="primary illustration-preset-new"
            aria-label={'새 삽화 프리셋'}
            title={'새 삽화 프리셋'}
            disabled={busy || dirty}
            onClick={onNewPreset}
          >
            <AddIcon size={16} aria-hidden="true" />
            <span>{'새 프리셋'}</span>
          </button>
          <button
            type="button"
            className="secondary illustration-import-btn"
            aria-label={'이미지에서 화풍 추출'}
            title={'이미지에서 화풍 추출'}
            disabled={busy || dirty}
            onClick={onClickMetaImport}
          >
            <ImageAddIcon size={16} aria-hidden="true" />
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
            <UploadIcon size={16} aria-hidden="true" />
            <span className="illustration-action-label">{'가져오기'}</span>
          </button>
          <ActionMenu label={'프리셋 목록 관리 메뉴'} icon={MoreIcon}>
            {preferences.presetOrder.length > 0 && (
              <div className="action-menu-group">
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
                  <ResetIcon size={16} aria-hidden="true" />
                  {'순서 초기화'}
                </button>
              </div>
            )}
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
                  <ResetIcon size={16} aria-hidden="true" />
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
                      "내장 '기본' 프리셋을 숨겼어요."
                    )
                  }
                >
                  <DeleteIcon size={16} aria-hidden="true" />
                  {"내장 '기본' 프리셋 제거"}
                </button>
              )}
            </div>
          </ActionMenu>
        </div>
      </div>

      <div className="illustration-scope-bar">
        {scope.botId || scope.chatId ? (
          <SegmentedControl
            label={'삽화 프리셋 적용 범위'}
            size="compact"
            value={target}
            disabled={busy}
            options={[
              { value: 'global' as const, label: '전체 기본값' },
              ...(scope.botId ? [{ value: 'bot' as const, label: '현재 봇' }] : []),
              ...(scope.chatId ? [{ value: 'chat' as const, label: '현재 채팅' }] : []),
            ]}
            onChange={onTargetChange}
          />
        ) : (
          <span className="illustration-scope-static">{'전체 기본값'}</span>
        )}
        <div className="illustration-scope-status">
          <span className="illustration-scope-effective">
            {effective.preset ? (
              <>
                <span className="illustration-scope-label">
                  {effective.source === target ? '적용' : '현재 적용'}
                </span>
                <strong>{illustrationPresetTitle(effective.preset)}</strong>
                {effective.source !== target && (
                  <small>{SCOPE_SOURCE_LABELS[effective.source]}</small>
                )}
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
              <ResetIcon size={16} aria-hidden="true" />
              {target === 'global' ? '기본값 해제' : '상위 설정 따르기'}
            </button>
          )}
        </div>
      </div>
    </>
  );
}
