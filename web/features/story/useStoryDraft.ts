import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { IMAGE_INPUT_MAX_BYTES } from '../../../core/image-limits.js';
import { REQUEST_IMAGE_MAX_COUNT } from '../../../core/request-images.js';
import type { ReaderDetail } from '../../../core/types.js';
import { createComposerDraft } from '../../composer-draft.js';
import type { ReaderNavigation } from '../../reader-navigation.js';
import {
  clearRequestDraft,
  type DraftImage,
  type RequestDraft,
  readRequestDraft,
  rememberRequestDraft,
  writeRequestDraft,
} from '../../request-image-draft.js';
import { storageKeys } from '../../storage-keys.js';
import { readDraftCursor, writeViewCache } from '../../story-storage.js';
import { useInputTranslation } from '../../useInputTranslation.js';

export function useStoryDraft({
  selected,
  viewKey,
  viewEpoch,
  detail,
  navigation,
  input,
  submitLocks,
  hasPendingCommand,
  onRestoreParked,
  setError,
}: {
  selected: string;
  viewKey: string;
  viewEpoch: number;
  detail: ReaderDetail | null;
  navigation: { current: ReaderNavigation };
  input: RefObject<HTMLTextAreaElement | null>;
  submitLocks: { current: Set<string> };
  hasPendingCommand: (chatId: string) => boolean;
  onRestoreParked: (chatId: string) => void;
  setError: (value: string | Error | null) => void;
}) {
  const [composerDraft] = useState(createComposerDraft);
  const draftKey = storageKeys.draft(selected);
  const currentDraftKey = useRef(draftKey);
  currentDraftKey.current = draftKey;
  const draftIdentity = useRef({ text: '', revision: 0 });
  const requestDraft = useRef<RequestDraft>({ token: '', text: '', images: [] });
  const [draftImages, setDraftImages] = useState<DraftImage[]>([]);
  const [draftRecovery, setDraftRecovery] = useState<RequestDraft | null>(null);
  const draftRecoveryRef = useRef<RequestDraft | null>(null);
  const [draftReady, setDraftReady] = useState(false);
  const [imagesDecoding, setImagesDecoding] = useState(false);
  const decoding = useRef<symbol | null>(null);
  const [loreResetDraft, setLoreResetDraft] = useState(false);
  const loreResetDraftRef = useRef(loreResetDraft);
  loreResetDraftRef.current = loreResetDraft;
  const restoreParkedRef = useRef(onRestoreParked);
  restoreParkedRef.current = onRestoreParked;

  useLayoutEffect(() => {
    const text = sessionStorage.getItem(draftKey) || '';
    draftIdentity.current = { text, revision: draftIdentity.current.revision + 1 };
    composerDraft.write(text);
    setDraftImages([]);
    setDraftRecovery(null);
    draftRecoveryRef.current = null;
    setDraftReady(false);
    decoding.current = null;
    setImagesDecoding(false);
    const initialToken = crypto.randomUUID();
    requestDraft.current = { token: initialToken, text, images: [] };
    let alive = true;
    void readRequestDraft(draftKey)
      .then(({ saved, conflict }) => {
        if (!alive || requestDraft.current.token !== initialToken) return;
        if (conflict) {
          draftRecoveryRef.current = conflict;
          setDraftRecovery(conflict);
        }
        if (saved) {
          requestDraft.current = saved;
          draftIdentity.current = {
            text: saved.text,
            revision: draftIdentity.current.revision + 1,
          };
          sessionStorage.setItem(draftKey, saved.text);
          composerDraft.write(saved.text);
          setDraftImages(saved.images);
        }
      })
      .catch(() => {
        if (alive) setError('입력 초안을 복구하지 못했어요. 브라우저 저장 공간을 확인해 주세요.');
      })
      .finally(() => {
        if (!alive) return;
        setDraftReady(true);
        restoreParkedRef.current(draftKey.slice('draft:'.length));
      });
    setLoreResetDraft(sessionStorage.getItem(storageKeys.loreReset(draftKey)) === 'true');
    const cursor = readDraftCursor(storageKeys.draftCursor(draftKey));
    const frame = requestAnimationFrame(() => {
      if (cursor && currentDraftKey.current === draftKey)
        input.current?.setSelectionRange(cursor.start, cursor.end);
    });
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
    };
  }, [draftKey, setError, composerDraft, input]);

  const rememberCursor = useCallback(() => {
    const node = input.current;
    if (node)
      writeViewCache(storageKeys.draftCursor(draftKey), {
        start: node.selectionStart,
        end: node.selectionEnd,
      });
  }, [draftKey, input]);

  const persistDraft = useCallback(
    (value: RequestDraft) => {
      const key = draftKey;
      requestDraft.current = value;
      if (draftRecoveryRef.current) {
        rememberRequestDraft(key, value);
        return;
      }
      void writeRequestDraft(key, value).catch(() => {
        if (currentDraftKey.current === key)
          setError(
            '입력 초안을 기기에 저장하지 못했어요. 화면을 닫기 전에 전송하거나 파일을 보관해 주세요.'
          );
      });
    },
    [draftKey, setError]
  );

  const resolveDraftRecovery = useCallback(
    (restore: boolean) => {
      const found = draftRecoveryRef.current;
      if (!found) return;
      draftRecoveryRef.current = null;
      setDraftRecovery(null);
      const images = restore ? found.images : [];
      persistDraft({ ...requestDraft.current, token: crypto.randomUUID(), images });
      setDraftImages(images);
    },
    [persistDraft]
  );

  async function addDraftImages(files: File[]) {
    if (
      !draftReady ||
      draftRecoveryRef.current ||
      decoding.current ||
      submitLocks.current.has(viewKey) ||
      !files.length
    )
      return;
    if (files.some((file) => file.size > IMAGE_INPUT_MAX_BYTES)) {
      setError('참고 이미지는 파일당 64MB 이내로 첨부해 주세요.');
      return;
    }
    if (files.some((file) => !['image/png', 'image/jpeg', 'image/webp'].includes(file.type))) {
      setError('참고 이미지는 PNG, JPEG, 정지 WebP 파일로 첨부해 주세요.');
      return;
    }
    if (requestDraft.current.images.length + files.length > REQUEST_IMAGE_MAX_COUNT) {
      setError('참고 이미지는 최대 8장까지 첨부할 수 있어요.');
      return;
    }
    const scope = { key: draftKey, epoch: navigation.current.epoch };
    const operation = Symbol();
    decoding.current = operation;
    setImagesDecoding(true);
    try {
      const additions = await Promise.all(
        files.map(async (file) => {
          const bitmap = await createImageBitmap(file);
          const dimensions = { width: bitmap.width, height: bitmap.height };
          bitmap.close();
          return {
            id: crypto.randomUUID(),
            name: file.name || '참고 이미지',
            blob: file,
            ...dimensions,
          };
        })
      );
      if (
        decoding.current !== operation ||
        currentDraftKey.current !== scope.key ||
        navigation.current.epoch !== scope.epoch
      )
        return;
      const images = [...requestDraft.current.images, ...additions];
      persistDraft({ ...requestDraft.current, token: crypto.randomUUID(), images });
      setDraftImages(images);
    } catch {
      if (
        decoding.current === operation &&
        currentDraftKey.current === scope.key &&
        navigation.current.epoch === scope.epoch
      )
        setError('이미지를 열지 못했어요.');
    } finally {
      if (decoding.current === operation) {
        decoding.current = null;
        setImagesDecoding(false);
      }
    }
  }

  function removeDraftImage(id: string) {
    if (!draftReady || submitLocks.current.has(viewKey)) return;
    const images = requestDraft.current.images.filter((image) => image.id !== id);
    persistDraft({ ...requestDraft.current, token: crypto.randomUUID(), images });
    setDraftImages(images);
  }

  const editDraft = useCallback(
    (value: string) => {
      persistDraft({ ...requestDraft.current, token: crypto.randomUUID(), text: value });
      draftIdentity.current = { text: value, revision: draftIdentity.current.revision + 1 };
      composerDraft.write(value);
    },
    [persistDraft, composerDraft]
  );

  const editLoreContextReset = useCallback(
    (value: boolean) => {
      if (hasPendingCommand(selected)) return;
      setLoreResetDraft(value);
      if (value) sessionStorage.setItem(storageKeys.loreReset(draftKey), 'true');
      else sessionStorage.removeItem(storageKeys.loreReset(draftKey));
    },
    [draftKey, hasPendingCommand, selected]
  );

  const inputTranslation = useInputTranslation({
    draftKey,
    epoch: viewEpoch,
    chatId: selected,
    readDraft: () => ({
      ...draftIdentity.current,
      key: currentDraftKey.current,
      epoch: navigation.current.epoch,
    }),
    writeDraft: editDraft,
    available: () =>
      draftReady &&
      !!detail &&
      navigation.current.destination === 'story' &&
      navigation.current.chat === selected &&
      !submitLocks.current.has(viewKey) &&
      !hasPendingCommand(selected),
  });

  const clearAcceptedDraft = useCallback(
    async (sentKey: string, sentDraftToken: string, sentView: string, currentView: string) => {
      await clearRequestDraft(sentKey, sentDraftToken).catch(() => {
        if (currentView === sentView)
          setError(
            '요청은 접수됐지만 기기의 초안을 비우지 못했어요. 다시 보내기 전에 확인해 주세요.'
          );
      });
      if (currentDraftKey.current === sentKey && requestDraft.current.token === sentDraftToken) {
        sessionStorage.removeItem(sentKey);
        requestDraft.current = { token: crypto.randomUUID(), text: '', images: [] };
        draftIdentity.current = { text: '', revision: draftIdentity.current.revision + 1 };
        composerDraft.write('');
        setDraftImages([]);
      }
    },
    [composerDraft, setError]
  );

  return {
    composerDraft,
    draftKey,
    currentDraftKey,
    draftIdentity,
    requestDraft,
    draftImages,
    draftReady,
    draftRecovery,
    resolveDraftRecovery,
    imagesDecoding,
    decoding,
    loreResetDraft,
    loreResetDraftRef,
    setLoreResetDraft,
    rememberCursor,
    addDraftImages,
    removeDraftImage,
    editDraft,
    editLoreContextReset,
    inputTranslation,
    clearAcceptedDraft,
  };
}
