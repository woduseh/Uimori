import { useContext, useLayoutEffect, useState } from 'react';
import type { ReaderNavigationItem } from '../core/types.js';
import { api } from './api.js';
import { Dialog } from './Dialog.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { ReaderEditingContext } from './Bookmarks.js';
import { SaveButton } from './SaveButton.js';
import { CheckIcon } from './ui-icons.js';
import { useAction } from './useAction.js';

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
  const registerEditing = useContext(ReaderEditingContext);
  useLayoutEffect(() => {
    if (!dirty && !busy) return;
    const id = `scene-title:${item.id}`;
    registerEditing(id, true);
    return () => registerEditing(id, false);
  }, [dirty, busy, item.id, registerEditing]);
  async function save() {
    const ok = await saveAction.run(
      async () => {
        await api(`/sources/${item.id}/title`, { title, expectedTitle: item.title ?? '' }, 'PATCH');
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
              <SaveButton icon={CheckIcon} label={'이름 저장'} disabled={!dirty} aria-busy={busy} />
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
