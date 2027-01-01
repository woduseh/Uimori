import type { ReactNode, RefObject, SetStateAction } from 'react';
import type { Library, LibraryConnection, ProviderProtocol } from '../../../core/product.js';
import { SettingsDetail } from '../settings/SettingsDetail.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { AddIcon, ConnectionIcon, ModelIcon, SearchIcon } from '../../ui/ui-icons.js';
import { ProviderConnectionForm } from './ProviderConnectionForm.js';
import { ProviderTemplatePicker } from './ProviderConnectionsSection.js';
import { ProviderModelForm } from './ProviderModelForm.js';
import type { ConnectionDraft, ProviderEditorState } from './provider-editor-state.js';
import type { ModelDraft } from './provider-model-draft.js';
import { SegmentedButtons } from '../../ui/SegmentedControl.js';
import { EmptyState } from '../../ui/EmptyState.js';

export type ProviderScreen = 'models' | 'connections' | 'providers' | 'connection' | 'model';

export function ProviderDiscardDialog({
  discard,
  busy,
  onClose,
  onSave,
  onContinue,
  onDiscard,
}: {
  discard?: { kind: 'connection' | 'model'; proceed: () => void };
  busy: boolean;
  onClose: () => void;
  onSave: () => Promise<boolean>;
  onContinue: () => void;
  onDiscard: () => void;
}) {
  return (
    <Dialog
      open={!!discard}
      role="alertdialog"
      title={'편집 중인 초안 확인'}
      variant="confirmation"
      onClose={onClose}
    >
      {discard && (
        <>
          <strong>{`저장하지 않은 ${String(discard.kind) === 'connection' ? '프로바이더' : '모델'} 초안이 있어요`}</strong>
          <p>{'다른 항목을 편집하면 현재 초안이 교체돼요.'}</p>
          <DraftDiscardActions
            disabled={busy}
            onSave={onSave}
            onContinue={onContinue}
            onDiscard={onDiscard}
            discardLabel={'초안 버리고 계속'}
          />
        </>
      )}
    </Dialog>
  );
}

export function ProviderWorkspaceHeader({
  headingRef,
  screen,
  busy,
  query,
  onQueryChange,
  connectionsCount,
  modelsCount,
  connectionDirty,
  connectionTitle,
  modelDirty,
  modelTitle,
  onNavigate,
  onNewConnection,
  onNewModel,
}: {
  headingRef: RefObject<HTMLDivElement | null>;
  screen: ProviderScreen;
  busy: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  connectionsCount: number;
  modelsCount: number;
  connectionDirty: boolean;
  connectionTitle: string;
  modelDirty: boolean;
  modelTitle: string;
  onNavigate: (screen: ProviderScreen) => void;
  onNewConnection: () => void;
  onNewModel: () => void;
}) {
  const connectionsActive = ['connections', 'connection', 'providers'].includes(screen);
  const modelsActive = screen === 'models' || screen === 'model';

  return (
    <>
      <div className="provider-workspace-heading" ref={headingRef} tabIndex={-1}>
        <SegmentedButtons
          label={'프로바이더와 모델 등록 화면'}
          value={connectionsActive ? 'connections' : modelsActive ? 'models' : ''}
          disabled={busy}
          options={[
            {
              value: 'connections',
              label: '프로바이더 관리',
              content: '프로바이더',
              icon: ConnectionIcon,
            },
            { value: 'models', label: '모델 프리셋', icon: ModelIcon },
          ]}
          onChange={onNavigate}
        />
      </div>
      {(screen === 'models' || screen === 'connections') && (
        <>
          {(screen === 'models' ? modelsCount : connectionsCount) > 0 && (
            <div className="provider-toolbar">
              <label className="provider-search">
                <SearchIcon size={18} aria-hidden="true" />
                <input
                  type="search"
                  aria-label={'프로바이더와 모델 검색'}
                  placeholder={'프로바이더, 프리셋, 모델 ID 검색'}
                  value={query}
                  onChange={(event) => onQueryChange(event.target.value)}
                />
              </label>
              <div className="provider-actions">
                <button
                  type="button"
                  className="primary"
                  aria-label={screen === 'connections' ? '새 프로바이더 입력' : '새 모델 입력'}
                  disabled={busy}
                  onClick={() => (screen === 'connections' ? onNewConnection() : onNewModel())}
                >
                  <AddIcon size={18} aria-hidden="true" />
                  <span>{screen === 'connections' ? '프로바이더 추가' : '모델 추가'}</span>
                </button>
              </div>
            </div>
          )}
          {screen === 'connections' && connectionDirty && (
            <button
              type="button"
              className="provider-resume secondary"
              disabled={busy}
              onClick={() => onNavigate('connection')}
            >
              {`프로바이더 편집 이어 하기: ${connectionTitle || '이름 없는 초안'}`}
            </button>
          )}
          {screen === 'models' && modelDirty && (
            <button
              type="button"
              className="provider-resume secondary"
              disabled={busy}
              onClick={() => onNavigate('model')}
            >
              {`모델 편집 이어 하기: ${modelTitle || '이름 없는 초안'}`}
            </button>
          )}
          {!connectionsCount && (
            <EmptyState
              icon={ConnectionIcon}
              headingLevel={4}
              title={'첫 프로바이더를 준비해요'}
              actions={
                <button type="button" disabled={busy} onClick={onNewConnection}>
                  <AddIcon size={18} aria-hidden="true" />
                  {'프로바이더 추가'}
                </button>
              }
            />
          )}
          {connectionsCount > 0 && !modelsCount && screen === 'models' && (
            <EmptyState
              icon={ModelIcon}
              headingLevel={4}
              title={'사용할 모델을 등록해요'}
              actions={
                <button type="button" disabled={busy} onClick={onNewModel}>
                  <AddIcon size={18} aria-hidden="true" />
                  {'새 모델 입력'}
                </button>
              }
            />
          )}
        </>
      )}
    </>
  );
}

