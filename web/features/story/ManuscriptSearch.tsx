import { formatNumber } from '../../lib/format.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { useAction } from '../../lib/useAction.js';
import type {
  BulkReplaceApplyResult,
  BulkReplaceKind,
  BulkReplacePrefill,
  BulkReplacePreviewResult,
} from '../../../core/bulk-replace.js';
import type { ReaderDestination } from '../../../core/reader-target.js';
import type {
  ManuscriptSearchQuery,
  ManuscriptSearchResult,
  SearchKind,
} from '../../../core/manuscript-search.js';
import type { Chat } from '../../../core/types.js';
import type { Library } from '../../../core/product.js';
import { chatEndpoints, personalWorkspaceEndpoints as endpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { CheckIcon, SearchIcon } from '../../ui/ui-icons.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { ProseHunk } from '../../ui/TextDiffView.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import './manuscript-search.css';

const shortQueryScripts =
  /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function automaticSearchLength(query: string) {
  return shortQueryScripts.test(query) ? 2 : 3;
}

const searchLabels = (): Record<SearchKind, string> => ({
  original: '원문',
  translation: '번역',
  request: '요청',
});
export function ManuscriptSearchPanel({
  initialScope = 'workspace',
  chatId,
  botId,
  chats = [],
  library,
  label = '원고 검색',
  query: suppliedQuery,
  queryComposing = false,
  hideQueryInput = false,
  initialQuery = '',
  initialBulkReplace,
  autoFocus = false,
  formId,
  onNavigate,
  onChat,
  onReplaced,
}: {
  initialScope?: ManuscriptSearchQuery['scope'];
  chatId?: string;
  botId?: string;
  chats?: Chat[];
  library?: Library | null;
  label?: string;
  query?: string;
  queryComposing?: boolean;
  hideQueryInput?: boolean;
  initialQuery?: string;
  initialBulkReplace?: BulkReplacePrefill;
  autoFocus?: boolean;
  formId?: string;
  onNavigate: (target: ReaderDestination) => void;
  onChat?: (id: string) => void;
  onReplaced?: () => void;
}) {
  const labels = searchLabels();
  const [localQuery, setQuery] = useState(initialQuery || initialBulkReplace?.find || '');
  const query = suppliedQuery ?? localQuery;
  const [titleLimit, setTitleLimit] = useState(30);
  const multiChatAllowed = Boolean(onChat);
  const [rawScope, setScope] = useState(initialScope);
  const scope: ManuscriptSearchQuery['scope'] = !multiChatAllowed && chatId ? 'chat' : rawScope;
  const [kinds, setKinds] = useState<SearchKind[]>(['original', 'translation', 'request']);
  const [result, setResult] = useState<ManuscriptSearchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localComposing, setComposing] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(Boolean(initialBulkReplace));
  const [replaceText, setReplaceText] = useState(initialBulkReplace?.replace ?? '');
  const [replaceKind, setReplaceKind] = useState<BulkReplaceKind>(
    initialBulkReplace?.kind ?? 'translation'
  );
  const [replaceCaseSensitive, setReplaceCaseSensitive] = useState(
    initialBulkReplace?.caseSensitive ?? true
  );
  const [replaceProtectMarkup, setReplaceProtectMarkup] = useState(
    initialBulkReplace?.protectMarkup ?? true
  );
  const previewAction = useAction({ fallbackError: '바꾸기 미리보기를 만들지 못했어요.' });
  const applyAction = useAction({ fallbackError: '일괄 바꾸기를 적용하지 못했어요.' });
  const replaceBusy = previewAction.busy;
  const replaceApplying = applyAction.busy;
  const replaceError = previewAction.error ?? applyAction.error;
  const [replaceNotice, setReplaceNotice] = useState<string | null>(null);
  const [replacePreview, setReplacePreview] = useState<BulkReplacePreviewResult | null>(null);
  const [selectedReplaceIds, setSelectedReplaceIds] = useState<string[]>([]);
  const composing = localComposing || queryComposing;
  const currentRequest = useRef<AbortController | null>(null);
  const run = async (
    cursor: string | null = null,
    nextQuery = query,
    nextScope = scope,
    nextKinds = kinds
  ) => {
    currentRequest.current?.abort();
    const controller = new AbortController();
    currentRequest.current = controller;
    if (!nextQuery.trim() || !nextKinds.length) {
      setResult(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    setError(null);
    const scoped =
      nextScope === 'chat' && chatId
        ? { scope: nextScope, chatId }
        : nextScope === 'bot' && botId
          ? { scope: nextScope, botId }
          : { scope: 'workspace' as const };
    try {
      const next = await callEndpoint(
        endpoints.searchManuscripts,
        { query: nextQuery, kinds: nextKinds, ...scoped, cursor, limit: 20 },
        controller.signal
      );
      if (controller.signal.aborted) return;
      setResult((old) =>
        cursor && old ? { ...next, items: [...old.items, ...next.items] } : next
      );
    } catch (caught) {
      if (!controller.signal.aborted) setError(toUiMessage(caught));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const runAutoSearch = useEffectEvent(
    (nextQuery: string, nextScope: ManuscriptSearchQuery['scope'], nextKinds: SearchKind[]) => {
      void run(null, nextQuery, nextScope, nextKinds);
    }
  );
  // Search terms and filters can change while a replace is being applied.
  const refreshSearch = useStableHandler(() => {
    if (!applyAction.isMounted() || composing || (!result && !busy)) return;
    setResult(null);
    void run();
  });
  useEffect(() => {
    currentRequest.current?.abort();
    setResult(null);
    setTitleLimit(query.trim() ? 5 : 30);
    setError(null);
    setBusy(false);
    if (composing || !kinds.length || [...query.trim()].length < automaticSearchLength(query))
      return;
    const timer = setTimeout(() => runAutoSearch(query, scope, kinds), 300);
    return () => {
      clearTimeout(timer);
      currentRequest.current?.abort();
    };
  }, [query, scope, kinds, composing]);
  const runInitialPreview = useEffectEvent(() => {
    void previewBulkReplace();
  });
  const initialPreviewTriggered = useRef(false);
  useEffect(() => {
    if (initialPreviewTriggered.current) return;
    if (!chatId || !initialBulkReplace?.find.trim()) return;
    initialPreviewTriggered.current = true;
    runInitialPreview();
  }, [chatId, initialBulkReplace]);
  useEffect(() => () => currentRequest.current?.abort(), []);
  const [confirmEmptyReplace, setConfirmEmptyReplace] = useState(false);
  const previewRequestId = useRef(0);
  const invalidateReplacePreview = useCallback(() => {
    previewRequestId.current += 1;
    setReplacePreview(null);
    setSelectedReplaceIds([]);
    setConfirmEmptyReplace(false);
  }, []);
  const previousQueryRef = useRef(query);
  useEffect(() => {
    if (previousQueryRef.current === query) return;
    previousQueryRef.current = query;
    invalidateReplacePreview();
  }, [query, invalidateReplacePreview]);
  const needle = query.trim().normalize('NFC').toLowerCase();
  async function previewBulkReplace() {
    if (!chatId || !query.trim() || applyAction.isRunning()) return;
    applyAction.reset();
    const requestId = ++previewRequestId.current;
    const requestedQuery = query;
    await previewAction.run(async () => {
      setReplaceNotice(null);
      const next = (await callEndpoint(chatEndpoints.previewBulkReplace, {
        chatId,
        find: requestedQuery,
        replace: replaceText,
        kind: replaceKind,
        caseSensitive: replaceCaseSensitive,
        protectMarkup: replaceProtectMarkup,
      })) as BulkReplacePreviewResult;
      if (previewRequestId.current !== requestId) return;
      setReplacePreview(next);
      setSelectedReplaceIds(next.items.map((item) => item.sourceId));
    });
  }
  async function applyBulkReplace() {
    if (!chatId || !replacePreview || replacePreview.find !== query || previewAction.isRunning())
      return;
    const targets = replacePreview.items
      .filter((item) => selectedReplaceIds.includes(item.sourceId))
      .map((item) => ({
        sourceId: item.sourceId,
        kind: item.kind,
        expectedRevision: item.expectedRevision,
        expectedSourceHash: item.expectedSourceHash,
        ...(item.expectedTextHash ? { expectedTextHash: item.expectedTextHash } : {}),
      }));
    if (!targets.length) return;
    previewAction.reset();
    await applyAction.run(async () => {
      const applied = (await callEndpoint(chatEndpoints.applyBulkReplace, {
        chatId,
        find: replacePreview.find,
        replace: replacePreview.replace,
        kind: replacePreview.kind,
        caseSensitive: replacePreview.caseSensitive,
        protectMarkup: replacePreview.protectMarkup ?? true,
        targets,
      })) as BulkReplaceApplyResult;
      setReplaceNotice(
        `${formatNumber(applied.updatedCount)}개 장면에서 ${formatNumber(applied.totalReplacements)}곳을 바꿨어요.`
      );
      setReplacePreview(null);
      setSelectedReplaceIds([]);
      refreshSearch();
      onReplaced?.();
    });
  }
  const titleMatches = chats.filter(
    (chat) =>
      (!chatId || scope !== 'chat' || chat.id === chatId) &&
      (!botId || scope !== 'bot' || chat.botId === botId) &&
      (!needle ||
        `${chat.title} ${library?.contents.find((item) => item.id === chat.botId)?.title ?? ''}`
          .normalize('NFC')
          .toLowerCase()
          .includes(needle))
  );
  return (
    <section className="manuscript-search" aria-label={'원고와 채팅 찾기'}>
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          if (!composing) void run();
        }}
      >
        <div className="manuscript-search-input">
          {!hideQueryInput && (
            <span className="manuscript-search-field">
              <SearchIcon size={18} aria-hidden="true" />
              <input
                type="search"
                aria-label={label}
                ref={(node) => {
                  if (autoFocus) node?.setAttribute('autofocus', '');
                }}
                placeholder={'제목, 본문, 번역, 요청으로 찾기'}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  invalidateReplacePreview();
                }}
                onKeyDown={(event) => {
                  if (
                    event.key !== 'Escape' ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229
                  )
                    return;
                  const dialog = event.currentTarget.closest('dialog');
                  if (!dialog) return;
                  // Chromium's search input otherwise consumes Escape just to clear text,
                  // leaving the modal open and the underlying navigation inert.
                  event.preventDefault();
                  event.stopPropagation();
                  dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
                }}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
              />
            </span>
          )}
          <button type="submit" disabled={composing || busy || !query.trim() || !kinds.length}>
            {'검색'}
          </button>
        </div>
        <div className="manuscript-search-filters">
          {multiChatAllowed && (botId || chatId) && (
            <label className="manuscript-search-scope">
              <span className="sr-only">{'검색 범위'}</span>
              <select
                value={scope}
                onChange={(event) => setScope(event.target.value as ManuscriptSearchQuery['scope'])}
              >
                <option value="workspace">{'전체 작업실'}</option>
                {botId && <option value="bot">{'이 봇'}</option>}
                {chatId && <option value="chat">{'현재 채팅'}</option>}
              </select>
            </label>
          )}
          <fieldset className="manuscript-search-kinds">
            <legend className="sr-only">{'검색 대상'}</legend>
            <div className="manuscript-search-kind-options">
              {(['original', 'translation', 'request'] as const).map((kind) => (
                <button
                  type="button"
                  className="secondary manuscript-search-kind"
                  aria-pressed={kinds.includes(kind)}
                  key={kind}
                  onClick={() =>
                    setKinds((old) =>
                      old.includes(kind) ? old.filter((value) => value !== kind) : [...old, kind]
                    )
                  }
                >
                  <CheckIcon size={16} aria-hidden="true" />
                  {labels[kind]}
                </button>
              ))}
            </div>
          </fieldset>
        </div>
      </form>
      {chatId && (
        <details
          className="manuscript-bulk-replace"
          open={replaceOpen}
          onToggle={(event) => setReplaceOpen((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>{'현재 채팅 일괄 찾아 바꾸기'}</summary>
          <div className="manuscript-bulk-replace-body">
            <div className="manuscript-bulk-replace-controls">
              <input
                type="text"
                aria-label={'바꿀 표현'}
                placeholder={'바꿀 표현 입력 (예: 서연)'}
                value={replaceText}
                disabled={replaceBusy || replaceApplying}
                onChange={(event) => {
                  setReplaceText(event.target.value);
                  invalidateReplacePreview();
                }}
              />
              <select
                aria-label={'바꿀 대상'}
                value={replaceKind}
                disabled={replaceBusy || replaceApplying}
                onChange={(event) => {
                  setReplaceKind(event.target.value as BulkReplaceKind);
                  invalidateReplacePreview();
                }}
              >
                <option value="translation">{'번역'}</option>
                <option value="original">{'원문'}</option>
              </select>
              <button
                type="button"
                className="secondary"
                disabled={!query.trim() || replaceBusy || replaceApplying}
                onClick={() => void previewBulkReplace()}
              >
                {replaceBusy ? '확인 중…' : '바꾸기 미리보기'}
              </button>
            </div>
            <label className="check">
              <SelectionCheckbox
                checked={replaceCaseSensitive}
                disabled={replaceBusy || replaceApplying}
                onChange={(event) => {
                  setReplaceCaseSensitive(event.target.checked);
                  invalidateReplacePreview();
                }}
              />
              <span>{'대소문자 구분'}</span>
            </label>
            <label className="check">
              <SelectionCheckbox
                checked={replaceProtectMarkup}
                disabled={replaceBusy || replaceApplying}
                onChange={(event) => {
                  setReplaceProtectMarkup(event.target.checked);
                  invalidateReplacePreview();
                }}
              />
              <span>{'HTML, CBS, 스토리 UI 보호'}</span>
            </label>
            {replaceError && <NoticeBanner tone="error">{replaceError}</NoticeBanner>}
            {replaceNotice && <NoticeBanner>{replaceNotice}</NoticeBanner>}
            {replacePreview && (
              <div className="manuscript-bulk-replace-preview">
                {replacePreview.items.length === 0 ? (
                  <p className="muted" role="status">
                    {'현재 채팅에서 바꿀 일치 항목이 없어요.'}
                  </p>
                ) : (
                  <>
                    <div className="manuscript-bulk-replace-summary">
                      <span>
                        {`${formatNumber(replacePreview.items.length)}개 장면, 총 ${formatNumber(replacePreview.totalMatches)}곳 일치`}
                      </span>
                      <button
                        type="button"
                        className="primary"
                        disabled={
                          !selectedReplaceIds.length ||
                          replaceBusy ||
                          replaceApplying ||
                          replacePreview.find !== query
                        }
                        aria-busy={replaceApplying}
                        onClick={() => {
                          if (replacePreview.replace === '') {
                            setConfirmEmptyReplace(true);
                            return;
                          }
                          void applyBulkReplace();
                        }}
                      >
                        {replaceApplying
                          ? '적용 중…'
                          : `선택 장면 적용 (${formatNumber(selectedReplaceIds.length)}개)`}
                      </button>
                    </div>
                    <div className="manuscript-bulk-replace-items">
                      {replacePreview.items.map((item) => {
                        const checked = selectedReplaceIds.includes(item.sourceId);
                        return (
                          <article key={item.sourceId} className="manuscript-bulk-replace-item">
                            <label className="check">
                              <SelectionCheckbox
                                checked={checked}
                                disabled={replaceApplying}
                                onChange={(event) =>
                                  setSelectedReplaceIds((prev) =>
                                    event.target.checked
                                      ? [...prev, item.sourceId]
                                      : prev.filter((id) => id !== item.sourceId)
                                  )
                                }
                              />
                              <strong>{item.sceneLabel}</strong>
                              <span className="muted">{`${formatNumber(item.matchCount)}곳`}</span>
                            </label>
                            {item.hunks.length > 0 && (
                              <div className="manuscript-bulk-replace-diff">
                                {item.hunks.slice(0, 4).map((hunk) => (
                                  <ProseHunk
                                    key={`${hunk.beforeOffset}:${hunk.afterOffset}`}
                                    hunk={hunk}
                                  />
                                ))}
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </details>
      )}
      {onChat && !!titleMatches.length && (
        <details className="manuscript-search-titles" data-searching={!!needle} open>
          <summary>
            {`${String(!!needle) === 'true' ? '제목 일치' : '채팅 제목'} ${formatNumber(Number(titleMatches.length))}개`}
          </summary>
          <nav
            className="manuscript-search-title-results"
            aria-label={needle ? '제목 일치 결과' : '채팅 제목 목록'}
          >
            {titleMatches.slice(0, titleLimit).map((chat) => {
              const context =
                scope === 'bot'
                  ? undefined
                  : library?.contents.find((item) => item.id === chat.botId)?.title;
              return (
                <button
                  type="button"
                  className="secondary manuscript-search-title-choice"
                  data-chat-id={chat.id}
                  key={chat.id}
                  onClick={() => onChat(chat.id)}
                >
                  <strong>{chat.title}</strong>
                  {context && context !== chat.title && <small>{context}</small>}
                </button>
              );
            })}
          </nav>
          {titleMatches.length > titleLimit && (
            <button
              className="secondary"
              type="button"
              onClick={() => setTitleLimit((old) => old + (needle ? 5 : 30))}
            >
              {`채팅 제목 더 보기 (${formatNumber(Number(titleMatches.length - titleLimit))}개 남음)`}
            </button>
          )}
        </details>
      )}
      {!kinds.length && (
        <p className="muted" role="status">
          {'검색 대상을 하나 이상 선택해 주세요.'}
        </p>
      )}
      {busy && <LoadingState presentation="inline" label={'원고를 찾고 있어요…'} />}
      {error && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" className="secondary" onClick={() => void run()}>
              {'다시 검색'}
            </button>
          }
        >
          {error}
        </NoticeBanner>
      )}
      {result && <h3 className="manuscript-search-result-heading">{'본문 검색 결과'}</h3>}
      <div className="manuscript-search-results">
        {result?.items.map((item) => (
          <article key={`${item.target.chatId}:${item.target.sourceId}`}>
            <h4 className="ui-meta-row">
              <span>{item.title}</span>
              <span>
                {item.sceneNumber ? `장면 ${formatNumber(Number(item.sceneNumber))}` : '첫 메시지'}
              </span>
            </h4>
            {item.matches.map((match) => (
              <div key={match.kind}>
                <span className="muted">{labels[match.kind]}</span>
                <p>
                  {match.snippet.map((part, index) =>
                    part.match ? (
                      <mark key={index}>{part.text}</mark>
                    ) : (
                      <span key={index}>{part.text}</span>
                    )
                  )}
                </p>
                <button
                  type="button"
                  className="secondary"
                  onClick={() =>
                    onNavigate({
                      chatId: item.target.chatId,
                      sourceId: item.target.sourceId,
                      ...(match.kind === 'request'
                        ? { revealRequest: true }
                        : {
                            representation: match.kind,
                            contentHash: match.contentHash,
                            blockAnchor: match.blockAnchor,
                          }),
                      highlightQuery: query.trim() || undefined,
                    })
                  }
                >
                  {`${String(match.kind) === 'original' ? '원문' : String(match.kind) === 'translation' ? '번역' : '요청'} 장면 열기`}
                </button>
              </div>
            ))}
          </article>
        ))}
      </div>
      {result && !result.items.length && !result.nextCursor && (
        <p role="status">{'일치하는 원고가 없어요.'}</p>
      )}
      {result?.nextCursor && (
        <button type="button" disabled={busy} onClick={() => void run(result.nextCursor)}>
          {'남은 원고 검색'}
        </button>
      )}
      <ConfirmDialog
        open={confirmEmptyReplace}
        title={'일치하는 표현을 모두 삭제할까요?'}
        body={`바꿀 표현이 비어 있어요. 선택한 ${formatNumber(selectedReplaceIds.length)}개 장면에서 "${replacePreview?.find ?? ''}" 표현이 전부 지워져요.`}
        action={'삭제 적용'}
        onCancel={() => setConfirmEmptyReplace(false)}
        onConfirm={() => {
          setConfirmEmptyReplace(false);
          void applyBulkReplace();
        }}
      />
    </section>
  );
}
