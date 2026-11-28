import { useCallback, useEffect, useRef, useState } from 'react';
import { BookText, ListTree, SlidersHorizontal, X } from 'lucide-react';
import { ActionMenu } from './ActionMenu.js';
import { chatSettingsEndpoints, outlineEndpoints } from '#contracts';
import { api, callEndpoint } from './api.js';
import { formatNumber } from './format.js';
import { toUiMessage } from './api-errors.js';

import { IconButton } from './IconButton.js';
import { OUTLINE_REFRESH_EVENT } from './outline-helper.js';
import type { OutlineFocus } from '../core/outline.js';
const _ko_prompts_level: Record<string, string> = {
  theme: '작품 방향과 주제',
  mainStory: '메인 스토리',
  arc: '큰 사건',
  episode: '회차',
  beat: '작은 사건',
};

type NextRequestState = {
  focus: OutlineFocus;
  pendingOptions: boolean;
  storyGuide: boolean;
};

export function NextRequestStatus({
  chatId,
  refreshKey,
  compact,
  onOpenOutline,
  onOpenOptions,
  onOpenStoryGuide,
}: {
  chatId: string;
  refreshKey: string | null;
  compact: boolean;
  onOpenOutline: (nodeId: string) => void;
  onOpenOptions: () => void;
  onOpenStoryGuide: () => void;
}) {
  const [state, setState] = useState<NextRequestState>({
    focus: null,
    pendingOptions: false,
    storyGuide: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const base = `/chats/${encodeURIComponent(chatId)}`;
  const load = useCallback(async () => {
    const current = ++generation.current;
    const [focus, options, guide] = await Promise.allSettled([
      api<OutlineFocus>(`${base}/outline/focus`),
      callEndpoint(chatSettingsEndpoints.readOptions, { chatId }),
      callEndpoint(chatSettingsEndpoints.readStoryGuide, { chatId }),
    ]);
    if (current !== generation.current) return;
    setState((old) => ({
      focus: focus.status === 'fulfilled' ? focus.value : old.focus,
      pendingOptions:
        options.status === 'fulfilled' ? options.value.pending.length > 0 : old.pendingOptions,
      storyGuide: guide.status === 'fulfilled' ? guide.value.config.enabled : old.storyGuide,
    }));
  }, [base, chatId]);
  useEffect(() => {
    const refresh = () => void load();
    for (const event of [OUTLINE_REFRESH_EVENT, 'chat-options-changed', 'focus'])
      addEventListener(event, refresh);
    return () => {
      generation.current++;
      for (const event of [OUTLINE_REFRESH_EVENT, 'chat-options-changed', 'focus'])
        removeEventListener(event, refresh);
    };
  }, [load]);
  const loadedKey = useRef<string | null>(null);
  useEffect(() => {
    if (refreshKey === null || refreshKey === loadedKey.current) return;
    loadedKey.current = refreshKey;
    void load();
  }, [load, refreshKey]);
  const { focus, pendingOptions, storyGuide } = state;
  const count = (focus ? 1 : 0) + (pendingOptions ? 1 : 0) + (storyGuide ? 1 : 0);
  if (!count) return null;
  async function clear() {
    setBusy(true);
    setError(null);
    try {
      await callEndpoint(outlineEndpoints.setFocus, { chatId, nodeId: null });
      generation.current++;
      setState((old) => ({ ...old, focus: null }));
      dispatchEvent(new Event(OUTLINE_REFRESH_EVENT));
    } catch (cause) {
      setError(toUiMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  const failure = error && (
    <span className="error" role="alert">
      {error}
    </span>
  );
  if (compact)
    return (
      <div className="next-request-status">
        <ActionMenu
          className="next-request-menu"
          placement="top"
          viewport
          label={`다음 요청에 적용할 상태 ${formatNumber(Number(count))}개`}
          summary={
            <span className="next-request-summary">{`다음 요청 ${formatNumber(count)}`}</span>
          }
        >
          <div className="action-menu-group">
            {focus && (
              <button type="button" onClick={() => onOpenOutline(focus.nodeId)}>
                <ListTree size={18} aria-hidden="true" />
                {'진행 중 플롯'}: {_ko_prompts_level[focus.level] ?? focus.level} {focus.title}
              </button>
            )}
            {pendingOptions && (
              <button type="button" onClick={onOpenOptions}>
                <SlidersHorizontal size={18} aria-hidden="true" />
                {'1회 옵션 예약'}
              </button>
            )}
            {storyGuide && (
              <button type="button" onClick={onOpenStoryGuide}>
                <BookText size={18} aria-hidden="true" />
                {'원작 참고'}
              </button>
            )}
          </div>
          {focus && (
            <div className="action-menu-group">
              <button type="button" disabled={busy} onClick={() => void clear()}>
                <X size={18} aria-hidden="true" />
                {'진행 중 플롯 해제'}
              </button>
            </div>
          )}
        </ActionMenu>
        {failure}
      </div>
    );
  return (
    <div
      className="composer-status next-request-status"
      role="group"
      aria-label={'다음 요청에 적용'}
    >
      {focus && (
        <span className="next-request-item outline-focus-status">
          <ListTree size={14} aria-hidden="true" />
          <span>{'진행 중 플롯'}</span>
          <button
            type="button"
            className="link-button"
            aria-label={`${focus.title} 플롯 열기`}
            onClick={() => onOpenOutline(focus.nodeId)}
          >
            {_ko_prompts_level[focus.level] ?? focus.level} {focus.title}
          </button>
          <IconButton
            label={'진행 중 플롯 해제'}
            icon={X}
            size={14}
            className="fork-notice-close"
            disabled={busy}
            onClick={() => void clear()}
          />
        </span>
      )}
      {pendingOptions && (
        <button type="button" className="link-button next-request-item" onClick={onOpenOptions}>
          <SlidersHorizontal size={14} aria-hidden="true" />
          {'1회 옵션 예약'}
        </button>
      )}
      {storyGuide && (
        <button type="button" className="link-button next-request-item" onClick={onOpenStoryGuide}>
          <BookText size={14} aria-hidden="true" />
          {'원작 참고'}
        </button>
      )}
      {failure}
    </div>
  );
}
