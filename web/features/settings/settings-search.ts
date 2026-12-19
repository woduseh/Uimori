const separators = /[\s/\u00b7._,+()>›-]+/u;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
const compact = (text: string) => normalize(text).split(separators).join('');

export function hasSettingsSearch(query: string) {
  return !!compact(query);
}

// NFKC maps compatibility consonants (ㄱ) to leading jamo (ᄀ).
function contains(text: string, term: string) {
  if (text.includes(term)) return true;
  if (!/^[\u1100-\u1112]+$/u.test(term)) return false;
  return text
    .replace(/[가-힣]/gu, (syllable) =>
      String.fromCharCode(0x1100 + Math.floor((syllable.charCodeAt(0) - 0xac00) / 588))
    )
    .includes(term);
}

export function matchesSettingsSearch(value: string, query: string) {
  const text = compact(value);
  return normalize(query)
    .split(separators)
    .filter(Boolean)
    .every((term) => contains(text, term));
}

type Searchable = { label: string; aliases?: readonly string[]; path?: string };

export function searchSettings<T extends Searchable>(items: readonly T[], query: string): T[] {
  const words = normalize(query).split(separators).filter(Boolean);
  const phrase = words.join('');
  if (!phrase) return [];
  function rank(item: Searchable) {
    const label = compact(item.label);
    if (label === phrase) return 0;
    const aliases = item.aliases?.map(compact) ?? [];
    if (aliases.includes(phrase)) return 1;
    if (contains(label, phrase)) return 2;
    if (words.every((word) => contains(label, word))) return 3;
    if (aliases.some((alias) => contains(alias, phrase))) return 4;
    // A path can qualify a match, but should not return every child of a matching tab.
    const direct = (word: string) =>
      contains(label, word) || aliases.some((alias) => contains(alias, word));
    if (!words.some(direct)) return -1;
    const path = compact(item.path ?? '');
    return words.every((word) => direct(word) || contains(path, word)) ? 5 : -1;
  }
  return items
    .map((item) => ({ item, rank: rank(item) }))
    .filter((match) => match.rank >= 0)
    .sort((a, b) => a.rank - b.rank)
    .map((match) => match.item);
}
