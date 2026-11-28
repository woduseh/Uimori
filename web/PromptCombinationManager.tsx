import { toUiMessage } from './api-errors.js';
import { useEffect, useRef, useState } from 'react';
import type { CurrentPrompt, PromptRole, SavedPromptCombination } from '../core/product.js';
import {
  combinationOwner,
  matchesPromptCombination,
  ownsPromptCombination,
  repairPromptCombinationValues,
} from '../core/prompt-combinations.js';
import { resolvePromptValues, type PromptValue } from '../core/risu-prompt.js';
import { deletionEndpoints, promptEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { DeleteButton } from './DeleteButton.js';
import { SettingsDetail } from './SettingsDetail.js';
import { NoticeBanner } from './NoticeBanner.js';
import { SaveButton } from './SaveButton.js';
import { PromptControlFields } from './PromptControlFields.js';
import { Dialog } from './Dialog.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';

export function CombinationLeaveDialog({
  proceed,
  onContinue,
}: {
  proceed: (() => void) | null;
  onContinue: () => void;
}) {
  return (
    <Dialog
      open={!!proceed}
      title={'옵션 프리셋 편집 닫기'}
      variant="confirmation"
      role="alertdialog"
      onClose={onContinue}
    >
      <p>{'저장하지 않은 옵션 프리셋 입력이 사라져요.'}</p>
      <DraftDiscardActions
        open={!!proceed}
        onContinue={onContinue}
        onDiscard={() => {
          onContinue();
          proceed?.();
        }}
        discardLabel={'입력 버리고 닫기'}
      />
    </Dialog>
  );
}

export function PromptCombinationManager({
  open,
  sectionLabel,
  returnFocus,
  onClose,
  current,
  role,
  workspaceRevision,
  combinations,
  reload,
  onDirtyChange,
}: {
  open: boolean;
  sectionLabel: string;
  returnFocus: () => HTMLElement | null | undefined;
  onClose: () => void;
  current: CurrentPrompt;
  role: PromptRole;
  workspaceRevision: number;
  combinations: SavedPromptCombination[];
  reload?: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [editing, setEditing] = useState<{
    item: SavedPromptCombination;
    sourceRevision: number;
  } | null>(null);
  const [title, setTitle] = useState('');
  const [values, setValues] = useState<Record<string, PromptValue>>({});
  const [repaired, setRepaired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState({ title: '', values: '' });
  const [leave, setLeave] = useState<(() => void) | null>(null);
  const changed = !!editing && (title !== opened.title || JSON.stringify(values) !== opened.values);
  useEffect(() => {
    onDirtyChange?.(changed);
  }, [changed, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const closeEditor = () => {
    setEditing(null);
    setError(null);
  };
  const guard = (proceed: () => void) => {
    if (changed) setLeave(() => proceed);
    else proceed();
  };
  const list = useRef<HTMLDivElement>(null);
  const items = combinations.filter((item) =>
    ownsPromptCombination(item, combinationOwner(current, role), role)
  );
  return (
    <SettingsDetail
      open={open}
      location={[sectionLabel, '옵션 프리셋 관리']}
      backDisabled={busy}
      returnFocus={returnFocus}
      onBack={() =>
        guard(() => {
          closeEditor();
          onClose();
        })
      }
    >
      <SettingsDetail
        open={!!editing}
        location={[sectionLabel, '옵션 프리셋 관리', editing?.item.title ?? '']}
        backDisabled={busy}
        onBack={() => guard(closeEditor)}
      >
        {editing && (
          <>
            <label>
              {'옵션 프리셋 이름'}
              <input
                aria-label={'옵션 프리셋 이름'}
                value={title}
                disabled={busy}
                maxLength={200}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            {repaired && (
              <p className="muted">
                {'유지할 수 있는 값은 보존했어요. 현재 옵션을 확인한 뒤 저장해 주세요.'}
              </p>
            )}
            <fieldset disabled={busy}>
              <PromptControlFields
                program={current.program}
                values={values}
                onChange={(id, value) => setValues((previous) => ({ ...previous, [id]: value }))}
              />
            </fieldset>
            <div className="form-actions">
              <button type="button" className="secondary" disabled={busy} onClick={closeEditor}>
                {'취소'}
              </button>
              <SaveButton
                type="button"
                className="primary"
                label={'옵션 프리셋 저장'}
                aria-busy={busy}
                disabled={busy || !title.trim()}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await callEndpoint(promptEndpoints.updateCombination, {
                      id: editing.item.id,
                      expectedRevision: editing.item.revision,
                      sourceRevision: editing.sourceRevision,
                      title: title.trim(),
                      values,
                    });
                    await reload?.();
                    setEditing(null);
                  } catch (caught) {
                    setError(toUiMessage(caught));
                  } finally {
                    setBusy(false);
                  }
                }}
              />
            </div>
          </>
        )}
      </SettingsDetail>
      <div className="prompt-combination-list" ref={list} hidden={!!editing}>
        {items.length ? (
          items.map((item) => {
            const compatible = matchesPromptCombination(
              item,
              combinationOwner(current, role),
              role,
              current.program
            );
            return (
              <div key={item.id} className="prompt-combination-toolbar">
                <span>
                  {item.title}
                  {!compatible && <small>{', 적용 불가'}</small>}
                </span>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setEditing({
                      item,
                      sourceRevision: current.presetRevision ?? workspaceRevision,
                    });
                    setTitle(item.title);
                    setError(null);
                    const repairedValues = repairPromptCombinationValues(item, current.program);
                    setRepaired(
                      Object.entries(item.values).some(
                        ([id, value]) => repairedValues[id] !== value
                      )
                    );
                    const initialValues = {
                      ...resolvePromptValues(current.program, current.defaultValues ?? {}),
                      ...repairedValues,
                    };
                    setValues(initialValues);
                    setOpened({ title: item.title, values: JSON.stringify(initialValues) });
                  }}
                >
                  {compatible ? '수정' : '옵션 수정'}
                </button>
                <DeleteButton
                  endpoint={deletionEndpoints.deletePromptCombination}
                  params={{ id: item.id }}
                  revision={item.revision}
                  title={item.title}
                  onDeleted={async () => {
                    await reload?.();
                    list.current?.closest<HTMLElement>('[data-settings-detail]')?.focus();
                  }}
                />
              </div>
            );
          })
        ) : (
          <p>{'저장한 옵션 프리셋이 없어요.'}</p>
        )}
      </div>
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <CombinationLeaveDialog proceed={leave} onContinue={() => setLeave(null)} />
    </SettingsDetail>
  );
}
