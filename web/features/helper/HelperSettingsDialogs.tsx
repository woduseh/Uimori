import { helperEndpoints } from '#contracts';
import { HELPER_PERSONA_MAX_CHARS } from '../../../core/content-limits.js';
import type { HelperConversation } from '../../../core/helper.js';
import type { Library } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { formatNumber } from '../../lib/format.js';
import { HelperModelPicker } from './HelperModelPicker.js';
import { UI_HELPER_PERSONA } from './helper-persona.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SaveButton } from '../../ui/SaveButton.js';
import type {
  HelperPanelAction,
  HelperPanelDialog,
  HelperPersonaDraft,
} from './helper-panel-reducer.js';

export function HelperSettingsDialogs({
  open,
  ready,
  scopeKey,
  conversation,
  library,
  dialog,
  persona,
  error,
  dispatch,
  onConversationUpdated,
  onModelSettings,
}: {
  open: boolean;
  ready: boolean;
  scopeKey: string;
  conversation: HelperConversation | null;
  library: Library | null;
  dialog: HelperPanelDialog;
  persona: HelperPersonaDraft;
  error: string | null;
  dispatch: (action: HelperPanelAction) => void;
  onConversationUpdated: (conversation: HelperConversation) => void;
  onModelSettings: () => void;
}) {
  const settingsOpen = open && dialog.kind === 'settings' && dialog.scopeKey === scopeKey;
  const savingPersona = dialog.kind === 'settings' ? dialog.saving : false;
  const discardSettingsOpen = settingsOpen && dialog.kind === 'settings' && dialog.confirmDiscard;
  const modelPickerOpen = open && dialog.kind === 'model-picker';

  return (
    <>
      {library && (
        <HelperModelPicker
          open={modelPickerOpen}
          library={library}
          onClose={() => dispatch({ type: 'CLOSE_DIALOG' })}
          onManage={() => {
            dispatch({ type: 'CLOSE_DIALOG' });
            onModelSettings();
          }}
          onSaved={(workspace) =>
            dispatch({
              type: 'SET_SAVED_MODEL',
              id: workspace.helperModel?.id,
              revision: workspace.revision,
            })
          }
        />
      )}
      <Dialog
        open={settingsOpen && !!conversation}
        title={'도우미 설정'}
        className="helper-settings"
        onClose={() => {
          if (savingPersona) return;
          if (conversation && persona.text !== conversation.persona)
            dispatch({ type: 'REQUEST_DISCARD_SETTINGS' });
          else dispatch({ type: 'CLOSE_DIALOG' });
        }}
      >
        {conversation && (
          <>
            <div className="helper-settings-body">
              <p className="helper-settings-lead">
                {'이 대화에서만 적용할 도우미의 말투와 성격을 자유롭게 적어요.'}
              </p>
              <section className="settings-group">
                <header className="settings-group-heading">
                  <h3>{'이 대화의 도우미 말투'}</h3>
                  <span className="helper-persona-count">
                    {`${formatNumber(persona.text.length)} / ${formatNumber(HELPER_PERSONA_MAX_CHARS)}자`}
                  </span>
                </header>
                <div className="settings-group-body helper-persona">
                  <div className="helper-persona-presets">
                    <button
                      type="button"
                      className="secondary"
                      disabled={savingPersona || persona.text === ''}
                      onClick={() =>
                        dispatch({
                          type: 'SET_PERSONA',
                          scopeKey,
                          persona: { ...persona, text: '' },
                        })
                      }
                    >
                      {'담백한 기본'}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={savingPersona}
                      onClick={() =>
                        dispatch({
                          type: 'SET_PERSONA',
                          scopeKey,
                          persona: { ...persona, text: UI_HELPER_PERSONA },
                        })
                      }
                    >
                      {'우이 프리셋 불러오기'}
                    </button>
                  </div>
                  <textarea
                    aria-label={'도우미 말투'}
                    value={persona.text}
                    maxLength={HELPER_PERSONA_MAX_CHARS}
                    onChange={(event) =>
                      dispatch({
                        type: 'SET_PERSONA',
                        scopeKey,
                        persona: { ...persona, text: event.target.value },
                      })
                    }
                    placeholder={'비워 두면 담백한 도우미로 응답해요.'}
                  />
                </div>
              </section>
              {persona.revision !== conversation.revision && (
                <p role="alert">
                  {'도우미 설정이 바뀌었어요.'}{' '}
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      dispatch({
                        type: 'SET_PERSONA',
                        scopeKey,
                        persona: { ...persona, revision: conversation.revision },
                      })
                    }
                  >
                    {'최신 설정을 확인했어요'}
                  </button>
                </p>
              )}
              {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
            </div>
            <div className="helper-settings-actions">
              {persona.text !== conversation.persona && (
                <span className="settings-sticky-status">{'저장하지 않은 변경이 있어요.'}</span>
              )}
              <SaveButton
                type="button"
                label={'도우미 설정 저장'}
                aria-busy={savingPersona}
                disabled={
                  !ready ||
                  savingPersona ||
                  persona.revision !== conversation.revision ||
                  persona.text === conversation.persona
                }
                onClick={() => {
                  if (!ready) return;
                  dispatch({ type: 'SET_SAVING_PERSONA', saving: true });
                  dispatch({ type: 'SET_SAVE_NOTICE', notice: null });
                  void callEndpoint(helperEndpoints.updateConversation, {
                    id: conversation.id,
                    persona: persona.text,
                  })
                    .then((value) => {
                      dispatch({ type: 'SET_SAVE_NOTICE', notice: '도우미 말투를 저장했어요.' });
                      onConversationUpdated(value);
                      dispatch({
                        type: 'SET_PERSONA',
                        scopeKey,
                        persona: {
                          text: value.persona,
                          revision: value.revision,
                        },
                      });
                    })
                    .catch((cause) =>
                      dispatch({ type: 'SET_ERROR', scopeKey, error: toUiMessage(cause) })
                    )
                    .finally(() => dispatch({ type: 'SET_SAVING_PERSONA', saving: false }));
                }}
              />
            </div>
          </>
        )}
      </Dialog>
      <Dialog
        open={discardSettingsOpen}
        title={'도우미 설정'}
        role="alertdialog"
        variant="confirmation"
        onClose={() => dispatch({ type: 'CANCEL_DISCARD_SETTINGS' })}
      >
        <p>{'저장하지 않은 말투가 사라져요.'}</p>
        <DraftDiscardActions
          open={discardSettingsOpen}
          onContinue={() => dispatch({ type: 'CANCEL_DISCARD_SETTINGS' })}
          onDiscard={() => {
            dispatch({ type: 'CLEAR_PERSONA', scopeKey });
            dispatch({ type: 'CLOSE_DIALOG' });
          }}
          discardLabel={'변경 내용 버리고 닫기'}
        />
      </Dialog>
    </>
  );
}
