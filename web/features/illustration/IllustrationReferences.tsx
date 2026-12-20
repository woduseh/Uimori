import { SettingLabel } from '../settings/setting-fields.js';
import {
  illustrationEndpoints,
  MAX_ILLUSTRATION_ACTIVE_REFERENCES,
  MAX_ILLUSTRATION_APPEARANCE_CHARS,
  MAX_ILLUSTRATION_DIRECT_REFERENCES,
  MAX_ILLUSTRATION_OUTFIT_LABEL_CHARS,
  MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS,
  MAX_ILLUSTRATION_OUTFITS,
} from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatNumber } from '../../lib/format.js';
import { toUiMessage } from '../../lib/api-errors.js';

import { TransientNotice } from '../../ui/TransientNotice.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  useSettingsSaveHandler,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Crop,
  FileSearch,
  ImagePlus,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Unlink,
} from 'lucide-react';
import {
  MAX_ILLUSTRATION_PROFILES,
  activeIllustrationReferenceKeys,
  inheritIllustrationProfiles,
  illustrationProfileNameKey,
  type IllustrationCharacterGender,
} from '../../../core/illustration-profiles.js';
import { OUTFIT_PARTS, type OutfitPart } from '../../../core/illustration-compiler.js';
import { IconButton } from '../../ui/IconButton.js';
import { IllustrationCropDialog } from './IllustrationCropDialog.js';
import { ImageChoiceDialog } from './ImageChoiceDialog.js';
import type {
  IllustrationCharacterProfile,
  IllustrationCropRect,
  IllustrationReferenceRole,
  IllustrationReferences,
} from '../../../core/illustration.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { RefreshIcon } from '../../ui/ui-icons.js';
import { useAction } from '../../lib/useAction.js';
import '../../ui/settings-actions.css';
import './illustrations.css';
import { Badge } from '../../ui/Badge.js';

type Candidate = {
  ref: string;
  title: string;
  url: string;
  mime: string;
  role: IllustrationReferenceRole | null;
  crop?: IllustrationCropRect;
  hasGenerationMeta?: boolean;
};
type Loaded = IllustrationReferences & { candidates: Candidate[] };
type PickingTarget =
  | { kind: 'profile'; profileId: string }
  | { kind: 'outfit'; profileId: string; outfitId: string }
  | null;
type CroppingTarget =
  | { kind: 'reference'; ref: string; title: string; url: string; crop?: IllustrationCropRect }
  | {
      kind: 'profile';
      profileId: string;
      title: string;
      url: string;
      crop?: IllustrationCropRect;
    }
  | {
      kind: 'outfit';
      profileId: string;
      outfitId: string;
      title: string;
      url: string;
      crop?: IllustrationCropRect;
    }
  | null;
const PROFILE_PAGE_SIZE = 20;
const OUTFIT_PART_LABELS: Record<OutfitPart, { label: string; placeholder: string }> = {
  head: { label: '머리 (head)', placeholder: 'beret, hair ribbon, glasses' },
  top: { label: '상의 (top)', placeholder: 'navy blazer, white blouse, red tie' },
  bottom: { label: '하의 (bottom)', placeholder: 'pleated skirt, belt' },
  legs: { label: '다리 (legs)', placeholder: 'black thighhighs, white socks' },
  feet: { label: '신발 (feet)', placeholder: 'brown loafers, ankle boots' },
};
const rolesOf = (value: Loaded): Record<string, IllustrationReferenceRole | ''> =>
  Object.fromEntries([
    ...value.references.map((item) => [item.ref, item.role]),
    ...value.candidates.map((item) => [item.ref, item.role ?? '']),
  ]);
const cropsOf = (value: Loaded): Record<string, IllustrationCropRect | undefined> =>
  Object.fromEntries(
    value.references.flatMap((item) => (item.crop ? [[item.ref, item.crop] as const] : []))
  );

