import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { readerEndpoints } from '#contracts';
import type { ReaderNavigationItem } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { ReaderEditingContext } from './ReaderEditingContext.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { CheckIcon, HelperIcon } from '../../ui/ui-icons.js';
import { useAction } from '../../lib/useAction.js';

export function SceneTitleEditor({
  item,
  onClose,
}: {
  item: ReaderNavigationItem;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(item.title ?? '');
  const [discard, setDiscard] = useState(false);
  const saveAction = useAction();
  const suggestAction = useAction();
  const suggestAbortRef = useRef<AbortController | null>(null);
  const busy = saveAction.busy || suggestAction.busy;
  const error = saveAction.error ?? suggestAction.error;
  const dirty = title !== (item.title ?? '');
  const registerEditing = useContext(ReaderEditingContext);
  useEffect(
    () => () => {
      suggestAbortRef.current?.abort();
      suggestAbortRef.current = null;
    },
    []
  );
  useLayoutEffect(() => {
    if (!dirty && !busy) return;
    const id = `scene-title:${item.id}`;
    registerEditing(id, true);
    return () => registerEditing(id, false);
  }, [dirty, busy, item.id, registerEditing]);
  function cancelSuggest() {
    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;
    suggestAction.reset();
  }
  async function save() {
    cancelSuggest();
    const ok = await saveAction.run(
      async () => {
        await callEndpoint(readerEndpoints.updateSceneTitle, {
          sourceId: item.id,
          title,
          expectedTitle: item.title ?? '',
        });
        onClose();
        return true;
      },
      { rethrow: true }
    );
    return ok === true;
  }
  async function suggest() {
    saveAction.reset();
    suggestAbortRef.current?.abort();
    const controller = new AbortController();
    suggestAbortRef.current = controller;
    await suggestAction.run(async () => {
      try {
        const result = await callEndpoint(
          readerEndpoints.suggestSceneTitle,
          { sourceId: item.id },
          controller.signal
        );
        if (!controller.signal.aborted) setTitle(result.title);
      } catch (caught) {
        if (controller.signal.aborted) return;
        throw caught;
      } finally {
        if (suggestAbortRef.current === controller) suggestAbortRef.current = null;
      }
    });
  }
  return (
    <>
      <Dialog
        open={discard}
        title={'저장하지 않은 장면 이름'}
        variant="confirmation"
        role="alertdialog"
        onClose={() => {
          if (!saveAction.isRunning() && !suggestAction.isRunning()) setDiscard(false);
        }}
      >
        <p>{'저장하지 않은 장면 이름을 버릴까요?'}</p>
        <DraftDiscardActions
          open={discard}
          disabled={busy}
          discardLabel={'초안 버리고 닫기'}
          saveLabel={'저장하고 닫기'}
          onContinue={() => setDiscard(false)}
          onDiscard={onClose}
          onSave={save}
        />
      </Dialog>
      <Dialog
        open
        title={'장면 이름'}
        onClose={() => {
          if (saveAction.isRunning()) return;
          if (suggestAction.isRunning()) cancelSuggest();
          if (dirty) setDiscard(true);
          else onClose();
        }}
      >
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            try {
              await save();
            } catch {}
          }}
        >
          <fieldset disabled={saveAction.busy}>
            <label>
              <span className="sr-only">{'장면 이름'}</span>
              <input
                value={title}
                maxLength={200}
                placeholder={item.label}
                disabled={busy}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <div className="form-actions">
              <button
                type="button"
                className="secondary"
                disabled={saveAction.busy}
                aria-busy={suggestAction.busy}
                onClick={() => {
                  if (suggestAction.busy) cancelSuggest();
                  else void suggest();
                }}
              >
                <HelperIcon size={16} aria-hidden="true" />
                {suggestAction.busy ? '추천 취소' : '제목 추천'}
              </button>
              <SaveButton
                icon={CheckIcon}
                label={'이름 저장'}
                disabled={!dirty || busy}
                aria-busy={saveAction.busy}
              />
            </div>
          </fieldset>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </form>
      </Dialog>
    </>
  );
}
