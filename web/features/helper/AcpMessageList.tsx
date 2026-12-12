import { isAppErrorCode } from '#contracts';
import { Check, Copy, XCircle } from 'lucide-react';
import { memo, useEffect, useState } from 'react';
import type {
  AcpGeneratedImage,
  AcpMessage,
  AcpPermissionRequest,
  AcpToolCallState,
} from '../../../core/acp.js';
import { appErrorUiMessage } from '../../lib/api-errors.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { DoneIcon, HelperIcon, IssueIcon, RunningIcon } from '../../ui/ui-icons.js';
import { AcpPermissionCard } from './AcpPermissionCard.js';
import { HelperMessageProse } from './HelperMessageProse.js';

function toolStatusLabel(status: AcpToolCallState['status']): string {
  switch (status) {
    case 'pending':
      return '대기 중';
    case 'in_progress':
      return '실행 중';
    case 'completed':
      return '완료';
    case 'failed':
      return '실패';
    case 'rejected':
      return '거절됨';
  }
}

function ToolStatusIcon({ status }: { status: AcpToolCallState['status'] }) {
  if (status === 'pending' || status === 'in_progress') {
    return <RunningIcon size={14} className="acp-spin" aria-hidden="true" />;
  }
  if (status === 'completed') {
    return <DoneIcon size={14} aria-hidden="true" />;
  }
  if (status === 'rejected') {
    return <XCircle size={14} aria-hidden="true" />;
  }
  return <IssueIcon size={14} aria-hidden="true" />;
}

function CopyAnswerButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = setTimeout(() => setState('idle'), 1800);
    return () => clearTimeout(timer);
  }, [state]);

  return (
    <div className="helper-response-actions">
      <IconButton
        icon={state === 'copied' ? Check : Copy}
        label={state === 'copied' ? '응답 복사됨' : '응답 복사'}
        size={16}
        onClick={async () => {
          try {
            if (!navigator.clipboard) throw new Error('Clipboard unavailable');
            await navigator.clipboard.writeText(text);
            setState('copied');
          } catch {
            setState('failed');
          }
        }}
      />
      {state === 'failed' && (
        <span className="error helper-copy-error" role="alert">
          {'응답을 복사하지 못했어요.'}
        </span>
      )}
    </div>
  );
}

