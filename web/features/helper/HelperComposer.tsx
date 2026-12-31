import { ACP_MAX_IMAGES_PER_MESSAGE } from '#contracts';
import {
  type ChangeEvent,
  type ClipboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  type AcpConfigOption,
  type AcpEditorPayload,
  type AcpImageAttachment,
  type AcpSelectionPayload,
  type AcpUsageState,
  formatAcpThoughtLabel,
} from '../../../core/acp.js';
import type { EditorFocus } from '../../../core/editor-focus.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { IconButton } from '../../ui/IconButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { CloseIcon, DropdownIcon, ImageAddIcon, SendIcon, StopIcon } from '../../ui/ui-icons.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { ComposerInput, sendKeyLabel } from '../story/ChatComposer.js';
import type { ActiveEditorContext } from '../library/active-editor-bridge.js';
import { useWorkspaceActions } from '../workspace/WorkspaceNavContext.js';
import type { HelperHandoff, WorkspaceResourceRef } from '../workspace/workspace-nav-reducer.js';
import { acpMessageFits } from './acp-message-size.js';
import { rememberAcpSession } from './acp-session-storage.js';
import { editorHelperSubject } from './editor-helper.js';
import {
  ACP_MESSAGE_TOO_LARGE,
  readImageFile,
  formatOpenEditorLabel,
  formatCompactTokens,
} from './helper-panel-utils.js';

type EditorAttachment = { payload: AcpEditorPayload; focus?: EditorFocus };
type DraftHandoff = Extract<HelperHandoff, { kind: 'draft' }>;

