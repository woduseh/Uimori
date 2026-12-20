import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { AcpConfigChoice, AcpConfigOption, AcpHarnessStatus } from '../../../core/acp.js';
import { Dialog } from '../../ui/Dialog.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { CheckIcon, SearchIcon, SettingsIcon } from '../../ui/ui-icons.js';
import {
  harnessDescriptions,
  harnessLabels,
  harnessShortLabels,
  harnessStateLabel,
  helperModelNote,
  helperModelOption,
  isAgyHostedClaudeModel,
  isHarnessReady,
} from './harness.js';

type Props = {
  open: boolean;
  scopeKey: string;
  status: AcpHarnessStatus;
  currentConfigOptions: AcpConfigOption[];
  selectedModelId: string;
  disabled?: boolean;
  onSelectModel: (modelId: string) => void;
  onOpenSettings: () => void;
  onClose: () => void;
};

export function HelperModelPicker({
  open,
  scopeKey,
  status,
  currentConfigOptions,
  selectedModelId,
  disabled = false,
  onSelectModel,
  onOpenSettings,
  onClose,
}: Props) {
  const [query, setQuery] = useState('');
  const choicesRef = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset search whenever the picker opens or scope changes.
  useEffect(() => {
    if (!open) return;
    setQuery('');
  }, [open, scopeKey]);

  const needle = query.trim().toLocaleLowerCase();
  const ready = isHarnessReady(status);

  const { primary, secondary, totalCount } = useMemo(() => {
    const configOptions =
      currentConfigOptions.length > 0 ? currentConfigOptions : status.configOptions;
    const allChoices = helperModelOption(configOptions)?.options ?? [];
    const filtered = allChoices.filter((choice) => {
      if (!needle) return true;
      const note = helperModelNote(choice) ?? '';
      const searchable = [choice.name, choice.value, note].join(' ').toLocaleLowerCase();
      return searchable.includes(needle);
    });
    return {
      primary: filtered.filter((choice) => !choice.secondary),
      secondary: filtered.filter((choice) => choice.secondary),
      totalCount: allChoices.length,
    };
  }, [currentConfigOptions, status.configOptions, needle]);

  function moveFocus(event: KeyboardEvent<HTMLElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (event.target instanceof HTMLInputElement && ['Home', 'End'].includes(event.key)) return;
    const buttons = [
      ...(choicesRef.current?.querySelectorAll<HTMLButtonElement>(
        '[data-helper-model-choice]:not(:disabled)'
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
    buttons[next]?.focus();
  }

  function renderChoice(choice: AcpConfigChoice) {
    const isCurrent = choice.value === selectedModelId;
    const note = helperModelNote(choice);
    const agyClaude = isAgyHostedClaudeModel(choice);
    return (
      <button
        key={choice.value}
        type="button"
        className="secondary helper-picker-choice"
        data-helper-model-choice
        aria-pressed={isCurrent}
        disabled={disabled}
        onClick={() => {
          onClose();
          onSelectModel(choice.value);
        }}
      >
        <span className="helper-picker-choice-copy">
          <span className="helper-picker-choice-title">
            <strong>{choice.name}</strong>
            {agyClaude && (
              <span className="helper-harness-badge is-harness-agy is-subtle">{'AGY 경유'}</span>
            )}
          </span>
          {note && <small className="muted">{note}</small>}
        </span>
        <span className="helper-picker-choice-end">
          {isCurrent && <CheckIcon size={16} aria-hidden="true" />}
        </span>
      </button>
    );
  }

  const hasSelectedInSecondary = secondary.some((choice) => choice.value === selectedModelId);
  const showEmpty = ready && needle && primary.length === 0 && secondary.length === 0;

  return (
    <Dialog
      open={open}
      scopeKey={scopeKey}
      title={'도우미 모델 선택'}
      onClose={onClose}
      sheet
      className="helper-model-picker-dialog"
    >
      <label className="helper-picker-search">
        <SearchIcon size={16} aria-hidden="true" />
        <input
          type="search"
          aria-label={'도우미 모델 검색'}
          placeholder={'모델 검색'}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={moveFocus}
        />
      </label>

      <div className="helper-picker-body" ref={choicesRef} onKeyDown={moveFocus}>
        {showEmpty ? (
          <EmptyState
            title={'검색 결과가 없어요.'}
            actions={
              <button type="button" className="secondary" onClick={() => setQuery('')}>
                {'검색 지우기'}
              </button>
            }
          />
        ) : (
          <section className="helper-picker-group" aria-label={harnessLabels[status.harness]}>
            <header className="helper-picker-group-head">
              <div className="helper-picker-group-title">
                <span className={`helper-harness-badge is-harness-${status.harness}`}>
                  {harnessShortLabels[status.harness]}
                </span>
                <h3>{harnessLabels[status.harness]}</h3>
                {status.accountTier && (
                  <span className="helper-picker-tier">{status.accountTier}</span>
                )}
              </div>
              {ready ? (
                <span className="helper-picker-group-hint">
                  {harnessDescriptions[status.harness]}
                </span>
              ) : (
                <span className="helper-picker-state-pill is-warning">
                  {harnessStateLabel(status.state)}
                </span>
              )}
            </header>

            {!ready ? (
              <div className="helper-picker-unavailable">
                <p className="muted">
                  {status.state === 'login_required'
                    ? `${harnessLabels[status.harness]} 로그인이 필요해요.`
                    : status.state === 'missing'
                      ? `${harnessLabels[status.harness]} 실행기가 설치되어 있지 않아요.`
                      : status.error || `${harnessLabels[status.harness]} 연결을 확인해 주세요.`}
                </p>
                <div className="helper-picker-unavailable-actions">
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => {
                      onClose();
                      onOpenSettings();
                    }}
                  >
                    {'에이전트와 구독 설정'}
                  </button>
                </div>
              </div>
            ) : totalCount === 0 ? (
              <p className="helper-picker-empty-group muted">
                {'표시할 모델 목록을 불러오지 못했어요.'}
              </p>
            ) : (
              <div className="helper-picker-list">
                {primary.map((choice) => renderChoice(choice))}
                {secondary.length > 0 && (
                  <details
                    className="helper-picker-secondary"
                    open={Boolean(needle) || hasSelectedInSecondary || primary.length === 0}
                  >
                    <summary>{`이전 및 세부 모델 ${secondary.length}개`}</summary>
                    <div className="helper-picker-list">
                      {secondary.map((choice) => renderChoice(choice))}
                    </div>
                  </details>
                )}
              </div>
            )}
          </section>
        )}
      </div>

      <footer className="helper-picker-footer">
        <span />
        <button
          type="button"
          className="link-button"
          onClick={() => {
            onClose();
            onOpenSettings();
          }}
        >
          <SettingsIcon size={16} aria-hidden="true" />
          {'에이전트와 구독 설정'}
        </button>
      </footer>
    </Dialog>
  );
}
