import { libraryEndpoints, narrativeEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  EpistemicMode,
  PerspectiveDistance,
  PerspectivePerson,
} from '../../../core/creative-policy.js';
import type {
  ChatNarrativeDefaults,
  ChatTurnFrameState,
  NarrativeTimeAnchor,
  PerspectiveOverride,
  RevealAuthorization,
  TurnDirection,
} from '../../../core/narrative-ledger.js';
import type { ReaderNavigationItem } from '../../../core/types.js';
import {
  hasNonEmptyNarrativeDefaults,
  hasNonEmptyTurnDirection,
  resolveEffectivePerspective,
} from '../../../core/narrative-ledger-validation.js';
import { isNativeWorkContent, type Content } from '../../../core/product.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { SHEET_MEDIA } from '../../ui/ActionMenu.js';
import { Badge } from '../../ui/Badge.js';
import { Switch } from '../../ui/BooleanControls.js';
import { Chip } from '../../ui/Chip.js';
import { parseDelimitedList } from '../../ui/DelimitedListInput.js';
import { IconButton } from '../../ui/IconButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { ScrollStrip } from '../../ui/ScrollStrip.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import {
  createClickSwallower,
  hideManualPopover,
  isPopoverBackdropClick,
  showManualPopover,
  supportsPopover,
} from '../../ui/popover.js';
import {
  CastIcon,
  CloseIcon,
  DisplayIcon,
  HistoryIcon,
  OptionsIcon,
  ResetIcon,
  SecretIcon,
} from '../../ui/ui-icons.js';
import {
  DISCLOSURE_POLICY_LABELS,
  PERSPECTIVE_DISTANCE_LABELS,
  PERSPECTIVE_PERSON_LABELS,
  buildPerspectivePatch,
  formatPerspectiveSummary,
  hasTurnFrameHeadChanged,
  isNonFocalDistance,
} from './narrative-labels.js';
import './turn-frame-bar.css';

type ActivePopover = 'cast' | 'pov' | 'reveal' | 'time' | null;
type PovScope = 'turn' | 'default';

export function useTurnFrameSurface(
  chatId: string,
  botId: string,
  isNativeWork: boolean,
  hasWorkControls = false
) {
  const graphQuery = useQuery({
    queryKey: queryKeys.narrativeGraph(botId),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readGraph, { id: botId }, signal),
    enabled: Boolean(chatId && botId),
  });
  const frameQuery = useQuery({
    queryKey: queryKeys.narrativeFrame(chatId),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readTurnFrame, { chatId }, signal),
    enabled: Boolean(chatId),
  });
  const graph = graphQuery.data;
  const frame = frameQuery.data;
  const frameLoaded = frameQuery.isSuccess && Boolean(frame);
  const frameError = frameQuery.isError
    ? toUiMessage(frameQuery.error, '장면 연출 상태를 불러오지 못했어요.')
    : null;
  const retryFrame = () => {
    void frameQuery.refetch();
  };
  const hasAutoSurface =
    isNativeWork ||
    hasWorkControls ||
    (graph?.entities.length ?? 0) > 0 ||
    (graph?.epistemics.length ?? 0) > 0 ||
    Boolean(frame?.directionActiveForHead) ||
    hasNonEmptyNarrativeDefaults(frame?.defaults);
  return { graph, frame, frameLoaded, frameError, retryFrame, hasAutoSurface };
}