export function useHelperDraft({
  open,
  promptResource,
  handoff,
  liveEditor,
  setDismissedEditorKey,
  onSelectConversation,
  setActionError,
}: {
  open: boolean;
  promptResource: WorkspaceResourceRef | null;
  handoff: HelperHandoff | undefined;
  liveEditor: ActiveEditorContext | null;
  setDismissedEditorKey: (key: string | null) => void;
  onSelectConversation: (id: string) => void;
  setActionError: (message: string | null) => void;
}) {
  const actions = useWorkspaceActions();
  const [{ draft, unsent }, setComposer] = useState({ draft: '', unsent: '' });
  const setDraft = useCallback((text: string) => {
    setComposer((current) => ({ ...current, draft: text }));
  }, []);
  const [images, setImages] = useState<AcpImageAttachment[]>([]);
  const [explicitEditor, setExplicitEditor] = useState<EditorAttachment | null>(null);
  const [pendingDraft, setPendingDraft] = useState<DraftHandoff | null>(null);
  const autoDraftRef = useRef<string | null>(null);
  const pendingImageReads = useRef(new Set<File[]>());
  const [attachedSelection, setAttachedSelection] = useState<AcpSelectionPayload | null>(null);
  const handledHandoffEpoch = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const sendingRef = useRef(false);
  // Card references expire with navigation. Only an explicit editor snapshot outlives it.
  const attachedEditor: EditorAttachment | null = promptResource
    ? {
        payload: {
          targetId: promptResource.id,
          revision: promptResource.revision,
          title: promptResource.title,
          kind: 'prompt-preset',
          source: 'saved',
        },
      }
    : explicitEditor;
  useEffect(() => {
    if (!promptResource) return;
    setExplicitEditor(null);
    setAttachedSelection(null);
  }, [promptResource]);

  const applyHandoff = useStableHandler((handoff: HelperHandoff) => {
    setPendingDraft(null);
    if (handoff.conversationId) {
      onSelectConversation(handoff.conversationId);
      rememberAcpSession(handoff.scope, handoff.conversationId);
    }
    if (handoff.kind === 'draft') {
      pendingImageReads.current.clear();
      autoDraftRef.current = handoff.text;
      setDraft(handoff.text);
      setImages([]);
      setExplicitEditor(null);
      setAttachedSelection(null);
      setDismissedEditorKey(liveEditor?.editorKey ?? null);
      actions.dispatch({
        type: 'APPLY_HELPER_DRAFT',
        scope: handoff.pinScope ? handoff.scope : null,
      });
    } else if (handoff.kind === 'selection') {
      setAttachedSelection({
        sourceId: handoff.sourceId,
        sourceHash: handoff.sourceHash,
        text: handoff.text,
      });
      setExplicitEditor(null);
    } else if (handoff.kind === 'editor') {
      const snap = handoff.snapshot;
      setExplicitEditor({
        payload: {
          targetId: snap.targetId,
          revision: snap.revision,
          title: snap.title,
          kind: snap.kind,
          source: snap.source,
          focus: handoff.focus,
          ...(snap.model !== undefined ? { model: snap.model } : {}),
        },
        focus: handoff.focus,
      });
      setAttachedSelection(null);
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  });

  // Auto-attached prompt cards and untouched template drafts can be replaced
  // directly without interrupting the user with a confirmation dialog.
  const hasUserDraft = Boolean(draft.trim()) && draft !== autoDraftRef.current;
  const hasUnsentInput = Boolean(
    hasUserDraft || images.length || explicitEditor || attachedSelection
  );
  useEffect(() => {
    if (!open) setPendingDraft(null);
  }, [open]);
  useEffect(() => {
    if (!handoff || handoff.epoch <= handledHandoffEpoch.current) return;
    handledHandoffEpoch.current = handoff.epoch;
    if (
      handoff.kind === 'draft' &&
      (hasUnsentInput || pendingImageReads.current.size || sendingRef.current)
    ) {
      setPendingDraft(handoff);
      return;
    }
    applyHandoff(handoff);
  }, [handoff, hasUnsentInput, applyHandoff]);

  const handleAddFiles = useCallback(
    async (files: FileList | File[]) => {
      const incoming = Array.from(files);
      if (!incoming.length) return;
      setActionError(null);
      const next: AcpImageAttachment[] = [];
      pendingImageReads.current.add(incoming);
      try {
        for (const file of incoming) {
          next.push(await readImageFile(file));
          if (!pendingImageReads.current.has(incoming)) return;
        }
      } catch (cause) {
        if (pendingImageReads.current.has(incoming)) {
          setActionError(toUiMessage(cause, '이미지를 첨부하지 못했어요.'));
        }
        return;
      } finally {
        pendingImageReads.current.delete(incoming);
      }
      setImages((current) => {
        const merged = [...current, ...next].slice(0, ACP_MAX_IMAGES_PER_MESSAGE);
        if (!acpMessageFits({ text: '', images: merged })) {
          setActionError(ACP_MESSAGE_TOO_LARGE);
          return current;
        }
        if (current.length + next.length > ACP_MAX_IMAGES_PER_MESSAGE) {
          setActionError(
            `이미지는 한 번에 최대 ${ACP_MAX_IMAGES_PER_MESSAGE}장까지 첨부할 수 있어요.`
          );
        }
        return merged;
      });
    },
    [setActionError]
  );

  return {
    draft,
    setDraft,
    setComposer,
    unsent,
    images,
    setImages,
    attachedEditor,
    setExplicitEditor,
    attachedSelection,
    setAttachedSelection,
    pendingDraft,
    setPendingDraft,
    applyHandoff,
    autoDraftRef,
    sendingRef,
    textareaRef,
    handleAddFiles,
  };
}

type HelperComposerProps = {
  input: ReturnType<typeof useHelperDraft>;
  actionError: string | null;
  effectiveLiveEditor: ActiveEditorContext | null;
  setDismissedEditorKey: (key: string) => void;
  editorSuggestions: string[];
  enterSend: boolean;
  sessionKey: string;
  switchingDisabled: boolean;
  running: boolean;
  acpBlocked: boolean;
  showModelPicker: boolean;
  selectedModelLabel: string;
  modelPickerOpen: boolean;
  onOpenModelPicker: () => void;
  thoughtOption: AcpConfigOption | undefined;
  selectedThoughtValue: string;
  onThoughtChange: (thoughtLevel: string) => void;
  usage: AcpUsageState | null;
  handleSend: (overrideText?: string, options?: { preserveDraft?: boolean }) => Promise<void>;
  handleCancel: () => Promise<void>;
};

export function HelperComposer({
  input,
  actionError,
  effectiveLiveEditor,
  setDismissedEditorKey,
  editorSuggestions,
  enterSend,
  sessionKey,
  switchingDisabled,
  running,
  acpBlocked,
  showModelPicker,
  selectedModelLabel,
  modelPickerOpen,
  onOpenModelPicker,
  thoughtOption,
  selectedThoughtValue,
  onThoughtChange,
  usage,
  handleSend,
  handleCancel,
}: HelperComposerProps) {
  const actions = useWorkspaceActions();
  const {
    draft,
    setDraft,
    setComposer,
    unsent,
    images,
    setImages,
    attachedEditor,
    setExplicitEditor,
    attachedSelection,
    setAttachedSelection,
    textareaRef,
    handleAddFiles,
  } = input;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const usageRatio = usage && usage.size > 0 ? Math.min(1, usage.used / usage.size) : 0;
  const canSend =
    (draft.trim().length > 0 || images.length > 0) && !acpBlocked && !switchingDisabled;

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) void handleAddFiles(event.target.files);
    event.target.value = '';
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (files.length > 0) {
      event.preventDefault();
      void handleAddFiles(files);
    }
  };

  return (
    <div className="helper-composer">
      {actionError && (
        <NoticeBanner compact tone="error">
          {actionError}
        </NoticeBanner>
      )}
      {unsent && (
        <NoticeBanner compact>
          {'전송을 확인하지 못한 이전 요청이 있어요. '}
          <button
            type="button"
            className="link-button"
            disabled={switchingDisabled}
            onClick={() => {
              setComposer((current) => ({
                draft: [current.unsent, current.draft].filter(Boolean).join('\n\n'),
                unsent: '',
              }));
              requestAnimationFrame(() => textareaRef.current?.focus());
            }}
          >
            {draft ? '입력 앞에 붙이기' : '입력창에 복원'}
          </button>
        </NoticeBanner>
      )}
      {(attachedEditor || effectiveLiveEditor || attachedSelection || images.length > 0) && (
        <div className="acp-handoff-strip">
          {attachedEditor && (
            <div className="acp-handoff-chip">
              <span>
                {attachedEditor.focus
                  ? `${attachedEditor.payload.title}: ${editorHelperSubject(attachedEditor.focus)}`
                  : `편집 자료: ${attachedEditor.payload.title}`}
              </span>
              {attachedEditor.payload.source === 'unsaved' && <small>{'미저장'}</small>}
              <IconButton
                icon={CloseIcon}
                size={14}
                label={'편집 자료 첨부 해제'}
                onClick={() => {
                  setExplicitEditor(null);
                  actions.dispatch({ type: 'CLEAR_HELPER_RESOURCE' });
                }}
              />
            </div>
          )}
          {!attachedEditor && effectiveLiveEditor && (
            <div className="acp-handoff-chip">
              <span>{formatOpenEditorLabel(effectiveLiveEditor)}</span>
              {effectiveLiveEditor.dirty && <small>{'미저장'}</small>}
              <IconButton
                icon={CloseIcon}
                size={14}
                label={'열린 자료 컨텍스트 제외'}
                onClick={() => setDismissedEditorKey(effectiveLiveEditor.editorKey)}
              />
            </div>
          )}
          {attachedSelection && (
            <div className="acp-handoff-chip">
              <span>{`선택한 원문 (${attachedSelection.text.length}자)`}</span>
              <IconButton
                icon={CloseIcon}
                size={14}
                label={'선택 원문 해제'}
                onClick={() => setAttachedSelection(null)}
              />
            </div>
          )}
          {editorSuggestions.length > 0 && (
            <div className="acp-suggestion-row">
              {editorSuggestions.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  className="acp-suggestion-chip"
                  disabled={running || switchingDisabled || acpBlocked}
                  onClick={() => void handleSend(suggestion, { preserveDraft: true })}
                >
                  {suggestion}
                </button>
              ))}
            </div>
          )}
          {images.length > 0 && (
            <div className="acp-composer-images" aria-label={'첨부된 이미지'}>
              {images.map((image, index) => (
                <div key={`${image.name ?? 'image'}-${index}`} className="acp-composer-image">
                  <img
                    src={`data:${image.mimeType};base64,${image.data}`}
                    alt={image.name ?? `첨부 이미지 ${index + 1}`}
                  />
                  <button
                    type="button"
                    className="acp-composer-image-remove"
                    aria-label={'첨부 이미지 제거'}
                    onClick={() =>
                      setImages((current) => current.filter((_, itemIndex) => itemIndex !== index))
                    }
                  >
                    <CloseIcon size={12} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="composer-surface acp-composer-box">
        <ComposerInput
          inputRef={textareaRef}
          className="acp-composer-input"
          value={draft}
          disabled={acpBlocked}
          placeholder={'도우미에게 요청…'}
          aria-label={'도우미 요청 입력'}
          enterSend={enterSend}
          resetKey={sessionKey}
          onSend={(value) => void handleSend(value)}
          onChange={(event) => setDraft(event.target.value)}
          onPaste={handlePaste}
        />
        <div className="acp-composer-bar">
          <div className="acp-composer-controls">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              hidden
              onChange={handleFileChange}
            />
            <IconButton
              icon={ImageAddIcon}
              label={'이미지 첨부'}
              size={18}
              disabled={acpBlocked || images.length >= ACP_MAX_IMAGES_PER_MESSAGE}
              onClick={() => fileInputRef.current?.click()}
            />

            {showModelPicker && (
              <button
                type="button"
                className="acp-model-trigger"
                aria-label={`도우미 모델 선택: ${selectedModelLabel}`}
                aria-haspopup="dialog"
                aria-expanded={modelPickerOpen}
                disabled={running || switchingDisabled}
                onClick={onOpenModelPicker}
              >
                <span className="acp-model-trigger-name">{selectedModelLabel}</span>
                <DropdownIcon size={14} aria-hidden="true" />
              </button>
            )}

            {thoughtOption && thoughtOption.options.length > 0 && (
              <select
                className="single-line-select acp-config-select acp-config-thought"
                aria-label={'사고 수준 선택'}
                value={selectedThoughtValue}
                disabled={running || switchingDisabled || acpBlocked}
                onChange={(event) => onThoughtChange(event.target.value)}
              >
                <button type="button">
                  <span>
                    {formatAcpThoughtLabel(
                      selectedThoughtValue,
                      thoughtOption.options.find((choice) => choice.value === selectedThoughtValue)
                        ?.name
                    )}
                  </span>
                </button>
                {thoughtOption.options.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {formatAcpThoughtLabel(choice.value, choice.name)}
                  </option>
                ))}
              </select>
            )}

            {usage && usage.size > 0 && (
              <div
                className={`acp-usage-meter${usageRatio >= 0.8 ? ' is-high' : ''}`}
                title={`컨텍스트 사용량 ${usage.used.toLocaleString('ko-KR')} / ${usage.size.toLocaleString('ko-KR')}`}
              >
                <span className="acp-usage-label">
                  {`${formatCompactTokens(usage.used)} / ${formatCompactTokens(usage.size)}`}
                </span>
                <span
                  className="acp-usage-track"
                  role="progressbar"
                  aria-label={'컨텍스트 사용량'}
                  aria-valuenow={Math.round(usageRatio * 100)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <span
                    className="acp-usage-fill"
                    style={{ width: `${Math.round(usageRatio * 100)}%` }}
                  />
                </span>
              </div>
            )}
          </div>

          {running ? (
            <button
              type="button"
              aria-label={'응답 중단'}
              title={'응답 중단'}
              className="send-button"
              onClick={() => void handleCancel()}
            >
              <StopIcon size={18} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              aria-label={'요청 보내기'}
              title={`보내기 (${sendKeyLabel(enterSend)})`}
              className="send-button"
              disabled={!canSend}
              onClick={() => void handleSend()}
            >
              <SendIcon size={20} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
