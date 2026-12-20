import { type EndpointInput, storyEndpoints } from '#contracts';
import {
  isReservedStoryUiEventName,
  resolveVerifiedStoryUiHostAction,
  storyUiBlockCss,
  type StoryUiBlockSegment,
  type StoryUiDocument,
  type StoryUiHostPanel,
  type StoryUiStyleSetting,
} from '#story-ui/scan';
import { QueryClientContext } from '@tanstack/react-query';
import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ThemeDefinition } from '../../../core/themes.js';
import type { RunReceipt } from '../../../core/types.js';
import { ApiError, callEndpoint, definiteRejection } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { storageKeys } from '../../lib/storage-keys.js';
import {
  type StoryUiActionPayload,
  type StoryUiImagePolicy,
  StoryUiSurface,
} from './story-ui-catalog.js';
import { readStoryUiDraft, writeStoryUiDraft } from './story-ui-draft.js';
import { modelStoryUiCss, scopedStoryUiCss, useStoryUiPresentation } from './story-ui-theme.js';
import './story-ui-core.css';
import './story-ui-styles.css';

type Command = { input: EndpointInput<typeof storyEndpoints.runStoryUiAction> };
const commands = new Map<string, Command>();

export const StoryUi = memo(function StoryUi({
  segment,
  originalDoc,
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
  allowedImageUrls,
  disableBotAssets = false,
  actionNote,
  readComposerDraft,
  onApplyComposerPrefill,
  onOpenDirectingPanel,
}: {
  segment: StoryUiBlockSegment;
  originalDoc?: StoryUiDocument;
  actionNote?: string;
  style?: StoryUiStyleSetting;
  customTheme?: ThemeDefinition['storyUi'];
  storyUiEnabled?: boolean;
  runActive?: boolean;
  hasWorkControls?: boolean;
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
  const presentation = useStoryUiPresentation(style, segment.doc);
  const theme = customTheme ?? presentation.theme?.storyUi;
  const effectiveStyle = theme?.baseStyle ?? presentation.style;
  const firstNode = segment.doc.nodes.find((n) => n.kind === 'element' || n.kind === 'canvas');
  const rootFrame =
    firstNode?.kind === 'element' && firstNode.tag === 'Frame' ? firstNode : undefined;

  const css = useMemo(() => scopedStoryUiCss(theme?.css ?? '', themeId), [theme?.css, themeId]);
  const blockCss = theme ? '' : storyUiBlockCss(style, segment.doc, presentation);
  const authored = useMemo(() => modelStoryUiCss(blockCss, themeId), [blockCss, themeId]);

  const imagePolicy = useMemo<StoryUiImagePolicy | undefined>(() => {
    if (!disableBotAssets && allowedImageUrls === undefined) return undefined;
    return {
      ...(allowedImageUrls !== undefined ? { allowedUrls: new Set(allowedImageUrls) } : {}),
      ...(disableBotAssets ? { disableBotAssets: true } : {}),
    };
  }, [allowedImageUrls, disableBotAssets]);

  const interactive = Boolean(
    latest &&
      chatId &&
      sourceId &&
      sourceHash &&
      storyUiEnabled !== false &&
      !runActive &&
      !segment.streaming
  );
  const readOnlyNotice =
    actionNote ??
    (segment.streaming
      ? '화면 생성이 끝난 뒤 선택할 수 있어요.'
      : storyUiEnabled === false
        ? '이 채팅에서 이야기 UI가 꺼져 있어요.'
        : runActive
          ? '응답이 끝난 뒤 선택할 수 있어요.'
          : '이 장면에서 분기한 뒤 선택할 수 있어요.');

  const draftKey =
    sourceId && sourceHash
      ? storageKeys.storyUiDraft(
          String(chatId),
          sourceId,
          sourceHash,
          String(actionBlockId ?? segment.id)
        )
      : undefined;

  // Preserves local interactive UI state (Tabs, Details) across streaming updates without snap-back.
  const uiStateRef = useRef<Map<string, unknown>>(new Map());
  const setUiState = useCallback((key: string, value: unknown) => {
    uiStateRef.current.set(key, value);
  }, []);

  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() =>
    draftKey ? readStoryUiDraft(draftKey) : {}
  );
  const [draftNotKept, setDraftNotKept] = useState(false);

  const setFieldValue = useCallback(
    (name: string, value: string) => {
      setFieldValues((prev) => {
        if (prev[name] === value) return prev;
        const next = { ...prev, [name]: value };
        if (draftKey) {
          setDraftNotKept(!writeStoryUiDraft(draftKey, next));
        }
        return next;
      });
    },
    [draftKey]
  );

  const [action, setAction] = useState<StoryUiActionPayload>();
  const [hostNotice, setHostNotice] = useState<string | null>(null);
  const [prefillPrompt, setPrefillPrompt] = useState<{ text: string } | null>(null);
  const [mode, setMode] = useState<'short' | 'continue'>('short');
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [failure, setFailure] = useState<ApiError>();
  const prefillPromptRef = useRef<HTMLDivElement>(null);
  const prevInteractiveRef = useRef(interactive);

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
    if (draftKey) setFieldValues(readStoryUiDraft(draftKey));
  }, [chatId, sourceId, sourceHash, draftKey]);

  const handleAction = useCallback(
    (next: StoryUiActionPayload) => {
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
          originalDoc ?? segment.doc,
          next.sourceComponentId,
          next.name,
          next.context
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
    },
    [
      pending,
      interactive,
      readOnlyNotice,
      originalDoc,
      segment.doc,
      chatId,
      queryClient,
      hasWorkControls,
      onOpenDirectingPanel,
      readComposerDraft,
      onApplyComposerPrefill,
    ]
  );

  const submit = async () => {
    if (
      !action ||
      isReservedStoryUiEventName(action.name) ||
      !interactive ||
      !chatId ||
      !sourceId ||
      !sourceHash ||
      pending
    ) {
      return;
    }
    const mergedContext: Record<string, unknown> = {
      ...fieldValues,
      ...action.context,
    };
    const identity = JSON.stringify([
      chatId,
      sourceId,
      sourceHash,
      actionBlockId ?? segment.id,
      action.name,
      action.sourceComponentId,
      mergedContext,
      mode,
    ]);
    const command = commands.get(identity) ?? {
      input: {
        chatId,
        sourceRevision: sourceId,
        sourceHash,
        blockId: actionBlockId ?? segment.id,
        eventName: action.name,
        componentId: action.sourceComponentId,
        context: mergedContext,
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
      if (draftKey) writeStoryUiDraft(draftKey, {});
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
    <div
      className="story-ui-block"
      data-authored={authored ? '' : undefined}
      data-streaming={segment.streaming ? '' : undefined}
    >
      <section
        className="story-ui"
        data-story-ui-style={effectiveStyle}
        data-story-ui-custom={theme ? themeId : undefined}
        data-story-ui-authored={authored ? themeId : undefined}
        data-story-ui-root={
          rootFrame ? 'Frame' : firstNode?.kind === 'canvas' ? 'Canvas' : undefined
        }
        data-story-ui-kind={rootFrame ? (rootFrame.attrs.kind ?? 'panel') : undefined}
        data-story-ui-accent={rootFrame?.attrs.accent}
        data-story-ui-surface={rootFrame?.attrs.surface}
      >
        {css && <style>{css}</style>}
        {authored && <style>{authored}</style>}
        <div className="story-ui-surface" inert={(!!action || !!prefillPrompt) && interactive}>
          <StoryUiSurface
            doc={segment.doc}
            imageUrls={disableBotAssets ? undefined : segment.imageUrls}
            imagePolicy={imagePolicy}
            onAction={handleAction}
            fieldValues={fieldValues}
            setFieldValue={setFieldValue}
            uiState={uiStateRef.current}
            setUiState={setUiState}
          />
        </div>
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

export function LegacyStoryUi({ text }: { text: string }) {
  return (
    <details className="story-ui-legacy" data-testid="story-ui-legacy">
      <summary>{'이전 버전(A2UI) 이야기 화면 블록이에요.'}</summary>
      <pre>{text}</pre>
    </details>
  );
}
