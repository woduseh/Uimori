import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatNumber } from '../../lib/format.js';
import { UiError } from '../../lib/ui-error.js';

import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { OpeningGallery } from '../library/OpeningGallery.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { resolveDefaultNativeOpeningId } from '../../../core/native-work.js';
import { hasOpeningGalleryCards, visiblePickerOpenings } from '../../../core/opening-gallery.js';
import {
  defaultWorkValues,
  normalizeWorkValues,
  type WorkValues,
} from '../../../core/work-fields.js';
import type { Chat } from '../../../core/types.js';
import {
  canUseContentAs,
  contentModuleRefs,
  defaultProfile,
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  type Content,
  type Library,
} from '../../../core/product.js';
import {
  chatEndpoints,
  libraryEndpoints,
  readerEndpoints,
  type NativeStartInput,
} from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { refValue } from '../library/content-ref.js';
import type { ChatProfile } from '../../../core/product.js';
import type { PackageStartRef } from '../../../core/package-start.js';
import { queryKeys } from '../../lib/query-client.js';
import { usePromptWorkspace } from '../library/usePromptWorkspace.js';
import { isModelSelectable, mainModelSetup } from '../providers/model-selection.js';
import { resolvePackageStart, type PackageStartSnapshot } from '../../../core/package-start.js';
import { ContentIdentity, contentFolderName } from '../library/ContentIdentity.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import { ContentPicker } from '../library/ContentPicker.js';
import type { ContentRole } from '../../../core/risu-content.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import { newChatPersona } from '../../../core/bot-defaults.js';
import type { ContentAttachment } from '../../../core/risu-content.js';
import { useAction } from '../../lib/useAction.js';
import { attachmentQuery, packageResolveKey } from './package-resolve.js';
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
  nativeStart?: NativeStartInput;
};

const selectedId = (key: string) => key.slice(0, key.lastIndexOf('@'));

function hasLoadedBody(item?: Content | null): boolean {
  if (!item) return false;
  if (isNativeWorkContent(item)) return Boolean(item.work);
  if (isNativePersonaContent(item)) return Boolean(item.persona);
  if (isNativeModuleContent(item)) return Boolean(item.module);
  return Boolean(item.package);
}

function contentStarts(item?: Content | null): { id: string; title: string }[] {
  if (!item) return [];
  if (isNativeWorkContent(item)) {
    return item.work
      ? visiblePickerOpenings(item.work.openings).map((o) => ({ id: o.id, title: o.title }))
      : [];
  }
  return isLegacyRisuContent(item) ? (item.package?.starts ?? []) : [];
}

function resolveContentOpening(
  item: Content | null | undefined,
  startId: string
): PackageStartSnapshot | null {
  if (!item || !startId) return null;
  if (isNativeWorkContent(item)) {
    const opening = item.work?.openings.find((o) => o.id === startId);
    if (!opening) return null;
    return {
      packageId: item.id,
      packageRevision: item.revision,
      startId: opening.id,
      mode: 'authored',
      title: opening.title,
      text: opening.textMd,
    };
  }
  return isLegacyRisuContent(item) && item.package
    ? resolvePackageStart(item.package, startId)
    : null;
}

function resolveInitialStartId(item: Content | null | undefined, configure: boolean): string {
  if (!item) return '';
  if (isNativeWorkContent(item)) {
    if (!item.work) return '';
    return resolveDefaultNativeOpeningId(item.work) ?? '';
  }
  if (!isLegacyRisuContent(item)) return '';
  const starts = item.package?.starts ?? [];
  if (!configure && starts.length === 1) return starts[0]!.id;
  if (item.package?.nativeRisu && starts.some((entry) => entry.id === 'start-0')) return 'start-0';
  return '';
}

