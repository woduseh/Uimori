import { QueryClientContext } from '@tanstack/react-query';
import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  collectStoryUiBoundVariables,
  extractStoryUiVariableBindings,
  hydrateStoryUiVariableValue,
  storyUiBlockCss,
} from '#story-ui/scan';
import type { StoryUiSegment } from '#story-ui';
import type { ThemeDefinition } from '../core/themes.js';
import type { RunReceipt } from '../core/types.js';
import { api, ApiError, definiteRejection } from './api.js';
import { queryKeys } from './lib/query-client.js';
import { storageKeys } from './storage-keys.js';
import {
  createStoryUiSurface,
  type StoryUiActionPayload,
  StoryUiImageUrls,
  StoryUiSurface,
} from './story-ui-catalog.js';
import { readStoryUiDraft, storyUiDraftChanges, writeStoryUiDraft } from './story-ui-draft.js';
import { useStoryUiStyleSheet } from './story-ui-style-loader.js';
import { modelStoryUiCss, scopedStoryUiCss, useStoryUiPresentation } from './story-ui-theme.js';
import './story-ui-core.css';

type UiSegment = Extract<StoryUiSegment, { kind: 'ui' }>;
type Command = { body: Record<string, unknown> };
const commands = new Map<string, Command>();

export function StoryUi({
  segment,
  chatId,
  sourceId,
  sourceHash,
  latest,
  refresh,
  actionBlockId,
  beginAdmission,
  style,
  customTheme,
  actionNote,
}: {
  segment: UiSegment;
  actionNote?: string;
  style?: import('#story-ui/scan').StoryUiStyleSetting;
  customTheme?: ThemeDefinition['storyUi'];
  chatId?: string;
  sourceId?: string;
  sourceHash?: string;
  latest?: boolean;
  refresh?: () => Promise<void>;
  actionBlockId?: string;
  beginAdmission?: () => (run: RunReceipt) => void;
}) {
  const queryClient = useContext(QueryClientContext);
  const themeId = useId();
  const presentation = useStoryUiPresentation(style, segment.messages);
  const theme = customTheme ?? presentation.theme?.storyUi;
  const effectiveStyle = theme?.baseStyle ?? presentation.style;
  useStoryUiStyleSheet(effectiveStyle);
  const root = segment.messages[0]?.createSurface.components.find(
    (component) => component.id === 'root'
  );
  const frame = root?.component === 'Frame' ? root : undefined;
  const css = useMemo(() => scopedStoryUiCss(theme?.css ?? '', themeId), [theme?.css, themeId]);
  const blockCss = theme ? '' : storyUiBlockCss(style, segment.messages, presentation);
  const authored = useMemo(() => modelStoryUiCss(blockCss, themeId), [blockCss, themeId]);
  const bindings = useMemo(
    () => extractStoryUiVariableBindings(segment.messages),
    [segment.messages]
  );
  const syncActive = Boolean(latest && chatId && sourceId && sourceHash && bindings.length > 0);
  const [action, setAction] = useState<StoryUiActionPayload>();
  const [mode, setMode] = useState<'short' | 'continue'>('short');
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [failure, setFailure] = useState<ApiError>();
  const [draftNotKept, setDraftNotKept] = useState(false);
  const callback = useRef(setAction);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const suppressSyncRef = useRef(false);
  const userEditedRef = useRef(false);
  const lastSyncedJsonRef = useRef('');
  const draftKey =
    sourceId && sourceHash
      ? storageKeys.storyUiDraft(
          String(chatId),
          sourceId,
          sourceHash,
          String(actionBlockId ?? segment.id)
        )
      : undefined;
  callback.current = (next) => {
    if (!pending) setAction(next);
  };
  const [surface] = useState(() =>
    createStoryUiSurface(segment.messages, (payload) => callback.current(payload))
  );
  useEffect(() => {
    if (!surface) return;
    const initial = structuredClone(surface.dataModel.root());
    const draftChanges = draftKey ? readStoryUiDraft(draftKey) : [];
    suppressSyncRef.current = true;
    for (const change of draftChanges) {
      try {
        surface.dataModel.set(change.path, change.value);
      } catch {}
    }
    suppressSyncRef.current = false;
    userEditedRef.current = false;
    lastSyncedJsonRef.current = JSON.stringify(
      collectStoryUiBoundVariables(segment.messages, surface.dataModel.root())
    );
    const controller = new AbortController();
    if (syncActive && chatId) {
      const draftPointers = new Set(draftChanges.map((change) => change.path));
      void api<{ values?: Record<string, string> }>(
        `/chats/${encodeURIComponent(chatId)}/variables`,
        undefined,
        'GET',
        controller.signal
      )
        .then((data) => {
          if (controller.signal.aborted || userEditedRef.current || !data?.values) return;
          suppressSyncRef.current = true;
          try {
            for (const binding of bindings) {
              if (
                draftPointers.has(binding.pointer) ||
                !Object.hasOwn(data.values, binding.variableName)
              )
                continue;
              try {
                surface.dataModel.set(
                  binding.pointer,
                  hydrateStoryUiVariableValue(
                    binding.kind,
                    binding.variant,
                    data.values[binding.variableName]!
                  )
                );
              } catch {}
            }
          } finally {
            suppressSyncRef.current = false;
            lastSyncedJsonRef.current = JSON.stringify(
              collectStoryUiBoundVariables(segment.messages, surface.dataModel.root())
            );
          }
        })
        .catch(() => {});
    }
    const unsubscribe = surface.dataModel.subscribe(() => {
      if (draftKey) {
        setDraftNotKept(
          !writeStoryUiDraft(draftKey, storyUiDraftChanges(initial, surface.dataModel.root()))
        );
      }
      if (suppressSyncRef.current) return;
      userEditedRef.current = true;
      if (!syncActive || !chatId || !sourceId || !sourceHash) return;
      const nextValues = collectStoryUiBoundVariables(segment.messages, surface.dataModel.root());
      const nextJson = JSON.stringify(nextValues);
      if (nextJson === lastSyncedJsonRef.current) return;
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = setTimeout(() => {
        void api(
          `/chats/${encodeURIComponent(chatId)}/story-ui/inputs`,
          {
            sourceRevision: sourceId,
            sourceHash,
            blockId: actionBlockId ?? segment.id,
            values: nextValues,
          },
          'POST'
        )
          .then(() => {
            lastSyncedJsonRef.current = nextJson;
            void queryClient?.invalidateQueries({ queryKey: queryKeys.chatVariables(chatId) });
          })
          .catch(() => {});
      }, 300);
    });
    return () => {
      controller.abort();
      clearTimeout(syncTimerRef.current);
      unsubscribe();
    };
  }, [
    surface,
    draftKey,
    syncActive,
    chatId,
    sourceId,
    sourceHash,
    actionBlockId,
    segment.id,
    segment.messages,
    bindings,
    queryClient,
  ]);
  const submit = async () => {
    if (!action || !chatId || !sourceId || !sourceHash || pending) return;
    clearTimeout(syncTimerRef.current);
    const inputValues =
      surface && bindings.length > 0
        ? collectStoryUiBoundVariables(segment.messages, surface.dataModel.root())
        : undefined;
    const identity = JSON.stringify([
      chatId,
      sourceId,
      sourceHash,
      actionBlockId ?? segment.id,
      action.name,
      action.sourceComponentId,
      action.context,
      inputValues ?? null,
      mode,
    ]);
    const command = commands.get(identity) ?? {
      body: {
        sourceRevision: sourceId,
        sourceHash,
        blockId: actionBlockId ?? segment.id,
        surfaceId: segment.surfaceId,
        eventName: action.name,
        componentId: action.sourceComponentId,
        context: action.context,
        ...(inputValues && Object.keys(inputValues).length > 0 ? { inputValues } : {}),
        mode,
        idempotencyKey: crypto.randomUUID(),
      },
    };
    commands.set(identity, command);
    setPending(true);
    setFailed(false);
    setFailure(undefined);
    const admitted = beginAdmission?.();
    try {
      const run = await api<RunReceipt>(
        `/chats/${encodeURIComponent(chatId)}/story-ui/actions`,
        command.body
      );
      admitted?.(run);
      commands.delete(identity);
      if (draftKey) writeStoryUiDraft(draftKey, []);
      if (bindings.length > 0) {
        if (inputValues) lastSyncedJsonRef.current = JSON.stringify(inputValues);
        void queryClient?.invalidateQueries({ queryKey: queryKeys.chatVariables(chatId) });
      }
      setAction(undefined);
      try {
        await refresh?.();
      } catch {
        setFailed(true);
      }
    } catch (error) {
      if (error instanceof ApiError) setFailure(error);
      if (definiteRejection(error)) commands.delete(identity);
      setFailed(true);
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="story-ui-block" data-authored={authored ? '' : undefined}>
      <section
        className="story-ui"
        data-story-ui-style={effectiveStyle}
        data-story-ui-custom={theme ? themeId : undefined}
        data-story-ui-authored={authored ? themeId : undefined}
        data-story-ui-root={root?.component}
        data-story-ui-kind={frame ? String(frame.kind ?? 'panel') : undefined}
        data-story-ui-accent={typeof frame?.accent === 'string' ? frame.accent : undefined}
        data-story-ui-surface={typeof frame?.surface === 'string' ? frame.surface : undefined}
      >
        {css && <style>{css}</style>}
        {authored && <style>{authored}</style>}
        {surface && (
          <div className="story-ui-surface" inert={!!action && !!chatId && latest}>
            <StoryUiImageUrls.Provider value={segment.imageUrls}>
              <StoryUiSurface surface={surface} />
            </StoryUiImageUrls.Provider>
          </div>
        )}
        {!surface && <p role="status">{'이야기 화면을 표시할 수 없어요.'}</p>}
      </section>
      {draftNotKept && (
        <p className="error" role="alert">
          {'입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.'}
        </p>
      )}
      {action &&
        (latest && chatId ? (
          <div className="story-ui-action">
            <label>
              <input
                type="radio"
                name={`${themeId}-mode`}
                checked={mode === 'short'}
                disabled={pending}
                onChange={() => setMode('short')}
              />
              {'이 대화만 이어가기'}
            </label>
            <label>
              <input
                type="radio"
                name={`${themeId}-mode`}
                checked={mode === 'continue'}
                disabled={pending}
                onChange={() => setMode('continue')}
              />
              {'다음 장면으로 이어가기'}
            </label>
            {failed && (
              <p role="alert">
                {failure ? failure.message : '요청을 보내지 못했어요. 다시 시도해 주세요.'}
              </p>
            )}
            <button
              type="button"
              className="primary"
              disabled={pending}
              onClick={() => void submit()}
            >
              {'보내기'}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={pending}
              onClick={() => setAction(undefined)}
            >
              {'취소'}
            </button>
          </div>
        ) : (
          <p role="status">{actionNote ?? '이 장면에서 분기한 뒤 선택할 수 있어요.'}</p>
        ))}
    </div>
  );
}
