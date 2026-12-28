import {
  useId,
  useState,
  type ReactNode,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import type { LibraryConnection, ModelPreset } from '../../../core/product.js';
import { modelHints } from '../../../core/model-hints.js';
import { ProviderCatalogPicker } from './ProviderCatalogPicker.js';
import { useConnectionCatalog } from './connection-catalog.js';
import { ProviderModelFields } from './ProviderModelFields.js';
import { selectModelConnection, type ModelDraft } from './provider-model-draft.js';
import type { ProviderEditorState } from './provider-editor-state.js';
import { IconButton } from '../../ui/IconButton.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { CloseIcon } from '../../ui/ui-icons.js';

type Props = {
  hidden: boolean;
  draft: ProviderEditorState['model'];
  models: ModelPreset[];
  modelConnections: LibraryConnection[];
  conflict: boolean;
  deleted: boolean;
  busy: boolean;
  saving: boolean;
  modelSection: 'basic' | 'advanced';
  onSectionChange: (section: 'basic' | 'advanced') => void;
  formRef: RefObject<HTMLFormElement | null>;
  onChange: Dispatch<SetStateAction<ModelDraft>>;
  onSubmit: () => Promise<boolean>;
  onReload: () => void;
  onDone: () => void;
  onCatalog: (connection: LibraryConnection) => void;
  deleteAction: ReactNode;
  assignPrimaryRoles?: {
    checked: boolean;
    disabled: boolean;
    label: string;
    description: string;
    onChange: (checked: boolean) => void;
  };
};
export function ProviderModelForm({
  hidden,
  draft,
  models,
  modelConnections,
  conflict,
  deleted,
  busy,
  saving,
  modelSection,
  onSectionChange,
  formRef,
  onChange,
  onSubmit,
  onReload,
  onDone,
  onCatalog,
  deleteAction,
  assignPrimaryRoles,
}: Props) {
  const [pricingOpenSignal, setPricingOpenSignal] = useState(0);
  const assignRolesHintId = useId();
  const { value: model, editing: editingModel, baseline: modelBaseline } = draft;
  const { connection: chosen, ...catalogState } = useConnectionCatalog(
    modelConnections.find((connection) => connection.id === model.connectionRef),
    !hidden
  );
  const savedModel = editingModel && models.find((item) => item.id === editingModel.id);
  const staleModel = !!savedModel && savedModel.revision !== editingModel?.revision;
  const reloadButton = editingModel && (
    <button
      type="button"
      className="secondary"
      disabled={busy}
      onClick={() => {
        onReload();
      }}
    >
      {'최신 모델 설정 불러오기'}
    </button>
  );
  return (
    <form
      hidden={hidden}
      ref={formRef}
      className="editor-grid provider-management-form"
      aria-label={'모델 편집 양식'}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit();
      }}
    >
      {editingModel && (
        <h3 className="full">
          {'모델 프리셋 수정'}
          {JSON.stringify(model) !== modelBaseline && (
            <small className="provider-heading-status">{'미저장 변경'}</small>
          )}
        </h3>
      )}
      {deleted ? (
        <NoticeBanner tone="error" className="full">
          {'이 모델은 다른 화면에서 삭제됐어요. 입력한 내용은 이 화면에 남아 있어요.'}
        </NoticeBanner>
      ) : conflict ? (
        <NoticeBanner tone="error" className="full" actions={reloadButton}>
          {'모델이 변경됐어요. 최신 설정을 불러와 주세요.'}
        </NoticeBanner>
      ) : (
        staleModel && (
          <div className="provider-draft-note full">
            <p>{'모델이 변경됐어요.'}</p>
            {reloadButton}
          </div>
        )
      )}
      <div className="provider-model-tabs full" aria-label={'모델 편집 항목'}>
        {(['basic', 'advanced'] as const).map((section, index) => (
          <button
            type="button"
            className={modelSection === section ? 'selected' : 'secondary'}
            aria-pressed={modelSection === section}
            key={section}
            onClick={() => onSectionChange(section)}
          >
            {['기본', '고급'][index]}
          </button>
        ))}
      </div>
      <fieldset className="editor-fields full" disabled={busy}>
        <div className="provider-model-section full" hidden={modelSection !== 'basic'}>
          <h4 className="provider-field-heading full">{'모델 선택'}</h4>
          <label className="full">
            {'모델 프리셋 이름'}
            <input
              aria-label={'모델 프리셋 이름'}
              required
              maxLength={160}
              value={model.title}
              onChange={(event) => onChange({ ...model, title: event.target.value })}
            />
          </label>
          <label className="full">
            {'프로바이더'}
            <select
              aria-label={'프로바이더'}
              required
              value={model.connectionRef}
              onChange={(event) => {
                const item = modelConnections.find((item) => item.id === event.target.value);
                if (item) onChange((value) => selectModelConnection(value, item));
                else onChange({ ...model, connectionRef: '' });
              }}
            >
              <option value="">{'프로바이더 선택'}</option>
              {model.connectionRef && !chosen && (
                <option value={model.connectionRef} disabled>
                  {'프로바이더 확인 필요'}
                </option>
              )}
              {modelConnections.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                  {item.enabled ? '' : ', 비활성'}
                </option>
              ))}
            </select>
          </label>
          {chosen && !chosen.enabled && (
            <p className="provider-draft-note full">
              {'비활성 프로바이더를 사용하는 모델은 새로 실행할 수 없어요.'}
            </p>
          )}
          <ProviderCatalogPicker
            key={chosen?.id}
            connection={chosen}
            selectedId={model.modelId}
            busy={busy}
            catalogState={catalogState}
            onRefresh={onCatalog}
            onChoose={(item) =>
              onChange((current) => {
                const hints = chosen ? modelHints(chosen, item.id, current.modelFamily) : undefined;
                return {
                  ...current,
                  modelId: item.id,
                  title:
                    !current.title ||
                    current.title === current.modelId ||
                    current.title ===
                      chosen?.catalog.find((entry) => entry.id === current.modelId)?.name
                      ? item.name
                      : current.title,
                  ...(hints?.maxOutputTokens !== undefined
                    ? { maxOutputTokens: String(hints.maxOutputTokens) }
                    : {}),
                  ...(hints?.inputTokenLimit !== undefined
                    ? { inputTokenLimit: String(hints.inputTokenLimit) }
                    : {}),
                };
              })
            }
          />
        </div>
        <ProviderModelFields
          section={modelSection}
          session={`${editingModel?.id ?? ''}:${modelBaseline}`}
          value={model}
          onChange={onChange}
          connection={chosen}
          pricingOpenSignal={pricingOpenSignal}
          onOpenPricing={() => {
            onSectionChange('advanced');
            setPricingOpenSignal((count) => count + 1);
          }}
        />
      </fieldset>
      {!editingModel && assignPrimaryRoles && (
        <label className="provider-assign-roles full">
          <SelectionCheckbox
            checked={assignPrimaryRoles.checked}
            disabled={busy || assignPrimaryRoles.disabled}
            aria-describedby={assignRolesHintId}
            onChange={(event) => assignPrimaryRoles.onChange(event.target.checked)}
          />
          <span className="provider-assign-roles-copy">
            <span>{assignPrimaryRoles.label}</span>
            <small id={assignRolesHintId}>{assignPrimaryRoles.description}</small>
          </span>
        </label>
      )}
      <div className="provider-actions full provider-save-actions provider-model-save-actions">
        {editingModel && deleteAction}
        <IconButton
          icon={CloseIcon}
          label={'모델 편집 끝내기'}
          disabled={busy}
          onClick={() => onDone()}
        />
        <SaveButton
          label={editingModel ? '모델 변경 저장' : '모델 프리셋 등록'}
          text={editingModel ? '저장' : '등록'}
          disabled={busy || !chosen}
          aria-busy={saving}
        />
      </div>
    </form>
  );
}
