import { useRef, useState, type ReactNode } from 'react';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
import {
  pruneNativeWorkImageId,
  type NativeOpening,
  type NativeOpeningCard,
  type NativeWork,
} from '../../../core/native-work.js';
import { PACKAGE_IMAGE_MIMES, type PackageImage } from '../../../core/package-images.js';
import { NATIVE_WORK_FORMAT } from '../../../core/product.js';
import type { NativeWorkContentEditModel } from '../../../core/resource-editing.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { Badge } from '../../ui/Badge.js';
import { Chip } from '../../ui/Chip.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  AddIcon,
  CloseIcon,
  DeleteIcon,
  EditIcon,
  ImagesIcon,
  UploadIcon,
} from '../../ui/ui-icons.js';
import { ContentAvatar } from './ContentAvatar.js';
import { StudioPanel } from './EditorStudio.js';
import { NativeOpeningCardFields } from './NativeOpeningCardFields.js';
import { NativeWorkControlsEditor } from './NativeWorkControlsEditor.js';
import { NativeWorkPolicySection } from './NativeWorkPolicySection.js';
import { NativeWorkPresentationEditor } from './NativeWorkPresentationEditor.js';
import { maxPackageImages, uploadPackageImage } from './package-image-upload.js';
import { TranslationGuideEditor } from '../story/TranslationGuideEditor.js';
import './native-editor.css';
import './narrative-studio.css';

function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

function NativeWorkPortraitEditor({
  contentId,
  revision,
  title,
  work,
  disabled,
  onChangeWork,
  onBusyChange,
  children,
}: {
  contentId: string;
  revision: number;
  title: string;
  work: NativeWork;
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
  onBusyChange: (busy: boolean) => void;
  children?: ReactNode;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadRef = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function uploadPortrait(file: File) {
    if (disabled || uploadRef.current) return;
    if (work.images.length >= maxPackageImages) {
      setError('작품 하나에 이미지를 더 추가할 수 없어요.');
      return;
    }
    const controller = new AbortController();
    uploadRef.current = controller;
    setBusy(true);
    setError(null);
    setNotice(null);
    onBusyChange(true);
    try {
      const image = await uploadPackageImage(file, controller.signal, 'profile');
      if (controller.signal.aborted) return;
      onChangeWork((current) => ({
        ...current,
        images: [...current.images, image],
        portraitImageId: image.id,
      }));
      setNotice('대표 이미지로 추가했어요.');
    } catch (caught) {
      if (!controller.signal.aborted) setError(toUiMessage(caught, '업로드하지 못했어요.'));
    } finally {
      uploadRef.current = null;
      setBusy(false);
      onBusyChange(false);
    }
  }

  return (
    <section className="package-portrait-editor" aria-label="대표 이미지 설정">
      <div className="package-portrait-media">
        <ContentAvatar
          className="package-portrait-avatar"
          content={{
            format: NATIVE_WORK_FORMAT,
            id: contentId,
            revision,
            title,
            description: '',
            kind: 'bot',
            work,
          }}
        />
        <ActionMenu
          label="대표 이미지 변경"
          icon={EditIcon}
          align="start"
          className="package-portrait-menu"
        >
          <div className="action-menu-group">
            <button
              type="button"
              disabled={disabled || busy}
              onClick={() => fileInput.current?.click()}
            >
              <UploadIcon size={18} aria-hidden="true" />
              {'이미지 업로드'}
            </button>
            {work.portraitImageId && (
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => {
                  onChangeWork((current) => {
                    const next = { ...current };
                    delete next.portraitImageId;
                    return next;
                  });
                  setNotice('대표 지정을 해제했어요.');
                }}
              >
                <CloseIcon size={18} aria-hidden="true" />
                {'대표 이미지 해제'}
              </button>
            )}
          </div>
        </ActionMenu>
      </div>
      <div className="package-portrait-identity">{children}</div>
      <input
        ref={fileInput}
        type="file"
        hidden
        accept={PACKAGE_IMAGE_MIMES.join(',')}
        aria-label="대표 이미지 업로드"
        disabled={disabled || busy}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void uploadPortrait(file);
        }}
      />
      {(busy || notice || error) && (
        <div className="package-portrait-status">
          {busy && <LoadingState presentation="inline" label="대표 이미지를 업로드하고 있어요…" />}
          {notice && <NoticeBanner>{notice}</NoticeBanner>}
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        </div>
      )}
    </section>
  );
}

