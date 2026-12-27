import {
  type NativeOpeningStaging,
  type NativeOpeningCard,
  type NativeOpening,
  type NativeWork,
  NATIVE_WORK_MAX_OPENINGS,
  NATIVE_WORK_MAX_CAST_IDS,
  NATIVE_WORK_MAX_TAGS,
  NATIVE_OPENING_CARD_MAX_ROUTE_ID,
  NATIVE_OPENING_CARD_MAX_LANGUAGE,
  NATIVE_OPENING_CARD_MAX_GROUP,
  NATIVE_OPENING_CARD_MAX_SUMMARY,
  NATIVE_OPENING_CARD_MAX_TAGS,
  NATIVE_OPENING_CARD_MAX_TAG_LENGTH,
} from './native-work-model.js';
import {
  FORBIDDEN_IDS,
  fail,
  plainObject,
  validId,
  uniqueIdList,
  trimmedText,
  uniqueTagList,
} from './native-work-validation.js';
import { SOURCE_TEXT_MAX_CHARS } from './content-limits.js';

const SAFE_ROUTE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/u;
const LANGUAGE_TAG_PATTERN = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u;

export function validateNativeOpeningCard(value: unknown): NativeOpeningCard {
  const raw = plainObject(
    value,
    ['routeId', 'language', 'group', 'coverImageId', 'summary', 'tags', 'recommended'],
    'NATIVE_WORK_OPENING_CARD_FIELDS'
  );
  const card: NativeOpeningCard = {};
  if (raw.routeId !== undefined) {
    if (
      typeof raw.routeId !== 'string' ||
      raw.routeId.length > NATIVE_OPENING_CARD_MAX_ROUTE_ID ||
      !SAFE_ROUTE_ID_PATTERN.test(raw.routeId) ||
      FORBIDDEN_IDS.has(raw.routeId)
    ) {
      fail('NATIVE_WORK_OPENING_CARD_ROUTE_ID');
    }
    card.routeId = raw.routeId;
  }
  if (raw.language !== undefined) {
    if (
      typeof raw.language !== 'string' ||
      raw.language.length > NATIVE_OPENING_CARD_MAX_LANGUAGE ||
      !LANGUAGE_TAG_PATTERN.test(raw.language)
    ) {
      fail('NATIVE_WORK_OPENING_CARD_LANGUAGE');
    }
    card.language = raw.language;
  }
  if (raw.group !== undefined) {
    card.group = trimmedText(
      raw.group,
      NATIVE_OPENING_CARD_MAX_GROUP,
      'NATIVE_WORK_OPENING_CARD_GROUP'
    );
  }
  if (raw.coverImageId !== undefined) {
    card.coverImageId = validId(raw.coverImageId, 'NATIVE_WORK_OPENING_CARD_COVER_ID');
  }
  if (raw.summary !== undefined) {
    card.summary = trimmedText(
      raw.summary,
      NATIVE_OPENING_CARD_MAX_SUMMARY,
      'NATIVE_WORK_OPENING_CARD_SUMMARY'
    );
  }
  if (raw.tags !== undefined) {
    const tags = uniqueTagList(
      raw.tags,
      NATIVE_OPENING_CARD_MAX_TAGS,
      'NATIVE_WORK_OPENING_CARD_TAGS',
      NATIVE_OPENING_CARD_MAX_TAG_LENGTH
    );
    if (tags.length > 0) card.tags = tags;
  }
  if (raw.recommended !== undefined) {
    if (typeof raw.recommended !== 'boolean') fail('NATIVE_WORK_OPENING_CARD_RECOMMENDED');
    card.recommended = raw.recommended;
  }
  return card;
}

