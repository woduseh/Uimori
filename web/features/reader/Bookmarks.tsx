import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import {
  createContext,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import { BookmarkCheck, BookmarkPlus, Pencil } from 'lucide-react';
import type { Bookmark } from '../../../core/reading-state.js';
import type { ReaderTarget } from '../../../core/reader-target.js';
import type { ReaderNavigationItem } from '../../../core/types.js';
import { Badge } from '../../ui/Badge.js';
import { Dialog } from '../../ui/Dialog.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { IconButton } from '../../ui/IconButton.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { personalWorkspaceEndpoints as endpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { useAction } from '../../lib/useAction.js';
import { useHistoryLayer } from '../settings/useSettingsHistory.js';
import './bookmarks.css';

export const ReaderEditingContext = createContext<(id: string, editing: boolean) => void>(() => {});
function useBookmarkEditing(id: string, editing: boolean) {
  const register = useContext(ReaderEditingContext);
  useLayoutEffect(() => {
    if (!editing) return;
    register(id, true);
    return () => register(id, false);
  }, [id, editing, register]);
}

function BookmarkEditor({
  item,
  onSaved,
  onClose,
  onSaveError,
}: {
  item: Bookmark;
  onSaved: (value: Bookmark) => void;
  onClose: () => void;
  onSaveError?: () => void;
}) {
  const [title, setTitle] = useState(item.title);
  const [note, setNote] = useState(item.note);
  const [discard, setDiscard] = useState(false);
  const saveAction = useAction();
  const { busy, error } = saveAction;
  const dirty = title !== item.title || note !== item.note;
  useBookmarkEditing(`bookmark:${item.id}`, dirty || busy);
  const closeHistory = useHistoryLayer({
    stateKey: 'uimoriBookmarkEditor',
    onBack: () => {
      if (saveAction.isRunning()) return true;
      if (!dirty) return false;
      setDiscard(!discard);
      return true;
    },
    onClose,
  });
  function close() {
    if (saveAction.isRunning()) return;
    if (dirty) setDiscard(true);
    else closeHistory();
  }
  async function save() {
    let attempted = false;
    const ok = await saveAction.run(
      async () => {
        if (!title.trim()) throw new UiError('책갈피 이름을 입력해 주세요.');
        attempted = true;
        onSaved(
          await callEndpoint(endpoints.updateBookmark, {
            id: item.id,
            title,
            note,
          })
        );
        closeHistory();
        return true;
      },
      {
        onError: () => {
          if (attempted) onSaveError?.();
        },
        rethrow: true,
      }
    );
    return ok === true;
  }
  function continueEditing() {
    if (!saveAction.isRunning()) setDiscard(false);
  }
  return (
    <>
      <Dialog
        open={discard}
        title={'미저장 책갈피 확인'}
        variant="confirmation"
        role="alertdialog"
        onClose={continueEditing}
      >
        <p>{'닫으면 저장하지 않은 책갈피 편집 내용이 사라져요.'}</p>
        <DraftDiscardActions
          open={discard}
          disabled={busy}
          discardLabel={'초안 버리고 닫기'}
          saveLabel={'저장하고 닫기'}
          onContinue={continueEditing}
          onDiscard={() => {
            if (!saveAction.isRunning()) closeHistory();
          }}
          onSave={save}
        />
      </Dialog>
      <Dialog open title={'책갈피 편집'} onClose={close} className="bookmark-dialog">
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
              {'책갈피 이름'}
              <input
                value={title}
                maxLength={200}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <label>
              {'책갈피 메모'}
              <textarea
                value={note}
                maxLength={4000}
                rows={4}
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <SaveButton
              label={'책갈피 변경 저장'}
              disabled={!title.trim() || !dirty}
              aria-busy={busy}
            />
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

function upsertBookmark(items: Bookmark[] | undefined, value: Bookmark): Bookmark[] {
  const existing = items ?? [];
  return existing.some((item) => item.id === value.id)
    ? existing.map((item) => (item.id === value.id ? value : item))
    : [...existing, value];
}

export function BookmarkButton({
  chatId,
  sourceId,
  capture,
  title,
  disabled,
  handle,
}: {
  chatId: string;
  sourceId: string;
  capture: () => { target: ReaderTarget; quote: string } | null;
  title: string;
  disabled?: boolean;
  handle?: Ref<{ add: () => void }>;
}) {
  const queryClient = useQueryClient();
  const { data: bookmarks } = useBookmarks(chatId);
  const saved = bookmarks?.findLast((item) => item.target.sourceId === sourceId) ?? null;
  const [notice, setNotice] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingItem = editingId ? (bookmarks?.find((item) => item.id === editingId) ?? null) : null;
  const addAction = useAction();
  const { busy, error } = addAction;
  const pending = useRef<{
    id: string;
    title: string;
    note: string;
    target: ReaderTarget;
    quote: string;
  } | null>(null);
  const [boundaryId] = useState(() => `bookmark-save:${crypto.randomUUID()}`);
  useBookmarkEditing(boundaryId, busy);
  useImperativeHandle(handle, () => ({ add: () => void add(true) }));
  async function add(forceNew = false) {
    if (disabled || addAction.isRunning()) return;
    if (!forceNew && saved) {
      setEditingId(saved.id);
      return;
    }
    if (!pending.current || forceNew) {
      const location = capture();
      if (!location) return;
      pending.current = { ...location, id: crypto.randomUUID(), title, note: '' };
    }
    setNotice(null);
    await addAction.run(async () => {
      const current = pending.current;
      if (!current) return;
      const created = await callEndpoint(endpoints.addBookmark, {
        ...current,
        chatId: current.target.chatId,
      });
      queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks(current.target.chatId), (old) =>
        upsertBookmark(old, created)
      );
      pending.current = null;
      void queryClient.invalidateQueries({ queryKey: queryKeys.bookmarks(current.target.chatId) });
      setNotice('책갈피를 추가했어요.');
    });
  }
  return (
    <>
      <IconButton
        label={saved ? '책갈피 추가됨, 메모 편집' : '책갈피 추가'}
        icon={saved ? BookmarkCheck : BookmarkPlus}
        size={18}
        className="scene-action"
        disabled={disabled || busy}
        onClick={() => void add(false)}
      />
      {saved && (
        <IconButton
          label={'새 책갈피 추가'}
          icon={BookmarkPlus}
          size={18}
          className="scene-action"
          disabled={disabled || busy}
          onClick={() => void add(true)}
        />
      )}
      <TransientNotice content={notice} />
      {error && (
        <span role="alert" className="error">
          {error}
        </span>
      )}
      {editingItem && (
        <BookmarkEditor
          key={editingItem.id}
          item={editingItem}
          onSaved={(value) => {
            queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks(value.target.chatId), (old) =>
              upsertBookmark(old, value)
            );
            void queryClient.invalidateQueries({
              queryKey: queryKeys.bookmarks(value.target.chatId),
            });
          }}
          onClose={() => setEditingId(null)}
        />
      )}
    </>
  );
}

export function useBookmarks(chatId: string, enabled = true) {
  return useQuery<Bookmark[]>({
    queryKey: queryKeys.bookmarks(chatId),
    queryFn: ({ signal }) => callEndpoint(endpoints.listBookmarks, { chatId }, signal),
    enabled,
  });
}

export function BookmarkList({
  chatId,
  navigation,
  onNavigate,
}: {
  chatId: string;
  navigation: readonly ReaderNavigationItem[];
  onNavigate: (target: ReaderTarget) => void;
}) {
  const queryClient = useQueryClient();
  const [mutationFailed, setMutationFailed] = useState(false);
  const [editing, setEditing] = useState<Bookmark | null>(null);
  const query = useBookmarks(chatId);
  const items = query.data ?? [];
  const activeSources = useMemo(() => new Set(navigation.map((entry) => entry.id)), [navigation]);
  const loaded = query.data !== undefined;
  const error = query.error ? toUiMessage(query.error) : null;
  const reloadBookmarks = () => {
    setMutationFailed(false);
    void query.refetch();
  };
  const setItems = (updater: (old: Bookmark[]) => Bookmark[]) => {
    queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks(chatId), (old) => updater(old ?? []));
  };
  return (
    <section className="bookmark-list" aria-label={'이 채팅의 책갈피'}>
      {!loaded && !error && (
        <LoadingState presentation="inline" label={'책갈피를 불러오는 중이에요…'} />
      )}
      {loaded && !items.length && <p>{'아직 책갈피가 없어요.'}</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {(error || mutationFailed) && (
        <button type="button" onClick={reloadBookmarks}>
          {'책갈피 다시 불러오기'}
        </button>
      )}
      {items.map((item) => (
        <article key={item.id}>
          <button
            type="button"
            className="bookmark-title"
            disabled={!activeSources.has(item.target.sourceId)}
            onClick={() => onNavigate(item.target)}
          >
            {item.title}
          </button>
          <small>
            {item.target.representation === 'translation' ? '번역' : '원문'}{' '}
            {!activeSources.has(item.target.sourceId) && <Badge tone="outline">다른 갈래</Badge>}
          </small>
          {item.quote && <blockquote>{item.quote}</blockquote>}
          {item.note && <p>{item.note}</p>}
          <div>
            <IconButton
              label={`${item.title} 책갈피 편집`}
              icon={Pencil}
              onClick={() => setEditing(item)}
            />
            <DeleteButton
              endpoint={endpoints.deleteBookmark}
              params={{ id: item.id }}
              title={`${item.title} 책갈피`}
              description={null}
              iconOnly
              onDeleted={() => setItems((old) => old.filter((value) => value.id !== item.id))}
              onError={() => setMutationFailed(true)}
            />
          </div>
        </article>
      ))}
      {editing && (
        <BookmarkEditor
          key={editing.id}
          item={editing}
          onClose={() => setEditing(null)}
          onSaveError={() => setMutationFailed(true)}
          onSaved={(updated) => {
            setItems((old) => old.map((item) => (item.id === updated.id ? updated : item)));
          }}
        />
      )}
    </section>
  );
}
