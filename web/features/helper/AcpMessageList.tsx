import { isAppErrorCode } from '#contracts';
import { Check, Copy, XCircle } from 'lucide-react';
import { memo, useEffect, useState } from 'react';
import type { AcpGeneratedImage, AcpMessage, AcpPermissionRequest } from '../../../core/acp.js';
import { appErrorUiMessage } from '../../lib/api-errors.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { HelperIcon, RunningIcon } from '../../ui/ui-icons.js';
import { AcpActivityBlock } from './AcpActivityBlock.js';
import { AcpPermissionCard } from './AcpPermissionCard.js';
import { HelperMessageProse, StreamingHelperMessageProse } from './HelperMessageProse.js';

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

export const AcpUserMessageRow = memo(function AcpUserMessageRow({
  message,
}: {
  message: AcpMessage;
}) {
  return (
    <article className="helper-message acp-message-user">
      <span className="sr-only">{'나'}</span>
      {message.images && message.images.length > 0 && (
        <div className="acp-message-images">
          {message.images.map((image, imgIndex) => (
            <img
              key={`${message.id}-img-${imgIndex}`}
              src={`data:${image.mimeType};base64,${image.data}`}
              alt={image.name ?? `첨부 이미지 ${imgIndex + 1}`}
              className="acp-message-thumb"
              decoding="async"
            />
          ))}
        </div>
      )}
      {message.text && <p className="acp-user-text">{message.text}</p>}
    </article>
  );
});

export const AcpAssistantMessageRow = memo(function AcpAssistantMessageRow({
  message,
  isStreamingThis,
  pendingPermissions,
  onRespondPermission,
  onPreviewImage,
}: {
  message: AcpMessage;
  isStreamingThis: boolean;
  pendingPermissions: AcpPermissionRequest[];
  onRespondPermission: (requestId: string, decision: 'allow' | 'deny') => Promise<void>;
  onPreviewImage: (image: AcpGeneratedImage) => void;
}) {
  const toolCalls = message.toolCalls ?? [];
  const plan = message.plan ?? [];
  const generatedImages = message.generatedImages ?? [];
  const rejectedCalls = toolCalls.filter((item) => item.status === 'rejected');
  const activeCalls = toolCalls.filter((item) => item.status !== 'rejected');
  const hasAnswer = message.text.trim().length > 0;
  const hasThought = Boolean(message.thought?.trim());
  const hasPlan = plan.length > 0;
  const hasVisibleContent =
    hasAnswer ||
    hasThought ||
    hasPlan ||
    toolCalls.length > 0 ||
    generatedImages.length > 0 ||
    Boolean(message.error) ||
    pendingPermissions.length > 0;

  return (
    <article className="helper-message acp-message-assistant">
      <strong>
        <HelperIcon size={16} aria-hidden="true" />
        {'도우미'}
      </strong>

      {(hasThought || hasPlan || activeCalls.length > 0) && (
        <AcpActivityBlock
          thought={message.thought}
          plan={plan}
          calls={activeCalls}
          isStreaming={isStreamingThis}
          hasAnswer={hasAnswer}
        />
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

      {pendingPermissions.length > 0 && (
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
                onClick={() => onPreviewImage(image)}
                aria-label={image.caption ? `${image.caption} 크게 보기` : '생성 이미지 크게 보기'}
              >
                <img
                  src={image.url}
                  alt={image.caption ?? '생성된 이미지'}
                  loading="lazy"
                  decoding="async"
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

      {hasAnswer &&
        (isStreamingThis ? (
          <StreamingHelperMessageProse text={message.text} />
        ) : (
          <HelperMessageProse text={message.text} />
        ))}

      {isStreamingThis && !hasVisibleContent && (
        <div className="acp-activity">
          <p className="acp-activity-static is-running" role="status">
            <span className="acp-disclosure-lead">
              <span className="acp-disclosure-icon is-running">
                <RunningIcon size={14} className="acp-spin" aria-hidden="true" />
              </span>
              <span className="acp-disclosure-title">{'응답 준비 중…'}</span>
            </span>
          </p>
        </div>
      )}

      {message.stopReason === 'cancelled' && (
        <p className="acp-turn-cancelled">{'응답을 중단했어요.'}</p>
      )}

      {message.error && (
        <p className="acp-turn-error" role="alert">
          {isAppErrorCode(message.error) ? appErrorUiMessage(message.error) : message.error}
        </p>
      )}

      {!isStreamingThis && hasAnswer && <CopyAnswerButton text={message.text} />}
    </article>
  );
});

const EMPTY_PERMISSIONS: AcpPermissionRequest[] = [];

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
            return <AcpUserMessageRow key={message.id} message={message} />;
          }

          return (
            <AcpAssistantMessageRow
              key={`assistant-${index}`}
              message={message}
              isStreamingThis={running && isLast}
              pendingPermissions={isLast ? pendingPermissions : EMPTY_PERMISSIONS}
              onRespondPermission={onRespondPermission}
              onPreviewImage={setPreviewImage}
            />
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
