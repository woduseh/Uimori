import { storyUiEditableText } from '#story-ui/scan';
import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Job, Source } from '../../../core/types.js';
import { themeBodyScroll } from '../settings/theme-body-scroll.js';
import { retainReaderNavigation } from './reader-navigation-scroll.js';
import { hasUnsavedSceneTextDraft, type ReaderMode } from './scene-text-draft.js';
import { type AnchorPosition, type EditorOrigin, currentAnchor } from './source-reader-dom.js';
import type { SourceReaderEnv } from './SourceReaderEnvContext.js';

function editorOffset(
  source: Source,
  displayTranslation: Job | undefined,
  role: ReaderMode,
  mode: ReaderMode,
  position: AnchorPosition | undefined
): number {
  const text = role === 'original' ? source.text : (displayTranslation?.result?.text ?? '');
  const ranges =
    role === 'original' ? source.blocks : displayTranslation?.translationLayout?.blocks;
  if (!position || !ranges?.length) return 0;
  // Only the displayed language can reuse an exact block. For the other
  // language, map the same relative position into its own paragraph list.
  let index = -1;
  if (role === mode) {
    if (position.anchors.length === 1)
      index = ranges.findIndex((range) => range.anchor === position.anchors[0]);
    if (index < 0 && position.count === ranges.length) index = position.index;
  }
  if (index < 0) index = Math.round(position.indexRatio * (ranges.length - 1));
  const offset = ranges[index]?.start ?? 0;
  return storyUiEditableText(text.slice(0, offset)).replace(/\r\n/g, '\n').length;
}

export function useSceneTextEditing({
  source,
  displayTranslation,
  mode,
  container,
  onEditingChange,
}: {
  source: Source;
  displayTranslation?: Job;
  mode: ReaderMode;
  container: RefObject<HTMLElement | null>;
  onEditingChange: SourceReaderEnv['onEditingChange'];
}) {
  const [editing, setEditing] = useState<{ role: ReaderMode; start: number } | null>(null);
  const editor = editing?.role ?? null;

  const editorOrigin = useRef<EditorOrigin | undefined>(undefined);
  useLayoutEffect(() => () => onEditingChange?.(source.id, false), [onEditingChange, source.id]);
  useLayoutEffect(() => {
    if (editor) return;
    const origin = editorOrigin.current;
    editorOrigin.current = undefined;
    if (!origin) return;
    const { button, scrollport, offset } = origin;
    if (!scrollport.isConnected) return;
    if (!button.isConnected) {
      container.current
        ?.querySelector<HTMLElement>('.source-reading-content')
        ?.focus({ preventScroll: true });
      return;
    }
    let focused = false;
    return retainReaderNavigation(
      scrollport,
      {
        kind: 'source',
        element: button,
        ...(origin.body?.isConnected ? { bodyTop: origin.bodyTop } : {}),
        offset: Math.max(
          0,
          Math.min(offset, scrollport.clientHeight - button.getBoundingClientRect().height - 8)
        ),
      },
      () => button.isConnected && scrollport.isConnected,
      () => {
        if (!focused) button.focus({ preventScroll: true });
        focused = true;
      }
    );
  }, [container, editor]);

  const openEditor = (role: ReaderMode, button: HTMLButtonElement) => {
    const menu = button.closest<HTMLDetailsElement>('.action-menu');
    const origin = menu?.querySelector('summary') ?? button;
    const scrollport = origin.closest<HTMLElement>('[data-reader-scrollport]');
    const body = themeBodyScroll(container.current);
    editorOrigin.current = scrollport
      ? {
          button: origin,
          scrollport,
          offset: origin.getBoundingClientRect().top - scrollport.getBoundingClientRect().top,
          ...(body ? { body, bodyTop: body.scrollTop } : {}),
        }
      : undefined;
    if (menu) menu.open = false;
    onEditingChange?.(source.id, true);
    const position = currentAnchor(container.current);
    setEditing({ role, start: editorOffset(source, displayTranslation, role, mode, position) });
  };
  const closeEditor = () => {
    onEditingChange?.(source.id, false);
    setEditing(null);
  };

  const unsavedDrafts = useMemo(() => {
    if (editor) return { original: false, translation: false };
    return {
      original: hasUnsavedSceneTextDraft(source.id, 'original', source.text),
      translation: hasUnsavedSceneTextDraft(
        source.id,
        'translation',
        displayTranslation?.result?.text ?? ''
      ),
    };
  }, [editor, source.id, source.text, displayTranslation?.result?.text]);

  return { editing, editor, openEditor, closeEditor, unsavedDrafts };
}
