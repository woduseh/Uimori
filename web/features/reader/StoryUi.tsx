import { chatSettingsEndpoints, type EndpointInput, storyEndpoints } from '#contracts';
import { QueryClientContext } from '@tanstack/react-query';
import { memo, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  collectStoryUiBoundVariables,
  extractStoryUiVariableBindings,
  hydrateStoryUiVariableValue,
  isReservedStoryUiEventName,
  resolveVerifiedStoryUiHostAction,
  storyUiBlockCss,
  type StoryUiHostPanel,
  type StoryUiMessage,
  type WorkStoryUiStyleInput,
} from '#story-ui/scan';
import { getPointer, type StoryUiSegment } from '#story-ui';
import type { ThemeDefinition } from '../../../core/themes.js';
import type { RunReceipt } from '../../../core/types.js';
import { ApiError, callEndpoint, definiteRejection } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { storageKeys } from '../../lib/storage-keys.js';
import {
  createStoryUiSurface,
  type StoryUiActionPayload,
  type StoryUiImagePolicy,
  StoryUiImagePolicyContext,
  StoryUiImageUrls,
  StoryUiSurface,
} from './story-ui-catalog.js';
import { readStoryUiDraft, storyUiDraftChanges, writeStoryUiDraft } from './story-ui-draft.js';
import { useStoryUiStyleSheet } from './story-ui-style-loader.js';
import {
  compileWorkStoryUiCss,
  modelStoryUiCss,
  scopedStoryUiCss,
  useStoryUiPresentation,
} from './story-ui-theme.js';
import './story-ui-core.css';

type UiSegment = Extract<StoryUiSegment, { kind: 'ui' }>;
type Command = { input: EndpointInput<typeof storyEndpoints.runStoryUiAction> };
const commands = new Map<string, Command>();

