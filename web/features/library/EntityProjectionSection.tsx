import { Crop } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type {
  EntityIllustrationOutfit,
  EntityProjectionConfig,
} from '../../../core/narrative-entities.js';
import {
  packageImageBlobUrl,
  packageImageThumbnailUrl,
  type PackageImage,
} from '../../../core/package-images.js';
import { Badge } from '../../ui/Badge.js';
import { Chip } from '../../ui/Chip.js';
import { AddIcon, CheckIcon, CopyIcon, ImagesIcon } from '../../ui/ui-icons.js';
import { IllustrationCropDialog } from '../illustration/IllustrationCropDialog.js';
import { IllustrationGenderSelect } from '../illustration/IllustrationGenderSelect.js';
import { ImageChoiceDialog, type ImageChoice } from '../illustration/ImageChoiceDialog.js';

export function projectionBadges(projection: EntityProjectionConfig | undefined) {
  const hasTranslation = Boolean(
    projection?.translation?.sourceTerm?.trim() ||
      projection?.translation?.targetTerm?.trim() ||
      projection?.translation?.note?.trim() ||
      projection?.translation?.registerMd?.trim()
  );
  const hasIllustration = Boolean(projection?.illustration?.appearanceMd?.trim());
  const needsAppearance =
    !hasIllustration &&
    Boolean(
      projection?.illustration?.gender?.trim() ||
        projection?.illustration?.referenceImageId ||
        (projection?.illustration?.outfits?.length ?? 0) > 0
    );
  const hasStoryUi = Boolean((projection?.storyUi?.assetAliases?.length ?? 0) > 0);
  return { hasTranslation, hasIllustration, needsAppearance, hasStoryUi };
}

