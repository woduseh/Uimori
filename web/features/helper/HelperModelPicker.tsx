import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type {
  AcpConfigChoice,
  AcpConfigOption,
  AcpHarness,
  AcpHarnessStatus,
} from '../../../core/acp.js';
import { Dialog } from '../../ui/Dialog.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { SegmentedTabs, type SegmentedTab } from '../../ui/SegmentedControl.js';
import { CheckIcon, SearchIcon, SettingsIcon } from '../../ui/ui-icons.js';
import {
  harnessDescriptions,
  harnessLabels,
  harnessShortLabels,
  harnessStateLabel,
  harnessTabLabels,
  helperModelNote,
  helperModelOption,
  isAgyHostedClaudeModel,
  isHarnessReady,
} from './harness.js';

type FilterValue = 'all' | AcpHarness;

type Props = {
  open: boolean;
  scopeKey: string;
  mode: 'new' | 'session';
  harnesses: AcpHarnessStatus[];
  currentHarness: AcpHarness;
  currentConfigOptions: AcpConfigOption[];
  selectedModelId: string;
  disabled?: boolean;
  onSelectSameHarness: (modelId: string) => void;
  onSelectNewHarness: (harness: AcpHarness, modelId?: string) => void;
  onOpenSettings: () => void;
  onClose: () => void;
};

