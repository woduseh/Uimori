import { useState } from 'react';
import { readerEndpoints } from '#contracts';
import type { ReaderNavigationItem } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { useReaderEditing } from './ReaderEditingContext.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { CheckIcon } from '../../ui/ui-icons.js';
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
  const { busy, error } = saveAction;
  const dirty = title !== (item.title ?? '');
  useReaderEditing(`scene-title:${item.id}`, dirty || busy);
  async function save() {
    const ok = await saveAction.run(
      async () => {
        await callEndpoint(readerEndpoints.updateSceneTitle, {
          sourceId: item.id,
          title,
        });
        onClose();
        return true;
      },
      { rethrow: true }
    );
    return ok === true;
  }
  return (
    <>
      <Dialog
        open={discard}
        title={'저장하지 않은 장면 이름'}
        variant="confirmation"
        role="alertdialog"
        onClose={() => {
          if (!saveAction.isRunning()) setDiscard(false);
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
          <fieldset disabled={busy}>
            <label>
              <span className="sr-only">{'장면 이름'}</span>
              <input
                value={title}
                maxLength={200}
                placeholder={item.label}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <div className="form-actions">
              <SaveButton
                icon={CheckIcon}
                label={'이름 저장'}
                disabled={!dirty || busy}
                aria-busy={busy}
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
