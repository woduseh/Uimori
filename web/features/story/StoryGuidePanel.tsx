import { SettingLabel, settingFields } from '../settings/setting-fields.js';
import { formatDate } from '../../lib/format.js';
import { toUiMessage } from '../../lib/api-errors.js';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  defaultStoryGuideConfig,
  STORY_GUIDE_CARD_LIMITS,
  STORY_GUIDE_LIMITS,
  type StoryGuideCharacterCard,
  type StoryGuideConfig,
  type StoryGuideDetail,
} from '../../../core/story-guide.js';
import { chatSettingsEndpoints as endpoints } from '#contracts';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { SelectionCheckbox, Switch } from '../../ui/BooleanControls.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { Prose, safeProseLink } from '../reader/Prose.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { SaveConflictDialog } from '../../ui/SaveConflictDialog.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { useAction } from '../../lib/useAction.js';
import {
  useSettingsSaveHandler,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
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
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(defaultStoryGuideConfig);
  const [draftRevision, setDraftRevision] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState<boolean | null>(null);
  const baseline = useRef(draft);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [cardsDraft, setCardsDraft] = useState<StoryGuideCharacterCard[]>([]);
  const [cardsDirty, setCardsDirty] = useState(false);
  const cardsDirtyRef = useRef(false);
  const cardsEditEpochRef = useRef(0);
  const [cardNamesInput, setCardNamesInput] = useState('');
  const [openCardIds, setOpenCardIds] = useState<string[]>([]);
  const [previewFocus, setPreviewFocus] = useState('');
  const [briefOpen, setBriefOpen] = useState<boolean | null>(null);
  const reviewed = useRef<StoryGuideDetail | null>(null);

  const report = useCallback(
    (caught: unknown) => {
      const failure = toUiMessage(caught, '원작 참고를 불러오지 못했어요.');
      setError(failure);
      onError(failure);
    },
    [onError]
  );
  const saveAction = useAction({
    fallbackError: '원작 참고를 불러오지 못했어요.',
    onError: (failure, caught) => {
      setError(failure);
      onError(failure);
      if (caught instanceof ApiError && caught.status === 409) setConflictOpen(true);
    },
  });
  const saveCardsAction = useAction({
    fallbackError: '원작 참고를 불러오지 못했어요.',
    onError: (failure) => {
      setError(failure);
      onError(failure);
    },
  });
  const generateCardsAction = useAction({
    fallbackError: '원작 참고를 불러오지 못했어요.',
    onError: (failure) => {
      setError(failure);
      onError(failure);
    },
  });
  const extractCardsAction = useAction({
    fallbackError: '원작 참고문에서 캐해 카드를 추출하지 못했어요.',
    onError: (failure) => {
      setError(failure);
      onError(failure);
    },
  });
  const previewBriefAction = useAction({
    fallbackError: '원작 참고문을 미리 생성하지 못했어요.',
    onError: (failure) => {
      setError(failure);
      onError(failure);
    },
  });
  const clearPreviewAction = useAction({
    fallbackError: '미리 생성한 참고문을 지우지 못했어요.',
    onError: (failure) => {
      setError(failure);
      onError(failure);
    },
  });
  const saving = saveAction.busy;
  const savingCards = saveCardsAction.busy;
  const generatingCards = generateCardsAction.busy;
  const extractingCards = extractCardsAction.busy;
  const previewingBrief = previewBriefAction.busy;
  const clearingPreview = clearPreviewAction.busy;
  const { isRunning: isSaving } = saveAction;

  const guideQuery = useQuery({
    queryKey: queryKeys.storyGuide(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(endpoints.readStoryGuide, { chatId }, signal) as Promise<StoryGuideDetail>,
    enabled: active,
    retry: 0,
  });
  const loaded = guideQuery.data ?? null;

  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => {
    onDirtyChange(dirty || saving || cardsDirty || savingCards);
  }, [dirty, saving, cardsDirty, savingCards, onDirtyChange]);

  const acceptSaved = useCallback((value: StoryGuideDetail) => {
    baseline.current = value.config;
    dirtyRef.current = false;
    setDraft(value.config);
    setDraftRevision(value.revision);
    setDirty(false);
  }, []);

  const syncedAt = useRef(0);
  useEffect(() => {
    if (!guideQuery.data || guideQuery.dataUpdatedAt === syncedAt.current) return;
    syncedAt.current = guideQuery.dataUpdatedAt;
    setSettingsOpen((open) => open ?? guideQuery.data.revision === 0);
    setBriefOpen((open) => open ?? guideQuery.data.brief?.origin === 'preview');
    if (!dirtyRef.current && !isSaving()) acceptSaved(guideQuery.data);
    if (!cardsDirtyRef.current) setCardsDraft(guideQuery.data.cards ?? []);
  }, [acceptSaved, guideQuery.data, guideQuery.dataUpdatedAt, isSaving]);

  const reportedErrorAt = useRef(0);
  useEffect(() => {
    if (!guideQuery.error || guideQuery.errorUpdatedAt === reportedErrorAt.current) return;
    reportedErrorAt.current = guideQuery.errorUpdatedAt;
    report(guideQuery.error);
  }, [guideQuery.error, guideQuery.errorUpdatedAt, report]);

  const lastTrigger = useRef({ headRevision, profileRevision, refreshKey });
  useEffect(() => {
    const prev = lastTrigger.current;
    const changed =
      prev.headRevision !== headRevision ||
      prev.profileRevision !== profileRevision ||
      prev.refreshKey !== refreshKey;
    lastTrigger.current = { headRevision, profileRevision, refreshKey };
    if (active && changed) {
      void queryClient.invalidateQueries(
        { queryKey: queryKeys.storyGuide(chatId) },
        { cancelRefetch: false }
      );
    }
  }, [active, chatId, headRevision, profileRevision, queryClient, refreshKey]);
  function update<K extends keyof StoryGuideConfig>(key: K, value: StoryGuideConfig[K]) {
    const next = { ...draft, [key]: value };
    dirtyRef.current = JSON.stringify(next) !== JSON.stringify(baseline.current);
    setDraft(next);
    setDirty(dirtyRef.current);
    setNotice(null);
  }
  async function save() {
    if (saveAction.isRunning() || !loaded) return false;
    if (!dirtyRef.current) return true;
    if (draftRevision !== loaded.revision) {
      setConflictOpen(true);
      return false;
    }
    const ok = await saveAction.run(async () => {
      setError(null);
      setNotice(null);
      const value = (await callEndpoint(endpoints.updateStoryGuide, {
        chatId,
        expectedRevision: draftRevision,
        config: draft,
      })) as StoryGuideDetail;
      if (!saveAction.isMounted()) return false;
      await queryClient.cancelQueries({ queryKey: queryKeys.storyGuide(chatId) });
      queryClient.setQueryData(queryKeys.storyGuide(chatId), value);
      acceptSaved(value);
      setNotice('원작 참고를 저장했어요. 다음 집필부터 반영해요.');
      onError(null);
      onChanged();
      return true;
    });
    return ok === true;
  }

  function updateCard(index: number, patch: Partial<StoryGuideCharacterCard>) {
    cardsEditEpochRef.current += 1;
    setCardsDraft((prev) =>
      prev.map((card, i) =>
        i === index ? { ...card, ...patch, updatedAt: new Date().toISOString() } : card
      )
    );
    cardsDirtyRef.current = true;
    setCardsDirty(true);
    setNotice(null);
  }

  function addEmptyCard() {
    cardsEditEpochRef.current += 1;
    const id = `card-${Date.now().toString(36)}-${cardsDraft.length + 1}`;
    setCardsDraft((prev) => [
      ...prev,
      {
        id,
        name: '',
        aliases: [],
        speechRegister: '',
        catchphrases: [],
        relationships: '',
        coreTraits: '',
        updatedAt: new Date().toISOString(),
      },
    ]);
    setOpenCardIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    cardsDirtyRef.current = true;
    setCardsDirty(true);
    setNotice(null);
  }

  function toggleCardOpen(id: string, isOpen: boolean) {
    setOpenCardIds((prev) => {
      const has = prev.includes(id);
      if (isOpen && !has) return [...prev, id];
      if (!isOpen && has) return prev.filter((item) => item !== id);
      return prev;
    });
  }

  function removeCard(index: number) {
    cardsEditEpochRef.current += 1;
    setCardsDraft((prev) => prev.filter((_, i) => i !== index));
    cardsDirtyRef.current = true;
    setCardsDirty(true);
    setNotice(null);
  }

  function applyServerCardsIfUnchanged(cards: StoryGuideCharacterCard[], startEpoch: number) {
    if (cardsEditEpochRef.current !== startEpoch) return;
    setCardsDraft(cards);
    cardsDirtyRef.current = false;
    setCardsDirty(false);
  }

  async function saveCards() {
    if (saveCardsAction.isRunning() || !loaded) return false;
    if (!cardsDirtyRef.current) return true;
    const unnamedWithContent = cardsDraft.find(
      (card) =>
        !card.name.trim() &&
        (card.aliases.some((alias) => alias.trim()) ||
          Boolean(card.speechRegister.trim()) ||
          card.catchphrases.some((phrase) => phrase.trim()) ||
          Boolean(card.relationships.trim()) ||
          Boolean(card.coreTraits.trim()))
    );
    if (unnamedWithContent) {
      setOpenCardIds((prev) =>
        prev.includes(unnamedWithContent.id) ? prev : [...prev, unnamedWithContent.id]
      );
      setError('내용을 입력한 캐해 카드에는 캐릭터 이름을 적어 주세요.');
      return false;
    }
    const startEpoch = cardsEditEpochRef.current;
    const ok = await saveCardsAction.run(async () => {
      setError(null);
      setNotice(null);
      const value = (await callEndpoint(endpoints.saveStoryGuideCards, {
        chatId,
        cards: cardsDraft,
      })) as StoryGuideDetail;
      if (!saveCardsAction.isMounted()) return false;
      await queryClient.cancelQueries({ queryKey: queryKeys.storyGuide(chatId) });
      queryClient.setQueryData(queryKeys.storyGuide(chatId), value);
      applyServerCardsIfUnchanged(value.cards ?? [], startEpoch);
      setNotice('캐릭터 캐해 카드를 저장했어요.');
      onError(null);
      onChanged();
      return true;
    });
    return ok === true;
  }

  async function saveAll() {
    if (dirtyRef.current) {
      const savedConfig = await save();
      if (!savedConfig) return false;
    }
    if (cardsDirtyRef.current) {
      const savedCards = await saveCards();
      if (!savedCards) return false;
    }
    return true;
  }
  useSettingsSaveHandler(onSaveHandlerChange, saveAll);

  async function generateCards() {
    if (!(await saveAll())) return;
    const startEpoch = cardsEditEpochRef.current;
    await generateCardsAction.run(async () => {
      setError(null);
      setNotice(null);
      const names = cardNamesInput
        .split(/[,，\n]/u)
        .map((entry) => entry.trim())
        .filter(Boolean);
      const response = (await callEndpoint(endpoints.generateStoryGuideCards, {
        chatId,
        names,
      })) as {
        detail: StoryGuideDetail;
        generatedCount: number;
        modelTitle: string;
      };
      if (!generateCardsAction.isMounted()) return;
      await queryClient.cancelQueries({ queryKey: queryKeys.storyGuide(chatId) });
      queryClient.setQueryData(queryKeys.storyGuide(chatId), response.detail);
      applyServerCardsIfUnchanged(response.detail.cards ?? [], startEpoch);
      setCardNamesInput('');
      setNotice(
        `${response.modelTitle}로 캐해 카드 ${response.generatedCount}개를 생성해 저장했어요.`
      );
      onError(null);
      onChanged();
    });
  }

  async function extractCardsFromBrief() {
    if (!(await saveAll())) return;
    const startEpoch = cardsEditEpochRef.current;
    await extractCardsAction.run(async () => {
      setError(null);
      setNotice(null);
      const response = (await callEndpoint(endpoints.generateStoryGuideCards, {
        chatId,
        fromBrief: true,
      })) as {
        detail: StoryGuideDetail;
        generatedCount: number;
        modelTitle: string;
      };
      if (!extractCardsAction.isMounted()) return;
      await queryClient.cancelQueries({ queryKey: queryKeys.storyGuide(chatId) });
      queryClient.setQueryData(queryKeys.storyGuide(chatId), response.detail);
      applyServerCardsIfUnchanged(response.detail.cards ?? [], startEpoch);
      setNotice(
        `참고문에서 캐해 카드 ${response.generatedCount}개를 추출해 기존 카드와 병합했어요.`
      );
      onError(null);
      onChanged();
    });
  }

  async function previewBrief() {
    if (!(await saveAll())) return;
    await previewBriefAction.run(async () => {
      setError(null);
      setNotice(null);
      const focus = previewFocus.trim();
      const response = (await callEndpoint(endpoints.previewStoryGuideBrief, {
        chatId,
        ...(focus ? { focus } : {}),
      })) as {
        detail: StoryGuideDetail;
        modelTitle: string;
      };
      if (!previewBriefAction.isMounted()) return;
      await queryClient.cancelQueries({ queryKey: queryKeys.storyGuide(chatId) });
      queryClient.setQueryData(queryKeys.storyGuide(chatId), response.detail);
      setBriefOpen(true);
      setNotice(
        response.detail.config.enabled
          ? `${response.modelTitle}로 원작 참고문을 미리 생성했어요. 다음 집필에 바로 반영돼요.`
          : `${response.modelTitle}로 원작 참고문을 미리 생성했어요. 자동 참고를 켜면 다음 집필에 반영돼요.`
      );
      onError(null);
      onChanged();
    });
  }

  async function clearPreview() {
    await clearPreviewAction.run(async () => {
      setError(null);
      setNotice(null);
      const value = (await callEndpoint(endpoints.clearStoryGuidePreview, {
        chatId,
      })) as StoryGuideDetail;
      if (!clearPreviewAction.isMounted()) return;
      await queryClient.cancelQueries({ queryKey: queryKeys.storyGuide(chatId) });
      queryClient.setQueryData(queryKeys.storyGuide(chatId), value);
      setNotice('미리 생성한 참고문을 지웠어요.');
      onError(null);
      onChanged();
    });
  }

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
          void guideQuery.refetch();
        }}
      />
    );
  const busy = saving;
  const anyCardBusy = generatingCards || savingCards || extractingCards;
  const anyBriefBusy = previewingBrief || clearingPreview || saving;
  const isCurrentPreview =
    loaded.brief?.origin === 'preview' &&
    loaded.brief.parentRevision === headRevision &&
    loaded.brief.configRevision === loaded.revision;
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
          <div className="settings-group-body">
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="guide" />
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'집필 전에 원작 참고'}
                  checked={draft.enabled}
                  onChange={(event) => update('enabled', event.target.checked)}
                />
              </span>
            </label>
          </div>
          <details
            className="settings-disclosure-panel story-guide-settings"
            open={settingsOpen ?? false}
            onToggle={(event) => setSettingsOpen(event.currentTarget.open)}
          >
            <summary>
              <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
              <span>{'참고 설정'}</span>
              {!settingsOpen && draft.work && (
                <span className="settings-disclosure-summary-meta">
                  <span>{draft.work}</span>
                </span>
              )}
            </summary>
            <div className="settings-disclosure-body">
              <div className="story-guide-fields">
                <label data-setting="guideWork">
                  {settingFields.guideWork[0]}
                  <input
                    value={draft.work}
                    maxLength={STORY_GUIDE_LIMITS.work}
                    onChange={(event) => update('work', event.target.value)}
                  />
                </label>
                <label data-setting="spoilers">
                  {settingFields.spoilers[0]}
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
                  <SettingLabel name="guideFollow" as="span" />
                </label>
                <label className="story-guide-check">
                  <SelectionCheckbox
                    aria-label={'원작 정보를 웹에서 확인'}
                    checked={draft.webSearch}
                    onChange={(event) => update('webSearch', event.target.checked)}
                  />
                  <SettingLabel name="webSearch" as="span" />
                </label>
                <details className="story-guide-reference">
                  <SettingLabel name="moreGuide" as="summary" />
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
      <section
        className="story-guide-section story-guide-cards"
        aria-label={'캐릭터 캐해 카드 캐시'}
      >
        <div className="story-guide-cards-header">
          <strong>{'캐릭터 캐해 카드 캐시'}</strong>
          <small className="muted">
            {'인물별 말투와 성격을 저장해 추가 검색 없이 재사용해요.'}
          </small>
        </div>
        <div className="story-guide-card-gen">
          <input
            type="text"
            value={cardNamesInput}
            placeholder={'캐릭터 이름 (쉼표 구분, 비워두면 최근 장면과 봇 기준 자동 추출)'}
            disabled={anyCardBusy}
            onChange={(event) => setCardNamesInput(event.target.value)}
          />
          <button
            type="button"
            className="secondary"
            disabled={anyCardBusy}
            onClick={() => void generateCards()}
          >
            {generatingCards ? '캐해 카드 생성 중…' : '캐해 카드 미리 생성'}
          </button>
        </div>
        {cardsDraft.length > 0 ? (
          <div className="story-guide-card-list">
            {cardsDraft.map((card, index) => (
              <details
                key={card.id}
                className="story-guide-card-item"
                open={openCardIds.includes(card.id) || !card.name}
                onToggle={(event) => toggleCardOpen(card.id, event.currentTarget.open)}
              >
                <summary>
                  <span>{card.name || '새 캐릭터 카드'}</span>
                  {card.aliases.length > 0 && <small>{card.aliases.join(', ')}</small>}
                </summary>
                <div className="story-guide-card-fields">
                  <label>
                    {'이름'}
                    <input
                      value={card.name}
                      disabled={anyCardBusy}
                      maxLength={STORY_GUIDE_CARD_LIMITS.name}
                      onChange={(event) => updateCard(index, { name: event.target.value })}
                    />
                  </label>
                  <label>
                    {'별칭과 호칭 (쉼표 구분)'}
                    <DelimitedListInput
                      value={card.aliases}
                      disabled={anyCardBusy}
                      separator={/[,，]/u}
                      joiner=", "
                      onChange={(aliases) => updateCard(index, { aliases })}
                    />
                  </label>
                  <label>
                    {'말투와 어조'}
                    <textarea
                      rows={2}
                      value={card.speechRegister}
                      disabled={anyCardBusy}
                      maxLength={STORY_GUIDE_CARD_LIMITS.speechRegister}
                      onChange={(event) =>
                        updateCard(index, { speechRegister: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    {'말버릇과 대표 대사 (슬래시 / 구분)'}
                    <DelimitedListInput
                      value={card.catchphrases}
                      disabled={anyCardBusy}
                      separator="/"
                      joiner=" / "
                      onChange={(catchphrases) => updateCard(index, { catchphrases })}
                    />
                  </label>
                  <label>
                    {'관계와 거리감'}
                    <textarea
                      rows={2}
                      value={card.relationships}
                      disabled={anyCardBusy}
                      maxLength={STORY_GUIDE_CARD_LIMITS.relationships}
                      onChange={(event) => updateCard(index, { relationships: event.target.value })}
                    />
                  </label>
                  <label>
                    {'핵심 성격과 행동 원리'}
                    <textarea
                      rows={2}
                      value={card.coreTraits}
                      disabled={anyCardBusy}
                      maxLength={STORY_GUIDE_CARD_LIMITS.coreTraits}
                      onChange={(event) => updateCard(index, { coreTraits: event.target.value })}
                    />
                  </label>
                  <div className="form-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={anyCardBusy}
                      onClick={() => removeCard(index)}
                    >
                      {'카드 삭제'}
                    </button>
                  </div>
                </div>
              </details>
            ))}
          </div>
        ) : (
          <p className="muted">{'아직 저장된 캐해 카드가 없어요.'}</p>
        )}
        <div className="form-actions">
          <button type="button" className="secondary" disabled={anyCardBusy} onClick={addEmptyCard}>
            {'+ 카드 직접 추가'}
          </button>
          {cardsDirty && (
            <button
              type="button"
              className="primary"
              disabled={anyCardBusy}
              onClick={() => void saveCards()}
            >
              {savingCards ? '저장 중…' : '캐해 카드 저장'}
            </button>
          )}
        </div>
      </section>
      <section
        className="story-guide-section story-guide-brief-section"
        aria-label={'마지막 집필 참고문'}
      >
        <div className="story-guide-preview-bar">
          <input
            type="text"
            value={previewFocus}
            placeholder={'다음 장면 초점 (비워두면 현재 장면 기준)'}
            disabled={anyBriefBusy}
            onChange={(event) => setPreviewFocus(event.target.value)}
          />
          <button
            type="button"
            className="secondary"
            disabled={anyBriefBusy}
            onClick={() => void previewBrief()}
          >
            {previewingBrief
              ? '참고문 생성 중…'
              : isCurrentPreview
                ? '참고문 다시 생성'
                : '참고문 미리 생성'}
          </button>
        </div>
        {loaded.brief ? (
          <details
            className="story-guide-last-brief"
            open={briefOpen ?? loaded.brief.origin === 'preview'}
            onToggle={(event) => setBriefOpen(event.currentTarget.open)}
          >
            <summary>
              {loaded.brief.origin === 'preview' ? '미리 생성한 참고문' : '마지막 집필 참고문'}
            </summary>
            <p className="muted ui-meta-row">
              <span>{formatDate(loaded.brief.createdAt)}</span>
              <span>{loaded.brief.modelTitle}</span>
              {isCurrentPreview && (
                <span>
                  {loaded.config.enabled
                    ? '다음 집필에 바로 반영'
                    : '미리 생성됨, 자동 참고를 켜면 반영'}
                </span>
              )}
              {loaded.brief.configRevision !== loaded.revision && (
                <span>{'이전 설정으로 만든 참고문'}</span>
              )}
            </p>
            <div className="story-guide-result" aria-label={'마지막 집필 참고문 내용'}>
              <Prose text={loaded.brief.text} />
            </div>
            <div className="form-actions story-guide-brief-actions">
              <button
                type="button"
                className="secondary"
                disabled={anyCardBusy || anyBriefBusy}
                onClick={() => void extractCardsFromBrief()}
              >
                {extractingCards ? '캐해 카드 추출 중…' : '이 참고문에서 캐해 카드 추출'}
              </button>
              {loaded.brief.origin === 'preview' && (
                <button
                  type="button"
                  className="secondary"
                  disabled={anyBriefBusy}
                  onClick={() => void clearPreview()}
                >
                  {clearingPreview ? '지우는 중…' : '미리 생성 지우기'}
                </button>
              )}
            </div>
            {loaded.brief.webSearch && (
              <section aria-label={'웹 검색 출처'}>
                <p className="muted">
                  {loaded.brief.webSearch.performed
                    ? loaded.brief.webSearch.sources.length
                      ? '웹 검색 출처'
                      : '웹 검색을 실행했지만 표시할 출처가 없어요.'
                    : '이번 참고문은 웹 검색 없이 작성했어요.'}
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
          <p className="muted">{'아직 생성된 참고문이 없어요.'}</p>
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
          queryClient.setQueryData(queryKeys.storyGuide(chatId), reviewed.current);
          setDraftRevision(reviewed.current.revision);
          setError(null);
        }}
      />
    </section>
  );
}