export function HelperModelPicker({
  open,
  scopeKey,
  mode,
  harnesses,
  currentHarness,
  currentConfigOptions,
  selectedModelId,
  disabled = false,
  onSelectSameHarness,
  onSelectNewHarness,
  onOpenSettings,
  onClose,
}: Props) {
  const [browseAll, setBrowseAll] = useState(mode === 'new');
  const [filter, setFilter] = useState<FilterValue>('all');
  const [query, setQuery] = useState('');
  const choicesRef = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset search and view mode whenever the picker opens or scope changes.
  useEffect(() => {
    if (!open) return;
    setBrowseAll(mode === 'new');
    setFilter('all');
    setQuery('');
  }, [open, mode, scopeKey]);

  const showUnified = mode === 'new' || browseAll;
  const needle = query.trim().toLocaleLowerCase();

  const visibleHarnesses = useMemo(() => {
    if (!showUnified) {
      const current = harnesses.find((item) => item.harness === currentHarness);
      return current ? [current] : [];
    }
    if (filter !== 'all') {
      return harnesses.filter((item) => item.harness === filter);
    }
    return harnesses;
  }, [showUnified, harnesses, currentHarness, filter]);

  const filterTabs = useMemo<SegmentedTab<FilterValue>[]>(
    () => [
      { value: 'all', label: '전체' },
      ...harnesses.map((item) => {
        const ready = isHarnessReady(item);
        return {
          value: item.harness,
          label: harnessLabels[item.harness],
          content: (
            <span className="helper-picker-tab-label">
              <span
                className={`helper-status-dot${ready ? ' is-ready' : ' is-issue'}`}
                aria-hidden="true"
              />
              <span>{harnessTabLabels[item.harness]}</span>
            </span>
          ),
        };
      }),
    ],
    [harnesses]
  );

  const groups = useMemo(() => {
    return visibleHarnesses.map((status) => {
      const configOptions =
        status.harness === currentHarness && currentConfigOptions.length > 0
          ? currentConfigOptions
          : status.configOptions;
      const allChoices = helperModelOption(configOptions)?.options ?? [];
      const filtered = allChoices.filter((choice) => {
        if (!needle) return true;
        const note = helperModelNote(status.harness, choice) ?? '';
        const searchable = [
          choice.name,
          choice.value,
          note,
          harnessLabels[status.harness],
          harnessShortLabels[status.harness],
          status.harness,
        ]
          .join(' ')
          .toLocaleLowerCase();
        return searchable.includes(needle);
      });
      const primary = filtered.filter((choice) => !choice.secondary);
      const secondary = filtered.filter((choice) => choice.secondary);
      const harnessMatched =
        !needle ||
        `${harnessLabels[status.harness]} ${harnessShortLabels[status.harness]} ${status.harness}`
          .toLocaleLowerCase()
          .includes(needle);
      return { status, primary, secondary, totalCount: allChoices.length, harnessMatched };
    });
  }, [visibleHarnesses, currentHarness, currentConfigOptions, needle]);

  const renderedGroups = useMemo(
    () =>
      groups.filter(
        (group) =>
          group.primary.length > 0 ||
          group.secondary.length > 0 ||
          (!isHarnessReady(group.status) && group.harnessMatched) ||
          (!needle && group.totalCount === 0)
      ),
    [groups, needle]
  );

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

  function handlePick(harness: AcpHarness, modelId: string) {
    onClose();
    if (harness === currentHarness) {
      onSelectSameHarness(modelId);
      return;
    }
    onSelectNewHarness(harness, modelId);
  }

  function renderChoice(status: AcpHarnessStatus, choice: AcpConfigChoice) {
    const isCurrent = status.harness === currentHarness && choice.value === selectedModelId;
    const note = helperModelNote(status.harness, choice);
    const agyClaude = isAgyHostedClaudeModel(status.harness, choice);
    return (
      <button
        key={`${status.harness}:${choice.value}`}
        type="button"
        className="secondary helper-picker-choice"
        data-helper-model-choice
        aria-pressed={isCurrent}
        disabled={disabled}
        onClick={() => handlePick(status.harness, choice.value)}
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
          {showUnified && Boolean(needle) && !agyClaude && (
            <span className={`helper-harness-badge is-harness-${status.harness} is-subtle`}>
              {harnessShortLabels[status.harness]}
            </span>
          )}
          {isCurrent && <CheckIcon size={16} aria-hidden="true" />}
        </span>
      </button>
    );
  }

  const title = showUnified ? '도우미 모델 선택' : `${harnessLabels[currentHarness]} 모델 선택`;
  const hasMultipleHarnesses = harnesses.length > 1;

  return (
    <Dialog
      open={open}
      scopeKey={scopeKey}
      title={title}
      onClose={onClose}
      sheet
      className="helper-model-picker-dialog"
    >
      {mode === 'session' && (
        <div className="helper-picker-session-note">
          <p className="muted">
            {browseAll
              ? '다른 구독의 모델을 선택하면 새 도우미 대화로 시작해요.'
              : `이 대화는 ${harnessLabels[currentHarness]} 구독에 연결되어 있어요. 같은 구독의 다른 모델로 바꿀 수 있어요.`}
          </p>
          {browseAll && (
            <button type="button" className="link-button" onClick={() => setBrowseAll(false)}>
              {'현재 대화 모델만 보기'}
            </button>
          )}
        </div>
      )}

      {showUnified && hasMultipleHarnesses && (
        <SegmentedTabs<FilterValue>
          label={'구독 필터'}
          value={filter}
          onChange={setFilter}
          size="compact"
          fullWidth
          scroll
          tabs={filterTabs}
        />
      )}

      <label className="helper-picker-search">
        <SearchIcon size={16} aria-hidden="true" />
        <input
          type="search"
          aria-label={'도우미 모델 검색'}
          placeholder={showUnified ? '모델 또는 구독 검색' : '모델 검색'}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={moveFocus}
        />
      </label>

      <div className="helper-picker-body" ref={choicesRef} onKeyDown={moveFocus}>
        {renderedGroups.map(({ status, primary, secondary }) => {
          const ready = isHarnessReady(status);
          const hasSelectedInSecondary =
            status.harness === currentHarness &&
            secondary.some((choice) => choice.value === selectedModelId);
          return (
            <section
              key={status.harness}
              className="helper-picker-group"
              aria-label={harnessLabels[status.harness]}
            >
              <header className="helper-picker-group-head">
                <div className="helper-picker-group-title">
                  <span className={`helper-harness-badge is-harness-${status.harness}`}>
                    {harnessShortLabels[status.harness]}
                  </span>
                  {harnessShortLabels[status.harness] !== harnessLabels[status.harness] ? (
                    <h3>{harnessLabels[status.harness]}</h3>
                  ) : (
                    <h3 className="sr-only">{harnessLabels[status.harness]}</h3>
                  )}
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
                      className="secondary"
                      disabled={disabled}
                      onClick={() => {
                        onClose();
                        onSelectNewHarness(status.harness);
                      }}
                    >
                      {'연결 안내 보기'}
                    </button>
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
              ) : primary.length === 0 && secondary.length === 0 ? (
                <p className="helper-picker-empty-group muted">
                  {'표시할 모델 목록을 불러오지 못했어요.'}
                </p>
              ) : (
                <div className="helper-picker-list">
                  {primary.map((choice) => renderChoice(status, choice))}
                  {secondary.length > 0 && (
                    <details
                      className="helper-picker-secondary"
                      open={Boolean(needle) || hasSelectedInSecondary || primary.length === 0}
                    >
                      <summary>{`이전 및 세부 모델 ${secondary.length}개`}</summary>
                      <div className="helper-picker-list">
                        {secondary.map((choice) => renderChoice(status, choice))}
                      </div>
                    </details>
                  )}
                </div>
              )}
            </section>
          );
        })}

        {renderedGroups.length === 0 && (
          <EmptyState
            title={needle ? '검색 결과가 없어요.' : '선택할 수 있는 도우미 모델이 없어요.'}
            actions={
              needle && (
                <button type="button" className="secondary" onClick={() => setQuery('')}>
                  {'검색 지우기'}
                </button>
              )
            }
          />
        )}
      </div>

      <footer className="helper-picker-footer">
        {mode === 'session' && !browseAll && hasMultipleHarnesses ? (
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            onClick={() => setBrowseAll(true)}
          >
            {'다른 구독으로 새 대화'}
          </button>
        ) : (
          <span />
        )}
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