export function EntityProjectionSection({
  slug,
  projection,
  images,
  onChange,
}: {
  slug: string;
  projection: EntityProjectionConfig;
  images: readonly PackageImage[];
  onChange: (updater: (current: EntityProjectionConfig) => EntityProjectionConfig) => void;
}) {
  const badges = projectionBadges(projection);
  const [copiedAliasIdx, setCopiedAliasIdx] = useState<number | null>(null);
  const [croppingBase, setCroppingBase] = useState(false);
  const [croppingOutfitId, setCroppingOutfitId] = useState<string | null>(null);
  const [pickingImageTarget, setPickingImageTarget] = useState<
    { kind: 'base' } | { kind: 'outfit'; outfitId: string } | null
  >(null);
  const copyTimerRef = useRef<number | null>(null);
  const imagesById = useMemo(() => new Map(images.map((img) => [img.id, img])), [images]);
  const imageChoices = useMemo<ImageChoice[]>(
    () =>
      images.map((img) => ({
        id: img.id,
        title: img.title || img.id,
        description: img.description || undefined,
        url: packageImageThumbnailUrl(packageImageBlobUrl(img.blobHash)),
      })),
    [images]
  );
  const inlineEligibleImages = useMemo(
    () => images.filter((img) => img.allowedUse !== 'profile'),
    [images]
  );
  const refImage = projection.illustration?.referenceImageId
    ? imagesById.get(projection.illustration.referenceImageId)
    : undefined;
  const croppingOutfit = croppingOutfitId
    ? (projection.illustration?.outfits ?? []).find((item) => item.id === croppingOutfitId)
    : undefined;
  const croppingOutfitImage = croppingOutfit?.referenceImageId
    ? imagesById.get(croppingOutfit.referenceImageId)
    : undefined;

  async function copyAliasTag(index: number, tag: string) {
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(tag);
      setCopiedAliasIdx(index);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedAliasIdx(null), 1500);
    } catch {
      // Ignore clipboard failures
    }
  }

  return (
    <details
      className="entity-disclosure studio-disclosure"
      open={
        badges.hasTranslation ||
        badges.hasIllustration ||
        badges.needsAppearance ||
        badges.hasStoryUi
      }
    >
      <summary>
        <span>{'단일 원본 투영'}</span>
        <span className="entity-projection-summary">
          <Badge tone={badges.hasTranslation ? 'accent' : 'outline'}>{'번역'}</Badge>
          <Badge tone={badges.hasIllustration ? 'accent' : 'outline'}>{'삽화'}</Badge>
          <Badge tone={badges.hasStoryUi ? 'accent' : 'outline'}>{'에셋'}</Badge>
        </span>
      </summary>
      <div className="entity-disclosure-body">
        <p className="entity-helper-text">
          {'여기에서 한 번 정리한 정보가 번역 지침, 삽화 외형, 본문 에셋 별칭에 자동으로 연결돼요.'}
        </p>

        <details
          className="entity-projection-subdetails studio-disclosure"
          open={badges.hasTranslation}
        >
          <summary>
            <span>{'번역 투영'}</span>
            <Badge tone={badges.hasTranslation ? 'accent' : 'outline'}>
              {badges.hasTranslation ? '연결됨' : '미설정'}
            </Badge>
          </summary>
          <div className="entity-projection-subdetails-body">
            <div className="native-work-grid-2">
              <label>
                <span>{'원문 표기'}</span>
                <input
                  type="text"
                  maxLength={200}
                  placeholder="예: Seoha"
                  value={projection.translation?.sourceTerm ?? ''}
                  onChange={(event) =>
                    onChange((current) => ({
                      ...current,
                      translation: { ...current.translation, sourceTerm: event.target.value },
                    }))
                  }
                />
              </label>
              <label>
                <span>{'번역 표기'}</span>
                <input
                  type="text"
                  maxLength={200}
                  placeholder="예: 서하"
                  value={projection.translation?.targetTerm ?? ''}
                  onChange={(event) =>
                    onChange((current) => ({
                      ...current,
                      translation: { ...current.translation, targetTerm: event.target.value },
                    }))
                  }
                />
              </label>
            </div>
            <label>
              <span>{'번역 메모'}</span>
              <input
                type="text"
                maxLength={2000}
                placeholder="고유명사 처리나 문맥 참고"
                value={projection.translation?.note ?? ''}
                onChange={(event) =>
                  onChange((current) => ({
                    ...current,
                    translation: { ...current.translation, note: event.target.value },
                  }))
                }
              />
            </label>
            <label>
              <span>{'말투와 어조 지침'}</span>
              <textarea
                rows={3}
                placeholder="번역 시 유지할 존댓말, 어투 경향"
                value={projection.translation?.registerMd ?? ''}
                onChange={(event) =>
                  onChange((current) => ({
                    ...current,
                    translation: { ...current.translation, registerMd: event.target.value },
                  }))
                }
              />
            </label>
          </div>
        </details>

        <details
          className="entity-projection-subdetails studio-disclosure"
          open={badges.hasIllustration || badges.needsAppearance}
        >
          <summary>
            <span>{'삽화 투영'}</span>
            <Badge tone={badges.hasIllustration ? 'accent' : 'outline'}>
              {badges.hasIllustration
                ? '연결됨'
                : badges.needsAppearance
                  ? '외형 묘사 필요'
                  : '미설정'}
            </Badge>
          </summary>
          <div className="entity-projection-subdetails-body">
            <div className="native-work-grid-2">
              <label>
                <span>{'성별'}</span>
                <IllustrationGenderSelect
                  value={projection.illustration?.gender}
                  onChange={(gender) =>
                    onChange((current) => ({
                      ...current,
                      illustration: { ...current.illustration, gender: gender ?? '' },
                    }))
                  }
                />
              </label>
              <label>
                <span>{'참고 이미지'}</span>
                <select
                  value={projection.illustration?.referenceImageId ?? ''}
                  onChange={(event) => {
                    const refId = event.target.value;
                    onChange((current) => {
                      const nextIll = { ...(current.illustration ?? {}) };
                      if (refId) {
                        nextIll.referenceImageId = refId;
                      } else {
                        delete nextIll.referenceImageId;
                      }
                      delete nextIll.referenceCrop;
                      return { ...current, illustration: nextIll };
                    });
                  }}
                >
                  <option value="">{'선택 안 함'}</option>
                  {images.map((img) => (
                    <option key={img.id} value={img.id}>
                      {img.title}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {images.length > 0 && (
              <div className="entity-subcard-head">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setPickingImageTarget({ kind: 'base' })}
                >
                  <ImagesIcon size={14} aria-hidden="true" />
                  {refImage ? '썸네일로 변경' : '썸네일로 선택'}
                </button>
                {refImage && (
                  <>
                    <button
                      type="button"
                      className={projection.illustration?.referenceCrop ? 'primary' : 'secondary'}
                      onClick={() => setCroppingBase(true)}
                    >
                      <Crop size={14} aria-hidden="true" />
                      {projection.illustration?.referenceCrop
                        ? '크롭됨 (영역 변경)'
                        : '영역 크롭 (선택)'}
                    </button>
                    {projection.illustration?.referenceCrop && (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() =>
                          onChange((current) => {
                            const nextIll = { ...(current.illustration ?? {}) };
                            delete nextIll.referenceCrop;
                            return { ...current, illustration: nextIll };
                          })
                        }
                      >
                        {'크롭 해제'}
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            {refImage && (
              <div className="studio-inline-thumb-card">
                <img
                  src={packageImageThumbnailUrl(packageImageBlobUrl(refImage.blobHash))}
                  alt={refImage.title}
                  loading="lazy"
                />
                <div className="studio-inline-thumb-meta">
                  <strong>{refImage.title}</strong>
                  {refImage.description && <small>{refImage.description}</small>}
                </div>
              </div>
            )}
            <label>
              <span>{'외형 묘사'}</span>
              <textarea
                rows={3}
                placeholder="머리색, 눈동자, 인상, 체형 등 일관된 외형 특징"
                value={projection.illustration?.appearanceMd ?? ''}
                onChange={(event) =>
                  onChange((current) => ({
                    ...current,
                    illustration: { ...current.illustration, appearanceMd: event.target.value },
                  }))
                }
              />
            </label>
            {!badges.hasIllustration && (
              <p className="entity-helper-text">
                {'외형 묘사를 입력해야 삽화에 이 인물의 성별, 참고 이미지와 의상이 함께 반영돼요.'}
              </p>
            )}
            <div className="native-form-stack">
              <div className="entity-subcard-head">
                <span className="entity-helper-text">{'의상 프리셋'}</span>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    const nextOutfit: EntityIllustrationOutfit = {
                      id: `outfit-${crypto.randomUUID().slice(0, 8)}`,
                      name: '',
                      promptMd: '',
                    };
                    onChange((current) => ({
                      ...current,
                      illustration: {
                        ...current.illustration,
                        outfits: [...(current.illustration?.outfits ?? []), nextOutfit],
                      },
                    }));
                  }}
                >
                  <AddIcon size={14} aria-hidden="true" />
                  {'의상 추가'}
                </button>
              </div>
              {(projection.illustration?.outfits ?? []).map((outfit) => {
                const active = projection.illustration?.activeOutfitId === outfit.id;
                return (
                  <div key={outfit.id} className="entity-subcard">
                    <div className="entity-subcard-head">
                      <Chip
                        aria-pressed={active}
                        onClick={() =>
                          onChange((current) => {
                            const ill = { ...(current.illustration ?? {}) };
                            if (active) delete ill.activeOutfitId;
                            else ill.activeOutfitId = outfit.id;
                            return { ...current, illustration: ill };
                          })
                        }
                      >
                        {active ? '기본 의상' : '기본으로 지정'}
                      </Chip>
                      <button
                        type="button"
                        className="ghost"
                        onClick={() =>
                          onChange((current) => {
                            const ill = { ...(current.illustration ?? {}) };
                            ill.outfits = (ill.outfits ?? []).filter(
                              (item) => item.id !== outfit.id
                            );
                            if (ill.activeOutfitId === outfit.id) delete ill.activeOutfitId;
                            return { ...current, illustration: ill };
                          })
                        }
                      >
                        {'제거'}
                      </button>
                    </div>
                    <input
                      type="text"
                      placeholder="의상 이름 (예: 일상복)"
                      value={outfit.name}
                      onChange={(event) =>
                        onChange((current) => ({
                          ...current,
                          illustration: {
                            ...current.illustration,
                            outfits: (current.illustration?.outfits ?? []).map((item) =>
                              item.id === outfit.id ? { ...item, name: event.target.value } : item
                            ),
                          },
                        }))
                      }
                    />
                    <textarea
                      rows={2}
                      placeholder="의상 묘사"
                      value={outfit.promptMd}
                      onChange={(event) =>
                        onChange((current) => ({
                          ...current,
                          illustration: {
                            ...current.illustration,
                            outfits: (current.illustration?.outfits ?? []).map((item) =>
                              item.id === outfit.id
                                ? { ...item, promptMd: event.target.value }
                                : item
                            ),
                          },
                        }))
                      }
                    />
                    {images.length > 0 && (
                      <div className="studio-outfit-ref-row">
                        {outfit.referenceImageId && imagesById.get(outfit.referenceImageId) && (
                          <img
                            className="studio-mini-thumb"
                            src={packageImageThumbnailUrl(
                              packageImageBlobUrl(imagesById.get(outfit.referenceImageId)!.blobHash)
                            )}
                            alt={imagesById.get(outfit.referenceImageId)!.title}
                            loading="lazy"
                          />
                        )}
                        <label>
                          <span>{'의상 참고 이미지'}</span>
                          <select
                            value={outfit.referenceImageId ?? ''}
                            onChange={(event) => {
                              const refId = event.target.value;
                              onChange((current) => ({
                                ...current,
                                illustration: {
                                  ...current.illustration,
                                  outfits: (current.illustration?.outfits ?? []).map((item) => {
                                    if (item.id !== outfit.id) return item;
                                    const {
                                      referenceImageId: _prevRef,
                                      referenceCrop: _prevCrop,
                                      ...restItem
                                    } = item;
                                    return refId
                                      ? { ...restItem, referenceImageId: refId }
                                      : restItem;
                                  }),
                                },
                              }));
                            }}
                          >
                            <option value="">{'선택 안 함'}</option>
                            {images.map((img) => (
                              <option key={img.id} value={img.id}>
                                {img.title}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    )}
                    {images.length > 0 && (
                      <div className="entity-subcard-head">
                        <button
                          type="button"
                          className="secondary"
                          onClick={() =>
                            setPickingImageTarget({ kind: 'outfit', outfitId: outfit.id })
                          }
                        >
                          <ImagesIcon size={14} aria-hidden="true" />
                          {outfit.referenceImageId ? '의상 썸네일 변경' : '의상 썸네일 선택'}
                        </button>
                        {outfit.referenceImageId && imagesById.get(outfit.referenceImageId) && (
                          <>
                            <button
                              type="button"
                              className={outfit.referenceCrop ? 'primary' : 'secondary'}
                              onClick={() => setCroppingOutfitId(outfit.id)}
                            >
                              <Crop size={14} aria-hidden="true" />
                              {outfit.referenceCrop ? '크롭됨 (영역 변경)' : '영역 크롭 (선택)'}
                            </button>
                            {outfit.referenceCrop && (
                              <button
                                type="button"
                                className="ghost"
                                onClick={() =>
                                  onChange((current) => ({
                                    ...current,
                                    illustration: {
                                      ...current.illustration,
                                      outfits: (current.illustration?.outfits ?? []).map((item) => {
                                        if (item.id !== outfit.id) return item;
                                        const { referenceCrop: _crop, ...restItem } = item;
                                        return restItem;
                                      }),
                                    },
                                  }))
                                }
                              >
                                {'크롭 해제'}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </details>
        {croppingBase && refImage && (
          <IllustrationCropDialog
            open
            imageUrl={packageImageBlobUrl(refImage.blobHash)}
            imageTitle={refImage.title}
            initialCrop={projection.illustration?.referenceCrop}
            onApply={(crop) => {
              onChange((current) => {
                const nextIll = { ...(current.illustration ?? {}) };
                if (crop) nextIll.referenceCrop = crop;
                else delete nextIll.referenceCrop;
                return { ...current, illustration: nextIll };
              });
            }}
            onClose={() => setCroppingBase(false)}
          />
        )}
        <ImageChoiceDialog
          open={pickingImageTarget !== null}
          images={imageChoices}
          selectedId={
            pickingImageTarget?.kind === 'base'
              ? projection.illustration?.referenceImageId
              : pickingImageTarget?.kind === 'outfit'
                ? (projection.illustration?.outfits ?? []).find(
                    (item) => item.id === pickingImageTarget.outfitId
                  )?.referenceImageId
                : undefined
          }
          onChoose={(chosenId) => {
            if (!pickingImageTarget) return;
            if (pickingImageTarget.kind === 'base') {
              if (chosenId === projection.illustration?.referenceImageId) return;
              onChange((current) => {
                const nextIll = { ...(current.illustration ?? {}), referenceImageId: chosenId };
                delete nextIll.referenceCrop;
                return { ...current, illustration: nextIll };
              });
            } else {
              const targetOutfitId = pickingImageTarget.outfitId;
              const currentOutfit = (projection.illustration?.outfits ?? []).find(
                (item) => item.id === targetOutfitId
              );
              if (chosenId === currentOutfit?.referenceImageId) return;
              onChange((current) => ({
                ...current,
                illustration: {
                  ...current.illustration,
                  outfits: (current.illustration?.outfits ?? []).map((item) => {
                    if (item.id !== targetOutfitId) return item;
                    const { referenceCrop: _crop, ...restItem } = item;
                    return { ...restItem, referenceImageId: chosenId };
                  }),
                },
              }));
            }
          }}
          onClose={() => setPickingImageTarget(null)}
        />
        {croppingOutfit && croppingOutfitImage && (
          <IllustrationCropDialog
            open
            imageUrl={packageImageBlobUrl(croppingOutfitImage.blobHash)}
            imageTitle={croppingOutfitImage.title}
            initialCrop={croppingOutfit.referenceCrop}
            onApply={(crop) => {
              onChange((current) => ({
                ...current,
                illustration: {
                  ...current.illustration,
                  outfits: (current.illustration?.outfits ?? []).map((item) => {
                    if (item.id !== croppingOutfit.id) return item;
                    const { referenceCrop: _prev, ...restItem } = item;
                    return crop ? { ...restItem, referenceCrop: crop } : restItem;
                  }),
                },
              }));
            }}
            onClose={() => setCroppingOutfitId(null)}
          />
        )}

        <details
          className="entity-projection-subdetails studio-disclosure"
          open={badges.hasStoryUi}
        >
          <summary>
            <span>{'에셋 투영'}</span>
            <Badge tone={badges.hasStoryUi ? 'accent' : 'outline'}>
              {badges.hasStoryUi ? '연결됨' : '미설정'}
            </Badge>
          </summary>
          <div className="entity-projection-subdetails-body">
            {inlineEligibleImages.length === 0 ? (
              <p className="entity-helper-text">
                {
                  '에셋 탭에서 본문 사용이 허용된 이미지를 추가하면 여기서 별칭으로 연결할 수 있어요.'
                }
              </p>
            ) : (
              <>
                <div className="entity-subcard-head">
                  <span className="entity-helper-text">
                    {'본문에서 바로 쓸 이미지 별칭을 연결해요.'}
                  </span>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      onChange((current) => ({
                        ...current,
                        storyUi: {
                          assetAliases: [
                            ...(current.storyUi?.assetAliases ?? []),
                            { alias: '', imageId: inlineEligibleImages[0]!.id },
                          ],
                        },
                      }))
                    }
                  >
                    <AddIcon size={14} aria-hidden="true" />
                    {'별칭 추가'}
                  </button>
                </div>
                {(projection.storyUi?.assetAliases ?? []).map((entry, idx) => {
                  const matchedImg = imagesById.get(entry.imageId);
                  const aliasTag = entry.alias.trim()
                    ? `{{img::${slug || 'slug'}/${entry.alias.trim()}}}`
                    : '';
                  return (
                    <div key={`${entry.imageId}:${idx}`} className="studio-alias-entry">
                      <div className="entity-asset-alias-row studio-alias-row-thumb">
                        <span className="studio-alias-thumb" aria-hidden="true">
                          {matchedImg ? (
                            <img
                              src={packageImageThumbnailUrl(
                                packageImageBlobUrl(matchedImg.blobHash)
                              )}
                              alt=""
                              loading="lazy"
                            />
                          ) : null}
                        </span>
                        <input
                          type="text"
                          placeholder="별칭 (예: smile)"
                          value={entry.alias}
                          onChange={(event) =>
                            onChange((current) => ({
                              ...current,
                              storyUi: {
                                assetAliases: (current.storyUi?.assetAliases ?? []).map(
                                  (item, i) =>
                                    i === idx ? { ...item, alias: event.target.value } : item
                                ),
                              },
                            }))
                          }
                        />
                        <select
                          aria-label="연결 이미지"
                          value={entry.imageId}
                          onChange={(event) =>
                            onChange((current) => ({
                              ...current,
                              storyUi: {
                                assetAliases: (current.storyUi?.assetAliases ?? []).map(
                                  (item, i) =>
                                    i === idx ? { ...item, imageId: event.target.value } : item
                                ),
                              },
                            }))
                          }
                        >
                          {inlineEligibleImages.map((img) => (
                            <option key={img.id} value={img.id}>
                              {img.title}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="ghost"
                          onClick={() =>
                            onChange((current) => ({
                              ...current,
                              storyUi: {
                                assetAliases: (current.storyUi?.assetAliases ?? []).filter(
                                  (_, i) => i !== idx
                                ),
                              },
                            }))
                          }
                        >
                          {'제거'}
                        </button>
                      </div>
                      {aliasTag && (
                        <div className="studio-alias-tag-bar">
                          <span className="entity-mono-preview">{aliasTag}</span>
                          <button
                            type="button"
                            className="ghost studio-copy-inline"
                            onClick={() => void copyAliasTag(idx, aliasTag)}
                          >
                            {copiedAliasIdx === idx ? (
                              <CheckIcon size={12} aria-hidden="true" />
                            ) : (
                              <CopyIcon size={12} aria-hidden="true" />
                            )}
                            <span>{copiedAliasIdx === idx ? '복사됨' : '복사'}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </>
            )}
          </div>
        </details>
      </div>
    </details>
  );
}
