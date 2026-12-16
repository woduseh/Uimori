import { narrativeEndpoints } from '#contracts';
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
  PerspectiveOverride,
  RevealAuthorization,
  TurnDirection,
} from '../../../core/narrative-ledger.js';
import {
  hasNonEmptyNarrativeDefaults,
  hasNonEmptyTurnDirection,
  resolveEffectivePerspective,
} from '../../../core/narrative-ledger-validation.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { SHEET_MEDIA } from '../../ui/ActionMenu.js';
import { Badge } from '../../ui/Badge.js';
import { Switch } from '../../ui/BooleanControls.js';
import { Chip } from '../../ui/Chip.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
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
import { CastIcon, CloseIcon, DisplayIcon, ResetIcon, SecretIcon } from '../../ui/ui-icons.js';
import {
  DISCLOSURE_POLICY_LABELS,
  PERSPECTIVE_DISTANCE_LABELS,
  PERSPECTIVE_PERSON_LABELS,
  formatPerspectiveSummary,
} from './narrative-labels.js';
import './turn-frame-bar.css';

type ActivePopover = 'cast' | 'pov' | 'reveal' | null;
type PovScope = 'turn' | 'default';

export function useTurnFrameSurface(chatId: string, botId: string, isNativeWork: boolean) {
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
  const hasAutoSurface =
    isNativeWork ||
    (graph?.entities.length ?? 0) > 0 ||
    (graph?.epistemics.length ?? 0) > 0 ||
    Boolean(frame?.directionActiveForHead) ||
    hasNonEmptyNarrativeDefaults(frame?.defaults);
  return { graph, frame, hasAutoSurface };
}

function normalizePerspective(override: PerspectiveOverride): PerspectiveOverride | undefined {
  const next: PerspectiveOverride = {};
  if (override.person && override.person !== 'auto') next.person = override.person;
  if (override.distance && override.distance !== 'auto') next.distance = override.distance;
  if (override.distance !== 'omniscient' && override.focalEntityId !== undefined) {
    if (override.focalEntityId) next.focalEntityId = override.focalEntityId;
  }
  if (override.unreliableNarrator) next.unreliableNarrator = true;
  return Object.keys(next).length > 0 ? next : undefined;
}

export function TurnFrameBar({
  chatId,
  botId,
  isNativeWork,
  disabled,
  manualOpen,
}: {
  chatId: string;
  botId: string;
  isNativeWork: boolean;
  disabled: boolean;
  manualOpen: boolean;
}) {
  const queryClient = useQueryClient();
  const { graph, frame, hasAutoSurface } = useTurnFrameSurface(chatId, botId, isNativeWork);
  const [openPopover, setOpenPopover] = useState<ActivePopover>(null);
  const [povScope, setPovScope] = useState<PovScope>('turn');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  const visible = hasAutoSurface || manualOpen;
  if (!visible) return null;

  const activeDirection: TurnDirection =
    frame?.directionActiveForHead && frame.direction ? frame.direction : {};
  const defaults: ChatNarrativeDefaults = frame?.defaults ?? {};

  const includeIds = activeDirection.includeIds ?? [];
  const excludeIds = activeDirection.excludeIds ?? [];
  const locationId = activeDirection.locationId ?? null;
  const situationTags = activeDirection.situationTags ?? [];
  const revealAuthorizations = activeDirection.revealAuthorizations ?? [];
  const effectivePerspective = resolveEffectivePerspective(defaults, activeDirection);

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

  async function savePatch(patch: {
    defaults?: ChatNarrativeDefaults;
    direction?: TurnDirection | null;
  }) {
    if (busy || disabled) return;
    setBusy(true);
    setError(null);
    try {
      const updated = (await callEndpoint(narrativeEndpoints.updateTurnFrame, {
        chatId,
        ...patch,
      })) as ChatTurnFrameState;
      queryClient.setQueryData(queryKeys.narrativeFrame(chatId), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
    } catch (caught) {
      setError(toUiMessage(caught, '장면 연출을 저장하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  function updateDirection(updater: (current: TurnDirection) => TurnDirection) {
    const next = updater({ ...activeDirection });
    const cleaned = hasNonEmptyTurnDirection(next) ? next : null;
    void savePatch({ direction: cleaned });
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
    povScope === 'turn'
      ? (activeDirection.perspective ?? effectivePerspective ?? {})
      : (defaults.defaultPerspective ?? {});

  function updatePerspectiveField(patch: Partial<PerspectiveOverride>) {
    const merged: PerspectiveOverride = { ...editingPerspective, ...patch };
    if (merged.distance === 'omniscient') {
      delete merged.focalEntityId;
    }
    const normalized = normalizePerspective(merged);
    if (povScope === 'turn') {
      updateDirection((cur) => {
        const out = { ...cur };
        if (normalized) out.perspective = normalized;
        else delete out.perspective;
        return out;
      });
    } else {
      const nextDefaults: ChatNarrativeDefaults = { ...defaults };
      if (normalized) nextDefaults.defaultPerspective = normalized;
      else delete nextDefaults.defaultPerspective;
      void savePatch({ defaults: nextDefaults });
    }
  }

  function updateDefaultEpistemicMode(mode: EpistemicMode | '') {
    const nextDefaults: ChatNarrativeDefaults = { ...defaults };
    const nextCreative = { ...(nextDefaults.creativeOverrides ?? {}) };
    const nextContext = { ...(nextCreative.context ?? {}) };
    if (mode) nextContext.epistemicMode = mode;
    else delete nextContext.epistemicMode;
    if (Object.keys(nextContext).length > 0) nextCreative.context = nextContext;
    else delete nextCreative.context;
    if (Object.keys(nextCreative).length > 0) nextDefaults.creativeOverrides = nextCreative;
    else delete nextDefaults.creativeOverrides;
    void savePatch({ defaults: nextDefaults });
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

  return (
    <div
      ref={rootRef}
      className="turn-frame-bar"
      role="group"
      aria-label="이번 장면 연출"
      data-testid="turn-frame-bar"
    >
      <ScrollStrip className="turn-frame-strip">
        <div className="turn-frame-segments">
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
          disabled={disabled || busy}
          onClick={() => void savePatch({ direction: null })}
        />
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
                              disabled={busy}
                              onClick={() =>
                                setCharacterRole(entity.id, included ? 'auto' : 'include')
                              }
                            >
                              {'포함'}
                            </Chip>
                            <Chip
                              aria-pressed={excluded}
                              disabled={busy}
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
                      disabled={busy}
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
                  <DelimitedListInput
                    placeholder="예: 긴장, 비 오는 밤"
                    value={situationTags}
                    disabled={busy}
                    onChange={(tags) =>
                      updateDirection((cur) => {
                        const out = { ...cur };
                        if (tags.length) out.situationTags = tags;
                        else delete out.situationTags;
                        return out;
                      })
                    }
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
                    disabled={busy}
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
                    disabled={busy}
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
                      value={editingPerspective.focalEntityId ?? ''}
                      disabled={busy || editingPerspective.distance === 'omniscient'}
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
                    disabled={busy}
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
                      disabled={busy}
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
                            disabled={busy}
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
                                  disabled={busy}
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
