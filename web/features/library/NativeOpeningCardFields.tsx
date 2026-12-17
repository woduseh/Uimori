import { useMemo, useState } from 'react';
import {
  isOpeningCoverImageAllowed,
  NATIVE_OPENING_CARD_MAX_GROUP,
  NATIVE_OPENING_CARD_MAX_LANGUAGE,
  NATIVE_OPENING_CARD_MAX_ROUTE_ID,
  NATIVE_OPENING_CARD_MAX_SUMMARY,
  NATIVE_OPENING_CARD_MAX_TAGS,
  NATIVE_OPENING_CARD_MAX_TAG_LENGTH,
  type NativeOpening,
  type NativeOpeningCard,
  type NativeVisualDefinition,
  type NativeWork,
} from '../../../core/native-work.js';
import { resolveOpeningCoverImage } from '../../../core/opening-gallery.js';
import {
  packageImageBlobUrl,
  packageImageThumbnailUrl,
  type PackageImage,
} from '../../../core/package-images.js';
import { Badge } from '../../ui/Badge.js';
import { Switch } from '../../ui/BooleanControls.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { FavoriteIcon, SearchIcon } from '../../ui/ui-icons.js';
import { OpeningCoverMedia } from './OpeningCoverMedia.js';

export function NativeOpeningCardFields({
  opening,
  images,
  portraitImageId,
  visuals,
  onChangeCard,
}: {
  opening: NativeOpening;
  images: readonly PackageImage[];
  portraitImageId?: string;
  visuals?: NativeVisualDefinition;
  onChangeCard: (updater: (card: NativeOpeningCard) => NativeOpeningCard) => void;
}) {
  const [coverSearch, setCoverSearch] = useState('');
  const card = opening.card;
  const hasCard = Boolean(card && Object.keys(card).length > 0);

  const previewCover = useMemo(
    () =>
      resolveOpeningCoverImage(
        {
          images: [...images],
          ...(portraitImageId ? { portraitImageId } : {}),
          ...(visuals ? { visuals } : {}),
        } as Pick<NativeWork, 'images' | 'portraitImageId'> & { visuals?: NativeVisualDefinition },
        opening
      ),
    [images, portraitImageId, visuals, opening]
  );

  const selectableImages = useMemo(
    () => images.filter((img) => isOpeningCoverImageAllowed({ portraitImageId, visuals }, img)),
    [images, portraitImageId, visuals]
  );

  const filteredImages = useMemo(() => {
    const q = coverSearch.trim().toLocaleLowerCase();
    if (!q) return selectableImages;
    return selectableImages.filter((img) =>
      `${img.title} ${img.id}`.toLocaleLowerCase().includes(q)
    );
  }, [selectableImages, coverSearch]);

  const tags = card?.tags ?? [];

  return (
    <details className="native-advanced studio-disclosure" data-testid="opening-card-disclosure">
      <summary>
        <span>{'갤러리 카드 설정'}</span>
        {hasCard && (
          <Badge tone="accent" className="native-summary-badge">
            {'설정됨'}
          </Badge>
        )}
      </summary>
      <div className="entity-disclosure-body studio-opening-card-editor">
        <div className="studio-opening-card-fields">
          <p className="entity-helper-text">
            {'카드 정보를 채우면 새 채팅과 첫 메시지 선택 화면에서 화보형 갤러리 카드로 보여줘요.'}
          </p>
          <div className="native-work-grid-2">
            <label>
              <span>{'시나리오 묶음 ID'}</span>
              <input
                type="text"
                maxLength={NATIVE_OPENING_CARD_MAX_ROUTE_ID}
                spellCheck={false}
                placeholder="예: ep01"
                value={card?.routeId ?? ''}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  onChangeCard((current) => ({ ...current, routeId: nextValue }));
                }}
              />
            </label>
            <label>
              <span>{'시작문 언어'}</span>
              <input
                type="text"
                maxLength={NATIVE_OPENING_CARD_MAX_LANGUAGE}
                list="native-opening-card-languages"
                spellCheck={false}
                placeholder="예: ko, en, ja"
                value={card?.language ?? ''}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  onChangeCard((current) => ({ ...current, language: nextValue }));
                }}
              />
              <datalist id="native-opening-card-languages">
                <option value="ko" />
                <option value="en" />
                <option value="ja" />
                <option value="zh" />
                <option value="zh-Hans" />
                <option value="zh-Hant" />
              </datalist>
            </label>
          </div>
          <div className="native-work-grid-2">
            <label>
              <span>{'그룹 분류'}</span>
              <input
                type="text"
                maxLength={NATIVE_OPENING_CARD_MAX_GROUP}
                placeholder="예: 일상, 특별한 날"
                value={card?.group ?? ''}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  onChangeCard((current) => ({ ...current, group: nextValue }));
                }}
              />
            </label>
            <label>
              <span>{'카드 커버 이미지'}</span>
              <select
                aria-label="카드 커버 이미지"
                value={card?.coverImageId ?? ''}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  onChangeCard((current) => ({ ...current, coverImageId: nextValue }));
                }}
              >
                <option value="">{'기본값 (대표 이미지 또는 타이포 카드)'}</option>
                {selectableImages.map((image) => (
                  <option key={image.id} value={image.id}>
                    {image.title || image.id}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {selectableImages.length > 0 && (
            <div className="studio-cover-picker">
              {selectableImages.length > 6 && (
                <div className="studio-search-box">
                  <SearchIcon size={14} aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="커버 이미지 검색"
                    placeholder="커버 이미지 이름으로 찾기"
                    value={coverSearch}
                    onChange={(event) => setCoverSearch(event.target.value)}
                  />
                </div>
              )}
              <div
                className="studio-cover-picker-grid"
                role="group"
                aria-label="커버 이미지 빠른 선택"
              >
                <button
                  type="button"
                  className="studio-cover-pick-tile"
                  aria-pressed={!card?.coverImageId}
                  onClick={() => onChangeCard((current) => ({ ...current, coverImageId: '' }))}
                >
                  <span className="studio-cover-pick-blank">{'기본'}</span>
                  <small>{'자동'}</small>
                </button>
                {filteredImages.slice(0, 24).map((image) => (
                  <button
                    key={image.id}
                    type="button"
                    className="studio-cover-pick-tile"
                    aria-pressed={card?.coverImageId === image.id}
                    onClick={() =>
                      onChangeCard((current) => ({ ...current, coverImageId: image.id }))
                    }
                  >
                    <OpeningCoverMedia
                      className="studio-cover-pick-media"
                      src={packageImageThumbnailUrl(packageImageBlobUrl(image.blobHash))}
                      alt={image.title}
                    />
                    <small>{image.title || image.id}</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          <label>
            <span>{'카드 요약'}</span>
            <textarea
              rows={2}
              maxLength={NATIVE_OPENING_CARD_MAX_SUMMARY}
              placeholder="원고를 열지 않고 볼 수 있는 1~2줄 소개를 적어 보세요."
              value={card?.summary ?? ''}
              onChange={(event) => {
                const nextValue = event.target.value;
                onChangeCard((current) => ({ ...current, summary: nextValue }));
              }}
            />
          </label>
          <label>
            <span>{`카드 태그 (최대 ${NATIVE_OPENING_CARD_MAX_TAGS}개)`}</span>
            <DelimitedListInput
              placeholder="예: 일상, 아침, 302호"
              value={card?.tags ?? []}
              onChange={(nextTags) => {
                const cleaned = [...new Set(nextTags.map((item) => item.trim()).filter(Boolean))]
                  .map((item) => item.slice(0, NATIVE_OPENING_CARD_MAX_TAG_LENGTH))
                  .slice(0, NATIVE_OPENING_CARD_MAX_TAGS);
                onChangeCard((current) => ({ ...current, tags: cleaned }));
              }}
            />
          </label>
          <label className="check native-work-switch-row">
            <span>{'추천 장면으로 표시'}</span>
            <Switch
              aria-label="추천 장면으로 표시"
              checked={card?.recommended === true}
              onChange={(event) =>
                onChangeCard((current) => ({ ...current, recommended: event.target.checked }))
              }
            />
          </label>
        </div>

        <div className="studio-opening-card-preview-col" aria-label="갤러리 카드 미리보기">
          <span className="studio-preview-kicker">{'카드 미리보기'}</span>
          <div className="opening-gallery-card studio-opening-card-preview">
            <div className="opening-gallery-cover">
              {previewCover ? (
                <OpeningCoverMedia src={previewCover.thumbnailUrl} alt={previewCover.alt} />
              ) : (
                <div className="opening-gallery-typo-cover" aria-hidden="true">
                  {card?.group && <span className="opening-gallery-typo-group">{card.group}</span>}
                  <span className="opening-gallery-typo-title">
                    {opening.title || '제목 없는 첫 장면'}
                  </span>
                </div>
              )}
              {card?.recommended && (
                <Badge tone="accent" className="opening-gallery-rec-badge">
                  <FavoriteIcon size={12} aria-hidden="true" />
                  {'추천'}
                </Badge>
              )}
            </div>
            <div className="opening-gallery-card-body">
              <span className="opening-gallery-card-title">
                {opening.title || '제목 없는 첫 장면'}
              </span>
              {card?.summary && (
                <span className="opening-gallery-card-summary">{card.summary}</span>
              )}
              {tags.length > 0 && (
                <div className="opening-gallery-card-meta">
                  {tags.slice(0, 4).map((tag) => (
                    <Badge key={tag} tone="neutral" className="opening-gallery-tag-badge">
                      {`#${tag}`}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </details>
  );
}