export function validateNativeOpeningStaging(value: unknown): NativeOpeningStaging {
  const raw = plainObject(
    value,
    ['focalEntityId', 'presentIds', 'absentIds', 'locationId', 'situationTags', 'activeThreadIds'],
    'NATIVE_WORK_OPENING_STAGING_FIELDS'
  );
  const staging: NativeOpeningStaging = {};
  if (raw.focalEntityId !== undefined)
    staging.focalEntityId = validId(raw.focalEntityId, 'NATIVE_WORK_STAGING_FOCAL_ID');
  if (raw.presentIds !== undefined)
    staging.presentIds = uniqueIdList(
      raw.presentIds,
      NATIVE_WORK_MAX_CAST_IDS,
      'NATIVE_WORK_STAGING_PRESENT'
    );
  if (raw.absentIds !== undefined)
    staging.absentIds = uniqueIdList(
      raw.absentIds,
      NATIVE_WORK_MAX_CAST_IDS,
      'NATIVE_WORK_STAGING_ABSENT'
    );
  if (raw.locationId !== undefined)
    staging.locationId = validId(raw.locationId, 'NATIVE_WORK_STAGING_LOCATION_ID');
  if (raw.situationTags !== undefined)
    staging.situationTags = uniqueTagList(
      raw.situationTags,
      NATIVE_WORK_MAX_TAGS,
      'NATIVE_WORK_STAGING_TAGS'
    );
  if (raw.activeThreadIds !== undefined)
    staging.activeThreadIds = uniqueIdList(
      raw.activeThreadIds,
      NATIVE_WORK_MAX_CAST_IDS,
      'NATIVE_WORK_STAGING_THREADS'
    );
  return staging;
}

export function validateWorkOpenings(
  entries: unknown,
  requestedDefault: unknown
): Pick<NativeWork, 'openings' | 'defaultOpeningId'> {
  if (!Array.isArray(entries) || entries.length > NATIVE_WORK_MAX_OPENINGS)
    fail('NATIVE_WORK_OPENINGS_LIMIT');
  const openingIds = new Set<string>();
  const routeLanguages = new Set<string>();
  const openings: NativeOpening[] = entries.map((item) => {
    const o = plainObject(
      item,
      ['id', 'title', 'textMd', 'staging', 'card', 'visualPresetId', 'hidden'],
      'NATIVE_WORK_OPENING_FIELDS'
    );
    const id = validId(o.id, 'NATIVE_WORK_OPENING_ID');
    if (openingIds.has(id)) fail('NATIVE_WORK_OPENING_DUPLICATE_ID');
    openingIds.add(id);
    if (typeof o.title !== 'string' || !o.title.trim() || o.title.length > 200)
      fail('NATIVE_WORK_OPENING_TITLE');
    if (typeof o.textMd !== 'string' || o.textMd.length > SOURCE_TEXT_MAX_CHARS)
      fail('NATIVE_WORK_OPENING_TEXT');
    if (o.hidden !== undefined && typeof o.hidden !== 'boolean') {
      fail('NATIVE_WORK_OPENING_HIDDEN');
    }
    const card = o.card !== undefined ? validateNativeOpeningCard(o.card) : undefined;
    if (card?.routeId !== undefined && card.language !== undefined) {
      const pairKey = `${card.routeId}\0${card.language.toLowerCase()}`;
      if (routeLanguages.has(pairKey)) fail('NATIVE_WORK_OPENING_ROUTE_LANGUAGE_DUPLICATE');
      routeLanguages.add(pairKey);
    }
    const visualPresetId =
      o.visualPresetId !== undefined
        ? validId(o.visualPresetId, 'NATIVE_WORK_OPENING_VISUAL_PRESET_ID')
        : undefined;
    return {
      id,
      title: o.title,
      textMd: o.textMd,
      ...(o.staging !== undefined ? { staging: validateNativeOpeningStaging(o.staging) } : {}),
      ...(card && Object.keys(card).length > 0 ? { card } : {}),
      ...(visualPresetId !== undefined ? { visualPresetId } : {}),
      ...(o.hidden === true ? { hidden: true } : {}),
    };
  });

  let defaultOpeningId: string | null | undefined;
  if (requestedDefault === null) {
    defaultOpeningId = null;
  } else if (requestedDefault !== undefined) {
    defaultOpeningId = validId(requestedDefault, 'NATIVE_WORK_DEFAULT_OPENING_ID');
    if (!openingIds.has(defaultOpeningId)) fail('NATIVE_WORK_DEFAULT_OPENING_REFERENCE');
  }
  return { openings, defaultOpeningId };
}

export function resolveDefaultNativeOpeningId(
  work: Pick<NativeWork, 'openings' | 'defaultOpeningId'>
): string | null {
  if (work.defaultOpeningId === null) return null;
  if (typeof work.defaultOpeningId === 'string') {
    if (work.openings.some((opening) => opening.id === work.defaultOpeningId)) {
      return work.defaultOpeningId;
    }
  }
  return work.openings.find((opening) => !opening.hidden)?.id ?? work.openings[0]?.id ?? null;
}
