import { formatDate } from './format.js';
import { toUiMessage } from './api-errors.js';

import { useEffect, useRef, useState } from 'react';
import {
  defaultStoryGuideConfig,
  STORY_GUIDE_LIMITS,
  type StoryGuideConfig,
  type StoryGuideDetail,
} from '../core/story-guide.js';
import { chatSettingsEndpoints as endpoints } from '#contracts';
import { ApiError, callEndpoint } from './api.js';
import { SelectionCheckbox, Switch } from './BooleanControls.js';
import { LoadingState } from './LoadingState.js';
import { Prose, safeProseLink } from './Prose.js';
import { SaveButton } from './SaveButton.js';
import { SaveConflictDialog } from './SaveConflictDialog.js';
import { TransientNotice } from './TransientNotice.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import './story-guide.css';

type Props = {
  chatId: string;
  headRevision: string | null;
  profileRevision?: number;
  refreshKey: number;
  active: boolean;
  onChanged: () => void;
  onOpenHelper?: () => void;
  onError: (error: string | null) => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
};

export function StoryGuidePanel(props: Props) {
  return <StoryGuideEditor key={props.chatId} {...props} />;
}

function StoryGuideEditor({
  chatId,
  headRevision,
  profileRevision,
  refreshKey,
  active,
  onChanged,
  onOpenHelper,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
}: Props) {
  const [loaded, setLoaded] = useState<StoryGuideDetail | null>(null);
  const [draft, setDraft] = useState(defaultStoryGuideConfig);
  const [draftRevision, setDraftRevision] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState<boolean | null>(null);
  const baseline = useRef(draft);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const reviewed = useRef<StoryGuideDetail | null>(null);
  const alive = useRef(true);
  const loadSequence = useRef(0);
  const readRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      readRequest.current?.abort();
      onDirtyChange(false);
    };
  }, [onDirtyChange]);
  useEffect(() => {
    onDirtyChange(dirty || saving);
  }, [dirty, saving, onDirtyChange]);

  function report(caught: unknown) {
    const failure = toUiMessage(caught, '원작 참고를 불러오지 못했어요.');
    setError(failure);
    onError(failure);
  }
  function acceptSaved(value: StoryGuideDetail) {
    baseline.current = value.config;
    dirtyRef.current = false;
    setDraft(value.config);
    setDraftRevision(value.revision);
    setDirty(false);
  }
  async function load() {
    const sequence = ++loadSequence.current;
    readRequest.current?.abort();
    const controller = new AbortController();
    readRequest.current = controller;
    try {
      const value = (await callEndpoint(
        endpoints.readStoryGuide,
        { chatId },
        controller.signal
      )) as StoryGuideDetail;
      if (!alive.current || controller.signal.aborted || sequence !== loadSequence.current) return;
      setLoaded(value);
      setSettingsOpen((open) => open ?? value.revision === 0);
      if (!dirtyRef.current && !savingRef.current) acceptSaved(value);
    } catch (caught) {
      if (alive.current && !controller.signal.aborted && sequence === loadSequence.current)
        report(caught);
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload on server changes or re-entry without replacing an edited draft.
  useEffect(() => {
    if (active) void load();
  }, [active, headRevision, profileRevision, refreshKey]);
  function update<K extends keyof StoryGuideConfig>(key: K, value: StoryGuideConfig[K]) {
    const next = { ...draft, [key]: value };
    dirtyRef.current = JSON.stringify(next) !== JSON.stringify(baseline.current);
    setDraft(next);
    setDirty(dirtyRef.current);
    setNotice(null);
  }
  async function save() {
    if (savingRef.current || !loaded) return false;
    if (!dirtyRef.current) return true;
    if (draftRevision !== loaded.revision) {
      setConflictOpen(true);
      return false;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const value = (await callEndpoint(endpoints.updateStoryGuide, {
        chatId,
        expectedRevision: draftRevision,
        config: draft,
      })) as StoryGuideDetail;
      if (!alive.current) return false;
      loadSequence.current++;
      setLoaded(value);
      acceptSaved(value);
      setNotice('원작 참고를 저장했어요. 다음 집필부터 반영해요.');
      onError(null);
      onChanged();
      return true;
    } catch (caught) {
      if (!alive.current) return false;
      report(caught);
      if (caught instanceof ApiError && caught.status === 409) setConflictOpen(true);
      return false;
    } finally {
      savingRef.current = false;
      if (alive.current) setSaving(false);
    }
  }
  useSettingsSaveHandler(onSaveHandlerChange, save);

  if (!loaded)
    return (
      <LoadingState
        presentation="region"
        loading={!error}
        error={error}
        label={'원작 참고를 불러오는 중이에요…'}
        errorLabel={'원작 참고를 불러오지 못했어요.'}
        onRetry={() => {
          setError(null);
          void load();
        }}
      />
    );
  const busy = saving;
  return (
    <section className="story-guide" aria-label={'원작 참고 내용'}>
      <form
        className="settings-group"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset disabled={busy} className="story-guide-config">
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <strong>{'집필 전에 원작 참고'}</strong>
            </span>
            <span className="settings-row-control">
              <Switch
                aria-label={'집필 전에 원작 참고'}
                checked={draft.enabled}
                onChange={(event) => update('enabled', event.target.checked)}
              />
            </span>
          </label>
          <details
            className="story-guide-settings"
            open={settingsOpen ?? false}
            onToggle={(event) => setSettingsOpen(event.currentTarget.open)}
          >
            <summary>
              {'참고 설정'}
              {!settingsOpen && draft.work && <small>{draft.work}</small>}
            </summary>
            <div className="story-guide-fields">
              <label>
                {'작품, 판본, 세계관'}
                <input
                  value={draft.work}
                  maxLength={STORY_GUIDE_LIMITS.work}
                  onChange={(event) => update('work', event.target.value)}
                />
              </label>
              <label>
                {'기준 시점과 스포일러 범위'}
                <textarea
                  value={draft.position}
                  maxLength={STORY_GUIDE_LIMITS.position}
                  rows={2}
                  placeholder={'예: 2권 마지막까지. 이후 사건과 인물의 정체는 밝히지 않기'}
                  onChange={(event) => update('position', event.target.value)}
                />
              </label>
              <label className="story-guide-check">
                <SelectionCheckbox
                  checked={draft.followCanon}
                  onChange={(event) => update('followCanon', event.target.checked)}
                />
                <span>{'원작의 사건 전개도 참고'}</span>
              </label>
              <label className="story-guide-check">
                <SelectionCheckbox
                  aria-label={'원작 정보를 웹에서 확인'}
                  checked={draft.webSearch}
                  onChange={(event) => update('webSearch', event.target.checked)}
                />
                <span>{'원작 정보를 웹에서 확인'}</span>
              </label>
              <details className="story-guide-reference">
                <summary>{'추가 참고 자료'}</summary>
                <label>
                  <span className="sr-only">{'추가 참고 텍스트'}</span>
                  <textarea
                    value={draft.reference}
                    maxLength={STORY_GUIDE_LIMITS.reference}
                    rows={6}
                    onChange={(event) => update('reference', event.target.value)}
                  />
                </label>
              </details>
            </div>
          </details>
        </fieldset>
        {dirty && (
          <div className="form-actions">
            <SaveButton label={'원작 참고 저장'} aria-busy={saving} disabled={busy} />
          </div>
        )}
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <TransientNotice content={notice} />
      <section className="story-guide-section" aria-label={'마지막 집필 참고문'}>
        {loaded.brief ? (
          <details className="story-guide-last-brief">
            <summary>{'마지막 집필 참고문'}</summary>
            <p className="muted ui-meta-row">
              <span>{formatDate(loaded.brief.createdAt)}</span>
              <span>{loaded.brief.modelTitle}</span>
              {loaded.brief.configRevision !== loaded.revision && (
                <span>{'이전 설정으로 만든 참고문'}</span>
              )}
            </p>
            <div className="story-guide-result" aria-label={'마지막 집필 참고문 내용'}>
              <Prose text={loaded.brief.text} />
            </div>
            {loaded.brief.webSearch && (
              <section aria-label={'웹 검색 출처'}>
                <p className="muted">
                  {loaded.brief.webSearch.performed
                    ? loaded.brief.webSearch.sources.length
                      ? '웹 검색 출처'
                      : '웹 검색에서 확인할 출처를 받지 못해 참고문 없이 집필했어요.'
                    : '웹 검색이 실행되지 않아 참고문 없이 집필했어요.'}
                </p>
                {loaded.brief.webSearch.sources.length > 0 && (
                  <ul>
                    {loaded.brief.webSearch.sources.map((source) => (
                      <li key={source.url}>
                        <a
                          href={safeProseLink(source.url)}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {source.title || source.url}
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
          </details>
        ) : (
          <p className="muted">{'아직 집필에 사용한 참고문이 없어요.'}</p>
        )}
        {loaded.latestRun?.error && (
          <p className="muted">
            {loaded.latestRun.error === 'STORY_GUIDE_WEB_SEARCH_UNSUPPORTED'
              ? '현재 본문 모델 연결은 웹 검색을 지원하지 않아 참고문 없이 집필했어요.'
              : loaded.latestRun.error === 'STORY_GUIDE_WEB_SEARCH_NOT_PERFORMED'
                ? '웹 검색이 실행되지 않아 참고문 없이 집필했어요.'
                : loaded.latestRun.error === 'STORY_GUIDE_WEB_SEARCH_NO_SOURCES'
                  ? '웹 검색에서 확인할 출처를 받지 못해 참고문 없이 집필했어요.'
                  : '최근 집필은 참고문 없이 진행했어요. 모델 연결과 호출 한도를 확인해 주세요.'}
          </p>
        )}
      </section>
      {onOpenHelper && (
        <div className="form-actions">
          <button type="button" className="secondary" onClick={onOpenHelper}>
            {'도우미에게 질문'}
          </button>
        </div>
      )}
      <SaveConflictDialog
        open={conflictOpen}
        title={'원작 참고 저장 충돌'}
        onClose={() => {
          setConflictOpen(false);
          reviewed.current = null;
        }}
        readSaved={async () => {
          const value = (await callEndpoint(endpoints.readStoryGuide, {
            chatId,
          })) as StoryGuideDetail;
          reviewed.current = value;
          return () => [
            {
              label: '집필에 사용',
              value: value.config.enabled ? '켜짐' : '꺼짐',
            },
            { label: '작품, 판본, 세계관', value: value.config.work },
            { label: '기준 시점과 스포일러 범위', value: value.config.position },
            {
              label: '원작의 사건 전개도 참고',
              value: value.config.followCanon ? '예' : '아니요',
            },
            {
              label: '원작 정보를 웹에서 확인',
              value: value.config.webSearch ? '켜짐' : '꺼짐',
            },
            { label: '추가 참고 자료', value: value.config.reference },
          ];
        }}
        onAcceptSaved={() => {
          if (!reviewed.current) return;
          setLoaded(reviewed.current);
          setDraftRevision(reviewed.current.revision);
          setError(null);
        }}
      />
    </section>
  );
}