export function NewStory({
  library,
  initialBot,
  initialPersona,
  initialModules,
  quickStart = false,
  onModelSettings,
  onCreated,
}: {
  library: Library;
  initialBot?: Content;
  initialPersona?: Content;
  initialModules?: Content[];
  quickStart?: boolean;
  onModelSettings: (tab: 'models' | 'connections') => void;
  onCreated: (chat: Chat) => Promise<void>;
}) {
  const queryClient = useQueryClient();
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
  const setup = mainModelSetup(library);
  const [bot, setBot] = useState(initialBot ? refValue(initialBot) : '');
  const [persona, setPersona] = useState(initialPersona ? refValue(initialPersona) : '');
  const [modules, setModules] = useState(() => (initialModules ?? []).map(refValue));
  const [personaChosen, setPersonaChosen] = useState(initialPersona !== undefined);
  const [appliedDefaults, setAppliedDefaults] = useState<{
    bot: string;
    personaRef: string | null;
    revision: number;
  } | null>(null);
  const [missingDefaultError, setMissingDefaultError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [loadedContents, setLoadedContents] = useState<Record<string, Content>>({});
  const [resolvedPackages, setResolvedPackages] = useState<{
    selection: string;
    libraryKey: string;
  } | null>(null);
  const [configure, setConfigure] = useState(
    !quickStart || !initialBot || initialPersona !== undefined || initialModules !== undefined
  );
  const [start, setStart] = useState(() => resolveInitialStartId(initialBot, configure));
  const initializedStart = useRef<string | null>(null);
  const [workValues, setWorkValues] = useState<WorkValues>(() =>
    initialBot && isNativeWorkContent(initialBot) && initialBot.work?.controls?.length
      ? defaultWorkValues(initialBot.work.controls)
      : {}
  );
  const initializedWorkControls = useRef<string | null>(
    initialBot && isNativeWorkContent(initialBot) && initialBot.work?.controls?.length
      ? refValue(initialBot)
      : null
  );
  const createAction = useAction({
    onError: () => setConfigure(true),
  });
  const { busy, error } = createAction;
  const created = useRef<Chat | null>(null);
  const submitted = useRef<StorySelection | null>(null);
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
  const defaultPersonaChoice = defaultsQuery.data
    ? newChatPersona(defaultsQuery.data.persona)
    : null;
  const currentDefaultPersona = defaultPersonaChoice
    ? library.contents.find((item) => item.id === defaultPersonaChoice.id)
    : undefined;
  const currentDefaultPersonaRef = currentDefaultPersona ? refValue(currentDefaultPersona) : null;
  useEffect(() => {
    if (!botId || personaChosen || submitted.current) return;
    if (!defaultsQuery.data) {
      setAppliedDefaults(null);
      setMissingDefaultError(null);
      return;
    }
    if (defaultPersonaChoice && !currentDefaultPersona) {
      setMissingDefaultError('기본 페르소나가 삭제됐어요. 시작 페르소나를 직접 선택해 주세요.');
      setPersona('');
      setAppliedDefaults(null);
    } else {
      setMissingDefaultError(null);
      setPersona(currentDefaultPersonaRef ?? '');
      setAppliedDefaults({
        bot,
        personaRef: currentDefaultPersonaRef,
        revision: defaultsQuery.data.revision,
      });
    }
  }, [
    botId,
    bot,
    personaChosen,
    defaultPersonaChoice,
    currentDefaultPersona,
    currentDefaultPersonaRef,
    defaultsQuery.data,
  ]);
  const defaultsError = personaChosen
    ? null
    : (missingDefaultError ?? (defaultsQuery.error ? toUiMessage(defaultsQuery.error) : null));
  const retryDefaults = () => {
    setMissingDefaultError(null);
    void defaultsQuery.refetch();
  };
  const defaultsReady =
    !!submitted.current ||
    personaChosen ||
    (!defaultsQuery.isPending &&
      !(defaultsQuery.isFetching && defaultsQuery.isStale) &&
      !defaultsError &&
      appliedDefaults?.bot === bot &&
      appliedDefaults.personaRef === currentDefaultPersonaRef &&
      appliedDefaults.revision === defaultsQuery.data?.revision);

  const selectedKeys = [...new Set([bot, persona, ...modules].filter(Boolean))];
  const packageSelection = JSON.stringify([bot, persona, ...modules]);
  const libraryKey = JSON.stringify([
    library.contentBodiesOmitted ?? false,
    ...selectedKeys.map((key) => {
      const id = selectedId(key);
      const item = library.contents.find((entry) => entry.id === id);
      return [id, item?.revision ?? 0, hasLoadedBody(item)];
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
            (!item.hasPackage || hasLoadedBody(item)) &&
            (!isNativeWorkContent(item) || Boolean(item.work)) &&
            (item === initialBot ||
              item === initialPersona ||
              initialModules?.includes(item) ||
              !library.contentBodiesOmitted)
          )
            return item;
          const id = selectedId(key);
          if (item) {
            return queryClient.fetchQuery({
              queryKey: queryKeys.contentRevision(id, item.revision),
              queryFn: ({ signal: querySignal }) =>
                callEndpoint(libraryEndpoints.readContent, { id }, querySignal) as Promise<Content>,
              staleTime: 5 * 60_000,
            });
          }
          return (await callEndpoint(libraryEndpoints.readContent, { id }, signal)) as Content;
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
    setResolvedPackages({ selection: packageSelection, libraryKey });
  }, [packagesQuery.data, packageSelection, libraryKey]);

  const packageLoading =
    packagesQuery.isPending ||
    (packagesQuery.isFetching &&
      (resolvedPackages?.selection !== packageSelection ||
        resolvedPackages.libraryKey !== libraryKey));
  const packageError = packagesQuery.error ? toUiMessage(packagesQuery.error) : null;
  const retryPackages = () => {
    void packagesQuery.refetch();
  };
  const packagesReady =
    !!submitted.current ||
    (!packageLoading &&
      !packageError &&
      resolvedPackages?.selection === packageSelection &&
      resolvedPackages.libraryKey === libraryKey);
  function captureSelection(): StorySelection {
    if (!defaultsReady) throw new UiError('기본 페르소나를 확인한 뒤 시작해 주세요.');
    if (!packagesReady) throw new UiError('선택한 자료를 불러온 뒤 시작해 주세요.');
    const selectedBot = bot
      ? (loadedContents[bot] ??
        [initialBot, ...library.contents].find((item) => item && refValue(item) === bot))
      : null;
    const selectedPersona = persona
      ? (loadedContents[persona] ??
        [initialPersona, ...library.contents].find((item) => item && refValue(item) === persona))
      : null;
    const selectedModules = modules.map((key) => loadedContents[key]);
    if (selectedModules.some((item) => !item))
      throw new UiError('선택한 모듈을 불러온 뒤 시작해 주세요.');
    if (!selectedBot || (persona && !selectedPersona))
      throw new UiError('채팅이 속할 봇을 선택해 주세요.');
    if (
      [selectedBot, selectedPersona, ...selectedModules].some(
        (item) => item !== null && item !== undefined && !hasLoadedBody(item)
      )
    )
      throw new UiError('선택한 패키지 본문을 불러오지 못했어요. 자료를 다시 골라 주세요.');
    const roleContents: [ContentRole, Content | null | undefined][] = [
      ['bot', selectedBot],
      ['persona', selectedPersona],
      ...selectedModules.map((item): [ContentRole, Content] => ['module', item]),
    ];
    if (roleContents.some(([role, item]) => item && !canUseContentAs(item, role)))
      throw new UiError(
        '선택한 자료의 역할이 맞지 않아요. 봇, 페르소나, 모듈을 다시 확인해 주세요.'
      );
    const opening = start ? resolveContentOpening(selectedBot, start) : null;
    if (start && !opening) throw new UiError('선택한 시작 항목을 다시 확인해 주세요.');

    if (isNativeWorkContent(selectedBot) && selectedBot.work) {
      const controls = selectedBot.work.controls;
      const values = controls?.length ? normalizeWorkValues(controls, workValues) : undefined;
      return structuredClone({
        title: title.trim() || `${selectedBot.title}의 채팅`,
        autoTitle: !title.trim(),
        bot: selectedBot,
        persona: selectedPersona ?? null,
        modules: selectedModules,
        profile: null,
        nativeStart: {
          packageRevision: selectedBot.revision,
          startId: opening ? opening.startId : null,
          ...(values ? { values } : {}),
          ...(selectedModules.length
            ? {
                modules: selectedModules.map((item) => ({
                  id: item.id,
                  revision: item.revision,
                })),
              }
            : {}),
          idempotencyKey: crypto.randomUUID(),
        },
      });
    }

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
                item ? [{ id: item.id, revision: item.revision, role }] : []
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
    await createAction.run(async () => {
      const selection = (submitted.current ??= captureSelection());
      if (!created.current) {
        created.current = (await callEndpoint(chatEndpoints.createChat, {
          title: selection.title,
          autoTitle: selection.autoTitle,
          botId: selection.bot!.id,
          persona: selection.persona
            ? { id: selection.persona.id, revision: selection.persona.revision }
            : null,
          ...(selection.nativeStart ? { nativeStart: selection.nativeStart } : {}),
        })) as Chat;
      }
      const chat = created.current;
      if (!selection.nativeStart && selection.profile) {
        if (!profileSaved.current) {
          const base = defaultProfile(chat.id);
          profileSaved.current = (await callEndpoint(chatEndpoints.updateProfile, {
            chatId: chat.id,
            ...(selection.profile.packageAttachments
              ? { packageAttachments: selection.profile.packageAttachments }
              : {}),
            expectedRevision: base.revision,
          })) as ChatProfile;
        }
        if (selection.profile.packageStart) {
          await callEndpoint(readerEndpoints.applyPackageStart, {
            chatId: chat.id,
            ...selection.profile.packageStart,
            expectedSettingsRevision: chat.settingsRevision,
            expectedProfileRevision: profileSaved.current.revision,
          });
        }
      }
      await onCreated(chat);
    });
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
  const activeNativeWork =
    activeBot && isNativeWorkContent(activeBot) && activeBot.work ? activeBot.work : null;
  const activeBotStarts = contentStarts(activeBot);
  useEffect(() => {
    if (!hasLoadedBody(activeBot) || initializedStart.current === activeStartKey) return;
    initializedStart.current = activeStartKey;
    setStart(resolveInitialStartId(activeBot, configure));
  }, [activeStartKey, activeBot, configure]);
  useEffect(() => {
    if (!hasLoadedBody(activeBot) || initializedWorkControls.current === activeStartKey) return;
    initializedWorkControls.current = activeStartKey;
    setWorkValues(
      activeNativeWork?.controls?.length ? defaultWorkValues(activeNativeWork.controls) : {}
    );
  }, [activeStartKey, activeBot, activeNativeWork]);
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
  const baseAttachments = useMemo<ContentAttachment[]>(() => {
    const list: ContentAttachment[] = [];
    if (activeBot) list.push({ id: activeBot.id, revision: activeBot.revision, role: 'bot' });
    if (activePersona) {
      list.push({ id: activePersona.id, revision: activePersona.revision, role: 'persona' });
    }
    return list;
  }, [activeBot, activePersona]);
  const baseResolveKey = useMemo(
    () => (baseAttachments.length ? packageResolveKey('new-story', baseAttachments) : ''),
    [baseAttachments]
  );
  const baseResolveQuery = useQuery({
    ...attachmentQuery(baseResolveKey, baseAttachments),
    enabled: Boolean(baseResolveKey && !submitted.current),
  });
  const autoIncludedModules = useMemo(() => {
    const map = new Map<string, { id: string; title: string; content?: Content }>();
    const add = (id: string, title?: string) => {
      if (map.has(id)) return;
      const content = contents.find((item) => item.id === id);
      map.set(id, { id, title: content?.title ?? title ?? id, content });
    };
    const resolved = baseResolveQuery.data;
    if (resolved) {
      for (const ref of resolved.required) {
        if (ref.role !== 'module') continue;
        const pkg = resolved.packages.find((item) => item.id === ref.id);
        add(ref.id, pkg?.title);
      }
      for (const ref of resolved.attachments) {
        if (ref.role !== 'module') continue;
        const pkg = resolved.packages.find((item) => item.id === ref.id);
        add(ref.id, pkg?.title);
      }
    } else {
      for (const source of [activeBot, activePersona]) {
        if (!source) continue;
        for (const ref of contentModuleRefs(source)) add(ref.id);
      }
    }
    return [...map.values()];
  }, [baseResolveQuery.data, activeBot, activePersona, contents]);
  const autoIncludedModuleIds = useMemo(
    () => new Set(autoIncludedModules.map((item) => item.id)),
    [autoIncludedModules]
  );
  useEffect(() => {
    if (!autoIncludedModuleIds.size || submitted.current) return;
    setModules((current) => {
      const filtered = current.filter(
        (key) => !autoIncludedModuleIds.has(key.slice(0, key.lastIndexOf('@')))
      );
      return filtered.length === current.length ? current : filtered;
    });
  }, [autoIncludedModuleIds]);
  let openingError: string | null = null;
  if (start && hasLoadedBody(activeBot)) {
    try {
      resolveContentOpening(activeBot, start);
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
  const multipleStarts = activeBotStarts.length > 1;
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
  const expectedSingleStart =
    activeBot && isNativeWorkContent(activeBot) && activeBot.work
      ? (resolveDefaultNativeOpeningId(activeBot.work) ?? '')
      : (activeBotStarts[0]?.id ?? '');
  const startReady =
    !hasLoadedBody(activeBot) ||
    (initializedStart.current === activeStartKey &&
      ((activeNativeWork ? activeBotStarts.length <= 1 : activeBotStarts.length === 1)
        ? start === expectedSingleStart
        : true));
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
  const hasRichOpeningGallery = Boolean(
    activeBot &&
      isNativeWorkContent(activeBot) &&
      activeBot.work &&
      hasOpeningGalleryCards(activeBot.work.openings)
  );
  const openingSection =
    !!activeBotStarts.length && activeBot ? (
      <section className="new-story-opening" aria-label={'첫 메시지'}>
        <OpeningGallery
          content={activeBot}
          value={start}
          onChange={(id) => {
            if (id === start) return;
            setStart(id);
          }}
          userName={
            activePersona && isLegacyRisuContent(activePersona)
              ? (activePersona.package?.identity?.name ?? activePersona.title)
              : activePersona?.title
          }
          disabled={locked || !packagesReady}
        />
        {openingError && (
          <p className="error" role="alert">
            {openingError}
          </p>
        )}
      </section>
    ) : null;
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
            <ContentIdentity content={initialBot} folder={contentFolderName(library, initialBot)} />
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
                initializedWorkControls.current = null;
                setStart('');
                setWorkValues({});
              }}
              disabled={locked}
            />
          </>
        )}
        {hasRichOpeningGallery && openingSection}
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
        {!!botId && !defaultsReady && !defaultsError && (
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
                      className="secondary"
                      disabled={locked}
                      onClick={() => onModelSettings(setup.tab)}
                    >
                      {setup.label}
                    </button>
                  }
                >
                  {setup.message}
                </NoticeBanner>
              )}
              {mainAvailable && (
                <button
                  type="button"
                  className="secondary"
                  disabled={locked}
                  onClick={() => onModelSettings('models')}
                >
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
        {!hasRichOpeningGallery && openingSection}
        <details className="new-story-options">
          <summary>
            <span>{'모듈 또는 채팅 제목'}</span>
            {additionalSummary && <small>{additionalSummary}</small>}
          </summary>
          <div className="new-story-options-content">
            <fieldset>
              <legend>{'함께 사용할 모듈'}</legend>
              {autoIncludedModules.map((item) => (
                <div className="new-story-module" key={`auto:${item.id}`}>
                  <ContentAvatar content={item.content} />
                  <span>{item.title}</span>
                  <small className="muted">{'자동 포함'}</small>
                </div>
              ))}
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
                library={{ ...library, contents }}
                role="module"
                label={'추가할 시작 모듈'}
                value=""
                onChange={(value) =>
                  setModules((values) => (values.includes(value) ? values : [...values, value]))
                }
                excludeIds={[
                  ...autoIncludedModuleIds,
                  ...modules.map((key) => key.slice(0, key.lastIndexOf('@'))),
                ]}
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
          type="submit"
          className="primary"
          disabled={busy || !bot || !defaultsReady || !packagesReady || !!openingError}
        >
          {busy ? '채팅을 준비하는 중…' : created.current ? '설정 저장 다시 시도' : '채팅 만들기'}
        </button>
      </div>
    </form>
  );
}
