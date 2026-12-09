import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { IMAGE_INPUT_MAX_BYTES } from '#contracts';
import { REQUEST_IMAGE_MAX_COUNT } from '../../../core/request-images.js';
import type { ReaderDetail } from '../../../core/types.js';
import { createComposerDraft } from './composer-draft.js';
import type { ReaderNavigation } from '../reader/reader-navigation.js';
import {
  clearRequestDraft,
  type DraftImage,
  flushPendingRequestTextWrites,
  type RequestDraft,
  readDraftImages,
  readRequestText,
  scheduleRequestTextWrite,
  writeDraftImages,
} from './request-image-draft.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { readDraftCursor, writeViewCache } from './story-storage.js';
import { useInputTranslation } from './useInputTranslation.js';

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
  const requestDraft = useRef<RequestDraft>({ text: '', images: [] });
  const [draftImages, setDraftImages] = useState<DraftImage[]>([]);
  const [imagesDecoding, setImagesDecoding] = useState(false);
  const decoding = useRef<symbol | null>(null);
  const [loreResetDraft, setLoreResetDraft] = useState(false);
  const loreResetDraftRef = useRef(loreResetDraft);
  loreResetDraftRef.current = loreResetDraft;
  const restoreParked = useEffectEvent(onRestoreParked);

  useLayoutEffect(() => {
    const text = readRequestText(draftKey);
    const images = readDraftImages(draftKey);
    draftIdentity.current = { text, revision: draftIdentity.current.revision + 1 };
    requestDraft.current = { text, images };
    composerDraft.write(text);
    setDraftImages(images);
    decoding.current = null;
    setImagesDecoding(false);
    setLoreResetDraft(readOptionalStorage('session', storageKeys.loreReset(draftKey)) === 'true');
    const cursor = readDraftCursor(storageKeys.draftCursor(draftKey));
    const frame = requestAnimationFrame(() => {
      if (cursor && currentDraftKey.current === draftKey)
        input.current?.setSelectionRange(cursor.start, cursor.end);
    });
    return () => {
      cancelAnimationFrame(frame);
      flushPendingRequestTextWrites(draftKey);
    };
  }, [draftKey, composerDraft, input]);

  useEffect(() => {
    restoreParked(draftKey.slice('draft:'.length));
  }, [draftKey]);

  const rememberCursor = useCallback(() => {
    const node = input.current;
    if (node)
      writeViewCache(storageKeys.draftCursor(draftKey), {
        start: node.selectionStart,
        end: node.selectionEnd,
      });
  }, [draftKey, input]);

  const editDraft = useCallback(
    (value: string) => {
      if (requestDraft.current.text === value && composerDraft.read() === value) return;
      requestDraft.current = { ...requestDraft.current, text: value };
      draftIdentity.current = { text: value, revision: draftIdentity.current.revision + 1 };
      scheduleRequestTextWrite(draftKey, value);
      composerDraft.write(value);
    },
    [draftKey, composerDraft]
  );

  async function addDraftImages(files: File[]) {
    if (decoding.current || submitLocks.current.has(viewKey) || !files.length) return;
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
      requestDraft.current = { ...requestDraft.current, images };
      draftIdentity.current = {
        ...draftIdentity.current,
        revision: draftIdentity.current.revision + 1,
      };
      writeDraftImages(draftKey, images);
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
    if (submitLocks.current.has(viewKey)) return;
    const images = requestDraft.current.images.filter((image) => image.id !== id);
    requestDraft.current = { ...requestDraft.current, images };
    draftIdentity.current = {
      ...draftIdentity.current,
      revision: draftIdentity.current.revision + 1,
    };
    writeDraftImages(draftKey, images);
    setDraftImages(images);
  }

  const editLoreContextReset = useCallback(
    (value: boolean) => {
      if (hasPendingCommand(selected)) return;
      setLoreResetDraft(value);
      if (value) writeOptionalStorage('session', storageKeys.loreReset(draftKey), 'true');
      else removeOptionalStorage('session', storageKeys.loreReset(draftKey));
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
      !!detail &&
      navigation.current.destination === 'story' &&
      navigation.current.chat === selected &&
      !submitLocks.current.has(viewKey) &&
      !hasPendingCommand(selected),
  });

  const clearAcceptedDraft = useCallback(
    (sentKey: string, sentText: string, sentRevision: number | null) => {
      const active = currentDraftKey.current === sentKey;
      const sameDraft = active
        ? sentRevision !== null
          ? draftIdentity.current.revision === sentRevision
          : requestDraft.current.text === sentText && requestDraft.current.images.length === 0
        : readRequestText(sentKey) === sentText && readDraftImages(sentKey).length === 0;
      if (!sameDraft) return;
      clearRequestDraft(sentKey);
      if (active) {
        requestDraft.current = { text: '', images: [] };
        draftIdentity.current = { text: '', revision: draftIdentity.current.revision + 1 };
        composerDraft.write('');
        setDraftImages([]);
      }
    },
    [composerDraft]
  );

  return {
    composerDraft,
    draftKey,
    currentDraftKey,
    draftIdentity,
    requestDraft,
    draftImages,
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
