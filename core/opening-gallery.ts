import { isOpeningCoverImageAllowed, type NativeOpening, type NativeWork } from './native-work.js';
import {
  PACKAGE_IMAGE_BANNER_WIDTH,
  packageImageBlobUrl,
  packageImageThumbnailUrl,
} from './package-images.js';

export type OpeningLanguageOption = {
  code: string;
  label: string;
};

export type ResolvedOpeningCover = {
  url: string;
  thumbnailUrl: string;
  alt: string;
  source: 'card' | 'portrait';
};

const LANGUAGE_LABELS: Record<string, string> = {
  ko: '한국어',
  'ko-kr': '한국어',
  kr: '한국어',
  en: 'English',
  'en-us': 'English',
  'en-gb': 'English',
  ja: '日本語',
  'ja-jp': '日本語',
  jp: '日本語',
  zh: '中文',
  'zh-cn': '简体中文',
  'zh-hans': '简体中文',
  'zh-tw': '繁體中文',
  'zh-hk': '繁體中文',
  'zh-hant': '繁體中文',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
};

export function normalizeOpeningLanguage(language?: string): string | null {
  if (!language) return null;
  const trimmed = language.trim().toLowerCase();
  return trimmed || null;
}

export function openingLanguageLabel(code: string): string {
  const normalized = code.trim().toLowerCase();
  return LANGUAGE_LABELS[normalized] ?? code.trim().toUpperCase();
}

export function visiblePickerOpenings(openings: readonly NativeOpening[]): NativeOpening[] {
  return openings.filter((opening) => !opening.hidden);
}

export function hasOpeningGalleryCards(
  openings: readonly NativeOpening[],
  options?: { allowSingle?: boolean }
): boolean {
  const visible = visiblePickerOpenings(openings);
  if (!options?.allowSingle && visible.length <= 1) return false;
  return visible.some(
    (opening) => opening.card !== undefined && Object.keys(opening.card).length > 0
  );
}

export function collectOpeningLanguages(
  openings: readonly NativeOpening[]
): OpeningLanguageOption[] {
  const seen = new Set<string>();
  const result: OpeningLanguageOption[] = [];
  for (const opening of openings) {
    const code = normalizeOpeningLanguage(opening.card?.language);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    result.push({ code, label: openingLanguageLabel(code) });
  }
  return result;
}

export function initialGalleryLanguage(
  openings: readonly NativeOpening[],
  selectedOpeningId: string
): string | null {
  const languages = collectOpeningLanguages(openings);
  if (languages.length <= 1) return null;
  if (selectedOpeningId) {
    const selected = openings.find((item) => item.id === selectedOpeningId);
    const selectedLang = normalizeOpeningLanguage(selected?.card?.language);
    if (selectedLang) return selectedLang;
  }
  return languages[0]?.code ?? null;
}

export function filterGalleryOpenings(
  openings: readonly NativeOpening[],
  options: { language: string | null; group: string | null }
): NativeOpening[] {
  const { language, group } = options;
  let filtered: readonly NativeOpening[] = openings;
  if (language) {
    const normalizedTarget = language.toLowerCase();
    const matchedRouteIds = new Set<string>();
    for (const opening of openings) {
      if (
        normalizeOpeningLanguage(opening.card?.language) === normalizedTarget &&
        opening.card?.routeId
      ) {
        matchedRouteIds.add(opening.card.routeId);
      }
    }
    filtered = openings.filter((opening) => {
      const openingLang = normalizeOpeningLanguage(opening.card?.language);
      if (openingLang !== null) return openingLang === normalizedTarget;
      return !(opening.card?.routeId && matchedRouteIds.has(opening.card.routeId));
    });
  }
  if (group) {
    filtered = filtered.filter((opening) => opening.card?.group === group);
  }
  return [...filtered];
}

export function collectOpeningGroups(
  openings: readonly NativeOpening[],
  activeLanguage: string | null
): string[] {
  const scoped = filterGalleryOpenings(openings, { language: activeLanguage, group: null });
  const seen = new Set<string>();
  const result: string[] = [];
  for (const opening of scoped) {
    const group = opening.card?.group?.trim();
    if (!group || seen.has(group)) continue;
    seen.add(group);
    result.push(group);
  }
  return result;
}

export function pickOpeningForLanguage(
  openings: readonly NativeOpening[],
  currentOpeningId: string,
  nextLanguage: string,
  activeGroup: string | null = null
): string {
  if (!currentOpeningId) return '';
  const targetLang = nextLanguage.trim().toLowerCase();
  const current = openings.find((item) => item.id === currentOpeningId);
  if (current?.card?.routeId) {
    const sameRoute = openings.find(
      (item) =>
        item.card?.routeId === current.card?.routeId &&
        normalizeOpeningLanguage(item.card?.language) === targetLang
    );
    if (sameRoute) return sameRoute.id;
  }
  const inGroup = activeGroup
    ? filterGalleryOpenings(openings, { language: targetLang, group: activeGroup })
    : [];
  const candidates = inGroup.length
    ? inGroup
    : filterGalleryOpenings(openings, { language: targetLang, group: null });
  const recommended = candidates.find((item) => item.card?.recommended);
  return recommended?.id ?? candidates[0]?.id ?? currentOpeningId;
}

export function pickRandomOpeningId(
  candidates: readonly NativeOpening[],
  currentOpeningId: string,
  random: () => number = Math.random
): string | null {
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0]!.id;
  const pool = candidates.filter((item) => item.id !== currentOpeningId);
  const source = pool.length ? pool : candidates;
  const rawIndex = Math.floor(random() * source.length);
  const index = Math.max(0, Math.min(source.length - 1, rawIndex));
  return source[index]!.id;
}

export function isPortraitCoverDimensions(naturalWidth: number, naturalHeight: number): boolean {
  return (
    Number.isFinite(naturalWidth) &&
    Number.isFinite(naturalHeight) &&
    naturalWidth > 0 &&
    naturalHeight > naturalWidth * 1.1
  );
}

export function resolveOpeningCoverImage(
  work: Pick<NativeWork, 'images' | 'portraitImageId'> & { visuals?: NativeWork['visuals'] },
  opening: Pick<NativeOpening, 'title' | 'card'>
): ResolvedOpeningCover | null {
  const coverId = opening.card?.coverImageId;
  if (coverId) {
    const image = work.images.find((item) => item.id === coverId);
    if (image && isOpeningCoverImageAllowed(work, image)) {
      const url = packageImageBlobUrl(image.blobHash);
      return {
        url,
        thumbnailUrl: packageImageThumbnailUrl(url, PACKAGE_IMAGE_BANNER_WIDTH),
        alt: image.title || opening.title,
        source: 'card',
      };
    }
  }
  if (work.portraitImageId) {
    const portrait = work.images.find(
      (item) =>
        item.id === work.portraitImageId &&
        item.allowedUse !== 'inline' &&
        isOpeningCoverImageAllowed(work, item)
    );
    if (portrait) {
      const url = packageImageBlobUrl(portrait.blobHash);
      return {
        url,
        thumbnailUrl: packageImageThumbnailUrl(url, PACKAGE_IMAGE_BANNER_WIDTH),
        alt: portrait.title || opening.title,
        source: 'portrait',
      };
    }
  }
  return null;
}
