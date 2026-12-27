import { useMemo, useState } from 'react';
import {
  defaultWorkValues,
  normalizeWorkValues,
  type WorkField,
  type WorkValues,
} from '../../../core/work-fields.js';
import { ResetIcon } from '../../ui/ui-icons.js';
import { WorkControlFields } from '../story/WorkControlFields.js';

export function NativeWorkControlsPreview({ controls }: { controls: readonly WorkField[] }) {
  const [previewValues, setPreviewValues] = useState<WorkValues>({});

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
          </div>
          {controls.length > 0 && (
            <button
              type="button"
              className="ghost studio-preview-reset"
              onClick={() => setPreviewValues({})}
            >
              <ResetIcon size={14} aria-hidden="true" />
              {'초기화'}
            </button>
          )}
        </div>

        <div className="studio-preview-stage">
          {controls.length === 0 ? (
            <p className="entity-helper-text">
              {'장르나 분위기처럼 독자가 고를 항목을 추가해 보세요.'}
            </p>
          ) : (
            <WorkControlFields
              fields={controls}
              values={resolvedPreviewValues}
              onChange={(id, val) => setPreviewValues((prev) => ({ ...prev, [id]: val }))}
            />
          )}
        </div>
      </div>
    </aside>
  );
}
