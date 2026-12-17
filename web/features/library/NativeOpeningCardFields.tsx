import {
  NATIVE_OPENING_CARD_MAX_GROUP,
  NATIVE_OPENING_CARD_MAX_LANGUAGE,
  NATIVE_OPENING_CARD_MAX_ROUTE_ID,
  NATIVE_OPENING_CARD_MAX_SUMMARY,
  NATIVE_OPENING_CARD_MAX_TAGS,
  NATIVE_OPENING_CARD_MAX_TAG_LENGTH,
  type NativeOpening,
  type NativeOpeningCard,
} from '../../../core/native-work.js';
import {
  packageImageBlobUrl,
  packageImageThumbnailUrl,
  type PackageImage,
} from '../../../core/package-images.js';
import { Badge } from '../../ui/Badge.js';
import { Switch } from '../../ui/BooleanControls.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';

export function NativeOpeningCardFields({
  opening,
  images,
  onChangeCard,
}: {
  opening: NativeOpening;
  images: readonly PackageImage[];
  onChangeCard: (updater: (card: NativeOpeningCard) => NativeOpeningCard) => void;
}) {
  const card = opening.card;
  const hasCard = Boolean(card && Object.keys(card).length > 0);
  const coverImage = card?.coverImageId
    ? images.find((img) => img.id === card.coverImageId)
    : undefined;

  return (
    <details className="native-advanced" data-testid="opening-card-disclosure">
      <summary>
        {'갤러리 카드 설정'}
        {hasCard && (
          <Badge tone="accent" className="native-summary-badge">
            {'설정됨'}
          </Badge>
        )}
      </summary>
      <div className="entity-disclosure-body">
        <p className="entity-helper-text">
          {'카드 정보를 채우면 새 채팅과 첫 메시지 선택 화면에서 화보형 갤러리 카드로 보여줘요.'}
        </p>
        <div className="native-work-grid-2">
          <label>
            <span>{'시나리오 묶음 ID (routeId)'}</span>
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
            <span>{'시작문 언어 (language)'}</span>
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
            <span>{'그룹 분류 (group)'}</span>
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
              {images.map((image) => (
                <option key={image.id} value={image.id}>
                  {`${image.title} (${image.id})`}
                </option>
              ))}
            </select>
          </label>
        </div>
        {coverImage && (
          <div className="native-opening-cover-preview">
            <img
              src={packageImageThumbnailUrl(packageImageBlobUrl(coverImage.blobHash))}
              alt={coverImage.title}
            />
            <div className="native-opening-cover-meta">
              <strong>{coverImage.title}</strong>
              <small>{coverImage.id}</small>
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
            onChange={(tags) => {
              const cleaned = [...new Set(tags.map((item) => item.trim()).filter(Boolean))]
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
    </details>
  );
}
