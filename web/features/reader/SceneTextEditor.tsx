import { chatEndpoints, readerEndpoints } from '#contracts';
import { Save, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { storyUiEditableText } from '#story-ui/scan';
import { displayTranslationJob, latestTranslation } from '../../../core/translation-display.js';
import type { ChatDetail, Job, Source } from '../../../core/types.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  readOptionalJson,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { SaveConflictDialog } from '../../ui/SaveConflictDialog.js';
import { SelectionRevision } from './SelectionRevision.js';
import { useShortcut } from '../../lib/shortcuts.js';
import { SourceVersions } from './SourceVersions.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { themeBodyScroll } from '../settings/theme-body-scroll.js';
import { UiError } from '../../lib/ui-error.js';
import { useAction } from '../../lib/useAction.js';

export type ReaderMode = 'original' | 'translation';

export function translationEditRevision(source: Source, translation?: Job) {
  return translation?.revision ?? source.translationRevision ?? (translation ? 1 : 0);
}

type Draft = { text: string; expectedRevision: number; expectedSourceHash: string };
function readDraft(key: string, fallback: Draft): Draft {
  const value = readOptionalJson('session', key, null) as Partial<Draft> | null;
  if (
    value &&
    typeof value.text === 'string' &&
    Number.isInteger(value.expectedRevision) &&
    typeof value.expectedSourceHash === 'string'
  )
    return value as Draft;
  return fallback;
}

export function SceneTextEditor({
  role,
  source,
  translation,
  onCancel,
  onSaved,
}: {
  role: ReaderMode;
  source: Source;
  translation?: Job;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const key = storageKeys.textDraft(source.id, role);
  const displayed = displayTranslationJob(source, translation);
  const savedText =
    role === 'original'
      ? storyUiEditableText(source.text)
      : storyUiEditableText(displayed?.result?.text ?? '');
  const translationTextHash = displayed?.translationLayout?.textHash;
  const revision =
    role === 'original' ? (source.editRevision ?? 0) : translationEditRevision(source, translation);
  const [draft, setDraft] = useState(() =>
    readDraft(key, { text: savedText, expectedRevision: revision, expectedSourceHash: source.hash })
  );
  const saveAction = useAction({
    fallbackError: '저장하지 못했어요.',
    onError: (_message, cause) => {
      if (cause instanceof ApiError && cause.status === 409) setConflictOpen(true);
    },
  });
  const saving = saveAction.busy;
  const error = saveAction.error;
  const [conflictOpen, setConflictOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const draftVersion = useRef(0);
  const [selection, setSelection] = useState({ start: 0, end: 0, version: 0 });
  const [draftNotKept, setDraftNotKept] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  useShortcut('editor.save', () => saveButton.current?.click(), { scope: form });
  useLayoutEffect(() => {
    const field = input.current;
    field?.focus({ preventScroll: true });
    const formNode = field?.form;
    const reader = formNode?.closest<HTMLElement>('[data-reader-scrollport], .reader-scrollport');
    if (!formNode || !reader) return;
    // https://drafts.csswg.org/cssom-view/#scroll-a-target-into-view (2026-11-20): scrolling a target
    // into view scrolls every ancestor scrolling box, innermost to outermost.
    // https://drafts.csswg.org/css-overflow-3/#valdef-overflow-hidden (2026-11-20): an
    // overflow: hidden box must still be scrollable programmatically.
    const body = themeBodyScroll(formNode);
    if (body)
      body.scrollTop += formNode.getBoundingClientRect().top - body.getBoundingClientRect().top;
    reader.scrollTop +=
      formNode.getBoundingClientRect().top - reader.getBoundingClientRect().top - 12;
  }, []);
  const appliedSelection = useRef<{ start: number; end: number } | null>(null);
  useLayoutEffect(() => {
    const range = appliedSelection.current;
    appliedSelection.current = null;
    if (!range) return;
    input.current?.focus({ preventScroll: true });
    input.current?.setSelectionRange(range.start, range.end);
  });
  const title = role === 'original' ? '원문' : '번역';
  const conflict = draft.expectedSourceHash !== source.hash || draft.expectedRevision !== revision;
  const persist = (next: Draft) => {
    draftVersion.current++;
    setDraft(next);
    setDraftNotKept(!writeOptionalStorage('session', key, JSON.stringify(next)));
  };
  const clear = () => removeOptionalStorage('session', key);
  const cancel = () => {
    if (saveAction.isRunning()) return;
    clear();
    onCancel();
  };
  const requestCancel = () => {
    if (saveAction.isRunning()) return;
    if (draft.text === savedText) cancel();
    else setDiscardOpen(true);
  };
  return (
    <form
      ref={form}
      className="source-text-editor"
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('dialog')) return;
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229)
          return;
        event.preventDefault();
        event.stopPropagation();
        requestCancel();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (saveAction.isRunning()) return;
        if (conflict) {
          setConflictOpen(true);
          return;
        }
        void saveAction.run(async () => {
          if (role === 'original') {
            await callEndpoint(readerEndpoints.editSourceText, {
              sourceId: source.id,
              text: draft.text,
              expectedRevision: draft.expectedRevision,
            });
          } else {
            await callEndpoint(readerEndpoints.editSourceTranslation, {
              sourceId: source.id,
              text: draft.text,
              expectedRevision: draft.expectedRevision,
              expectedSourceHash: draft.expectedSourceHash,
            });
          }
          await onSaved();
          clear();
        });
      }}
    >
      <label>
        {role === 'original' ? '원문 수정' : '번역 수정'}
        <textarea
          ref={input}
          aria-label={`${title} 수정 내용`}
          rows={12}
          maxLength={2000000}
          value={draft.text}
          disabled={saving}
          onChange={(event) => persist({ ...draft, text: event.target.value })}
          onSelect={(event) => {
            const { selectionStart: start, selectionEnd: end } = event.currentTarget;
            setSelection((previous) =>
              previous.start === start && previous.end === end
                ? previous
                : { start, end, version: previous.version + 1 }
            );
          }}
        />
      </label>
      <SourceVersions
        sourceId={source.id}
        role={role}
        revision={draft.expectedRevision}
        draft={draft.text}
        disabled={saving || conflict}
        onApply={(text) => persist({ ...draft, text })}
      />
      {(role === 'original' || !!translationTextHash) && (
        <SelectionRevision
          sourceId={source.id}
          chatId={source.chatId}
          target={role === 'translation' ? 'translation' : 'source'}
          expectedTextHash={role === 'translation' ? translationTextHash : undefined}
          text={draft.text}
          draftVersion={draftVersion.current}
          selection={selection}
          expectedRevision={draft.expectedRevision}
          expectedSourceHash={draft.expectedSourceHash}
          disabled={saving || conflict}
          onApply={(text, start, end) => {
            appliedSelection.current = { start, end };
            persist({ ...draft, text });
          }}
        />
      )}
      {conflict && (
        <div role="alert" className="error">
          <p>{'편집 중 저장된 내용이 바뀌었어요.'}</p>
          <button
            type="button"
            className="secondary"
            disabled={saving}
            onClick={() => setConflictOpen(true)}
          >
            {'저장 충돌 확인'}
          </button>
        </div>
      )}
      <div className="form-actions source-edit-actions">
        <IconButton
          icon={X}
          label={'편집 취소'}
          className="secondary"
          disabled={saving}
          onClick={requestCancel}
        />
        <IconButton
          ref={saveButton}
          icon={Save}
          className="primary"
          label={saving ? '저장 중…' : `${title} 저장`}
          type="submit"
          disabled={saving || !draft.text.trim()}
        />
      </div>
      <ConfirmDialog
        open={discardOpen}
        title={'편집 취소'}
        body={'저장하지 않은 편집 내용을 버릴까요?'}
        action={'초안 버리고 닫기'}
        onCancel={() => {
          setDiscardOpen(false);
          input.current?.focus({ preventScroll: true });
        }}
        onConfirm={() => {
          setDiscardOpen(false);
          cancel();
        }}
      />
      <SaveConflictDialog
        open={conflictOpen}
        title={`${title} 저장 충돌`}
        onClose={() => setConflictOpen(false)}
        readSaved={async () => {
          const detail = (await callEndpoint(chatEndpoints.readChat, {
            chatId: source.chatId,
          })) as unknown as ChatDetail;
          const current = detail.sources.find((item) => item.id === source.id);
          if (!current) throw new UiError('현재 장면을 찾지 못했어요.');
          const currentTranslation = displayTranslationJob(
            current,
            latestTranslation(current, detail.jobs)
          );

          return () => {
            const text =
              role === 'original'
                ? current.text
                : (currentTranslation?.result?.text ?? '저장된 번역 없음');
            return {
              content: (
                <>
                  <p className="source-saved-review-text">{text}</p>
                  <p className="muted">
                    {
                      '작성한 내용을 먼저 복사해 두세요. ‘편집 취소’를 누르면 저장된 본문으로 돌아가요.'
                    }
                  </p>
                </>
              ),
            };
          };
        }}
      />
      {draftNotKept && (
        <p className="error" role="alert">
          {'입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.'}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