export function ProviderDetailDrawer({
  open,
  screen,
  detailTitle,
  busy,
  testMode,
  drafts,
  library,
  connectionDeleted,
  modelDeleted,
  operation,
  operationBusy,
  modelSection,
  onModelSectionChange,
  connectionFormRef,
  modelFormRef,
  onNavigate,
  onOpenAgents,
  onStartProvider,
  onConnectionChange,
  onUploadBusy,
  onSubmitConnection,
  onModelChange,
  onSubmitModel,
  onRefreshCatalog,
  connectionDeleteAction,
  modelDeleteAction,
  assignPrimaryRoles,
}: {
  open: boolean;
  screen: ProviderScreen;
  detailTitle: string;
  busy: boolean;
  testMode: boolean;
  drafts: ProviderEditorState;
  library: Library;
  connectionDeleted: boolean;
  modelDeleted: boolean;
  operation: 'connection-save' | 'model-save' | 'other' | null;
  operationBusy: boolean;
  modelSection: 'basic' | 'advanced';
  onModelSectionChange: (section: 'basic' | 'advanced') => void;
  connectionFormRef: RefObject<HTMLFormElement | null>;
  modelFormRef: RefObject<HTMLFormElement | null>;
  onNavigate: (screen: ProviderScreen) => void;
  onOpenAgents?: () => void;
  onStartProvider: (protocol: ProviderProtocol) => void;
  onConnectionChange: (update: SetStateAction<ConnectionDraft>) => void;
  onUploadBusy: (busy: boolean) => void;
  onSubmitConnection: (leave?: boolean) => Promise<boolean>;
  onModelChange: (update: SetStateAction<ModelDraft>) => void;
  onSubmitModel: (leave?: boolean) => Promise<boolean>;
  onRefreshCatalog: (item: LibraryConnection) => void;
  connectionDeleteAction: ReactNode;
  modelDeleteAction: ReactNode;
  assignPrimaryRoles?: {
    checked: boolean;
    disabled: boolean;
    label: string;
    description: string;
    onChange: (checked: boolean) => void;
  };
}) {
  return (
    <SettingsDetail
      open={open}
      detailKey={screen}
      location={['프로바이더와 모델', detailTitle]}
      backDisabled={busy}
      onBack={() => onNavigate(screen === 'model' ? 'models' : 'connections')}
    >
      {screen === 'providers' && (
        <ProviderTemplatePicker busy={busy} testMode={testMode} onStartProvider={onStartProvider} />
      )}
      <ProviderConnectionForm
        testMode={testMode}
        hidden={screen !== 'connection'}
        draft={drafts.connection}
        models={library.models}
        deleted={connectionDeleted}
        busy={busy}
        saving={operation === 'connection-save'}
        operationBusy={operationBusy}
        formRef={connectionFormRef}
        onChange={onConnectionChange}
        onUploadBusy={onUploadBusy}
        onSubmit={onSubmitConnection}
        onDone={() => onNavigate('connections')}
        onOpenAgents={onOpenAgents}
        deleteAction={connectionDeleteAction}
      />
      <ProviderModelForm
        hidden={screen !== 'model'}
        draft={drafts.model}
        modelConnections={library.connections}
        deleted={modelDeleted}
        busy={busy}
        saving={operation === 'model-save'}
        modelSection={modelSection}
        onSectionChange={onModelSectionChange}
        formRef={modelFormRef}
        onChange={onModelChange}
        onSubmit={onSubmitModel}
        onDone={() => onNavigate('models')}
        onCatalog={onRefreshCatalog}
        deleteAction={modelDeleteAction}
        assignPrimaryRoles={assignPrimaryRoles}
      />
    </SettingsDetail>
  );
}
