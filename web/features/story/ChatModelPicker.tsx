import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { Library } from '../../../core/product.js';
import { Dialog } from '../../ui/Dialog.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { LoadingState } from '../../ui/LoadingState.js';

import { isModelSelectable } from '../providers/model-selection.js';
import { asyncExecutionLabel } from '../providers/pricing-display.js';
import { modelLabel } from './storyLabels.js';
import { CheckIcon, SearchIcon, SettingsIcon } from '../../ui/ui-icons.js';
import './chat-model-picker.css';
import { EmptyState } from '../../ui/EmptyState.js';

export function ChatModelPicker({
  open,
  scopeKey,
  library,
  selectedModelId,
  defaultModelId,
  disabled = false,
  pending = false,
  error = null,
  onSelect,
  onClose,
  onManage,
  purpose = 'chat',
  loading = false,
  onRetry,
  errorLabel,
}: {
  open: boolean;
  scopeKey: string;
  library: Library;
  selectedModelId?: string;
  defaultModelId?: string;
  disabled?: boolean;
  pending?: boolean;
  error?: string | null;
  onSelect: (modelId: string | undefined) => void;
  onClose: () => void;
  onManage: () => void;
  purpose?: 'chat' | 'helper';
  loading?: boolean;
  onRetry?: () => void;
  errorLabel?: string;
}) {
  const [query, setQuery] = useState('');
  const choicesRef = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Opening the picker or switching chats starts a fresh search.
  useEffect(() => {
    setQuery('');
  }, [open, scopeKey]);
  const choices = library.models.filter((model) =>
    isModelSelectable(model, library.models, library.connections)
  );
  const needle = query.trim().toLocaleLowerCase();
  const visible = choices.filter((model) =>
    `${modelLabel(model, library)} ${model.modelId}`.toLocaleLowerCase().includes(needle)
  );
  const currentId = selectedModelId ?? defaultModelId;
  const current = library.models.find((model) => model.id === currentId);
  const unavailable =
    !!currentId && (!current || !isModelSelectable(current, library.models, library.connections));
  const inherited = library.models.find((model) => model.id === defaultModelId);
  const locked = disabled || pending || loading;
  function moveFocus(event: KeyboardEvent<HTMLElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (event.target instanceof HTMLInputElement && ['Home', 'End'].includes(event.key)) return;
    const buttons = [
      ...(choicesRef.current?.querySelectorAll<HTMLButtonElement>(
        '[data-model-choice]:not(:disabled)'
      ) ?? []),
    ];
    if (!buttons.length) return;
    event.preventDefault();
    event.stopPropagation();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : event.key === 'ArrowDown'
            ? (index + 1) % buttons.length
            : index <= 0
              ? buttons.length - 1
              : index - 1;
    buttons[next].focus();
  }
  return (
    <Dialog
      open={open}
      scopeKey={scopeKey}
      title={purpose === 'helper' ? '도우미 모델 선택' : '이 채팅의 본문 모델'}
      onClose={onClose}
      sheet
      className="chat-model-picker-dialog"
    >
      {purpose === 'helper' && (
        <p className="muted chat-model-picker-scope">
          {'모든 도우미 대화의 다음 요청부터 적용해요.'}
        </p>
      )}
      {onRetry ? (
        <LoadingState
          presentation="inline"
          loading={loading}
          error={error}
          errorLabel={errorLabel}
          onRetry={onRetry}
        />
      ) : error ? (
        <NoticeBanner tone="error">{error}</NoticeBanner>
      ) : null}
      {unavailable && (
        <NoticeBanner>
          {current
            ? `선택한 모델을 사용할 수 없어요: ${current.title}`
            : '선택한 모델을 사용할 수 없어요.'}
        </NoticeBanner>
      )}
      <label className="chat-model-picker-search">
        <SearchIcon size={18} aria-hidden="true" />
        <input
          type="search"
          aria-label={'모델 검색'}
          placeholder={'모델 검색'}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={moveFocus}
        />
      </label>
      <div className="chat-model-picker-choices" ref={choicesRef} onKeyDown={moveFocus}>
        <button
          type="button"
          className="secondary chat-model-picker-choice"
          data-model-choice
          aria-pressed={!selectedModelId}
          disabled={locked}
          onClick={() => onSelect(undefined)}
        >
          <span>
            <strong>{purpose === 'helper' ? '선택 안 함' : '기본값 사용'}</strong>
            {purpose === 'chat' && (
              <small className="muted">
                {inherited ? modelLabel(inherited, library) : '기본 본문 모델이 없어요'}
              </small>
            )}
          </span>
          {!selectedModelId && <CheckIcon size={18} aria-hidden="true" />}
        </button>
        {visible.map((model) => {
          const connection = library.connections.find((item) => item.id === model.connectionId);
          const ambiguous = choices.some(
            (other) =>
              other.id !== model.id &&
              other.title === model.title &&
              library.connections.find((item) => item.id === other.connectionId)?.title ===
                connection?.title
          );
          return (
            <button
              key={model.id}
              type="button"
              className="secondary chat-model-picker-choice"
              data-model-choice
              aria-pressed={selectedModelId === model.id}
              disabled={locked}
              onClick={() => onSelect(model.id)}
            >
              <span>
                <strong>{model.title}</strong>
                {(connection?.title || model.executionMode === 'batch' || ambiguous) && (
                  <small className="muted ui-meta-row">
                    {connection?.title && <span>{connection.title}</span>}
                    {model.executionMode === 'batch' && (
                      <span>{asyncExecutionLabel(connection?.protocol)}</span>
                    )}
                    {ambiguous && <span>{model.modelId}</span>}
                  </small>
                )}
              </span>
              {selectedModelId === model.id && <CheckIcon size={18} aria-hidden="true" />}
            </button>
          );
        })}
      </div>
      {visible.length === 0 && (
        <EmptyState
          title={needle ? '검색 결과가 없어요.' : '선택할 수 있는 모델이 없어요.'}
          actions={
            needle && (
              <button type="button" className="secondary" onClick={() => setQuery('')}>
                {'검색 지우기'}
              </button>
            )
          }
        />
      )}
      {pending && <p role="status">{'모델을 적용하고 있어요…'}</p>}
      <div className="chat-model-picker-footer">
        <button type="button" className="secondary" disabled={pending} onClick={onManage}>
          <SettingsIcon size={16} aria-hidden="true" />
          {purpose === 'helper' ? '역할별 모델 설정' : '프로바이더와 모델 관리'}
        </button>
      </div>
    </Dialog>
  );
}
