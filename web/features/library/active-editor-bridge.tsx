import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { EditorFocus } from '../../../core/editor-focus.js';
import type { EditorContext } from '../../../core/resource-editing.js';
import type { ResourceEditorSession } from './resource-editor-session.js';

export const editorContextChanged = 'uimori-editor-context-changed';

export type EditorLocationItem = { index: number; label: string };
export type EditorLocation = {
  section: string;
  item?: EditorLocationItem;
  unsavedSections?: string[];
};
export type ActiveEditorContext = EditorContext & {
  editorKey: string;
  dirty: boolean;
  location?: EditorLocation;
};
export type CapturedEditorContext = NonNullable<
  ReturnType<ResourceEditorSession['captureForHelper']>
> & {
  focus?: EditorFocus;
};

export type ActiveEditorBridge = {
  getContext: () => ActiveEditorContext | null;
  captureContext: () => CapturedEditorContext | null;
  discard: (editorKey?: string) => Promise<void>;
  save: () => Promise<boolean>;
  hasLeaveWarning: () => boolean;
  otherDrafts: () => string;
};

let bridge: ActiveEditorBridge | null = null;

export function registerActiveEditorBridge(impl: ActiveEditorBridge) {
  bridge = impl;
}

export function getActiveEditorContext(): ActiveEditorContext | null {
  return bridge?.getContext() ?? null;
}

export function captureActiveEditorContext(): CapturedEditorContext | null {
  return bridge?.captureContext() ?? null;
}

export async function discardActiveEditor(editorKey?: string): Promise<void> {
  await bridge?.discard(editorKey);
}

export function saveActiveEditor(): Promise<boolean> {
  return bridge?.save() ?? Promise.resolve(false);
}

export function useActiveEditorContext(): ActiveEditorContext | null {
  const [current, setCurrent] = useState<ActiveEditorContext | null>(() =>
    getActiveEditorContext()
  );
  useEffect(() => {
    const sync = () => setCurrent(getActiveEditorContext());
    sync();
    window.addEventListener(editorContextChanged, sync);
    return () => window.removeEventListener(editorContextChanged, sync);
  }, []);
  return current;
}

export function ResourceEditorLeaveWarning() {
  const subscribe = useCallback((listener: () => void) => {
    window.addEventListener(editorContextChanged, listener);
    return () => window.removeEventListener(editorContextChanged, listener);
  }, []);
  const warning = useSyncExternalStore(subscribe, () => bridge?.hasLeaveWarning() ?? false);
  const otherDrafts = useSyncExternalStore(subscribe, () => bridge?.otherDrafts() ?? '');
  return (
    <>
      {otherDrafts && (
        <p>{`‘초안 버리고 이동’은 현재 화면에만 적용돼요. ${otherDrafts} 초안은 이 기기에 남아요.`}</p>
      )}
      {warning && (
        <p role="alert" className="error">
          {
            '이 기기에 복구용 입력을 보관하지 못했어요. 저장하지 않고 이동하면 현재 입력을 복구할 수 없어요.'
          }
        </p>
      )}
    </>
  );
}
