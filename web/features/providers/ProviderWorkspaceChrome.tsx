import type { ReactNode, RefObject, SetStateAction } from 'react';
import type { Library, LibraryConnection, ProviderProtocol } from '../../../core/product.js';
import { SettingsDetail } from '../settings/SettingsDetail.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { IconButton } from '../../ui/IconButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  AddIcon,
  ConnectionIcon,
  ModelIcon,
  RefreshIcon,
  SearchIcon,
  SettingsIcon,
} from '../../ui/ui-icons.js';
import { JevProviderSettings } from './JevProviderSettings.js';
import { ProviderConnectionForm } from './ProviderConnectionForm.js';
import { ProviderTemplatePicker } from './ProviderConnectionsSection.js';
import { ProviderModelForm } from './ProviderModelForm.js';
import type { ConnectionDraft, ProviderEditorState } from './provider-editor-state.js';
import type { ModelDraft } from './provider-model-draft.js';
import { SegmentedButtons } from '../../ui/SegmentedControl.js';
import { EmptyState } from '../../ui/EmptyState.js';

export type ProviderScreen =
  | 'roles'
  | 'models'
  | 'connections'
  | 'providers'
  | 'connection'
  | 'model'
  | 'jev';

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
  jevReturn,
  busy,
  jevListError,
  onRefetchJev,
  query,
  onQueryChange,
  connectionsCount,
  modelsCount,
  hasJev,
  jevDirty,
  connectionDirty,
  connectionTitle,
  modelDirty,
  modelTitle,
  onNavigate,
  onNewConnection,
  onNewModel,
  onOpenJev,
}: {
  headingRef: RefObject<HTMLDivElement | null>;
  screen: ProviderScreen;
  jevReturn: 'models' | 'connections';
  busy: boolean;
  jevListError: boolean;
  onRefetchJev: () => void;
  query: string;
  onQueryChange: (value: string) => void;
  connectionsCount: number;
  modelsCount: number;
  hasJev: boolean;
  jevDirty: boolean;
  connectionDirty: boolean;
  connectionTitle: string;
  modelDirty: boolean;
  modelTitle: string;
  onNavigate: (screen: ProviderScreen) => void;
  onNewConnection: () => void;
  onNewModel: () => void;
  onOpenJev: () => void;
}) {
  const rolesActive = screen === 'roles';
  const connectionsActive =
    ['connections', 'connection', 'providers'].includes(screen) ||
    (screen === 'jev' && jevReturn === 'connections');
  const modelsActive =
    screen === 'models' || screen === 'model' || (screen === 'jev' && jevReturn === 'models');

  return (
    <>
      <div className="provider-workspace-heading" ref={headingRef} tabIndex={-1}>
        <SegmentedButtons
          label={'모델과 프로바이더 화면'}
          value={
            rolesActive ? 'roles' : connectionsActive ? 'connections' : modelsActive ? 'models' : ''
          }
          disabled={busy}
          options={[
            { value: 'roles', label: '역할별 모델', icon: SettingsIcon },
            { value: 'models', label: '모델 프리셋', icon: ModelIcon },
            {
              value: 'connections',
              label: '프로바이더 관리',
              content: '프로바이더',
              icon: ConnectionIcon,
            },
          ]}
          onChange={onNavigate}
        />
      </div>
      {jevListError && (
        <NoticeBanner
          tone="error"
          actions={
            <IconButton
              label={'TypeSafe AI 등록 상태 다시 불러오기'}
              icon={RefreshIcon}
              disabled={busy}
              onClick={onRefetchJev}
            />
          }
        >
          {'TypeSafe AI 등록 상태를 확인하지 못했어요.'}
        </NoticeBanner>
      )}
      {(screen === 'models' || screen === 'connections') && (
        <>
          {((screen === 'models' ? modelsCount : connectionsCount) > 0 || hasJev) && (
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
          {jevDirty && (
            <button
              type="button"
              className="provider-resume secondary"
              disabled={busy}
              onClick={onOpenJev}
            >
              {'TypeSafe AI 편집 이어서'}
            </button>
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
          {!connectionsCount && !hasJev && (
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
          {connectionsCount > 0 && !modelsCount && !hasJev && screen === 'models' && (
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
  jevReturn,
  busy,
  testMode,
  drafts,
  library,
  connectionDeleted,
  modelDeleted,
  operation,
  operationBusy,
  showAssignAsMain,
  assignAsMain,
  onAssignAsMainChange,
  modelSection,
  onModelSectionChange,
  connectionFormRef,
  modelFormRef,
  jevSaveRef,
  onNavigate,
  onOpenJev,
  onStartProvider,
  onJevDirtyChange,
  onJevBusyChange,
  onConnectionChange,
  onUploadBusy,
  onSubmitConnection,
  onReloadConnection,
  onModelChange,
  onSubmitModel,
  onReloadModel,
  onRefreshCatalog,
  connectionDeleteAction,
  modelDeleteAction,
}: {
  open: boolean;
  screen: ProviderScreen;
  detailTitle: string;
  jevReturn: 'models' | 'connections';
  busy: boolean;
  testMode: boolean;
  drafts: ProviderEditorState;
  library: Library;
  connectionDeleted: boolean;
  modelDeleted: boolean;
  operation: 'connection-save' | 'model-save' | 'other' | null;
  operationBusy: boolean;
  showAssignAsMain: boolean;
  assignAsMain: boolean;
  onAssignAsMainChange: (checked: boolean) => void;
  modelSection: 'basic' | 'advanced';
  onModelSectionChange: (section: 'basic' | 'advanced') => void;
  connectionFormRef: RefObject<HTMLFormElement | null>;
  modelFormRef: RefObject<HTMLFormElement | null>;
  jevSaveRef: RefObject<(() => Promise<boolean>) | null>;
  onNavigate: (screen: ProviderScreen) => void;
  onOpenJev: (from?: 'models' | 'connections') => void;
  onStartProvider: (protocol: ProviderProtocol) => void;
  onJevDirtyChange: (dirty: boolean) => void;
  onJevBusyChange: (busy: boolean) => void;
  onConnectionChange: (update: SetStateAction<ConnectionDraft>) => void;
  onUploadBusy: (busy: boolean) => void;
  onSubmitConnection: (leave?: boolean) => Promise<boolean>;
  onReloadConnection: () => void;
  onModelChange: (update: SetStateAction<ModelDraft>) => void;
  onSubmitModel: (leave?: boolean) => Promise<boolean>;
  onReloadModel: () => void;
  onRefreshCatalog: (item: LibraryConnection) => void;
  connectionDeleteAction: ReactNode;
  modelDeleteAction: ReactNode;
}) {
  return (
    <SettingsDetail
      open={open}
      detailKey={screen}
      location={['모델과 프로바이더', detailTitle]}
      backDisabled={busy}
      onBack={() =>
        onNavigate(
          screen === 'jev'
            ? jevReturn
            : screen === 'model'
              ? 'models'
              : screen === 'providers' && library.connections.length === 0
                ? 'connections'
                : 'connections'
        )
      }
    >
      {screen === 'providers' && (
        <ProviderTemplatePicker
          busy={busy}
          testMode={testMode}
          onOpenJev={() => onOpenJev()}
          onStartProvider={onStartProvider}
        />
      )}
      <JevProviderSettings
        onSaveHandlerChange={(handler) => {
          jevSaveRef.current = handler;
        }}
        active={screen === 'jev'}
        view={jevReturn === 'models' ? 'model' : 'connection'}
        onConnectionOpen={() => onOpenJev('connections')}
        onDirtyChange={onJevDirtyChange}
        onBusyChange={onJevBusyChange}
      />
      <ProviderConnectionForm
        testMode={testMode}
        hidden={screen !== 'connection'}
        draft={drafts.connection}
        connections={library.connections}
        models={library.models}
        conflict={drafts.conflict === 'connection'}
        deleted={connectionDeleted}
        busy={busy}
        saving={operation === 'connection-save'}
        operationBusy={operationBusy}
        formRef={connectionFormRef}
        onChange={onConnectionChange}
        onUploadBusy={onUploadBusy}
        onSubmit={onSubmitConnection}
        onReload={onReloadConnection}
        onDone={() => onNavigate('connections')}
        deleteAction={connectionDeleteAction}
      />
      <ProviderModelForm
        hidden={screen !== 'model'}
        draft={drafts.model}
        models={library.models}
        modelConnections={library.connections}
        conflict={drafts.conflict === 'model'}
        deleted={modelDeleted}
        busy={busy}
        saving={operation === 'model-save'}
        showAssignAsMain={showAssignAsMain}
        assignAsMain={assignAsMain}
        onAssignAsMainChange={onAssignAsMainChange}
        modelSection={modelSection}
        onSectionChange={onModelSectionChange}
        formRef={modelFormRef}
        onChange={onModelChange}
        onSubmit={onSubmitModel}
        onReload={onReloadModel}
        onDone={() => onNavigate('models')}
        onCatalog={onRefreshCatalog}
        deleteAction={modelDeleteAction}
      />
    </SettingsDetail>
  );
}
