import { useMemo, useState } from 'react';
import {
  defaultWorkValues,
  normalizeWorkValues,
  type NativeWorkStartSetup,
  type WorkField,
  type WorkValues,
} from '../../../core/work-fields.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { ResetIcon } from '../../ui/ui-icons.js';
import { WorkControlFields } from '../story/WorkControlFields.js';
import { WorkSetupSection } from '../story/WorkSetupSection.js';

export function NativeWorkControlsPreview({
  controls,
  startSetup,
  disabled,
  onEnableWizard,
}: {
  controls: readonly WorkField[];
  startSetup?: NativeWorkStartSetup;
  disabled: boolean;
  onEnableWizard: () => void;
}) {
  const [previewMode, setPreviewMode] = useState<'sidepanel' | 'wizard'>('sidepanel');
  const [previewValues, setPreviewValues] = useState<WorkValues>({});
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);

  const resolvedPreviewValues = useMemo(
    () => normalizeWorkValues(controls, previewValues, { base: defaultWorkValues(controls) }),
    [controls, previewValues]
  );

  return (
    <aside
      className="studio-preview-rail"
      aria-label="작품 옵션 실시간 미리보기"
      data-testid="controls-live-preview"
    >
      <div className="studio-preview-card">
        <div className="studio-preview-card-head">
          <div className="studio-preview-card-title">
            <span className="studio-preview-kicker">{'실시간 미리보기'}</span>
            <span className="studio-preview-sub">
              {'저장 데이터를 바꾸지 않고 직접 조작해 볼 수 있어요.'}
            </span>
          </div>
          {controls.length > 0 && (
            <button
              type="button"
              className="ghost studio-preview-reset"
              onClick={() => {
                setPreviewValues({});
                setPreviewNotice(null);
              }}
            >
              <ResetIcon size={14} aria-hidden="true" />
              {'초기화'}
            </button>
          )}
        </div>

        <SegmentedControl<'sidepanel' | 'wizard'>
          label="미리보기 화면 전환"
          size="compact"
          fullWidth
          value={previewMode}
          options={[
            { value: 'sidepanel', label: '사이드패널 미리보기' },
            { value: 'wizard', label: '시작 위저드 미리보기' },
          ]}
          onChange={(mode) => {
            setPreviewMode(mode);
            setPreviewNotice(null);
          }}
        />

        <div className="studio-preview-stage">
          {controls.length === 0 ? (
            <p className="entity-helper-text">
              {'왼쪽에서 옵션을 추가하면 독자에게 보이는 실제 선택 UI가 이곳에 바로 나타나요.'}
            </p>
          ) : previewMode === 'sidepanel' ? (
            <WorkControlFields
              fields={controls}
              values={resolvedPreviewValues}
              onChange={(id, val) => {
                setPreviewValues((prev) => ({ ...prev, [id]: val }));
                setPreviewNotice(null);
              }}
            />
          ) : startSetup ? (
            <>
              <WorkSetupSection
                controls={controls}
                startSetup={startSetup}
                values={resolvedPreviewValues}
                disabled={false}
                onChangeValue={(id, val) => {
                  setPreviewValues((prev) => ({ ...prev, [id]: val }));
                  setPreviewNotice(null);
                }}
                onApplyPreset={(preset, nextValues) => {
                  setPreviewValues(nextValues);
                  setPreviewNotice(`‘${preset.title}’ 시드를 미리보기에 적용했어요.`);
                }}
                onBlankStart={() => {
                  setPreviewNotice('백지 시작 버튼 동작을 확인했어요.');
                }}
              />
              {previewNotice && (
                <p className="studio-preview-feedback" role="status">
                  {previewNotice}
                </p>
              )}
            </>
          ) : (
            <div className="studio-preview-empty-wizard">
              <p className="entity-helper-text">
                {
                  '시작 설정 위저드가 꺼져 있어요. 켜면 새 채팅 시작 화면에 추천 시드와 옵션을 함께 보여 줘요.'
                }
              </p>
              <button
                type="button"
                className="secondary"
                disabled={disabled}
                onClick={onEnableWizard}
              >
                {'시작 위저드 켜기'}
              </button>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