export function NativeWorkFields({
  saved,
  value,
  entities,
  disabled,
  onChange,
  onPortraitBusy,
  overview,
}: {
  saved: { id: string; revision: number } | null;
  value: NativeWorkContentEditModel;
  entities: readonly NarrativeEntity[];
  disabled: boolean;
  onChange: (updater: (current: NativeWorkContentEditModel) => NativeWorkContentEditModel) => void;
  onPortraitBusy: (busy: boolean) => void;
  overview?: ReactNode;
}) {
  const [selectedOpeningId, setSelectedOpeningId] = useState<string>(
    () => value.work.openings[0]?.id ?? ''
  );
  const [assetBusy, setAssetBusy] = useState(false);
  const [assetError, setAssetError] = useState<string | null>(null);
  const assetFileInput = useRef<HTMLInputElement>(null);

  const work = value.work;
  const policy = work.defaultPolicy;
  const activeEntities = entities.filter((e) => !e.archived);
  const characters = activeEntities.filter((e) => e.kind === 'character');
  const locations = activeEntities.filter((e) => e.kind === 'location');

  const updateWork = (updater: (current: NativeWork) => NativeWork) => {
    onChange((current) => ({ ...current, work: updater(current.work) }));
  };

  const selectedOpening =
    work.openings.find((item) => item.id === selectedOpeningId) ?? work.openings[0] ?? null;

  function addOpening() {
    const id = `opening-${crypto.randomUUID().slice(0, 8)}`;
    const nextOpening: NativeOpening = {
      id,
      title: `첫 장면 ${work.openings.length + 1}`,
      textMd: '',
    };
    updateWork((current) => ({ ...current, openings: [...current.openings, nextOpening] }));
    setSelectedOpeningId(id);
  }

  function updateOpening(id: string, updater: (opening: NativeOpening) => NativeOpening) {
    updateWork((current) => ({
      ...current,
      openings: current.openings.map((item) => (item.id === id ? updater(item) : item)),
    }));
  }

  function updateOpeningCard(id: string, updater: (card: NativeOpeningCard) => NativeOpeningCard) {
    updateOpening(id, (current) => {
      const nextCard = updater({ ...(current.card ?? {}) });
      if (nextCard.routeId === '') delete nextCard.routeId;
      if (nextCard.language === '') delete nextCard.language;
      if (nextCard.group === '') delete nextCard.group;
      if (nextCard.coverImageId === '') delete nextCard.coverImageId;
      if (nextCard.summary === '') delete nextCard.summary;
      if (!nextCard.tags?.length) delete nextCard.tags;
      if (nextCard.recommended !== true) delete nextCard.recommended;
      if (Object.keys(nextCard).length === 0) {
        const { card: _removed, ...rest } = current;
        return rest;
      }
      return { ...current, card: nextCard };
    });
  }

  function removeOpening(id: string) {
    const remaining = work.openings.filter((item) => item.id !== id);
    updateWork((current) => {
      const next: NativeWork = {
        ...current,
        openings: current.openings.filter((item) => item.id !== id),
      };
      if (next.defaultOpeningId === id) delete next.defaultOpeningId;
      if (next.startSetup?.presets?.some((preset) => preset.openingId === id)) {
        next.startSetup = {
          ...next.startSetup,
          presets: next.startSetup.presets.map((preset) => {
            if (preset.openingId !== id) return preset;
            const { openingId: _removed, ...rest } = preset;
            return rest;
          }),
        };
      }
      return next;
    });
    setSelectedOpeningId(remaining[0]?.id ?? '');
  }

  async function uploadAssetFiles(files: FileList | null) {
    if (!files?.length || disabled || assetBusy) return;
    setAssetBusy(true);
    setAssetError(null);
    const controller = new AbortController();
    try {
      const uploaded: PackageImage[] = [];
      for (const file of Array.from(files)) {
        if (work.images.length + uploaded.length >= maxPackageImages) break;
        uploaded.push(await uploadPackageImage(file, controller.signal, 'both'));
      }
      if (uploaded.length) {
        updateWork((current) => ({ ...current, images: [...current.images, ...uploaded] }));
      }
    } catch (caught) {
      setAssetError(toUiMessage(caught, '이미지를 업로드하지 못했어요.'));
    } finally {
      setAssetBusy(false);
    }
  }

  function setPortraitFromAsset(imageId: string) {
    updateWork((current) => ({
      ...current,
      portraitImageId: imageId,
      images: current.images.map((img) =>
        img.id === imageId && img.allowedUse === 'inline' ? { ...img, allowedUse: 'both' } : img
      ),
    }));
  }

  function deleteAsset(imageId: string) {
    updateWork((current) => pruneNativeWorkImageId(current, imageId).work);
  }

  return (
    <div className="native-editor">
      <StudioPanel section="basic">
        <div className="native-section-body">
          <NativeWorkPortraitEditor
            contentId={saved?.id ?? 'new-work'}
            revision={saved?.revision ?? 1}
            title={value.title}
            work={work}
            disabled={disabled}
            onChangeWork={updateWork}
            onBusyChange={onPortraitBusy}
          >
            {overview}
          </NativeWorkPortraitEditor>

          <div className="native-form-stack">
            <label>
              <span>{'한 줄 소개'}</span>
              <input
                type="text"
                maxLength={500}
                placeholder="서재 목록에 표시할 짧은 소개를 적어 보세요."
                value={value.description}
                onChange={(event) =>
                  onChange((current) => ({ ...current, description: event.target.value }))
                }
              />
            </label>

            <label>
              <span>{'작품의 출발점'}</span>
              <textarea
                rows={5}
                placeholder="이야기가 시작되는 상황, 중심 갈등, 분위기를 자유롭게 적어 보세요."
                value={work.premiseMd}
                onChange={(event) =>
                  updateWork((current) => ({ ...current, premiseMd: event.target.value }))
                }
              />
            </label>

            <label>
              <span>{'세계관'}</span>
              <textarea
                rows={6}
                placeholder="배경, 시대상, 규칙 등 작품 전체의 전제를 자유로운 글로 정리해 보세요."
                value={work.worldMd}
                onChange={(event) =>
                  updateWork((current) => ({ ...current, worldMd: event.target.value }))
                }
              />
            </label>

            <NativeWorkPolicySection
              policy={policy}
              characters={characters}
              policyInheritance={work.policyInheritance}
              onChangeInheritance={(updater) =>
                updateWork((current) => {
                  const nextInheritance = updater(current.policyInheritance ?? {});
                  const next: NativeWork = { ...current };
                  if (Object.values(nextInheritance).some(Boolean)) {
                    next.policyInheritance = nextInheritance;
                  } else {
                    delete next.policyInheritance;
                  }
                  return next;
                })
              }
              onChangePolicy={(updater) =>
                updateWork((current) => ({
                  ...current,
                  defaultPolicy: updater(current.defaultPolicy),
                }))
              }
            />

            {activeEntities.length > 0 && (
              <details className="native-advanced">
                <summary>{'기본 주연과 장소'}</summary>
                <div className="entity-disclosure-body">
                  {characters.length > 0 && (
                    <>
                      <div className="native-form-stack">
                        <span className="entity-helper-text">{'주연 인물'}</span>
                        <div className="native-chip-picker">
                          {characters.map((entity) => {
                            const active = work.protagonistIds.includes(entity.id);
                            return (
                              <Chip
                                key={entity.id}
                                aria-pressed={active}
                                onClick={() =>
                                  updateWork((current) => ({
                                    ...current,
                                    protagonistIds: toggleId(current.protagonistIds, entity.id),
                                  }))
                                }
                              >
                                {entity.name}
                              </Chip>
                            );
                          })}
                        </div>
                      </div>
                      <div className="native-form-stack">
                        <span className="entity-helper-text">{'기본 등장 인물'}</span>
                        <div className="native-chip-picker">
                          {characters.map((entity) => {
                            const active = work.defaultCastIds.includes(entity.id);
                            return (
                              <Chip
                                key={entity.id}
                                aria-pressed={active}
                                onClick={() =>
                                  updateWork((current) => ({
                                    ...current,
                                    defaultCastIds: toggleId(current.defaultCastIds, entity.id),
                                  }))
                                }
                              >
                                {entity.name}
                              </Chip>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  )}
                  {locations.length > 0 && (
                    <label>
                      <span>{'기본 장소'}</span>
                      <select
                        value={work.defaultLocationId ?? ''}
                        onChange={(event) => {
                          const nextLocation = event.target.value;
                          updateWork((current) => {
                            const next = { ...current };
                            if (nextLocation) next.defaultLocationId = nextLocation;
                            else delete next.defaultLocationId;
                            return next;
                          });
                        }}
                      >
                        <option value="">{'지정 안 함'}</option>
                        {locations.map((entity) => (
                          <option key={entity.id} value={entity.id}>
                            {entity.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              </details>
            )}

            <details className="native-advanced" data-testid="native-work-translation-disclosure">
              <summary>{'번역 지침'}</summary>
              <div className="entity-disclosure-body">
                <p className="entity-helper-text">
                  {
                    '작품 전체의 번역 문체 지침과 인물 외 고유명사 표기를 함께 관리해요. 인물별 번역 투영과 자동으로 합쳐져요.'
                  }
                </p>
                <TranslationGuideEditor
                  value={{
                    instructions: work.translationInstructionsMd ?? '',
                    terms: work.extraTranslationTerms ?? [],
                  }}
                  onChange={(guide) =>
                    updateWork((current) => {
                      const next: NativeWork = { ...current };
                      if (guide.instructions) next.translationInstructionsMd = guide.instructions;
                      else delete next.translationInstructionsMd;
                      if (guide.terms.length) next.extraTranslationTerms = guide.terms;
                      else delete next.extraTranslationTerms;
                      return next;
                    })
                  }
                />
              </div>
            </details>
          </div>
        </div>
      </StudioPanel>

      <StudioPanel section="openings">
        <div className="native-openings-default-bar">
          <label>
            <span>{'기본 첫 장면'}</span>
            <select
              aria-label="기본 첫 장면"
              value={work.defaultOpeningId === null ? '__none__' : (work.defaultOpeningId ?? '')}
              onChange={(event) => {
                const raw = event.target.value;
                updateWork((current) => {
                  const next: NativeWork = { ...current };
                  if (raw === '') delete next.defaultOpeningId;
                  else if (raw === '__none__') next.defaultOpeningId = null;
                  else next.defaultOpeningId = raw;
                  return next;
                });
              }}
            >
              <option value="">{'첫 번째 장면 자동 선택'}</option>
              <option value="__none__">{'첫 메시지 없이 시작'}</option>
              {work.openings.map((opening) => (
                <option key={opening.id} value={opening.id}>
                  {opening.title || opening.id}
                </option>
              ))}
            </select>
          </label>
        </div>

        {work.openings.length === 0 ? (
          <div className="native-section-body">
            <EmptyState
              className="native-empty"
              title="등록한 첫 장면이 없어요"
              actions={
                <button type="button" className="primary" onClick={addOpening}>
                  <AddIcon size={18} aria-hidden="true" />
                  {'첫 장면 추가'}
                </button>
              }
            >
              {
                '첫 장면 없이도 바로 입력으로 이야기를 시작할 수 있어요. 원하는 오프닝을 여러 개 등록해 둘 수도 있어요.'
              }
            </EmptyState>
          </div>
        ) : (
          <div className="native-editor-split">
            <div className="native-item-list">
              <div className="native-list-heading">
                <strong>{'첫 장면'}</strong>
                <button type="button" className="secondary" onClick={addOpening}>
                  <AddIcon size={16} aria-hidden="true" />
                  {'추가'}
                </button>
              </div>
              {work.openings.map((opening) => (
                <button
                  key={opening.id}
                  type="button"
                  aria-current={selectedOpening?.id === opening.id ? 'true' : undefined}
                  onClick={() => setSelectedOpeningId(opening.id)}
                >
                  <span className="native-opening-row-head">
                    <span>{opening.title || '제목 없음'}</span>
                    {(work.defaultOpeningId === opening.id ||
                      opening.card?.language ||
                      opening.card?.recommended) && (
                      <span className="native-opening-row-badges">
                        {work.defaultOpeningId === opening.id && (
                          <Badge tone="accent">{'기본'}</Badge>
                        )}
                        {opening.card?.language && (
                          <Badge tone="outline">{opening.card.language}</Badge>
                        )}
                        {opening.card?.recommended && <Badge tone="neutral">{'추천'}</Badge>}
                      </span>
                    )}
                  </span>
                  <small>
                    {opening.textMd.trim()
                      ? `${opening.textMd.trim().slice(0, 36)}…`
                      : '본문 비어 있음'}
                  </small>
                </button>
              ))}
            </div>

            {selectedOpening && (
              <div className="native-item-detail">
                <div className="native-detail-heading">
                  <h3>{selectedOpening.title || '첫 장면'}</h3>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => removeOpening(selectedOpening.id)}
                  >
                    <DeleteIcon size={16} aria-hidden="true" />
                    {'삭제'}
                  </button>
                </div>
                <label>
                  <span>{'제목'}</span>
                  <input
                    type="text"
                    maxLength={200}
                    value={selectedOpening.title}
                    onChange={(event) =>
                      updateOpening(selectedOpening.id, (current) => ({
                        ...current,
                        title: event.target.value,
                      }))
                    }
                  />
                </label>
                <label>
                  <span>{'본문'}</span>
                  <textarea
                    className="native-main-text"
                    value={selectedOpening.textMd}
                    placeholder="이야기의 첫 장면을 자유롭게 작성해 보세요."
                    onChange={(event) =>
                      updateOpening(selectedOpening.id, (current) => ({
                        ...current,
                        textMd: event.target.value,
                      }))
                    }
                  />
                </label>

                <NativeOpeningCardFields
                  opening={selectedOpening}
                  images={work.images}
                  onChangeCard={(updater) => updateOpeningCard(selectedOpening.id, updater)}
                />

                {activeEntities.length > 0 && (
                  <details className="native-advanced">
                    <summary>{'첫 장면 연출 설정 (선택)'}</summary>
                    <div className="entity-disclosure-body">
                      {characters.length > 0 && (
                        <>
                          <label>
                            <span>{'초점 인물'}</span>
                            <select
                              value={selectedOpening.staging?.focalEntityId ?? ''}
                              onChange={(event) => {
                                const focalId = event.target.value;
                                updateOpening(selectedOpening.id, (current) => {
                                  const staging = { ...(current.staging ?? {}) };
                                  if (focalId) staging.focalEntityId = focalId;
                                  else delete staging.focalEntityId;
                                  return { ...current, staging };
                                });
                              }}
                            >
                              <option value="">{'자동'}</option>
                              {characters.map((entity) => (
                                <option key={entity.id} value={entity.id}>
                                  {entity.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <div className="native-form-stack">
                            <span className="entity-helper-text">{'함께 있는 인물'}</span>
                            <div className="native-chip-picker">
                              {characters.map((entity) => {
                                const present = (
                                  selectedOpening.staging?.presentIds ?? []
                                ).includes(entity.id);
                                return (
                                  <Chip
                                    key={entity.id}
                                    aria-pressed={present}
                                    onClick={() =>
                                      updateOpening(selectedOpening.id, (current) => {
                                        const staging = { ...(current.staging ?? {}) };
                                        const nextPresent = toggleId(
                                          staging.presentIds ?? [],
                                          entity.id
                                        );
                                        if (nextPresent.length) staging.presentIds = nextPresent;
                                        else delete staging.presentIds;
                                        if (staging.absentIds?.includes(entity.id)) {
                                          const nextAbsent = staging.absentIds.filter(
                                            (item) => item !== entity.id
                                          );
                                          if (nextAbsent.length) staging.absentIds = nextAbsent;
                                          else delete staging.absentIds;
                                        }
                                        return { ...current, staging };
                                      })
                                    }
                                  >
                                    {entity.name}
                                  </Chip>
                                );
                              })}
                            </div>
                          </div>
                          <div className="native-form-stack">
                            <span className="entity-helper-text">{'부재 인물'}</span>
                            <div className="native-chip-picker">
                              {characters.map((entity) => {
                                const absent = (selectedOpening.staging?.absentIds ?? []).includes(
                                  entity.id
                                );
                                return (
                                  <Chip
                                    key={entity.id}
                                    aria-pressed={absent}
                                    onClick={() =>
                                      updateOpening(selectedOpening.id, (current) => {
                                        const staging = { ...(current.staging ?? {}) };
                                        const nextAbsent = toggleId(
                                          staging.absentIds ?? [],
                                          entity.id
                                        );
                                        if (nextAbsent.length) staging.absentIds = nextAbsent;
                                        else delete staging.absentIds;
                                        if (staging.presentIds?.includes(entity.id)) {
                                          const nextPresent = staging.presentIds.filter(
                                            (item) => item !== entity.id
                                          );
                                          if (nextPresent.length) staging.presentIds = nextPresent;
                                          else delete staging.presentIds;
                                        }
                                        return { ...current, staging };
                                      })
                                    }
                                  >
                                    {entity.name}
                                  </Chip>
                                );
                              })}
                            </div>
                          </div>
                        </>
                      )}
                      {locations.length > 0 && (
                        <label>
                          <span>{'장소'}</span>
                          <select
                            value={selectedOpening.staging?.locationId ?? ''}
                            onChange={(event) => {
                              const locId = event.target.value;
                              updateOpening(selectedOpening.id, (current) => {
                                const staging = { ...(current.staging ?? {}) };
                                if (locId) staging.locationId = locId;
                                else delete staging.locationId;
                                return { ...current, staging };
                              });
                            }}
                          >
                            <option value="">{'지정 안 함'}</option>
                            {locations.map((entity) => (
                              <option key={entity.id} value={entity.id}>
                                {entity.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <label>
                        <span>{'상황 태그'}</span>
                        <DelimitedListInput
                          placeholder="예: 비 오는 밤, 첫 만남"
                          value={selectedOpening.staging?.situationTags ?? []}
                          onChange={(tags) =>
                            updateOpening(selectedOpening.id, (current) => {
                              const staging = { ...(current.staging ?? {}) };
                              if (tags.length) staging.situationTags = tags;
                              else delete staging.situationTags;
                              return { ...current, staging };
                            })
                          }
                        />
                      </label>
                    </div>
                  </details>
                )}
              </div>
            )}
          </div>
        )}
      </StudioPanel>

      <StudioPanel section="controls">
        <NativeWorkControlsEditor work={work} disabled={disabled} onChangeWork={updateWork} />
      </StudioPanel>

      <StudioPanel section="presentation">
        <NativeWorkPresentationEditor work={work} disabled={disabled} onChangeWork={updateWork} />
      </StudioPanel>

      <StudioPanel section="assets">
        <div className="native-section-body">
          <div className="native-work-assets-toolbar">
            <div>
              <h3>{'작품 에셋'}</h3>
              <p className="entity-helper-text">
                {
                  '대표 이미지나 인물별 삽화 참고, 본문 에셋 별칭에 연결할 이미지를 관리할 수 있어요.'
                }
              </p>
            </div>
            <button
              type="button"
              className="secondary"
              disabled={disabled || assetBusy}
              onClick={() => assetFileInput.current?.click()}
            >
              <UploadIcon size={18} aria-hidden="true" />
              {assetBusy ? '업로드 중…' : '이미지 추가'}
            </button>
            <input
              ref={assetFileInput}
              type="file"
              hidden
              multiple
              accept={PACKAGE_IMAGE_MIMES.join(',')}
              aria-label="작품 이미지 추가"
              onChange={(event) => {
                void uploadAssetFiles(event.target.files);
                event.target.value = '';
              }}
            />
          </div>
          {assetError && <NoticeBanner tone="error">{assetError}</NoticeBanner>}
          {work.images.length === 0 ? (
            <EmptyState
              className="native-empty"
              title="등록한 이미지가 없어요"
              actions={
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled || assetBusy}
                  onClick={() => assetFileInput.current?.click()}
                >
                  <ImagesIcon size={18} aria-hidden="true" />
                  {'이미지 업로드'}
                </button>
              }
            >
              {'대표 이미지나 본문 장면에 쓸 이미지를 추가해 보세요.'}
            </EmptyState>
          ) : (
            <div className="native-work-asset-grid">
              {work.images.map((image) => {
                const isPortrait = work.portraitImageId === image.id;
                return (
                  <article key={image.id} className="native-work-asset-card">
                    <div className="native-work-asset-thumb">
                      <img
                        src={`/api/package-image-blobs/${image.blobHash}`}
                        alt={image.title}
                        loading="lazy"
                      />
                    </div>
                    <label>
                      <span>{'이름'}</span>
                      <input
                        type="text"
                        maxLength={200}
                        value={image.title}
                        onChange={(event) =>
                          updateWork((current) => ({
                            ...current,
                            images: current.images.map((img) =>
                              img.id === image.id ? { ...img, title: event.target.value } : img
                            ),
                          }))
                        }
                      />
                    </label>
                    <label>
                      <span>{'설명'}</span>
                      <input
                        type="text"
                        maxLength={2000}
                        value={image.description}
                        placeholder="선택 입력"
                        onChange={(event) =>
                          updateWork((current) => ({
                            ...current,
                            images: current.images.map((img) =>
                              img.id === image.id
                                ? { ...img, description: event.target.value }
                                : img
                            ),
                          }))
                        }
                      />
                    </label>
                    <label>
                      <span>{'사용 위치'}</span>
                      <select
                        value={image.allowedUse}
                        onChange={(event) => {
                          const allowedUse = event.target.value as PackageImage['allowedUse'];
                          updateWork((current) => {
                            const next: NativeWork = {
                              ...current,
                              images: current.images.map((img) =>
                                img.id === image.id ? { ...img, allowedUse } : img
                              ),
                            };
                            if (allowedUse === 'inline' && next.portraitImageId === image.id) {
                              delete next.portraitImageId;
                            }
                            return next;
                          });
                        }}
                      >
                        <option value="profile">{'대표 이미지 전용'}</option>
                        <option value="inline">{'본문 전용'}</option>
                        <option value="both">{'대표 이미지와 본문'}</option>
                      </select>
                    </label>
                    <div className="native-work-asset-actions">
                      {isPortrait ? (
                        <Badge tone="accent">{'대표 이미지'}</Badge>
                      ) : (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setPortraitFromAsset(image.id)}
                        >
                          {'대표로 지정'}
                        </button>
                      )}
                      <button type="button" className="ghost" onClick={() => deleteAsset(image.id)}>
                        <DeleteIcon size={16} aria-hidden="true" />
                        {'삭제'}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </StudioPanel>
    </div>
  );
}