export function IllustrationReferencesEditor({
  chatId,
  refreshKey,
  onDirtyChange,
  onSaveHandlerChange,
  onError,
}: {
  chatId: string;
  refreshKey: string | number;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onError: (error: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [roles, setRoles] = useState<Record<string, IllustrationReferenceRole | ''>>({});
  const [crops, setCrops] = useState<Record<string, IllustrationCropRect | undefined>>({});
  const [chatProfiles, setProfiles] = useState<IllustrationCharacterProfile[]>([]);
  const [dirty, setDirty] = useState(false);
  const dirtyDraft = useRef(false);
  const saveAction = useAction();
  const extractAction = useAction({
    fallbackError: '인물 외형을 추출하지 못했어요.',
    onError,
  });
  const metaExtractAction = useAction({
    fallbackError: '이미지 메타데이터를 읽지 못했어요.',
    onError,
  });
  const saving = saveAction.busy;
  const extracting = extractAction.busy || metaExtractAction.busy;
  const metaFileInput = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState<'none' | 'stale' | 'refreshed'>('none');
  const [picking, setPicking] = useState<PickingTarget>(null);
  const [cropping, setCropping] = useState<CroppingTarget>(null);
  const [profileSearch, setProfileSearch] = useState('');
  const [profileScope, setProfileScope] = useState<'all' | 'edited'>('all');
  const [visibleProfileLimit, setVisibleProfileLimit] = useState(PROFILE_PAGE_SIZE);
  const loadEpoch = useRef(0);

  const referencesQuery = useQuery<Loaded>({
    queryKey: queryKeys.illustrationReferences(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.readReferences,
        { id: chatId },
        signal
      ) as unknown as Promise<Loaded>,
    enabled: Boolean(chatId),
  });
  const loadError = referencesQuery.error ? toUiMessage(referencesQuery.error) : null;

  const syncedAt = useRef(0);
  useEffect(() => {
    const value = referencesQuery.data;
    if (!value || referencesQuery.dataUpdatedAt === syncedAt.current) return;
    syncedAt.current = referencesQuery.dataUpdatedAt;
    setLoaded((current) =>
      current && dirtyDraft.current
        ? {
            ...value,
            revision: current.revision,
            references: current.references,
            characterProfiles: current.characterProfiles,
          }
        : value
    );
    if (!dirtyDraft.current) {
      setRoles(rolesOf(value));
      setCrops(cropsOf(value));
      setProfiles(value.chatCharacterProfiles);
    }
  }, [referencesQuery.data, referencesQuery.dataUpdatedAt]);

  const load = useCallback(async () => {
    const epoch = ++loadEpoch.current;
    try {
      const value = await queryClient.fetchQuery<Loaded>({
        queryKey: queryKeys.illustrationReferences(chatId),
        queryFn: ({ signal }) =>
          callEndpoint(
            illustrationEndpoints.readReferences,
            { id: chatId },
            signal
          ) as unknown as Promise<Loaded>,
        staleTime: 0,
      });
      if (epoch !== loadEpoch.current) return null;
      return value;
    } catch {
      return null;
    }
  }, [chatId, queryClient]);
  const refresh = useCallback(async () => {
    const value = await load();
    if (value && !dirtyDraft.current) {
      setRoles(rolesOf(value));
      setCrops(cropsOf(value));
      setProfiles(value.chatCharacterProfiles);
    }
  }, [load]);
  const prevRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (prevRefreshKey.current === refreshKey) return;
    prevRefreshKey.current = refreshKey;
    void queryClient.invalidateQueries(
      { queryKey: queryKeys.illustrationReferences(chatId) },
      { cancelRefetch: false }
    );
  }, [chatId, refreshKey, queryClient]);
  useEffect(() => {
    onDirtyChange?.(dirty || saving);
  }, [dirty, saving, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useSettingsSaveHandler(onSaveHandlerChange, async () => (!loaded ? false : save()));
  if (!loaded)
    return (
      <section className="illustration-references" aria-label={'삽화 참고'}>
        <SettingLabel name="imageRef" as="h4" />
        <LoadingState
          presentation="placeholder"
          loading={!loadError}
          error={loadError}
          label={'삽화 참고 이미지를 불러오는 중이에요…'}
          errorLabel={'삽화 참고 이미지를 불러오지 못했어요.'}
          onRetry={() => void refresh()}
        />
      </section>
    );
  const candidates = new Set(loaded.candidates.map((item) => item.ref));
  const unavailable = loaded.references.filter((item) => !candidates.has(item.ref));
  const selected = [...loaded.candidates, ...unavailable].flatMap(({ ref }) => {
    const role = roles[ref];
    return role ? [{ ref, role, ...(crops[ref] ? { crop: crops[ref] } : {}) }] : [];
  });
  const profiles = inheritIllustrationProfiles(loaded.defaultCharacterProfiles, chatProfiles);
  const editedProfileIds = new Set(chatProfiles.map((item) => item.id));
  const normalizedProfileQuery = illustrationProfileNameKey(profileSearch);
  const showProfileSearch =
    profiles.length >= 6 || normalizedProfileQuery.length > 0 || profileScope === 'edited';
  const filteredProfiles = profiles.filter((profile) => {
    if (profileScope === 'edited' && !editedProfileIds.has(profile.id)) return false;
    if (!normalizedProfileQuery) return true;
    if (!profile.name.trim()) return true;
    return illustrationProfileNameKey(profile.name).includes(normalizedProfileQuery);
  });
  const renderedProfiles =
    normalizedProfileQuery || profileScope === 'edited'
      ? filteredProfiles
      : filteredProfiles.slice(0, visibleProfileLimit);
  const hiddenProfileCount = filteredProfiles.length - renderedProfiles.length;
  const linked = new Set(profiles.flatMap((item) => item.referenceRef ?? []));
  const activeEntries = activeIllustrationReferenceKeys(selected, profiles);
  const full = (ref: string, role?: IllustrationReferenceRole) => {
    if (role) {
      if (activeEntries.has(`${role}:${ref}`)) return false;
      if (role === 'character' && activeEntries.has(`style:${ref}`)) return false;
    } else {
      if (roles[ref]) return false;
      if (selected.length >= MAX_ILLUSTRATION_DIRECT_REFERENCES) return true;
    }
    return activeEntries.size >= MAX_ILLUSTRATION_ACTIVE_REFERENCES;
  };
  const pickingProfile = picking
    ? chatProfiles.find((item) => item.id === picking.profileId)
    : undefined;
  const pickingOutfit =
    picking?.kind === 'outfit'
      ? pickingProfile?.outfits?.find((slot) => slot.id === picking.outfitId)
      : undefined;
  const markDirty = () => {
    dirtyDraft.current = true;
    setDirty(true);
    setConflict('none');
    setMessage(null);
  };
  const editProfile = (id: string, patch: Partial<IllustrationCharacterProfile>) => {
    setProfiles((current) =>
      current.map((item) => {
        if (item.id !== id) return item;
        const base = loaded.defaultCharacterProfiles.find(
          (candidate) =>
            candidate.id === item.id ||
            illustrationProfileNameKey(candidate.name) === illustrationProfileNameKey(item.name)
        );
        return { ...item, id: base?.id ?? item.id, ...patch };
      })
    );
    markDirty();
  };
  const save = async () => {
    if (saveAction.isRunning()) return false;
    if (!dirty) return true;
    if (chatProfiles.some((item) => !item.name.trim() || !item.appearance.trim())) {
      onError('각 인물의 이름과 외형을 입력해 주세요.');
      return false;
    }
    const names = chatProfiles.map((item) => illustrationProfileNameKey(item.name));
    if (new Set(names).size !== names.length) {
      onError('같은 이름의 인물은 하나만 사용할 수 있어요.');
      return false;
    }
    const ok = await saveAction.run(
      async () => {
        setMessage(null);
        const value = (await callEndpoint(illustrationEndpoints.updateReferences, {
          id: chatId,
          expectedRevision: loaded.revision,
          references: selected,
          chatCharacterProfiles: chatProfiles,
        })) as unknown as IllustrationReferences;
        loadEpoch.current++;
        const nextLoaded = {
          ...loaded,
          revision: value.revision,
          references: value.references,
          characterProfiles: value.characterProfiles,
          defaultCharacterProfiles: value.defaultCharacterProfiles,
          chatCharacterProfiles: value.chatCharacterProfiles,
        };
        setLoaded(nextLoaded);
        setCrops(cropsOf(nextLoaded));
        setProfiles(value.chatCharacterProfiles);
        dirtyDraft.current = false;
        setDirty(false);
        setConflict('none');
        setMessage('삽화 참고를 저장했어요. 다음 삽화 요청부터 사용해요.');
        return true;
      },
      {
        onError: (shown, error) => {
          if (error instanceof ApiError && error.status === 409) {
            setConflict('stale');
            void (
              callEndpoint(illustrationEndpoints.readReferences, {
                id: chatId,
              }) as unknown as Promise<Loaded>
            )
              .then((value) => {
                loadEpoch.current++;
                queryClient.setQueryData(queryKeys.illustrationReferences(chatId), value);
                setLoaded((prev) => (prev ? { ...value, references: prev.references } : value));
                setConflict('refreshed');
              })
              .catch(() => onError(shown));
          } else onError(shown);
        },
      }
    );
    return ok === true;
  };
  return (
    <section
      className="illustration-references"
      aria-label={'삽화 참고'}
      data-testid="illustration-references"
    >
      <SettingLabel name="imageRef" as="h4" />
      {loadError && (
        <NoticeBanner
          tone="error"
          actions={
            <button
              type="button"
              className="secondary"
              disabled={saving}
              onClick={() => void refresh()}
            >
              <RefreshIcon size={18} aria-hidden="true" />
              {'다시 불러오기'}
            </button>
          }
        >
          {`삽화 참고 이미지를 새로 불러오지 못했어요. 기존 선택은 유지했어요. ${loadError}`}
        </NoticeBanner>
      )}
      {conflict === 'stale' && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" className="secondary" onClick={() => void refresh()}>
              {'다시 불러오기'}
            </button>
          }
        >
          {'설정이 바뀌었어요. 최신 설정을 불러와 주세요.'}
        </NoticeBanner>
      )}
      {conflict === 'refreshed' && (
        <NoticeBanner tone="info">
          {'다른 곳에서 바뀐 최신 기준을 반영했어요. 한 번 더 저장해 주세요.'}
        </NoticeBanner>
      )}
      <div className="illustration-character-profiles">
        <div className="illustration-profiles-heading">
          <h5>{'인물 외형과 복장 슬롯'}</h5>
          <div className="illustration-profiles-actions">
            <button
              type="button"
              className="secondary"
              disabled={saving || extracting}
              aria-busy={metaExtractAction.busy}
              onClick={() => metaFileInput.current?.click()}
            >
              <FileSearch size={16} aria-hidden="true" />
              {metaExtractAction.busy ? '메타 읽는 중…' : 'PNG 메타 추출'}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={saving || extracting}
              aria-busy={extractAction.busy}
              onClick={() => {
                void extractAction.run(async () => {
                  setMessage(null);
                  const res = (await callEndpoint(illustrationEndpoints.extractProfiles, {
                    chatId,
                  })) as unknown as { profiles: IllustrationCharacterProfile[] };
                  if (!res.profiles.length) {
                    setMessage('추출할 인물 외형 정보를 찾지 못했어요.');
                    return;
                  }
                  setProfiles((current) => {
                    const existingNames = new Set(
                      current.map((item) => illustrationProfileNameKey(item.name))
                    );
                    const additions = res.profiles.filter(
                      (item) => !existingNames.has(illustrationProfileNameKey(item.name))
                    );
                    return [...current, ...additions].slice(0, MAX_ILLUSTRATION_PROFILES);
                  });
                  markDirty();
                  setMessage(
                    `${formatNumber(res.profiles.length)}명의 외형과 복장 초안을 추출했어요. 확인 후 저장해 주세요.`
                  );
                });
              }}
            >
              <Sparkles size={16} aria-hidden="true" />
              {extractAction.busy ? '추출 중…' : 'AI로 외형과 복장 추출'}
            </button>
          </div>
          <input
            ref={metaFileInput}
            type="file"
            accept="image/png,image/webp,image/jpeg"
            hidden
            aria-label={'외형 추출용 이미지 파일'}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) return;
              void metaExtractAction.run(async () => {
                setMessage(null);
                const base64 = await new Promise<string>((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = () => {
                    const result = typeof reader.result === 'string' ? reader.result : '';
                    const comma = result.indexOf(',');
                    resolve(comma >= 0 ? result.slice(comma + 1) : result);
                  };
                  reader.onerror = () => reject(new Error('이미지 파일을 읽지 못했어요.'));
                  reader.readAsDataURL(file);
                });
                const res = (await callEndpoint(illustrationEndpoints.inspectMetadata, {
                  base64,
                  filename: file.name,
                })) as unknown as {
                  found: boolean;
                  profileDrafts: IllustrationCharacterProfile[];
                };
                if (!res.found || !res.profileDrafts.length) {
                  setMessage('이 이미지에서 추출할 생성 메타데이터를 찾지 못했어요.');
                  return;
                }
                setProfiles((current) => {
                  const existingNames = new Set(
                    current.map((item) => illustrationProfileNameKey(item.name))
                  );
                  const additions = res.profileDrafts.filter(
                    (item) => !existingNames.has(illustrationProfileNameKey(item.name))
                  );
                  return [...current, ...additions].slice(0, MAX_ILLUSTRATION_PROFILES);
                });
                markDirty();
                setMessage(
                  `이미지 메타데이터에서 ${formatNumber(res.profileDrafts.length)}명의 외형 초안을 추출했어요. 확인 후 저장해 주세요.`
                );
              });
            }}
          />
        </div>
        {showProfileSearch && (
          <div className="illustration-profiles-toolbar">
            <div className="illustration-profiles-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                value={profileSearch}
                placeholder={'인물 이름으로 검색…'}
                aria-label={'인물 외형 검색'}
                onChange={(event) => setProfileSearch(event.target.value)}
              />
              <span className="illustration-profiles-search-count">
                {normalizedProfileQuery || profileScope === 'edited'
                  ? `${formatNumber(filteredProfiles.length)} / ${formatNumber(profiles.length)}명`
                  : `총 ${formatNumber(profiles.length)}명`}
              </span>
            </div>
            {chatProfiles.length > 0 && loaded.defaultCharacterProfiles.length > 0 && (
              <div className="illustration-profiles-scope" role="tablist" aria-label={'인물 필터'}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={profileScope === 'all'}
                  onClick={() => setProfileScope('all')}
                >
                  {'전체'}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={profileScope === 'edited'}
                  onClick={() => setProfileScope('edited')}
                >
                  {`수정됨 (${formatNumber(chatProfiles.length)})`}
                </button>
              </div>
            )}
          </div>
        )}
        {filteredProfiles.length === 0 && (normalizedProfileQuery || profileScope === 'edited') ? (
          <p className="illustration-profiles-empty">{'조건과 일치하는 인물이 없어요.'}</p>
        ) : null}
        {renderedProfiles.map((profile) => {
          const override = chatProfiles.find((item) => item.id === profile.id);
          const inherited = !override;
          const defaultProfile = loaded.defaultCharacterProfiles.find(
            (item) =>
              item.id === profile.id ||
              illustrationProfileNameKey(item.name) === illustrationProfileNameKey(profile.name)
          );
          const image = loaded.candidates.find((item) => item.ref === profile.referenceRef);
          return (
            <fieldset
              key={defaultProfile?.id ?? profile.id}
              className={`illustration-character-profile${inherited ? ' illustration-profile-inherited' : ''}`}
              aria-label={profile.name || '인물 추가'}
            >
              <IconButton
                className="illustration-profile-action"
                icon={inherited ? Pencil : defaultProfile ? RotateCcw : Trash2}
                label={
                  inherited
                    ? `${profile.name} 외형 편집`
                    : defaultProfile
                      ? `${profile.name} 외형 기본값 복원`
                      : `${profile.name} 인물 삭제`
                }
                disabled={saving}
                onClick={() => {
                  setProfiles((current) =>
                    inherited
                      ? [...current, { ...profile }]
                      : current.filter((item) => item.id !== profile.id)
                  );
                  markDirty();
                }}
              />
              {inherited ? (
                <div className="illustration-profile-summary">
                  <div className="illustration-profile-summary-head">
                    <strong>{profile.name}</strong>
                    {profile.gender && (
                      <Badge tone="outline">
                        {profile.gender === 'girl'
                          ? '여성'
                          : profile.gender === 'boy'
                            ? '남성'
                            : '기타'}
                      </Badge>
                    )}
                  </div>
                  <p>{profile.appearance}</p>
                  {(profile.outfits?.length ?? 0) > 0 && (
                    <div
                      className="illustration-inherited-outfits"
                      role="group"
                      aria-label={`${profile.name} 복장 선택`}
                    >
                      {profile.outfits!.map((slot) => {
                        const active = profile.activeOutfitId === slot.id;
                        return (
                          <button
                            key={slot.id}
                            type="button"
                            className={
                              active
                                ? 'primary illustration-outfit-pill'
                                : 'secondary illustration-outfit-pill'
                            }
                            aria-pressed={active}
                            disabled={saving}
                            onClick={() => {
                              if (active) return;
                              setProfiles((current) => [
                                ...current,
                                { ...profile, activeOutfitId: slot.id },
                              ]);
                              markDirty();
                            }}
                          >
                            {active ? `${slot.label} (착용 중)` : slot.label}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div className="illustration-profile-identity-row">
                    <label>
                      {'이름'}
                      <input
                        type="text"
                        required
                        maxLength={200}
                        value={profile.name}
                        readOnly={inherited}
                        disabled={saving}
                        onChange={(event) => editProfile(profile.id, { name: event.target.value })}
                      />
                    </label>
                    <label>
                      {'성별 태그'}
                      <select
                        aria-label={`${profile.name || '인물'} 성별 태그`}
                        value={profile.gender ?? ''}
                        disabled={saving}
                        onChange={(event) =>
                          editProfile(profile.id, {
                            gender: (event.target.value || undefined) as
                              | IllustrationCharacterGender
                              | undefined,
                          })
                        }
                      >
                        <option value="">{'자동 판단'}</option>
                        <option value="girl">{'여성 (girl)'}</option>
                        <option value="boy">{'남성 (boy)'}</option>
                        <option value="other">{'기타 (other)'}</option>
                      </select>
                    </label>
                  </div>
                  <label>
                    {'고정 외형 (머리, 눈, 체형)'}
                    <textarea
                      required
                      maxLength={MAX_ILLUSTRATION_APPEARANCE_CHARS}
                      rows={3}
                      value={profile.appearance}
                      readOnly={inherited}
                      disabled={saving}
                      onChange={(event) =>
                        editProfile(profile.id, { appearance: event.target.value })
                      }
                    />
                  </label>
                  <div className="illustration-outfits">
                    <div className="illustration-outfits-head">
                      <span>{'복장 슬롯 (현재 착장 선택)'}</span>
                      <button
                        type="button"
                        className="ghost"
                        disabled={
                          saving || (profile.outfits?.length ?? 0) >= MAX_ILLUSTRATION_OUTFITS
                        }
                        onClick={() => {
                          const nextSlot = {
                            id: crypto.randomUUID().slice(0, 8),
                            label: `복장 ${(profile.outfits?.length ?? 0) + 1}`,
                            prompt: '',
                          };
                          const outfits = [...(profile.outfits ?? []), nextSlot];
                          editProfile(profile.id, {
                            outfits,
                            activeOutfitId: profile.activeOutfitId ?? nextSlot.id,
                          });
                        }}
                      >
                        <Plus size={14} aria-hidden="true" />
                        {'복장 추가'}
                      </button>
                    </div>
                    {(profile.outfits ?? []).map((slot) => {
                      const active = profile.activeOutfitId === slot.id;
                      const filledParts = OUTFIT_PARTS.filter((part) =>
                        slot.parts?.[part]?.trim()
                      ).length;
                      const outfitImage = slot.referenceRef
                        ? loaded.candidates.find((item) => item.ref === slot.referenceRef)
                        : undefined;
                      return (
                        <div className="illustration-outfit-card" key={slot.id}>
                          <div className="illustration-outfit-row">
                            <button
                              type="button"
                              className={active ? 'primary' : 'secondary'}
                              aria-pressed={active}
                              disabled={saving}
                              onClick={() =>
                                editProfile(profile.id, {
                                  activeOutfitId: active ? undefined : slot.id,
                                })
                              }
                            >
                              {active ? '착용 중' : '선택'}
                            </button>
                            <input
                              type="text"
                              aria-label={'복장 이름'}
                              maxLength={MAX_ILLUSTRATION_OUTFIT_LABEL_CHARS}
                              placeholder={'예: 교복'}
                              value={slot.label}
                              disabled={saving}
                              onChange={(event) =>
                                editProfile(profile.id, {
                                  outfits: (profile.outfits ?? []).map((item) =>
                                    item.id === slot.id
                                      ? { ...item, label: event.target.value }
                                      : item
                                  ),
                                })
                              }
                            />
                            <input
                              type="text"
                              aria-label={'복장 프롬프트'}
                              maxLength={MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS}
                              placeholder={'white blouse, pleated navy skirt, red ribbon'}
                              value={slot.prompt}
                              disabled={saving}
                              onChange={(event) =>
                                editProfile(profile.id, {
                                  outfits: (profile.outfits ?? []).map((item) =>
                                    item.id === slot.id
                                      ? { ...item, prompt: event.target.value }
                                      : item
                                  ),
                                })
                              }
                            />
                            <IconButton
                              type="button"
                              className="ghost"
                              icon={Trash2}
                              size={16}
                              label={`${slot.label} 삭제`}
                              disabled={saving}
                              onClick={() => {
                                const nextOutfits = (profile.outfits ?? []).filter(
                                  (item) => item.id !== slot.id
                                );
                                editProfile(profile.id, {
                                  outfits: nextOutfits,
                                  activeOutfitId:
                                    profile.activeOutfitId === slot.id
                                      ? nextOutfits[0]?.id
                                      : profile.activeOutfitId,
                                });
                              }}
                            />
                          </div>
                          <div className="illustration-outfit-reference">
                            <button
                              type="button"
                              className="secondary illustration-outfit-ref-picker"
                              aria-label={`${slot.label || '복장'} 의상 참고 이미지 선택`}
                              disabled={saving || !loaded.candidates.length}
                              onClick={() =>
                                setPicking({
                                  kind: 'outfit',
                                  profileId: profile.id,
                                  outfitId: slot.id,
                                })
                              }
                            >
                              {outfitImage ? (
                                <img src={outfitImage.url} alt={outfitImage.title} loading="lazy" />
                              ) : (
                                <ImagePlus size={16} aria-hidden="true" />
                              )}
                            </button>
                            <span className="illustration-outfit-ref-label">
                              {outfitImage
                                ? outfitImage.title
                                : slot.referenceRef || slot.referenceImageId
                                  ? '사용할 수 없는 의상 이미지'
                                  : '의상 참고 이미지 (선택, V5)'}
                            </span>
                            {slot.referenceCrop && <Badge tone="accent">{'크롭됨'}</Badge>}
                            {outfitImage && (
                              <IconButton
                                type="button"
                                className="ghost"
                                icon={Crop}
                                size={16}
                                label={`${slot.label || '복장'} 의상 이미지 크롭`}
                                disabled={saving}
                                onClick={() =>
                                  setCropping({
                                    kind: 'outfit',
                                    profileId: profile.id,
                                    outfitId: slot.id,
                                    title: `${slot.label || '복장'}: ${outfitImage.title}`,
                                    url: outfitImage.url,
                                    crop: slot.referenceCrop,
                                  })
                                }
                              />
                            )}
                            {(slot.referenceRef || slot.referenceImageId) && (
                              <IconButton
                                type="button"
                                className="ghost"
                                icon={Unlink}
                                size={16}
                                label={`${slot.label || '복장'} 의상 이미지 연결 해제`}
                                disabled={saving}
                                onClick={() =>
                                  editProfile(profile.id, {
                                    outfits: (profile.outfits ?? []).map((item) => {
                                      if (item.id !== slot.id) return item;
                                      const {
                                        referenceRef: _ref,
                                        referenceImageId: _shortId,
                                        referenceCrop: _crop,
                                        ...rest
                                      } = item;
                                      return rest;
                                    }),
                                  })
                                }
                              />
                            )}
                          </div>
                          <details className="illustration-outfit-parts-disclosure">
                            <summary>
                              {filledParts > 0
                                ? `부위별 태그 (${filledParts}/5 설정됨, 프레이밍 자동 필터)`
                                : '부위별 태그 설정 (프레이밍 자동 필터)'}
                            </summary>
                            <div className="illustration-outfit-parts-grid">
                              {OUTFIT_PARTS.map((part) => (
                                <label key={part}>
                                  <span>{OUTFIT_PART_LABELS[part].label}</span>
                                  <input
                                    type="text"
                                    maxLength={500}
                                    placeholder={OUTFIT_PART_LABELS[part].placeholder}
                                    value={slot.parts?.[part] ?? ''}
                                    disabled={saving}
                                    onChange={(event) => {
                                      const nextVal = event.target.value;
                                      editProfile(profile.id, {
                                        outfits: (profile.outfits ?? []).map((item) => {
                                          if (item.id !== slot.id) return item;
                                          const nextParts = { ...(item.parts ?? {}) };
                                          if (nextVal) nextParts[part] = nextVal;
                                          else delete nextParts[part];
                                          return {
                                            ...item,
                                            parts: Object.keys(nextParts).length
                                              ? nextParts
                                              : undefined,
                                          };
                                        }),
                                      });
                                    }}
                                  />
                                </label>
                              ))}
                            </div>
                          </details>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
              {(!inherited || profile.referenceRef) && (
                <div className="settings-row illustration-profile-reference">
                  <span className="settings-row-copy">{'참고 이미지 (선택)'}</span>
                  <span className="settings-row-control">
                    {inherited ? (
                      image && <img src={image.url} alt={image.title} loading="lazy" />
                    ) : (
                      <button
                        type="button"
                        className="secondary illustration-reference-picker"
                        aria-label={'참조 이미지 선택'}
                        disabled={saving || !loaded.candidates.length}
                        onClick={() => setPicking({ kind: 'profile', profileId: profile.id })}
                      >
                        {image ? (
                          <img src={image.url} alt={image.title} loading="lazy" />
                        ) : (
                          <ImagePlus size={20} aria-hidden="true" />
                        )}
                      </button>
                    )}
                    <span>
                      {image?.title ??
                        (profile.referenceRef ? '사용할 수 없는 이미지' : '이미지 없이 사용')}
                    </span>
                    {profile.referenceCrop && <Badge tone="accent">{'크롭됨'}</Badge>}
                    {!inherited && image && (
                      <IconButton
                        icon={Crop}
                        label={`${profile.name || '인물'} 참고 이미지 영역 크롭`}
                        disabled={saving}
                        onClick={() =>
                          setCropping({
                            kind: 'profile',
                            profileId: profile.id,
                            title: `${profile.name || '인물'}: ${image.title}`,
                            url: image.url,
                            crop: profile.referenceCrop,
                          })
                        }
                      />
                    )}
                    {!inherited && profile.referenceRef && (
                      <IconButton
                        icon={Unlink}
                        label={'이미지 연결 해제'}
                        disabled={saving}
                        onClick={() =>
                          editProfile(profile.id, {
                            referenceRef: undefined,
                            referenceCrop: undefined,
                          })
                        }
                      />
                    )}
                  </span>
                </div>
              )}
            </fieldset>
          );
        })}
        {hiddenProfileCount > 0 && (
          <div className="illustration-profiles-pagination">
            <button
              type="button"
              className="secondary"
              onClick={() => setVisibleProfileLimit((limit) => limit + PROFILE_PAGE_SIZE)}
            >
              {`더 보기 (${formatNumber(renderedProfiles.length)} / ${formatNumber(filteredProfiles.length)}명)`}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => setVisibleProfileLimit(filteredProfiles.length)}
            >
              {'전체 펼치기'}
            </button>
          </div>
        )}
        <button
          type="button"
          className="secondary illustration-profile-add"
          disabled={saving || profiles.length >= MAX_ILLUSTRATION_PROFILES}
          onClick={() => {
            setProfileSearch('');
            setProfileScope('all');
            setVisibleProfileLimit((limit) => Math.max(limit, profiles.length + 1));
            setProfiles((current) => [
              ...current,
              { id: crypto.randomUUID(), name: '', appearance: '' },
            ]);
            markDirty();
          }}
        >
          {'인물 추가'}
        </button>
      </div>
      <ImageChoiceDialog
        open={!!pickingProfile}
        images={loaded.candidates.map((item) => ({
          id: item.ref,
          title: item.title,
          url: item.url,
          disabled:
            picking?.kind === 'outfit'
              ? pickingProfile?.activeOutfitId === picking.outfitId && full(item.ref, 'outfit')
              : full(item.ref, 'character'),
        }))}
        selectedId={
          picking?.kind === 'outfit' ? pickingOutfit?.referenceRef : pickingProfile?.referenceRef
        }
        onChoose={(ref) => {
          if (!picking || !pickingProfile) return;
          if (picking.kind === 'outfit') {
            editProfile(pickingProfile.id, {
              outfits: (pickingProfile.outfits ?? []).map((slot) => {
                if (slot.id !== picking.outfitId) return slot;
                const { referenceCrop: _crop, referenceImageId: _shortId, ...rest } = slot;
                return { ...rest, referenceRef: ref };
              }),
            });
          } else {
            editProfile(pickingProfile.id, { referenceRef: ref, referenceCrop: undefined });
          }
        }}
        onClose={() => setPicking(null)}
      />
      <IllustrationCropDialog
        open={!!cropping}
        imageUrl={cropping?.url ?? ''}
        imageTitle={cropping?.title ?? ''}
        initialCrop={cropping?.crop}
        onApply={(nextCrop) => {
          if (!cropping) return;
          if (cropping.kind === 'reference') {
            setCrops((current) => ({ ...current, [cropping.ref]: nextCrop }));
            markDirty();
            return;
          }
          if (cropping.kind === 'profile') {
            editProfile(cropping.profileId, { referenceCrop: nextCrop });
            return;
          }
          const target = chatProfiles.find((item) => item.id === cropping.profileId);
          if (!target) return;
          editProfile(target.id, {
            outfits: (target.outfits ?? []).map((slot) => {
              if (slot.id !== cropping.outfitId) return slot;
              const { referenceCrop: _old, ...rest } = slot;
              return nextCrop ? { ...rest, referenceCrop: nextCrop } : rest;
            }),
          });
        }}
        onClose={() => setCropping(null)}
      />
      {(loaded.candidates.length > 0 || unavailable.length > 0) && (
        <div className="illustration-reference-heading">
          <h5>{'참고 이미지'}</h5>
          <small>
            {`직접 선택 ${formatNumber(selected.length)} / ${MAX_ILLUSTRATION_DIRECT_REFERENCES}, 인물과 착장 포함 ${formatNumber(activeEntries.size)} / ${MAX_ILLUSTRATION_ACTIVE_REFERENCES}`}
          </small>
        </div>
      )}
      {unavailable.map((item, index) => (
        <label className="settings-row" key={item.ref}>
          <span className="settings-row-copy">{`사용할 수 없는 참고 이미지 ${index + 1}`}</span>
          <select
            aria-label={`사용할 수 없는 참고 이미지 ${index + 1}`}
            value={linked.has(item.ref) ? 'character' : (roles[item.ref] ?? '')}
            disabled={saving || linked.has(item.ref)}
            onChange={(event) => {
              setRoles((current) => ({
                ...current,
                [item.ref]: event.target.value as IllustrationReferenceRole | '',
              }));
              markDirty();
            }}
          >
            <option value="">{'사용 안 함'}</option>
            <option value="character" disabled={item.role !== 'character'}>
              {'캐릭터 디자인'}
            </option>
            <option value="style" disabled={item.role !== 'style'}>
              {'그림체'}
            </option>
            <option value="outfit" disabled={item.role !== 'outfit'}>
              {'의상 (V5)'}
            </option>
          </select>
        </label>
      ))}
      <div className="asset-grid illustration-reference-options">
        {loaded.candidates.map((item) => {
          const role = linked.has(item.ref) ? 'character' : (roles[item.ref] ?? '');
          const refCrop = crops[item.ref];
          const canCrop = !!roles[item.ref] && !linked.has(item.ref);
          return (
            <figure key={item.ref}>
              <div className="illustration-reference-thumb">
                <img src={item.url} alt={item.title} loading="lazy" />
                {refCrop && !linked.has(item.ref) && (
                  <Badge className="illustration-crop-overlay">{'크롭됨'}</Badge>
                )}
              </div>
              <figcaption>{item.title}</figcaption>
              <div className="illustration-reference-card-controls">
                <select
                  aria-label={`${item.title} 참고 역할`}
                  value={role}
                  disabled={saving || linked.has(item.ref) || full(item.ref)}
                  onChange={(event) => {
                    const nextRole = event.target.value as IllustrationReferenceRole | '';
                    setRoles({
                      ...roles,
                      [item.ref]: nextRole,
                    });
                    if (!nextRole && crops[item.ref]) {
                      setCrops((current) => {
                        const next = { ...current };
                        delete next[item.ref];
                        return next;
                      });
                    }
                    markDirty();
                  }}
                >
                  <option value="">{'사용 안 함'}</option>
                  <option value="character">{'캐릭터 디자인'}</option>
                  <option value="style">{'그림체'}</option>
                  <option value="outfit">{'의상 (V5)'}</option>
                </select>
                {item.hasGenerationMeta && (
                  <IconButton
                    type="button"
                    className="secondary"
                    icon={FileSearch}
                    size={16}
                    label={`${item.title} 메타에서 외형 추출`}
                    disabled={saving || extracting}
                    onClick={() => {
                      void metaExtractAction.run(async () => {
                        setMessage(null);
                        const res = (await callEndpoint(illustrationEndpoints.inspectMetadata, {
                          chatId,
                          ref: item.ref,
                        })) as unknown as {
                          found: boolean;
                          profileDrafts: IllustrationCharacterProfile[];
                        };
                        if (!res.found || !res.profileDrafts.length) {
                          setMessage('이 이미지에서 추출할 외형 메타데이터를 찾지 못했어요.');
                          return;
                        }
                        setProfiles((current) => {
                          const existingNames = new Set(
                            current.map((entry) => illustrationProfileNameKey(entry.name))
                          );
                          const additions = res.profileDrafts.filter(
                            (entry) => !existingNames.has(illustrationProfileNameKey(entry.name))
                          );
                          return [...current, ...additions].slice(0, MAX_ILLUSTRATION_PROFILES);
                        });
                        markDirty();
                        setMessage(
                          `‘${item.title}’ 메타데이터에서 ${formatNumber(res.profileDrafts.length)}명의 외형 초안을 추출했어요. 확인 후 저장해 주세요.`
                        );
                      });
                    }}
                  />
                )}
                {canCrop && (
                  <IconButton
                    type="button"
                    className={refCrop ? 'primary' : 'secondary'}
                    icon={Crop}
                    size={16}
                    label={`${item.title} 영역 크롭`}
                    disabled={saving}
                    onClick={() =>
                      setCropping({
                        kind: 'reference',
                        ref: item.ref,
                        title: item.title,
                        url: item.url,
                        crop: refCrop,
                      })
                    }
                  />
                )}
              </div>
            </figure>
          );
        })}
      </div>
      {(loaded.candidates.length > 0 || profiles.length > 0 || dirty) && (
        <div className="form-actions settings-save-actions">
          <SaveButton
            type="button"
            label={'삽화 참고 저장'}
            aria-busy={saving}
            disabled={!dirty || saving}
            onClick={() => void save()}
          />
        </div>
      )}
      <TransientNotice content={message} />
    </section>
  );
}
