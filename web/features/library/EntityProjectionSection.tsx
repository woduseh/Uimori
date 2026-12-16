import { useMemo } from 'react';
import type {
  EntityIllustrationOutfit,
  EntityProjectionConfig,
} from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
import { Badge } from '../../ui/Badge.js';
import { Chip } from '../../ui/Chip.js';
import { AddIcon } from '../../ui/ui-icons.js';

export function projectionBadges(projection: EntityProjectionConfig | undefined) {
  const hasTranslation = Boolean(
    projection?.translation?.sourceTerm?.trim() ||
      projection?.translation?.targetTerm?.trim() ||
      projection?.translation?.note?.trim() ||
      projection?.translation?.registerMd?.trim()
  );
  const hasIllustration = Boolean(
    projection?.illustration?.appearanceMd?.trim() ||
      projection?.illustration?.gender?.trim() ||
      projection?.illustration?.referenceImageId ||
      (projection?.illustration?.outfits?.length ?? 0) > 0
  );
  const hasStoryUi = Boolean((projection?.storyUi?.assetAliases?.length ?? 0) > 0);
  return { hasTranslation, hasIllustration, hasStoryUi };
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
  const inlineEligibleImages = useMemo(
    () => images.filter((img) => img.allowedUse !== 'profile'),
    [images]
  );

  return (
    <details
      className="entity-disclosure"
      open={badges.hasTranslation || badges.hasIllustration || badges.hasStoryUi}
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

        <details className="entity-projection-subdetails" open={badges.hasTranslation}>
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

        <details className="entity-projection-subdetails" open={badges.hasIllustration}>
          <summary>
            <span>{'삽화 투영'}</span>
            <Badge tone={badges.hasIllustration ? 'accent' : 'outline'}>
              {badges.hasIllustration ? '연결됨' : '미설정'}
            </Badge>
          </summary>
          <div className="entity-projection-subdetails-body">
            <div className="native-work-grid-2">
              <label>
                <span>{'성별'}</span>
                <input
                  type="text"
                  maxLength={100}
                  placeholder="예: 여성, 남성"
                  value={projection.illustration?.gender ?? ''}
                  onChange={(event) =>
                    onChange((current) => ({
                      ...current,
                      illustration: { ...current.illustration, gender: event.target.value },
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
                      if (refId) nextIll.referenceImageId = refId;
                      else delete nextIll.referenceImageId;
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
                    )}
                    {outfit.referenceImageId && outfit.referenceCrop && (
                      <div className="entity-subcard-head">
                        <Badge tone="accent">{'크롭 영역 지정됨'}</Badge>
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
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </details>

        <details className="entity-projection-subdetails" open={badges.hasStoryUi}>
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
                {(projection.storyUi?.assetAliases ?? []).map((entry, idx) => (
                  <div key={`${entry.imageId}:${idx}`} className="native-form-stack">
                    <div className="entity-asset-alias-row">
                      <input
                        type="text"
                        placeholder="별칭 (예: smile)"
                        value={entry.alias}
                        onChange={(event) =>
                          onChange((current) => ({
                            ...current,
                            storyUi: {
                              assetAliases: (current.storyUi?.assetAliases ?? []).map((item, i) =>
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
                              assetAliases: (current.storyUi?.assetAliases ?? []).map((item, i) =>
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
                    {entry.alias.trim() && (
                      <span className="entity-mono-preview">
                        {`{{img::${slug || 'slug'}/${entry.alias.trim()}}}`}
                      </span>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
        </details>
      </div>
    </details>
  );
}