export function TurnFrameBar({
  chatId,
  botId,
  isNativeWork,
  hasWorkControls = false,
  onOpenWorkControls,
  scenes = [],
  disabled,
  manualOpen,
}: {
  chatId: string;
  botId: string;
  isNativeWork: boolean;
  hasWorkControls?: boolean;
  onOpenWorkControls?: () => void;
  scenes?: readonly ReaderNavigationItem[];
  disabled: boolean;
  manualOpen: boolean;
}) {
  const queryClient = useQueryClient();
  const { graph, frame, frameLoaded, frameError, retryFrame, hasAutoSurface } = useTurnFrameSurface(
    chatId,
    botId,
    isNativeWork,
    hasWorkControls
  );
  const workQuery = useQuery<Content>({
    queryKey: queryKeys.content(botId),
    queryFn: ({ signal }) =>
      callEndpoint(libraryEndpoints.readContent, { id: botId }, signal) as Promise<Content>,
    enabled: isNativeWork && Boolean(botId),
    staleTime: 60_000,
  });
  const workDefaultPerspective = useMemo<PerspectiveOverride | undefined>(() => {
    const work = workQuery.data && isNativeWorkContent(workQuery.data) ? workQuery.data.work : null;
    if (!work) return undefined;
    const p = work.defaultPolicy.perspective;
    const out: PerspectiveOverride = {};
    if (p.person !== 'auto') out.person = p.person;
    if (p.distance !== 'auto') out.distance = p.distance;
    if (p.focalEntityId) out.focalEntityId = p.focalEntityId;
    if (p.unreliableNarrator) out.unreliableNarrator = true;
    return Object.keys(out).length ? out : undefined;
  }, [workQuery.data]);
  const [openPopover, setOpenPopover] = useState<ActivePopover>(null);
  const [povScope, setPovScope] = useState<PovScope>('turn');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [moodInput, setMoodInput] = useState('');
  const [moodDirty, setMoodDirty] = useState(false);
  const moodComposing = useRef(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const clickSwallower = useRef<ReturnType<typeof createClickSwallower> | null>(null);
  if (!clickSwallower.current) clickSwallower.current = createClickSwallower();

  useEffect(() => () => clickSwallower.current?.disarm(), []);
  useEffect(() => {
    if (disabled) setOpenPopover(null);
  }, [disabled]);

  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!openPopover || !el) return;
    showManualPopover(el);
    return () => hideManualPopover(el);
  }, [openPopover]);

  useEffect(() => {
    if (!openPopover) return;
    const onPointerDown = (event: PointerEvent) => {
      clickSwallower.current?.disarm();
      const root = rootRef.current;
      const pop = popoverRef.current;
      if (!root) return;
      const hitBackdrop = isPopoverBackdropClick(event, pop);
      const hitInside =
        !hitBackdrop &&
        event.target instanceof Node &&
        (root.contains(event.target) || (pop ? pop.contains(event.target) : false));
      if (hitInside) return;
      setOpenPopover(null);
      const isSheet = typeof matchMedia === 'function' && matchMedia(SHEET_MEDIA).matches;
      if (hitBackdrop || isSheet) {
        event.preventDefault();
        event.stopPropagation();
        clickSwallower.current?.arm();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpenPopover(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [openPopover]);

  const entities = useMemo(() => (graph?.entities ?? []).filter((e) => !e.archived), [graph]);
  const characters = useMemo(() => entities.filter((e) => e.kind === 'character'), [entities]);
  const locations = useMemo(() => entities.filter((e) => e.kind === 'location'), [entities]);
  const entityNameById = useMemo(() => new Map(entities.map((e) => [e.id, e.name])), [entities]);
  const unrevealedEpistemics = useMemo(
    () => (graph?.epistemics ?? []).filter((ep) => !ep.defaultRevealed),
    [graph]
  );

  const savedMoodText = useMemo(
    () =>
      (frame?.directionActiveForHead && frame.direction?.situationTags
        ? frame.direction.situationTags
        : []
      ).join(', '),
    [frame]
  );
  useEffect(() => {
    if (!moodDirty) setMoodInput(savedMoodText);
  }, [savedMoodText, moodDirty]);

  const visible = hasAutoSurface || manualOpen;
  if (!visible) return null;

  const activeDirection: TurnDirection =
    frame?.directionActiveForHead && frame.direction ? frame.direction : {};
  const defaults: ChatNarrativeDefaults = frame?.defaults ?? {};
  const baselinePerspective = frame?.inheritedPerspective ?? workDefaultPerspective;
  const mutationsDisabled =
    disabled ||
    busy ||
    !frameLoaded ||
    !frame ||
    (isNativeWork && !frame.inheritedPerspective && workQuery.isPending);

  const includeIds = activeDirection.includeIds ?? [];
  const excludeIds = activeDirection.excludeIds ?? [];
  const locationId = activeDirection.locationId ?? null;
  const situationTags = activeDirection.situationTags ?? [];
  const revealAuthorizations = activeDirection.revealAuthorizations ?? [];
  const timeAnchor = activeDirection.timeAnchor ?? null;
  const anchorableScenes = scenes.filter((scene) => Boolean(scene.sourceHash));
  const anchoredScene = timeAnchor
    ? scenes.find((scene) => scene.id === timeAnchor.sourceId)
    : undefined;
  const timeAnchorLabel = timeAnchor
    ? anchoredScene
      ? `회상: ${anchoredScene.opening ? '첫 장면' : `${anchoredScene.number}장`} 직후`
      : '회상 시점 설정됨'
    : '현재 시점';
  const combinedDefaultsPerspective: PerspectiveOverride | undefined =
    baselinePerspective || defaults.defaultPerspective
      ? { ...baselinePerspective, ...defaults.defaultPerspective }
      : undefined;
  const effectivePerspective =
    frame?.effectivePerspective ??
    resolveEffectivePerspective(
      combinedDefaultsPerspective
        ? { ...defaults, defaultPerspective: combinedDefaultsPerspective }
        : defaults,
      activeDirection
    );

  const castActive = Boolean(
    includeIds.length || excludeIds.length || locationId || situationTags.length
  );
  const castLabel = (() => {
    const parts: string[] = [];
    if (includeIds.length > 0) {
      parts.push(includeIds.map((id) => entityNameById.get(id) ?? id).join(', '));
    }
    if (excludeIds.length > 0) {
      parts.push(`${excludeIds.map((id) => entityNameById.get(id) ?? id).join(', ')} 제외`);
    }
    if (locationId) {
      parts.push(entityNameById.get(locationId) ?? locationId);
    }
    if (!parts.length) return '등장 인물 자동';
    return parts.join(', ');
  })();

  const povActive = Boolean(
    (activeDirection.perspective && Object.keys(activeDirection.perspective).length > 0) ||
      (defaults.defaultPerspective && Object.keys(defaults.defaultPerspective).length > 0)
  );
  const povIsOneShot = Boolean(
    activeDirection.perspective && Object.keys(activeDirection.perspective).length > 0
  );
  const povLabel = formatPerspectiveSummary(effectivePerspective, entityNameById);
  const authorizedCount = revealAuthorizations.length;

  async function mutateFrame(
    buildPatch: (latest: ChatTurnFrameState) => {
      defaults?: ChatNarrativeDefaults;
      direction?: TurnDirection | null;
    } | null
  ) {
    if (busyRef.current || disabled || !frameLoaded || !frame) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const originalHeadRevision = frame.chatHeadRevision;
    const submitOnce = async (latest: ChatTurnFrameState): Promise<ChatTurnFrameState | null> => {
      queryClient.setQueryData(queryKeys.narrativeFrame(chatId), latest);
      const patch = buildPatch(latest);
      if (!patch) return null;
      return (await callEndpoint(narrativeEndpoints.updateTurnFrame, {
        chatId,
        ...patch,
        expectedFrameRevision: latest.revision,
        ...(latest.chatHeadRevision !== undefined
          ? { expectedHeadRevision: latest.chatHeadRevision }
          : {}),
      })) as ChatTurnFrameState;
    };
    try {
      // Read fresh server state first and guard with expectedFrameRevision/expectedHeadRevision
      // so concurrent tabs or completed runs never wipe sceneOverrides or resurrect consumed reveals.
      let latest = (await callEndpoint(narrativeEndpoints.readTurnFrame, {
        chatId,
      })) as ChatTurnFrameState;
      const targetHeadRevision =
        originalHeadRevision !== undefined ? originalHeadRevision : latest.chatHeadRevision;
      if (hasTurnFrameHeadChanged(originalHeadRevision, latest.chatHeadRevision)) {
        queryClient.setQueryData(queryKeys.narrativeFrame(chatId), latest);
        setError(
          '현재 장면이나 분기가 바뀌어 저장을 중단했어요. 최신 상태를 확인한 뒤 다시 설정해 주세요.'
        );
        return;
      }
      let updated: ChatTurnFrameState | null;
      try {
        updated = await submitOnce(latest);
      } catch (caught) {
        if (
          caught instanceof ApiError &&
          caught.status === 409 &&
          caught.code === 'REVISION_CONFLICT'
        ) {
          latest = (await callEndpoint(narrativeEndpoints.readTurnFrame, {
            chatId,
          })) as ChatTurnFrameState;
          if (hasTurnFrameHeadChanged(targetHeadRevision, latest.chatHeadRevision)) {
            queryClient.setQueryData(queryKeys.narrativeFrame(chatId), latest);
            setError(
              '현재 장면이나 분기가 바뀌어 저장을 중단했어요. 최신 상태를 확인한 뒤 다시 설정해 주세요.'
            );
            return;
          }
          updated = await submitOnce(latest);
        } else {
          throw caught;
        }
      }
      if (!updated) return;
      queryClient.setQueryData(queryKeys.narrativeFrame(chatId), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
      void queryClient.invalidateQueries({ queryKey: ['narrative-eyes', chatId] });
    } catch (caught) {
      setError(toUiMessage(caught, '장면 연출을 저장하지 못했어요.'));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function updateDirection(updater: (current: TurnDirection) => TurnDirection) {
    void mutateFrame((latest) => {
      const base: TurnDirection =
        latest.directionActiveForHead && latest.direction ? { ...latest.direction } : {};
      const next = updater(base);
      const cleaned = hasNonEmptyTurnDirection(next) ? next : null;
      return { direction: cleaned };
    });
  }

  function commitMoodTags(rawText = moodInput) {
    if (!frameLoaded || disabled) return;
    const parsed = parseDelimitedList(rawText);
    const unchanged =
      parsed.length === situationTags.length &&
      parsed.every((tag, idx) => tag === situationTags[idx]);
    setMoodDirty(false);
    if (unchanged) {
      setMoodInput(parsed.join(', '));
      return;
    }
    setMoodInput(parsed.join(', '));
    updateDirection((cur) => {
      const out = { ...cur };
      if (parsed.length) out.situationTags = parsed;
      else delete out.situationTags;
      return out;
    });
  }

  function setCharacterRole(entityId: string, mode: 'auto' | 'include' | 'exclude') {
    updateDirection((cur) => {
      const nextInclude = (cur.includeIds ?? []).filter((id) => id !== entityId);
      const nextExclude = (cur.excludeIds ?? []).filter((id) => id !== entityId);
      if (mode === 'include') nextInclude.push(entityId);
      if (mode === 'exclude') nextExclude.push(entityId);
      const out: TurnDirection = { ...cur };
      if (nextInclude.length) out.includeIds = nextInclude;
      else delete out.includeIds;
      if (nextExclude.length) out.excludeIds = nextExclude;
      else delete out.excludeIds;
      return out;
    });
  }

  const editingPerspective: PerspectiveOverride =
    povScope === 'turn' ? (effectivePerspective ?? {}) : (combinedDefaultsPerspective ?? {});

  function updatePerspectiveField(patch: Partial<PerspectiveOverride>) {
    if (povScope === 'turn') {
      void mutateFrame((latest) => {
        const latestDir: TurnDirection =
          latest.directionActiveForHead && latest.direction ? { ...latest.direction } : {};
        const latestBaseline = latest.inheritedPerspective ?? workDefaultPerspective;
        const latestBase: PerspectiveOverride | undefined =
          latestBaseline || latest.defaults.defaultPerspective
            ? { ...latestBaseline, ...latest.defaults.defaultPerspective }
            : undefined;
        const latestEditing =
          latest.effectivePerspective ??
          resolveEffectivePerspective(
            latestBase ? { ...latest.defaults, defaultPerspective: latestBase } : latest.defaults,
            latestDir
          ) ??
          {};
        const normalized = buildPerspectivePatch(
          'turn',
          latest.defaults.defaultPerspective,
          latestEditing,
          patch,
          latestBaseline
        );
        const out = { ...latestDir };
        if (normalized) out.perspective = normalized;
        else delete out.perspective;
        return { direction: hasNonEmptyTurnDirection(out) ? out : null };
      });
    } else {
      void mutateFrame((latest) => {
        const latestBaseline = latest.inheritedPerspective ?? workDefaultPerspective;
        const latestEditing: PerspectiveOverride = {
          ...latestBaseline,
          ...latest.defaults.defaultPerspective,
        };
        const normalized = buildPerspectivePatch(
          'default',
          latest.defaults.defaultPerspective,
          latestEditing,
          patch,
          latestBaseline
        );
        const nextDefaults: ChatNarrativeDefaults = { ...latest.defaults };
        if (normalized) nextDefaults.defaultPerspective = normalized;
        else delete nextDefaults.defaultPerspective;
        return { defaults: nextDefaults };
      });
    }
  }

  function updateDefaultEpistemicMode(mode: EpistemicMode | '') {
    void mutateFrame((latest) => {
      const nextDefaults: ChatNarrativeDefaults = { ...latest.defaults };
      const nextCreative = { ...(nextDefaults.creativeOverrides ?? {}) };
      const nextContext = { ...(nextCreative.context ?? {}) };
      if (mode) nextContext.epistemicMode = mode;
      else delete nextContext.epistemicMode;
      if (Object.keys(nextContext).length > 0) nextCreative.context = nextContext;
      else delete nextCreative.context;
      if (Object.keys(nextCreative).length > 0) nextDefaults.creativeOverrides = nextCreative;
      else delete nextDefaults.creativeOverrides;
      return { defaults: nextDefaults };
    });
  }

  function toggleRevealSecret(secretId: string, enabled: boolean) {
    updateDirection((cur) => {
      const existing = cur.revealAuthorizations ?? [];
      const next: RevealAuthorization[] = enabled
        ? [
            ...existing.filter((item) => item.secretId !== secretId),
            { secretId, scope: 'next-generation' },
          ]
        : existing.filter((item) => item.secretId !== secretId);
      const out = { ...cur };
      if (next.length) out.revealAuthorizations = next;
      else delete out.revealAuthorizations;
      return out;
    });
  }

  function toggleRevealRecipient(secretId: string, entityId: string) {
    updateDirection((cur) => {
      const existing = cur.revealAuthorizations ?? [];
      const next = existing.map((item) => {
        if (item.secretId !== secretId) return item;
        const current = item.intendedRecipients ?? [];
        const updated = current.includes(entityId)
          ? current.filter((id) => id !== entityId)
          : [...current, entityId];
        return updated.length > 0
          ? { secretId, intendedRecipients: updated, scope: 'next-generation' as const }
          : { secretId, scope: 'next-generation' as const };
      });
      return { ...cur, revealAuthorizations: next };
    });
  }

  function selectTimeAnchor(nextAnchor: NarrativeTimeAnchor | null) {
    updateDirection((cur) => {
      const out: TurnDirection = { ...cur };
      if (nextAnchor) out.timeAnchor = nextAnchor;
      else delete out.timeAnchor;
      return out;
    });
    setOpenPopover(null);
  }

  return (
    <div
      ref={rootRef}
      className="turn-frame-bar"
      role="group"
      aria-label="이번 장면 연출"
      data-testid="turn-frame-bar"
    >
      <div className="turn-frame-bar-main">
        <ScrollStrip className="turn-frame-strip">
          <div className="turn-frame-segments">
            {hasWorkControls && onOpenWorkControls && (
              <span className="turn-frame-segment">
                <button
                  type="button"
                  className="turn-frame-trigger"
                  data-testid="turn-frame-work-trigger"
                  onClick={() => {
                    setOpenPopover(null);
                    onOpenWorkControls();
                  }}
                >
                  <OptionsIcon size={14} aria-hidden="true" />
                  <span>{'작품'}</span>
                </button>
              </span>
            )}

            <span className="turn-frame-segment">
              <button
                type="button"
                className="turn-frame-trigger turn-frame-anchor-cast"
                data-testid="turn-frame-cast-trigger"
                data-active={castActive ? 'true' : undefined}
                aria-expanded={openPopover === 'cast'}
                disabled={disabled || busy}
                onClick={() => setOpenPopover((cur) => (cur === 'cast' ? null : 'cast'))}
              >
                <CastIcon size={14} aria-hidden="true" />
                <span>{castLabel}</span>
              </button>
            </span>

            <span className="turn-frame-segment">
              <button
                type="button"
                className="turn-frame-trigger turn-frame-anchor-pov"
                data-testid="turn-frame-pov-trigger"
                data-active={povActive ? 'true' : undefined}
                aria-expanded={openPopover === 'pov'}
                disabled={disabled || busy}
                onClick={() => setOpenPopover((cur) => (cur === 'pov' ? null : 'pov'))}
              >
                <DisplayIcon size={14} aria-hidden="true" />
                <span>{povLabel}</span>
                {povIsOneShot && <Badge tone="accent">{'1회'}</Badge>}
              </button>
            </span>

            {(anchorableScenes.length > 0 || Boolean(timeAnchor)) && (
              <span className="turn-frame-segment">
                <button
                  type="button"
                  className="turn-frame-trigger turn-frame-anchor-time"
                  data-testid="turn-frame-time-trigger"
                  data-active={timeAnchor ? 'true' : undefined}
                  aria-expanded={openPopover === 'time'}
                  disabled={disabled || busy}
                  onClick={() => setOpenPopover((cur) => (cur === 'time' ? null : 'time'))}
                >
                  <HistoryIcon size={14} aria-hidden="true" />
                  <span>{timeAnchorLabel}</span>
                </button>
                {timeAnchor && (
                  <IconButton
                    className="ghost turn-frame-time-clear"
                    data-testid="turn-frame-time-clear"
                    icon={CloseIcon}
                    size={12}
                    label="회상 시점 해제"
                    disabled={mutationsDisabled}
                    onClick={() => selectTimeAnchor(null)}
                  />
                )}
              </span>
            )}

            {unrevealedEpistemics.length > 0 && (
              <span className="turn-frame-segment">
                <button
                  type="button"
                  className="turn-frame-trigger turn-frame-anchor-reveal"
                  data-testid="turn-frame-reveal-trigger"
                  data-active={authorizedCount > 0 ? 'true' : undefined}
                  aria-expanded={openPopover === 'reveal'}
                  aria-label={
                    authorizedCount > 0
                      ? `이번 장면 공개 허용 ${authorizedCount}건`
                      : '이번 장면 비밀 공개 설정'
                  }
                  disabled={disabled || busy}
                  onClick={() => setOpenPopover((cur) => (cur === 'reveal' ? null : 'reveal'))}
                >
                  <SecretIcon size={14} aria-hidden="true" />
                  <span>
                    {authorizedCount > 0 ? `이번 장면 공개 허용 ${authorizedCount}건` : '공개 설정'}
                  </span>
                </button>
              </span>
            )}
          </div>
        </ScrollStrip>

        {frame?.directionActiveForHead && (
          <IconButton
            className="ghost turn-frame-reset"
            data-testid="turn-frame-reset"
            icon={ResetIcon}
            size={14}
            label="이번 장면 연출 초기화"
            disabled={mutationsDisabled}
            onClick={() => void mutateFrame(() => ({ direction: null }))}
          />
        )}
      </div>

      {timeAnchor && (
        <p
          className="turn-frame-flashback-note"
          role="status"
          data-testid="turn-frame-flashback-note"
        >
          {
            '회상 기준 시점의 인식과 관계로 집필해요. 작성한 회상 장면은 현재 원고 뒤에 이어지며 이후 현재 흐름에는 자동으로 섞이지 않아요.'
          }
        </p>
      )}

      {openPopover && (
        <div
          ref={popoverRef}
          popover={supportsPopover ? 'manual' : undefined}
          className="turn-frame-popover"
          data-kind={openPopover}
          data-testid={`turn-frame-popover-${openPopover}`}
          role="group"
          aria-label={
            openPopover === 'cast'
              ? '등장 인물과 장소'
              : openPopover === 'pov'
                ? '시점 설정'
                : openPopover === 'time'
                  ? '회상 시점 선택'
                  : '이번 장면 비밀 공개 허용'
          }
        >
          <div className="turn-frame-popover-body">
            <div className="turn-frame-popover-head">
              <strong>
                {openPopover === 'cast'
                  ? '등장 인물과 장소'
                  : openPopover === 'pov'
                    ? '시점과 인식 경계'
                    : openPopover === 'time'
                      ? '회상 시점'
                      : '이번 장면 비밀 공개 허용'}
              </strong>
              <IconButton
                className="ghost"
                icon={CloseIcon}
                size={16}
                label="닫기"
                onClick={() => setOpenPopover(null)}
              />
            </div>

            {frameError && (
              <NoticeBanner
                tone="error"
                actions={
                  <button type="button" className="secondary" onClick={retryFrame}>
                    {'다시 시도'}
                  </button>
                }
              >
                {frameError}
              </NoticeBanner>
            )}
            {!frameLoaded && !frameError && (
              <p className="turn-frame-popover-hint">{'장면 연출 상태를 불러오는 중이에요…'}</p>
            )}
            {error && <NoticeBanner tone="error">{error}</NoticeBanner>}

            {openPopover === 'cast' && (
              <>
                <p className="turn-frame-popover-hint">
                  {'비워 두면 이번 입력과 직전 장면을 바탕으로 자연스럽게 등장 인물을 고릅니다.'}
                </p>
                {characters.length > 0 ? (
                  <div className="turn-frame-cast-list">
                    {characters.map((entity) => {
                      const included = includeIds.includes(entity.id);
                      const excluded = excludeIds.includes(entity.id);
                      return (
                        <div key={entity.id} className="turn-frame-cast-row">
                          <span className="turn-frame-cast-name">{entity.name}</span>
                          <div className="turn-frame-cast-actions">
                            <Chip
                              aria-pressed={included}
                              disabled={mutationsDisabled}
                              onClick={() =>
                                setCharacterRole(entity.id, included ? 'auto' : 'include')
                              }
                            >
                              {'포함'}
                            </Chip>
                            <Chip
                              aria-pressed={excluded}
                              disabled={mutationsDisabled}
                              onClick={() =>
                                setCharacterRole(entity.id, excluded ? 'auto' : 'exclude')
                              }
                            >
                              {'제외'}
                            </Chip>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="turn-frame-popover-hint">
                    {'서재의 인물과 세계 탭에서 인물을 등록하면 여기서 빠르게 지정할 수 있어요.'}
                  </p>
                )}

                {locations.length > 0 && (
                  <label>
                    <span>{'이번 장면 장소'}</span>
                    <select
                      value={locationId ?? ''}
                      disabled={mutationsDisabled}
                      onChange={(event) => {
                        const val = event.target.value;
                        updateDirection((cur) => {
                          const out = { ...cur };
                          if (val) out.locationId = val;
                          else delete out.locationId;
                          return out;
                        });
                      }}
                    >
                      <option value="">{'자동'}</option>
                      {locations.map((loc) => (
                        <option key={loc.id} value={loc.id}>
                          {loc.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label>
                  <span>{'분위기 태그 (선택)'}</span>
                  <input
                    type="text"
                    placeholder="예: 긴장, 비 오는 밤 (Enter 또는 포커스 해제 시 저장)"
                    value={moodInput}
                    disabled={disabled || !frameLoaded}
                    onCompositionStart={() => {
                      moodComposing.current = true;
                    }}
                    onCompositionEnd={(event) => {
                      moodComposing.current = false;
                      setMoodInput(event.currentTarget.value);
                      setMoodDirty(true);
                    }}
                    onChange={(event) => {
                      setMoodInput(event.target.value);
                      setMoodDirty(true);
                    }}
                    onBlur={() => commitMoodTags()}
                    onKeyDown={(event) => {
                      if (
                        event.key === 'Enter' &&
                        !moodComposing.current &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        commitMoodTags(event.currentTarget.value);
                      }
                    }}
                  />
                </label>
              </>
            )}

            {openPopover === 'pov' && (
              <>
                <SegmentedControl
                  label="시점 적용 범위"
                  size="compact"
                  fullWidth
                  value={povScope}
                  options={[
                    { value: 'turn', label: '이번 장면만' },
                    { value: 'default', label: '이 채팅 기본값' },
                  ]}
                  onChange={setPovScope}
                />

                <label>
                  <span>{'인칭'}</span>
                  <select
                    aria-label="시점 인칭"
                    value={editingPerspective.person ?? 'auto'}
                    disabled={mutationsDisabled}
                    onChange={(event) =>
                      updatePerspectiveField({
                        person: event.target.value as PerspectivePerson,
                      })
                    }
                  >
                    {(['auto', 'first', 'second', 'third'] as const).map((person) => (
                      <option key={person} value={person}>
                        {PERSPECTIVE_PERSON_LABELS[person]}
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  <span>{'거리'}</span>
                  <select
                    aria-label="시점 거리"
                    value={editingPerspective.distance ?? 'auto'}
                    disabled={mutationsDisabled}
                    onChange={(event) =>
                      updatePerspectiveField({
                        distance: event.target.value as PerspectiveDistance,
                      })
                    }
                  >
                    {(['auto', 'limited', 'deep', 'objective', 'omniscient'] as const).map(
                      (distance) => (
                        <option key={distance} value={distance}>
                          {PERSPECTIVE_DISTANCE_LABELS[distance]}
                        </option>
                      )
                    )}
                  </select>
                </label>

                {characters.length > 0 && (
                  <label>
                    <span>{'초점 인물'}</span>
                    <select
                      aria-label="초점 인물"
                      value={
                        isNonFocalDistance(editingPerspective.distance)
                          ? ''
                          : (editingPerspective.focalEntityId ?? '')
                      }
                      disabled={mutationsDisabled}
                      onChange={(event) =>
                        updatePerspectiveField({
                          focalEntityId: event.target.value || null,
                        })
                      }
                    >
                      <option value="">{'자동'}</option>
                      {characters.map((entity) => (
                        <option key={entity.id} value={entity.id}>
                          {entity.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label className="turn-frame-switch-row">
                  <span>{'신뢰할 수 없는 서술자'}</span>
                  <Switch
                    checked={Boolean(editingPerspective.unreliableNarrator)}
                    disabled={mutationsDisabled}
                    onChange={(event) =>
                      updatePerspectiveField({ unreliableNarrator: event.target.checked })
                    }
                  />
                </label>

                {povScope === 'default' && (
                  <label>
                    <span>{'인식 경계 기본값'}</span>
                    <select
                      aria-label="인식 경계 기본값"
                      value={defaults.creativeOverrides?.context?.epistemicMode ?? ''}
                      disabled={mutationsDisabled}
                      onChange={(event) =>
                        updateDefaultEpistemicMode(event.target.value as EpistemicMode | '')
                      }
                    >
                      <option value="">{'작품 기본값 따르기'}</option>
                      {(['strict', 'hint_only', 'dramatic_irony'] as const).map((mode) => (
                        <option key={mode} value={mode}>
                          {DISCLOSURE_POLICY_LABELS[mode]}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </>
            )}

            {openPopover === 'reveal' && (
              <>
                <p className="turn-frame-popover-hint">
                  {
                    '이번 한 번의 생성에서만 모델이 참고할 비밀을 허용해요. 실제 공개 여부와 시점은 본문 흐름에 맡겨요.'
                  }
                </p>
                <div className="turn-frame-secret-list">
                  {unrevealedEpistemics.map((ep) => {
                    const auth = revealAuthorizations.find((item) => item.secretId === ep.id);
                    const checked = Boolean(auth);
                    return (
                      <div key={ep.id} className="turn-frame-secret-item">
                        <label className="turn-frame-secret-head">
                          <span className="turn-frame-secret-title">
                            <span>{ep.title}</span>
                            <Badge tone={ep.disclosurePolicy === 'strict' ? 'warning' : 'outline'}>
                              {DISCLOSURE_POLICY_LABELS[ep.disclosurePolicy]}
                            </Badge>
                          </span>
                          <Switch
                            aria-label={`${ep.title} 이번 장면 공개 허용`}
                            checked={checked}
                            disabled={mutationsDisabled}
                            onChange={(event) => toggleRevealSecret(ep.id, event.target.checked)}
                          />
                        </label>
                        {checked && characters.length > 0 && (
                          <div className="turn-frame-recipients">
                            <span className="turn-frame-popover-hint">
                              {'전달 대상 인물 (선택)'}
                            </span>
                            <div className="turn-frame-recipients-chips">
                              {characters.map((entity) => (
                                <Chip
                                  key={entity.id}
                                  aria-pressed={Boolean(
                                    auth?.intendedRecipients?.includes(entity.id)
                                  )}
                                  disabled={mutationsDisabled}
                                  onClick={() => toggleRevealRecipient(ep.id, entity.id)}
                                >
                                  {entity.name}
                                </Chip>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {openPopover === 'time' && (
              <>
                <p className="turn-frame-popover-hint">
                  {
                    '지정한 장면 직후의 인식과 관계 상태로 회상 장면을 씁니다. 작성한 장면은 현재 원고 뒤에 이어져요.'
                  }
                </p>
                <div className="turn-frame-time-list">
                  <button
                    type="button"
                    className="turn-frame-time-option"
                    data-testid="turn-frame-time-present"
                    aria-pressed={!timeAnchor}
                    disabled={mutationsDisabled}
                    onClick={() => selectTimeAnchor(null)}
                  >
                    <strong>{'현재 시점'}</strong>
                    <small>{'가장 최근 장면까지의 인식과 상태를 그대로 이어갑니다.'}</small>
                  </button>
                  {anchorableScenes.map((scene) => {
                    const selected = timeAnchor?.sourceId === scene.id;
                    const sceneHeading = scene.opening ? '첫 장면' : `${scene.number}장`;
                    return (
                      <button
                        key={scene.id}
                        type="button"
                        className="turn-frame-time-option"
                        data-testid={`turn-frame-time-scene-${scene.id}`}
                        aria-pressed={selected}
                        disabled={mutationsDisabled}
                        onClick={() =>
                          selectTimeAnchor({
                            sourceId: scene.id,
                            sourceHash: scene.sourceHash!,
                          })
                        }
                      >
                        <strong>{`${sceneHeading} 직후`}</strong>
                        <small>{scene.title || scene.label}</small>
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            <div className="turn-frame-popover-footer">
              <button type="button" className="secondary" onClick={() => setOpenPopover(null)}>
                {'닫기'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