export const StoryUi = memo(function StoryUi({
  segment,
  originalMessages,
  chatId,
  sourceId,
  sourceHash,
  latest,
  storyUiEnabled,
  runActive = false,
  hasWorkControls = false,
  refresh,
  actionBlockId,
  beginAdmission,
  style,
  customTheme,
  workStoryUi,
  disableVariableSync,
  allowRegex: allowRegexProp,
  allowedImageUrls,
  disableBotAssets = false,
  actionNote,
  readComposerDraft,
  onApplyComposerPrefill,
  onOpenDirectingPanel,
}: {
  segment: UiSegment;
  originalMessages?: StoryUiMessage[];
  actionNote?: string;
  style?: import('#story-ui/scan').StoryUiStyleSetting;
  customTheme?: ThemeDefinition['storyUi'];
  workStoryUi?: WorkStoryUiStyleInput;
  storyUiEnabled?: boolean;
  runActive?: boolean;
  hasWorkControls?: boolean;
  disableVariableSync?: boolean;
  allowRegex?: boolean;
  allowedImageUrls?: readonly string[];
  disableBotAssets?: boolean;
  chatId?: string;
  sourceId?: string;
  sourceHash?: string;
  latest?: boolean;
  refresh?: () => Promise<void>;
  actionBlockId?: string;
  beginAdmission?: () => (run: RunReceipt) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
  onOpenDirectingPanel?: (panel: StoryUiHostPanel, pinSlot?: string) => void;
}) {
  const queryClient = useContext(QueryClientContext);
  const themeId = useId();
  const presentation = useStoryUiPresentation(style, segment.messages, workStoryUi);
  const theme = customTheme ?? presentation.theme?.storyUi;
  const effectiveStyle = theme?.baseStyle ?? presentation.style;
  useStoryUiStyleSheet(effectiveStyle);
  const root = segment.messages[0]?.createSurface.components.find(
    (component) => component.id === 'root'
  );
  const frame = root?.component === 'Frame' ? root : undefined;
  const css = useMemo(() => scopedStoryUiCss(theme?.css ?? '', themeId), [theme?.css, themeId]);
  const workCss = useMemo(
    () => (theme ? '' : compileWorkStoryUiCss(presentation.workStoryUi, themeId, 'surface')),
    [theme, presentation.workStoryUi, themeId]
  );
  const blockCss = theme ? '' : storyUiBlockCss(style, segment.messages, presentation);
  const authored = useMemo(() => modelStoryUiCss(blockCss, themeId), [blockCss, themeId]);
  const bindings = useMemo(
    () => extractStoryUiVariableBindings(segment.messages, { disableVariableSync }),
    [segment.messages, disableVariableSync]
  );
  const allowRegex = allowRegexProp ?? !disableVariableSync;
  const imagePolicy = useMemo<StoryUiImagePolicy | undefined>(() => {
    if (!disableBotAssets && allowedImageUrls === undefined) return undefined;
    return {
      ...(allowedImageUrls !== undefined ? { allowedUrls: new Set(allowedImageUrls) } : {}),
      ...(disableBotAssets ? { disableBotAssets: true } : {}),
    };
  }, [allowedImageUrls, disableBotAssets]);
  const interactive = Boolean(
    latest && chatId && sourceId && sourceHash && storyUiEnabled !== false && !runActive
  );
  const readOnlyNotice =
    actionNote ??
    (storyUiEnabled === false
      ? '이 채팅에서 이야기 UI가 꺼져 있어요.'
      : runActive
        ? '응답이 끝난 뒤 선택할 수 있어요.'
        : '이 장면에서 분기한 뒤 선택할 수 있어요.');
  const syncActive = Boolean(interactive && bindings.length > 0);
  const [action, setAction] = useState<StoryUiActionPayload>();
  const [hostNotice, setHostNotice] = useState<string | null>(null);
  const [prefillPrompt, setPrefillPrompt] = useState<{ text: string } | null>(null);
  const [mode, setMode] = useState<'short' | 'continue'>('short');
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [failure, setFailure] = useState<ApiError>();
  const [draftNotKept, setDraftNotKept] = useState(false);
  const prefillPromptRef = useRef<HTMLDivElement>(null);
  const callback = useRef<(next: StoryUiActionPayload) => void>(() => {});
  const prevInteractiveRef = useRef(interactive);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const suppressSyncRef = useRef(false);
  const lastSyncedJsonRef = useRef('');
  const pendingSyncValuesRef = useRef<Record<string, string> | null>(null);
  const dirtyPointersRef = useRef<Map<string, number>>(new Map());
  const editVersionRef = useRef(0);
  const draftKey =
    sourceId && sourceHash
      ? storageKeys.storyUiDraft(
          String(chatId),
          sourceId,
          sourceHash,
          String(actionBlockId ?? segment.id)
        )
      : undefined;
  useEffect(() => {
    if (prevInteractiveRef.current && !interactive) {
      setPrefillPrompt(null);
      setAction(undefined);
    }
    prevInteractiveRef.current = interactive;
  }, [interactive]);
  useEffect(() => {
    if (prefillPrompt && interactive) {
      prefillPromptRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [prefillPrompt, interactive]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset transient host prompts when switching scenes or chats.
  useEffect(() => {
    setPrefillPrompt(null);
    setHostNotice(null);
    setAction(undefined);
  }, [chatId, sourceId, sourceHash]);
  callback.current = (next) => {
    if (pending) return;
    setHostNotice(null);
    if (isReservedStoryUiEventName(next.name)) {
      setAction(undefined);
      if (!interactive) {
        setPrefillPrompt(null);
        setHostNotice(readOnlyNotice);
        return;
      }
      const verified = resolveVerifiedStoryUiHostAction(
        originalMessages ?? segment.messages,
        next.sourceComponentId,
        next.name,
        next.context,
        next.userMessage
      );
      if (!verified) {
        setPrefillPrompt(null);
        setHostNotice('지원하지 않는 화면 동작이에요.');
        return;
      }
      if (verified.kind === 'state') {
        setPrefillPrompt(null);
        if (!chatId) {
          setHostNotice(readOnlyNotice);
          return;
        }
        setPending(true);
        void (async () => {
          try {
            const result = await callEndpoint(storyEndpoints.applyWorkStateAction, {
              chatId,
              operations: verified.operations,
            });
            if (queryClient) {
              void queryClient.invalidateQueries({ queryKey: queryKeys.workStatePrefix(chatId) });
              if (result.changedControls) {
                void queryClient.invalidateQueries({ queryKey: queryKeys.workControls(chatId) });
              }
            }
            setHostNotice('작품 상태를 반영했어요.');
          } catch (err) {
            setHostNotice(err instanceof Error ? err.message : '상태를 반영하지 못했어요.');
          } finally {
            setPending(false);
          }
        })();
        return;
      }
      if (verified.kind === 'openPanel') {
        setPrefillPrompt(null);
        if (verified.panel === 'work' && !hasWorkControls) {
          setHostNotice('이 작품에는 조절할 작품 설정이 없어요.');
          return;
        }
        onOpenDirectingPanel?.(verified.panel);
        return;
      }
      const currentDraft = readComposerDraft?.() ?? '';
      if (!currentDraft.trim()) {
        setPrefillPrompt(null);
        onApplyComposerPrefill?.('replace', verified.text);
        setHostNotice('입력창에 초안을 채웠어요. 확인한 뒤 보내세요.');
      } else {
        setPrefillPrompt({ text: verified.text });
      }
      return;
    }
    setPrefillPrompt(null);
    setAction(next);
  };
  const [surface] = useState(() =>
    createStoryUiSurface(segment.messages, (payload) => callback.current(payload), { allowRegex })
  );
  useEffect(() => {
    if (!surface) return;
    const initial = structuredClone(surface.dataModel.root());
    const draftChanges = draftKey ? readStoryUiDraft(draftKey) : [];
    const draftPointers = new Set(draftChanges.map((change) => change.path));
    suppressSyncRef.current = true;
    for (const change of draftChanges) {
      try {
        surface.dataModel.set(change.path, change.value);
      } catch {}
    }
    suppressSyncRef.current = false;
    dirtyPointersRef.current = new Map();
    pendingSyncValuesRef.current = null;
    for (const binding of bindings) {
      if (draftPointers.has(binding.pointer)) {
        dirtyPointersRef.current.set(binding.pointer, ++editVersionRef.current);
      }
    }
    const readPointerMap = () => {
      const collected = collectStoryUiBoundVariables(segment.messages, surface.dataModel.root(), {
        disableVariableSync,
      });
      const map = new Map<string, string>();
      for (const binding of bindings) {
        if (Object.hasOwn(collected, binding.variableName)) {
          map.set(binding.pointer, collected[binding.variableName]!);
        }
      }
      return { collected, map };
    };
    const initialSnapshot = readPointerMap();
    let prevPointerMap = initialSnapshot.map;
    lastSyncedJsonRef.current = syncActive ? '' : JSON.stringify(initialSnapshot.collected);
    const controller = new AbortController();
    let initialized = !syncActive;
    const sendSync = (
      values: Record<string, string>,
      versionsSnapshot: ReadonlyMap<string, number>
    ) => {
      if (!syncActive || !chatId || !sourceId || !sourceHash) return;
      const nextJson = JSON.stringify(values);
      void callEndpoint(storyEndpoints.saveStoryUiInputs, {
        chatId,
        sourceRevision: sourceId,
        sourceHash,
        blockId: actionBlockId ?? segment.id,
        values,
      })
        .then(() => {
          for (const [pointer, version] of versionsSnapshot) {
            if (dirtyPointersRef.current.get(pointer) === version) {
              dirtyPointersRef.current.delete(pointer);
            }
          }
          if (dirtyPointersRef.current.size === 0) {
            lastSyncedJsonRef.current = nextJson;
          }
          void queryClient?.invalidateQueries({ queryKey: queryKeys.chatVariables(chatId) });
        })
        .catch(() => {});
    };
    const applyServerValues = (serverValues: Record<string, string>, isInitialLoad: boolean) => {
      suppressSyncRef.current = true;
      try {
        for (const binding of bindings) {
          if (dirtyPointersRef.current.has(binding.pointer)) continue;
          if (!Object.hasOwn(serverValues, binding.variableName)) continue;
          const nextHydrated = hydrateStoryUiVariableValue(
            binding.kind,
            binding.variant,
            serverValues[binding.variableName]!
          );
          const currentVal = getPointer(surface.dataModel.root(), binding.pointer);
          if (JSON.stringify(currentVal) === JSON.stringify(nextHydrated)) continue;
          try {
            surface.dataModel.set(binding.pointer, nextHydrated);
          } catch {}
        }
      } finally {
        suppressSyncRef.current = false;
      }
      const { collected, map } = readPointerMap();
      prevPointerMap = map;
      if (isInitialLoad) {
        const serverAligned: Record<string, string> = {};
        let draftDiffersFromServer = false;
        for (const binding of bindings) {
          const currentVal = collected[binding.variableName];
          const hasServerVal = Object.hasOwn(serverValues, binding.variableName);
          const serverVal = hasServerVal ? serverValues[binding.variableName]! : undefined;
          if (dirtyPointersRef.current.has(binding.pointer)) {
            if (currentVal !== undefined && serverVal !== currentVal) {
              draftDiffersFromServer = true;
            } else {
              dirtyPointersRef.current.delete(binding.pointer);
            }
          }
          if (hasServerVal) {
            serverAligned[binding.variableName] = serverVal!;
          } else if (currentVal !== undefined && !dirtyPointersRef.current.has(binding.pointer)) {
            serverAligned[binding.variableName] = currentVal;
          }
        }
        lastSyncedJsonRef.current = JSON.stringify(serverAligned);
        if (draftDiffersFromServer && pendingSyncValuesRef.current === null) {
          sendSync(collected, new Map(dirtyPointersRef.current));
        }
      } else if (dirtyPointersRef.current.size === 0) {
        lastSyncedJsonRef.current = JSON.stringify(collected);
      }
    };
    let cacheUnsubscribe: (() => void) | undefined;
    if (syncActive && chatId) {
      const targetKey = queryKeys.chatVariables(chatId);
      const fetchVariables = (signal?: AbortSignal) =>
        callEndpoint(chatSettingsEndpoints.readVariables, { chatId }, signal) as Promise<{
          values?: Record<string, string>;
        }>;
      if (queryClient) {
        cacheUnsubscribe = queryClient.getQueryCache().subscribe((event) => {
          if (controller.signal.aborted || !initialized || event.type !== 'updated') return;
          const key = event.query.queryKey;
          if (
            key.length !== targetKey.length ||
            !key.every((part: unknown, i: number) => part === targetKey[i])
          )
            return;
          if (event.action.type === 'success') {
            const nextData = event.query.state.data as
              | { values?: Record<string, string> }
              | undefined;
            if (nextData?.values) applyServerValues(nextData.values, false);
          } else if (event.action.type === 'invalidate' && !event.query.isActive()) {
            void queryClient
              .fetchQuery({
                queryKey: targetKey,
                queryFn: ({ signal }) => fetchVariables(signal),
                staleTime: 0,
              })
              .catch(() => {});
          }
        });
      }
      const initialLoad = queryClient
        ? queryClient.fetchQuery({
            queryKey: targetKey,
            queryFn: ({ signal }) => fetchVariables(signal),
            staleTime: 0,
          })
        : fetchVariables(controller.signal);
      void initialLoad
        .then((data) => {
          if (controller.signal.aborted || !data?.values) return;
          applyServerValues(data.values, true);
        })
        .catch(() => {})
        .finally(() => {
          initialized = true;
        });
    }
    const unsubscribe = surface.dataModel.subscribe(() => {
      if (draftKey) {
        setDraftNotKept(
          !writeStoryUiDraft(draftKey, storyUiDraftChanges(initial, surface.dataModel.root()))
        );
      }
      if (suppressSyncRef.current) return;
      const { collected: nextValues, map: nextPointerMap } = readPointerMap();
      for (const binding of bindings) {
        if (nextPointerMap.get(binding.pointer) !== prevPointerMap.get(binding.pointer)) {
          dirtyPointersRef.current.set(binding.pointer, ++editVersionRef.current);
        }
      }
      prevPointerMap = nextPointerMap;
      if (!syncActive || !chatId || !sourceId || !sourceHash) return;
      const nextJson = JSON.stringify(nextValues);
      if (nextJson === lastSyncedJsonRef.current) {
        pendingSyncValuesRef.current = null;
        dirtyPointersRef.current.clear();
        clearTimeout(syncTimerRef.current);
        return;
      }
      pendingSyncValuesRef.current = nextValues;
      const versionsSnapshot = new Map(dirtyPointersRef.current);
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = setTimeout(() => {
        pendingSyncValuesRef.current = null;
        sendSync(nextValues, versionsSnapshot);
      }, 300);
    });
    return () => {
      controller.abort();
      clearTimeout(syncTimerRef.current);
      cacheUnsubscribe?.();
      unsubscribe();
      const pendingValues = pendingSyncValuesRef.current;
      if (pendingValues && syncActive && chatId && sourceId && sourceHash) {
        pendingSyncValuesRef.current = null;
        void callEndpoint(storyEndpoints.saveStoryUiInputs, {
          chatId,
          sourceRevision: sourceId,
          sourceHash,
          blockId: actionBlockId ?? segment.id,
          values: pendingValues,
        })
          .then(() => {
            void queryClient?.invalidateQueries({ queryKey: queryKeys.chatVariables(chatId) });
          })
          .catch(() => {});
      }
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
    disableVariableSync,
    queryClient,
  ]);
  const submit = async () => {
    if (
      !action ||
      isReservedStoryUiEventName(action.name) ||
      !interactive ||
      !chatId ||
      !sourceId ||
      !sourceHash ||
      pending
    )
      return;
    clearTimeout(syncTimerRef.current);
    pendingSyncValuesRef.current = null;
    const inputValues =
      surface && bindings.length > 0
        ? collectStoryUiBoundVariables(segment.messages, surface.dataModel.root(), {
            disableVariableSync,
          })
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
      input: {
        chatId,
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
      const run = (await callEndpoint(
        storyEndpoints.runStoryUiAction,
        command.input
      )) as unknown as RunReceipt;
      admitted?.(run);
      commands.delete(identity);
      if (draftKey) writeStoryUiDraft(draftKey, []);
      if (bindings.length > 0) {
        dirtyPointersRef.current.clear();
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
        data-story-ui-work={workCss ? themeId : undefined}
        data-story-ui-authored={authored ? themeId : undefined}
        data-story-ui-root={root?.component}
        data-story-ui-kind={frame ? String(frame.kind ?? 'panel') : undefined}
        data-story-ui-accent={typeof frame?.accent === 'string' ? frame.accent : undefined}
        data-story-ui-surface={typeof frame?.surface === 'string' ? frame.surface : undefined}
      >
        {css && <style>{css}</style>}
        {workCss && <style>{workCss}</style>}
        {authored && <style>{authored}</style>}
        {surface && (
          <div className="story-ui-surface" inert={(!!action || !!prefillPrompt) && interactive}>
            <StoryUiImageUrls.Provider value={disableBotAssets ? undefined : segment.imageUrls}>
              <StoryUiImagePolicyContext.Provider value={imagePolicy}>
                <StoryUiSurface surface={surface} />
              </StoryUiImagePolicyContext.Provider>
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
      {prefillPrompt && interactive && (
        <div
          ref={prefillPromptRef}
          className="story-ui-action story-ui-prefill-prompt"
          role="group"
          aria-label={'초안 채우기 방식 선택'}
          data-testid="story-ui-prefill-prompt"
        >
          <p className="story-ui-prefill-heading">{'입력창에 이미 작성 중인 초안이 있어요.'}</p>
          <p className="story-ui-prefill-preview">{prefillPrompt.text}</p>
          <div className="story-ui-prefill-buttons">
            <button
              type="button"
              className="primary"
              data-testid="story-ui-prefill-insert"
              onClick={() => {
                onApplyComposerPrefill?.('insert', prefillPrompt.text);
                setPrefillPrompt(null);
                setHostNotice('작성 중인 초안 뒤에 덧붙였어요.');
              }}
            >
              {'현재 글 뒤에 삽입'}
            </button>
            <button
              type="button"
              className="secondary"
              data-testid="story-ui-prefill-replace"
              onClick={() => {
                onApplyComposerPrefill?.('replace', prefillPrompt.text);
                setPrefillPrompt(null);
                setHostNotice('입력창 초안을 바꿨어요. 확인한 뒤 보내세요.');
              }}
            >
              {'기존 초안 교체'}
            </button>
            <button
              type="button"
              className="ghost"
              data-testid="story-ui-prefill-cancel"
              onClick={() => setPrefillPrompt(null)}
            >
              {'취소'}
            </button>
          </div>
        </div>
      )}
      {hostNotice && (
        <p className="story-ui-host-notice" role="status" data-testid="story-ui-host-notice">
          {hostNotice}
        </p>
      )}
      {action &&
        !isReservedStoryUiEventName(action.name) &&
        (interactive ? (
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
          <p className="story-ui-host-notice" role="status">
            {readOnlyNotice}
          </p>
        ))}
    </div>
  );
});
