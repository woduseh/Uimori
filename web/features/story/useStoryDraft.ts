import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { IMAGE_INPUT_MAX_BYTES } from '#contracts';
import { REQUEST_IMAGE_MAX_COUNT } from '../../../core/request-images.js';
import type { ReaderDetail } from '../../../core/types.js';
import { createTextStore } from './text-store.js';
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
import { revealTextareaCaret } from '../../ui/textarea-position.js';
import { readDraftCursor, writeViewCache } from './story-storage.js';
import { useInputTranslation } from './useInputTranslation.js';
import { recordSuggestionEvent } from './input-suggestion-settings.js';

export function useStoryDraft({
  selected,
  destination,
  viewEpoch,
  detail,
  navigation,
  input,
  submitLocks,
  hasPendingCommand,
  setError,
}: {
  selected: string;
  destination: 'story' | 'library';
  viewEpoch: number;
  detail: ReaderDetail | null;
  navigation: { current: ReaderNavigation };
  input: RefObject<HTMLTextAreaElement | null>;
  submitLocks: { current: Set<string> };
  hasPendingCommand: (chatId: string) => boolean;
  setError: (value: string | Error | null) => void;
}) {
  const [composerDraft] = useState(createTextStore);
  const draftKey = storageKeys.draft(selected);
  const currentDraftKey = useRef(draftKey);
  currentDraftKey.current = draftKey;
  const requestDraft = useRef<RequestDraft>({ images: [], revision: 0 });
  const acceptedSuggestion = useRef<{ key: string; text: string } | null>(null);
  const editRevisions = useRef(new Map<string, number>());
  const nextEditRevision = useCallback((key: string) => {
    const next = (editRevisions.current.get(key) ?? 0) + 1;
    editRevisions.current.set(key, next);
    return next;
  }, []);
  const [draftImages, setDraftImages] = useState<DraftImage[]>([]);
  const [imagesDecoding, setImagesDecoding] = useState(false);
  const decoding = useRef<symbol | null>(null);
  const [loreResetDraft, setLoreResetDraft] = useState(false);
  const loreResetDraftRef = useRef(loreResetDraft);
  loreResetDraftRef.current = loreResetDraft;

  useLayoutEffect(() => {
    acceptedSuggestion.current = null;
    const text = readRequestText(draftKey);
    const images = readDraftImages(draftKey);
    const existingRevision = editRevisions.current.get(draftKey) ?? 0;
    editRevisions.current.set(draftKey, existingRevision);
    requestDraft.current = { images, revision: existingRevision };
    composerDraft.write(text);
    setDraftImages(images);
    decoding.current = null;
    setImagesDecoding(false);
    setLoreResetDraft(readOptionalStorage('session', storageKeys.loreReset(draftKey)) === 'true');
    return () => {
      flushPendingRequestTextWrites(draftKey);
    };
  }, [draftKey, composerDraft]);

  useLayoutEffect(() => {
    if (destination !== 'story') return;
    const cursor = readDraftCursor(storageKeys.draftCursor(draftKey));
    const frame = requestAnimationFrame(() => {
      const field = input.current;
      if (cursor && field && currentDraftKey.current === draftKey) {
        field.setSelectionRange(cursor.start, cursor.end);
        revealTextareaCaret(field);
      }
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [draftKey, destination, input]);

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
      if (composerDraft.read() === value) return;
      if (!value && acceptedSuggestion.current?.key === draftKey) {
        acceptedSuggestion.current = null;
        recordSuggestionEvent('dismissed');
      }
      requestDraft.current.revision = nextEditRevision(draftKey);
      scheduleRequestTextWrite(draftKey, value);
      composerDraft.write(value);
    },
    [draftKey, composerDraft, nextEditRevision]
  );

  function acceptInputSuggestion(text: string, expectedDraft = ''): boolean {
    const field = input.current;
    if (
      !text ||
      !field ||
      field.value !== expectedDraft ||
      composerDraft.read() !== expectedDraft ||
      decoding.current ||
      requestDraft.current.images.length ||
      currentDraftKey.current !== draftKey ||
      navigation.current.epoch !== viewEpoch ||
      navigation.current.destination !== 'story' ||
      submitLocks.current.has(selected) ||
      hasPendingCommand(selected)
    )
      return false;
    acceptedSuggestion.current = { key: draftKey, text };
    editDraft(text);
    field.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (input.current !== field || currentDraftKey.current !== draftKey || field.value !== text)
        return;
      field.setSelectionRange(text.length, text.length);
      revealTextareaCaret(field);
      rememberCursor();
    });
    return true;
  }

  function editImages(images: DraftImage[]) {
    requestDraft.current = { images, revision: nextEditRevision(draftKey) };
    writeDraftImages(draftKey, images);
    setDraftImages(images);
  }

  async function addDraftImages(files: File[]) {
    if (decoding.current || submitLocks.current.has(selected) || !files.length) return;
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
      editImages([...requestDraft.current.images, ...additions]);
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
    if (submitLocks.current.has(selected)) return;
    editImages(requestDraft.current.images.filter((image) => image.id !== id));
  }

  const editLoreContextReset = useCallback(
    (value: boolean) => {
      if (hasPendingCommand(selected)) return;
      requestDraft.current.revision = nextEditRevision(draftKey);
      setLoreResetDraft(value);
      if (value) writeOptionalStorage('session', storageKeys.loreReset(draftKey), 'true');
      else removeOptionalStorage('session', storageKeys.loreReset(draftKey));
    },
    [draftKey, hasPendingCommand, nextEditRevision, selected]
  );

  const inputTranslation = useInputTranslation({
    draftKey,
    epoch: viewEpoch,
    chatId: selected,
    readDraft: () => ({
      text: composerDraft.read(),
      revision: requestDraft.current.revision,
      key: currentDraftKey.current,
      epoch: navigation.current.epoch,
    }),
    writeDraft: editDraft,
    available: () =>
      !!detail &&
      navigation.current.destination === 'story' &&
      navigation.current.chat === selected &&
      !submitLocks.current.has(selected) &&
      !hasPendingCommand(selected),
  });

  const clearAcceptedDraft = useCallback(
    (sentKey: string, sentText: string, sentRevision: number | null) => {
      const accepted = acceptedSuggestion.current;
      if (accepted?.key === sentKey) {
        acceptedSuggestion.current = null;
        recordSuggestionEvent(accepted.text === sentText ? 'sent' : 'edited');
      }
      const active = currentDraftKey.current === sentKey;
      const keyRevision = editRevisions.current.get(sentKey);
      const sameDraft =
        sentRevision !== null
          ? keyRevision === sentRevision
          : active
            ? composerDraft.read() === sentText && requestDraft.current.images.length === 0
            : readRequestText(sentKey) === sentText && readDraftImages(sentKey).length === 0;
      if (!sameDraft) return;
      clearRequestDraft(sentKey);
      const bumped = nextEditRevision(sentKey);
      if (active) {
        requestDraft.current = { images: [], revision: bumped };
        composerDraft.write('');
        setDraftImages([]);
      }
    },
    [composerDraft, nextEditRevision]
  );

  return {
    composerDraft,
    draftKey,
    currentDraftKey,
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
    acceptedSuggestion,
    acceptInputSuggestion,
    clearAcceptedDraft,
  };
}