export const AcpMessageList = memo(function AcpMessageList({
  messages,
  running,
  pendingPermissions,
  onRespondPermission,
}: {
  messages: AcpMessage[];
  running: boolean;
  pendingPermissions: AcpPermissionRequest[];
  onRespondPermission: (requestId: string, decision: 'allow' | 'deny') => Promise<void>;
}) {
  const [previewImage, setPreviewImage] = useState<AcpGeneratedImage | null>(null);
  return (
    <>
      <div className="acp-thread">
        {messages.map((message, index) => {
          const isLast = index === messages.length - 1;
          if (message.role === 'user') {
            return (
              <article key={message.id} className="helper-message acp-message-user">
                <span className="sr-only">{'나'}</span>
                {message.images && message.images.length > 0 && (
                  <div className="acp-message-images">
                    {message.images.map((image, imgIndex) => (
                      <img
                        key={`${message.id}-img-${imgIndex}`}
                        src={`data:${image.mimeType};base64,${image.data}`}
                        alt={image.name ?? `첨부 이미지 ${imgIndex + 1}`}
                        className="acp-message-thumb"
                      />
                    ))}
                  </div>
                )}
                {message.text && <p className="acp-user-text">{message.text}</p>}
              </article>
            );
          }

          const toolCalls = message.toolCalls ?? [];
          const generatedImages = message.generatedImages ?? [];
          const rejectedCalls = toolCalls.filter((item) => item.status === 'rejected');
          const activeCalls = toolCalls.filter((item) => item.status !== 'rejected');
          const hasVisibleContent =
            Boolean(message.text.trim()) ||
            Boolean(message.thought?.trim()) ||
            toolCalls.length > 0 ||
            generatedImages.length > 0 ||
            Boolean(message.error) ||
            (isLast && pendingPermissions.length > 0);
          const isStreamingThis = running && isLast;

          return (
            <article key={message.id} className="helper-message acp-message-assistant">
              <strong>
                <HelperIcon size={16} aria-hidden="true" />
                {'도우미'}
              </strong>

              {message.thought && message.thought.trim().length > 0 && (
                <details className="acp-thought" open={isStreamingThis && !message.text}>
                  <summary>{'생각 과정'}</summary>
                  <div className="acp-thought-body">{message.thought}</div>
                </details>
              )}

              {activeCalls.length > 0 && (
                <ul className="acp-tool-list" aria-label={'실행한 도구'}>
                  {activeCalls.map((call) => (
                    <li key={call.toolCallId} className={`acp-tool-item is-${call.status}`}>
                      <span className="acp-tool-main">
                        <ToolStatusIcon status={call.status} />
                        <span className="acp-tool-title">{call.title || call.name}</span>
                        <span className="acp-tool-state">{toolStatusLabel(call.status)}</span>
                      </span>
                      {call.summary && <span className="acp-tool-summary">{call.summary}</span>}
                      {call.error && (
                        <span className="acp-tool-error" role="alert">
                          {call.error}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {rejectedCalls.length > 0 && (
                <div className="acp-rejected-list" aria-label={'거절된 요청'}>
                  {rejectedCalls.map((call) => (
                    <div key={call.toolCallId} className="acp-rejected-card">
                      <div className="acp-rejected-head">
                        <XCircle size={16} aria-hidden="true" />
                        <strong>{call.title || call.name}</strong>
                        <span>{'거절됨'}</span>
                      </div>
                      <p>{call.error ?? '사용자가 요청을 거절했어요.'}</p>
                    </div>
                  ))}
                </div>
              )}

              {isLast && pendingPermissions.length > 0 && (
                <div className="acp-permission-stack">
                  {pendingPermissions.map((permission) => (
                    <AcpPermissionCard
                      key={permission.requestId}
                      permission={permission}
                      onRespond={onRespondPermission}
                    />
                  ))}
                </div>
              )}

              {generatedImages.length > 0 && (
                <div className="acp-generated-images" aria-label={'생성된 이미지'}>
                  {generatedImages.map((image) => (
                    <figure key={image.id} className="acp-generated-image-item">
                      <button
                        type="button"
                        className="acp-generated-image-button"
                        onClick={() => setPreviewImage(image)}
                        aria-label={
                          image.caption ? `${image.caption} 크게 보기` : '생성 이미지 크게 보기'
                        }
                      >
                        <img
                          src={image.url}
                          alt={image.caption ?? '생성된 이미지'}
                          loading="lazy"
                        />
                      </button>
                      {(image.caption || image.targetLabel) && (
                        <figcaption className="acp-generated-image-caption">
                          {image.caption && <span>{image.caption}</span>}
                          {image.targetLabel && <small>{image.targetLabel}</small>}
                        </figcaption>
                      )}
                    </figure>
                  ))}
                </div>
              )}

              {message.text.trim().length > 0 && <HelperMessageProse text={message.text} />}

              {isStreamingThis && !hasVisibleContent && (
                <p className="acp-streaming-placeholder" role="status">
                  <RunningIcon size={14} className="acp-spin" aria-hidden="true" />
                  <span>{'응답 작성 중…'}</span>
                </p>
              )}

              {message.stopReason === 'cancelled' && (
                <p className="acp-turn-cancelled">{'응답을 중단했어요.'}</p>
              )}

              {message.error && (
                <p className="acp-turn-error" role="alert">
                  {isAppErrorCode(message.error) ? appErrorUiMessage(message.error) : message.error}
                </p>
              )}

              {!isStreamingThis && message.text.trim().length > 0 && (
                <CopyAnswerButton text={message.text} />
              )}
            </article>
          );
        })}
      </div>
      <Dialog
        open={previewImage !== null}
        title={previewImage?.caption || '생성 이미지'}
        onClose={() => setPreviewImage(null)}
      >
        {previewImage && (
          <div className="acp-image-lightbox">
            <img src={previewImage.url} alt={previewImage.caption ?? '생성된 이미지'} />
            {previewImage.targetLabel && (
              <p className="acp-image-lightbox-meta">{previewImage.targetLabel}</p>
            )}
          </div>
        )}
      </Dialog>
    </>
  );
});
