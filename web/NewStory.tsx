import { useQuery } from '@tanstack/react-query';
import { formatNumber } from './format.js';
import { UiError } from './ui-error.js';

import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { RisuStartPreview } from './RisuStartPreview.js';
import { useEffect, useRef, useState } from 'react';
import type { Chat } from '../core/types.js';
import { defaultProfile, type Content, type Library } from '../core/product.js';
import { chatEndpoints, libraryEndpoints } from '#contracts';
import { api, callEndpoint } from './api.js';
import { toUiMessage } from './api-errors.js';
import { refValue } from './content-ref.js';
import type { ChatProfile } from '../core/product.js';
import type { PackageStartRef } from '../core/package-start.js';
import { queryKeys } from './lib/query-client.js';
import { usePromptWorkspace } from './usePromptWorkspace.js';
import { isModelSelectable } from './model-selection.js';
import type { ChatFolder } from './BotNavigation.js';
import { resolvePackageStart, type PackageStartSnapshot } from '../core/package-start.js';
import './package-authoring.css';
import { ContentAvatar } from './ContentAvatar.js';
import { ContentPicker } from './ContentPicker.js';
import type { ContentRole } from '../core/risu-content.js';
import { CloseIcon } from './ui-icons.js';
import { newChatPersona } from '../core/bot-defaults.js';
import './new-story.css';

type NewStoryProfileIntent = {
  packageAttachments?: ChatProfile['packageAttachments'];
  packageStart?: PackageStartRef & { idempotencyKey: string };
};

type StorySelection = {
  title: string;
  autoTitle: boolean;
  bot: Content | null;
  persona: Content | null;
  modules: Content[];
  profile: NewStoryProfileIntent | null;
};

const selectedId = (key: string) => key.slice(0, key.lastIndexOf('@'));

function OpeningPreview({
  content,
  opening,
  userName,
}: {
  content: Content;
  opening: PackageStartSnapshot;
  userName?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="new-story-opening-preview">
      <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary>{'미리보기'}</summary>
        {expanded && (
          <div className="new-story-opening-full" aria-label={'첫 메시지 전체 미리보기'}>
            <RisuStartPreview content={content} startId={opening.startId} userName={userName} />
          </div>
        )}
      </details>
    </div>
  );
}

export function NewStory({
  library,
  initialBot,
  initialFolder,
  initialPersona,
  initialModules,
  quickStart = false,
  onModelSettings,
  onCreated,
}: {
  library: Library;
  initialBot?: Content;
  initialFolder?: ChatFolder;
  initialPersona?: Content;
  initialModules?: Content[];
  quickStart?: boolean;
  onModelSettings: () => void;
  onCreated: (chat: Chat) => Promise<void>;
}) {
  const { workspace, error: workspaceError, refresh: refreshWorkspace } = usePromptWorkspace();
  const [refreshingWorkspace, setRefreshingWorkspace] = useState(false);
  async function reloadWorkspace() {
    if (refreshingWorkspace) return;
    setRefreshingWorkspace(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshingWorkspace(false);
    }
  }
  const mainModel = library.models.find((item) => item.id === workspace?.modelRoutes.main?.id);
  const mainAvailable =
    !!mainModel && isModelSelectable(mainModel, library.models, library.connections);
  const [bot, setBot] = useState(initialBot ? refValue(initialBot) : '');
  const [persona, setPersona] = useState(initialPersona ? refValue(initialPersona) : '');
  const [modules, setModules] = useState(() => (initialModules ?? []).map(refValue));
  const [personaChosen, setPersonaChosen] = useState(initialPersona !== undefined);
  const [defaultsBotId, setDefaultsBotId] = useState('');
  const [defaultsLibrary, setDefaultsLibrary] = useState<Library | null>(null);
  const [missingDefaultError, setMissingDefaultError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [loadedContents, setLoadedContents] = useState<Record<string, Content>>({});
  const [resolvedPackages, setResolvedPackages] = useState<{
    selection: string;
    library: Library;
  } | null>(null);
  const [configure, setConfigure] = useState(
    !quickStart || !initialBot || initialPersona !== undefined || initialModules !== undefined
  );
  const [start, setStart] = useState(
    initialBot?.package?.nativeRisu &&
      initialBot.package.starts?.some((item) => item.id === 'start-0')
      ? 'start-0'
      : ''
  );
  const initializedStart = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const created = useRef<Chat | null>(null);
  const submitted = useRef<StorySelection | null>(null);
  const creating = useRef(false);
  const profileSaved = useRef<ChatProfile | null>(null);
  useEffect(() => {
    if (initialBot && !submitted.current) setBot(refValue(initialBot));
  }, [initialBot]);
  const botId = bot ? selectedId(bot) : '';
  const defaultsQuery = useQuery({
    queryKey: queryKeys.botDefaults(botId),
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readBotDefaults, { botId }, signal),
    enabled: Boolean(botId && !personaChosen && !submitted.current),
  });
  useEffect(() => {
    if (!botId || personaChosen || submitted.current) return;
    if (!defaultsQuery.data) {
      setDefaultsBotId('');
      setMissingDefaultError(null);
      return;
    }
    const selected = newChatPersona(defaultsQuery.data.persona, initialFolder?.defaultPersona);
    const current = selected && library.contents.find((item) => item.id === selected.id);
    if (selected && !current) {
      setMissingDefaultError('기본 페르소나가 삭제됐어요. 시작 페르소나를 직접 선택해 주세요.');
      setPersona('');
      setDefaultsBotId('');
    } else {
      setMissingDefaultError(null);
      setPersona(current ? refValue(current) : '');
      setDefaultsBotId(bot);
      setDefaultsLibrary(library);
    }
  }, [botId, bot, personaChosen, initialFolder?.defaultPersona, library, defaultsQuery.data]);
  const defaultsError = personaChosen
    ? null
    : (missingDefaultError ?? (defaultsQuery.error ? toUiMessage(defaultsQuery.error) : null));
  const retryDefaults = () => {
    setMissingDefaultError(null);
    void defaultsQuery.refetch();
  };
  const defaultsReady =
    !!submitted.current || personaChosen || (defaultsBotId === bot && defaultsLibrary === library);

  const selectedKeys = [...new Set([bot, persona, ...modules].filter(Boolean))];
  const packageSelection = JSON.stringify([bot, persona, ...modules]);
  const libraryKey = JSON.stringify([
    library.contentBodiesOmitted ?? false,
    ...selectedKeys.map((key) => {
      const id = selectedId(key);
      const item = library.contents.find((entry) => entry.id === id);
      return [id, item?.revision ?? 0, Boolean(item?.package)];
    }),
  ]);
  const loadedContentsRef = useRef(loadedContents);
  loadedContentsRef.current = loadedContents;

  const packagesQuery = useQuery<{ keys: string[]; items: Content[] }>({
    queryKey: queryKeys.newStoryPackages(packageSelection, libraryKey),
    queryFn: async ({ signal }) => {
      const items = await Promise.all(
        selectedKeys.map(async (key) => {
          const item = [initialBot, initialPersona, ...(initialModules ?? []), ...library.contents]
            .filter((entry): entry is Content => !!entry && entry.id === selectedId(key))
            .sort((a, b) => b.revision - a.revision)[0];
          const cached = loadedContentsRef.current[key];
          if (cached && (!item || cached.revision >= item.revision)) return cached;
          if (
            item &&
            (!item.hasPackage || item.package) &&
            (item === initialBot ||
              item === initialPersona ||
              initialModules?.includes(item) ||
              !library.contentBodiesOmitted)
          )
            return item;
          return (await callEndpoint(
            libraryEndpoints.readContent,
            { id: selectedId(key) },
            signal
          )) as Content;
        })
      );
      return { keys: selectedKeys, items };
    },
    enabled: !submitted.current,
  });

  useEffect(() => {
    if (submitted.current || !packagesQuery.data) return;
    const { keys, items } = packagesQuery.data;
    setLoadedContents((previous) => ({
      ...previous,
      ...Object.fromEntries(items.map((item, index) => [keys[index], item])),
      ...Object.fromEntries(items.map((item) => [refValue(item), item])),
    }));
    const currentKey = (key: string) => {
      const item = items.find((entry) => entry.id === selectedId(key));
      return item ? refValue(item) : key;
    };
    setBot(currentKey);
    setPersona(currentKey);
    setModules((previous) => {
      const next = previous.map(currentKey);
      return next.some((key, index) => key !== previous[index]) ? next : previous;
    });
    setResolvedPackages({ selection: packageSelection, library });
  }, [packagesQuery.data, packageSelection, library]);

  const packageLoading = packagesQuery.isFetching;
  const packageError = packagesQuery.error ? toUiMessage(packagesQuery.error) : null;
  const retryPackages = () => {
    void packagesQuery.refetch();
  };
  const packagesReady =
    !!submitted.current ||
    (!packageLoading &&
      !packageError &&
      resolvedPackages?.selection === packageSelection &&
      resolvedPackages.library === library);
  function captureSelection(): StorySelection {
    if (!defaultsReady) throw new UiError('기본 페르소나를 확인한 뒤 시작해 주세요.');
    if (!packagesReady) throw new UiError('선택한 자료를 불러온 뒤 시작해 주세요.');
    const selectedBot = bot
      ? (loadedContents[bot] ??
        [initialBot, ...library.contents].find((item) => item && refValue(item) === bot))
      : null;
    const selectedPersona = persona
      ? (loadedContents[persona] ??
        [initialPersona, ...library.contents].find(
          (item) =>
            item &&
            (item.kind === 'persona' || item.hasPackage || item.package) &&
            refValue(item) === persona
        ))
      : null;
    const selectedModules = modules.map((key) => loadedContents[key]);
    if (selectedModules.some((item) => !item))
      throw new UiError('선택한 모듈을 불러온 뒤 시작해 주세요.');
    if (!selectedBot || (persona && !selectedPersona))
      throw new UiError('채팅이 속할 봇을 선택해 주세요.');
    if (
      [selectedBot, selectedPersona, ...selectedModules].some(
        (item) => item?.hasPackage && !item.package
      )
    )
      throw new UiError('선택한 패키지 본문을 불러오지 못했어요. 자료를 다시 골라 주세요.');
    const roleContents: [ContentRole, Content | null | undefined][] = [
      ['bot', selectedBot],
      ['persona', selectedPersona],
      ...selectedModules.map((item): [ContentRole, Content] => ['module', item]),
    ];
    const opening =
      start && selectedBot.package ? resolvePackageStart(selectedBot.package, start) : null;
    if (start && !opening) throw new UiError('선택한 시작 항목을 다시 확인해 주세요.');
    return structuredClone({
      title: title.trim() || `${selectedBot.title}의 채팅`,
      autoTitle: !title.trim(),
      bot: selectedBot ?? null,
      persona: selectedPersona ?? null,
      modules: selectedModules,
      profile:
        selectedBot || selectedPersona
          ? {
              packageAttachments: roleContents.flatMap(([role, item]) =>
                item && (item.package || item.hasPackage)
                  ? [{ id: item.id, revision: item.revision, role }]
                  : []
              ),
              ...(opening
                ? {
                    packageStart: {
                      packageId: opening.packageId,
                      packageRevision: opening.packageRevision,
                      startId: opening.startId,
                      idempotencyKey: crypto.randomUUID(),
                    },
                  }
                : {}),
            }
          : null,
    });
  }
  async function create() {
    if (creating.current) return;
    creating.current = true;
    setBusy(true);
    setError(null);
    try {
      const selection = (submitted.current ??= captureSelection());
      if (!created.current) {
        created.current = await api<Chat>('/chats', {
          title: selection.title,
          autoTitle: selection.autoTitle,
          botId: selection.bot!.id,
          folderId: initialFolder?.id ?? null,
          persona: selection.persona
            ? { id: selection.persona.id, revision: selection.persona.revision }
            : null,
        });
      }
      const chat = created.current;
      if (selection.profile) {
        if (!profileSaved.current) {
          const base = defaultProfile(chat.id);
          profileSaved.current = (await callEndpoint(chatEndpoints.updateProfile, {
            chatId: chat.id,
            image: base.image,
            ...(selection.profile.packageAttachments
              ? { packageAttachments: selection.profile.packageAttachments }
              : {}),
            expectedRevision: base.revision,
          })) as ChatProfile;
        }
        if (selection.profile.packageStart) {
          await api(`/chats/${chat.id}/package-start`, {
            ...selection.profile.packageStart,
            expectedSettingsRevision: chat.settingsRevision,
            expectedProfileRevision: profileSaved.current.revision,
          });
        }
      }
      await onCreated(chat);
    } catch (err) {
      setConfigure(true);
      setError(toUiMessage(err));
    } finally {
      creating.current = false;
      setBusy(false);
    }
  }
  const frozen = submitted.current;
  const locked = busy || !!frozen;
  const frozenContents = [frozen?.bot, frozen?.persona, ...(frozen?.modules ?? [])].filter(
    (item): item is Content => !!item
  );
  const contents = library.contents.map(
    (item) => frozenContents.find((selected) => refValue(selected) === refValue(item)) ?? item
  );
  for (const item of frozenContents)
    if (!contents.some((current) => refValue(current) === refValue(item))) contents.push(item);
  const activeBot =
    frozen?.bot ??
    loadedContents[bot] ??
    (initialBot && refValue(initialBot) === bot
      ? initialBot
      : contents.find((item) => refValue(item) === bot));
  const activeStartKey = activeBot ? refValue(activeBot) : '';
  useEffect(() => {
    if (!activeBot?.package || initializedStart.current === activeStartKey) return;
    initializedStart.current = activeStartKey;
    setStart(
      !configure && activeBot.package.starts?.length === 1
        ? activeBot.package.starts[0].id
        : activeBot.package.nativeRisu &&
            activeBot.package.starts?.some((item) => item.id === 'start-0')
          ? 'start-0'
          : ''
    );
  }, [activeStartKey, activeBot, configure]);
  const activePersona = frozen
    ? frozen.persona
    : persona
      ? (loadedContents[persona] ??
        (initialPersona && refValue(initialPersona) === persona
          ? initialPersona
          : contents.find((item) => refValue(item) === persona)))
      : null;
  const activeModules =
    frozen?.modules ?? modules.map((key) => loadedContents[key]).filter(Boolean);
  let opening: PackageStartSnapshot | null = null,
    openingError: string | null = null;
  if (start && activeBot?.package) {
    try {
      opening = resolvePackageStart(activeBot.package, start);
    } catch (caught) {
      openingError = toUiMessage(caught);
    }
  }
  const additionalSummary = [
    modules.length ? `모듈 ${formatNumber(Number(modules.length))}개` : '',
    title.trim() ? '이름 지정됨' : '',
  ]
    .filter(Boolean)
    .join(', ');
  const multipleStarts = (activeBot?.package?.starts?.length ?? 0) > 1;
  const showForm =
    configure ||
    !quickStart ||
    initialPersona !== undefined ||
    initialModules !== undefined ||
    multipleStarts ||
    !!defaultsError ||
    !!packageError ||
    !!workspaceError ||
    (!!workspace && !mainAvailable) ||
    !!openingError;
  useEffect(() => {
    if (showForm) setConfigure(true);
  }, [showForm]);
  const startReady =
    !activeBot?.package ||
    (initializedStart.current === activeStartKey &&
      (activeBot.package.starts?.length !== 1 || start === activeBot.package.starts[0].id));
  useEffect(() => {
    if (
      showForm ||
      !quickStart ||
      !initialBot ||
      botId !== initialBot.id ||
      !activeBot ||
      activeBot.revision < initialBot.revision ||
      !workspace ||
      !mainAvailable ||
      !defaultsReady ||
      !packagesReady ||
      !startReady ||
      refreshingWorkspace ||
      busy ||
      submitted.current
    )
      return;
    void create();
  });
  if (!showForm)
    return (
      <div className="new-story new-story-quick">
        <LoadingState presentation="inline" label={'새 채팅을 여는 중이에요…'} />
        {!busy && (
          <button type="button" className="ghost" onClick={() => setConfigure(true)}>
            {'설정 후 새 채팅'}
          </button>
        )}
      </div>
    );
  return (
    <form
      className="new-story"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <div className="new-story-fields">
        {initialBot ? (
          <div className="new-story-bot" aria-label={'채팅의 봇'}>
            <ContentAvatar content={activeBot ?? initialBot} />
            <strong>{initialBot.title}</strong>
            {initialFolder && (
              <small className="muted">{`채팅 폴더: ${initialFolder.title}`}</small>
            )}
          </div>
        ) : (
          <>
            <ContentPicker
              library={{ ...library, contents }}
              role="bot"
              label={'시작할 봇'}
              value={bot}
              selectedContent={activeBot}
              onChange={(value) => {
                setBot(value);
                initializedStart.current = null;
                setStart('');
              }}
              disabled={locked}
            />
          </>
        )}
        <ContentPicker
          library={{ ...library, contents }}
          role="persona"
          label={'시작 페르소나'}
          value={persona}
          selectedContent={activePersona}
          onChange={(value) => {
            setPersonaChosen(true);
            setMissingDefaultError(null);
            setPersona(value);
          }}
          allowNone
          noneLabel={'페르소나 없음'}
          disabled={locked}
        />
        {!defaultsReady && !defaultsError && (
          <LoadingState presentation="inline" label={'기본 페르소나를 불러오는 중이에요…'} />
        )}
        {defaultsError && (
          <NoticeBanner
            tone="error"
            actions={
              <button type="button" className="secondary" disabled={locked} onClick={retryDefaults}>
                {'다시 불러오기'}
              </button>
            }
          >
            {defaultsError}
          </NoticeBanner>
        )}
        <div className="new-story-main-model" aria-label={'새 채팅의 기본값'}>
          {!workspace ? (
            <LoadingState
              presentation="inline"
              loading={refreshingWorkspace || !workspaceError}
              error={refreshingWorkspace ? null : workspaceError}
              errorLabel={'기본 모델과 프롬프트를 불러오지 못했어요.'}
              label={'기본 모델과 프롬프트를 불러오는 중이에요…'}
              onRetry={() => void reloadWorkspace()}
            />
          ) : (
            <>
              <dl className="new-story-settings-summary">
                <div>
                  <dt>{'본문 모델'}</dt>
                  <dd>{mainModel?.title ?? '미지정'}</dd>
                </div>
                <div>
                  <dt>{'창작 프롬프트'}</dt>
                  <dd>{workspace.main.title}</dd>
                </div>
              </dl>
              {!mainAvailable && (
                <NoticeBanner
                  actions={
                    <button
                      type="button"
                      className="ghost"
                      disabled={locked}
                      onClick={onModelSettings}
                    >
                      {'역할별 모델'}
                    </button>
                  }
                >
                  {'본문 생성 전에 사용 가능한 기본 본문 모델을 선택해 주세요.'}
                </NoticeBanner>
              )}
              {mainAvailable && (
                <button type="button" className="ghost" disabled={locked} onClick={onModelSettings}>
                  {'역할별 모델'}
                </button>
              )}
              {refreshingWorkspace && (
                <LoadingState presentation="inline" label={'기본값을 다시 불러오는 중이에요…'} />
              )}
              {workspaceError && !refreshingWorkspace && (
                <NoticeBanner
                  tone="error"
                  actions={
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => void reloadWorkspace()}
                    >
                      {'다시 불러오기'}
                    </button>
                  }
                >
                  {'기본값을 새로 확인하지 못했어요. 앞서 불러온 설정을 유지했어요.'}{' '}
                  {workspaceError}
                </NoticeBanner>
              )}
            </>
          )}
        </div>
        {!packagesReady && !packageError && (
          <LoadingState presentation="inline" label={'시작 자료를 불러오는 중이에요…'} />
        )}
        {packageError && (
          <NoticeBanner
            tone="error"
            actions={
              <button type="button" className="secondary" disabled={locked} onClick={retryPackages}>
                {'다시 불러오기'}
              </button>
            }
          >
            {packageError}
          </NoticeBanner>
        )}
        {!!activeBot?.package?.starts?.length && (
          <section className="new-story-opening" aria-label={'첫 메시지'}>
            <label>
              {'첫 메시지'}
              <select
                aria-label={'첫 메시지 선택'}
                value={start}
                disabled={locked || !packagesReady}
                onChange={(event) => {
                  const id = event.target.value;
                  if (id === start) return;
                  setStart(id);
                }}
              >
                <option value="">{'첫 메시지 없이 시작'}</option>
                {activeBot.package.starts.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
            {opening && (
              <OpeningPreview
                key={`${activeStartKey}:${start}`}
                content={activeBot}
                opening={opening}
                userName={activePersona?.package?.identity?.name ?? activePersona?.title}
              />
            )}
            {openingError && (
              <p className="error" role="alert">
                {openingError}
              </p>
            )}
          </section>
        )}
        <details className="new-story-options">
          <summary>
            <span>{'모듈 또는 채팅 제목'}</span>
            {additionalSummary && <small>{additionalSummary}</small>}
          </summary>
          <div className="new-story-options-content">
            <fieldset>
              <legend>{'함께 사용할 모듈'}</legend>
              {modules.map((key) => {
                const item = activeModules.find((item) => refValue(item) === key);
                return (
                  <div className="new-story-module" key={key}>
                    <ContentAvatar content={item} />
                    <span>{item?.title ?? '모듈 확인 중…'}</span>
                    <button
                      type="button"
                      className="ghost icon-button"
                      disabled={locked}
                      aria-label={`${item?.title ?? '모듈'} 선택 해제`}
                      title={`${item?.title ?? '모듈'} 선택 해제`}
                      onClick={() =>
                        setModules((values) => values.filter((value) => value !== key))
                      }
                    >
                      <CloseIcon size={18} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
              <ContentPicker
                library={{
                  ...library,
                  contents: contents.filter((item) => item.hasPackage || item.package),
                }}
                role="module"
                label={'추가할 시작 모듈'}
                value=""
                onChange={(value) =>
                  setModules((values) => (values.includes(value) ? values : [...values, value]))
                }
                excludeIds={modules.map((key) => key.slice(0, key.lastIndexOf('@')))}
                disabled={locked}
              />
            </fieldset>
            <label>
              {'채팅 제목'}
              <input
                aria-label={'새 채팅 제목'}
                placeholder={'비워 두면 자동으로 정해요'}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={locked}
              />
            </label>
          </div>
        </details>
        {error && (
          <p className="error" role="alert">
            {error}
            {created.current && ` ${'채팅은 하나만 만들었어요. 설정 저장만 다시 시도해요.'}`}
          </p>
        )}
      </div>
      <div className="new-story-submit">
        <button
          className="primary"
          disabled={busy || !bot || !defaultsReady || !packagesReady || !!openingError}
        >
          {busy ? '채팅을 준비하는 중…' : created.current ? '설정 저장 다시 시도' : '채팅 만들기'}
        </button>
      </div>
    </form>
  );
}
