export type ImageNameTree = string[] | { [part: string]: ImageNameTree };

export type FactoredImageNameAxis = string[] | FactoredImageNameCatalog;
export type FactoredImageNameCatalog = {
  groups: { prefix: FactoredImageNameAxis; suffix: FactoredImageNameAxis }[];
  extra?: string[];
};
export type CompressedImageNames =
  | { kind: 'flat'; items: string[] }
  | { kind: 'factored'; catalog: FactoredImageNameCatalog }
  | { kind: 'tree'; tree: ImageNameTree };

export const IMAGE_NAME_TREE_MINIMUM = 100;
export const FACTORED_IMAGE_NAME_MINIMUM = 16;
const CARD_WORD_COVERAGE = 0.95;
const MAX_FACTOR_DEPTH = 2;
const MAX_FACTOR_GROUPS = 24;
const MAX_SPLITS_PER_NAME = 16;
const MAX_INTERSECTION_SEEDS = 32;
const MAX_CANDIDATE_SUFS = 96;
const MIN_FACTOR_CHAR_SAVINGS = 80;
const TRAILING_IMAGE_EXT_RE = /^(.*?)(\.(?:webp|png|jpg|jpeg|gif|avif))$/iu;
const DELIMITER_RUN_RE = /^[_\-. ]+$/u;
const PART_SPLIT_RE = /[_\-. ]+|[^_\-. ]+/gu;
const CAMEL_CASE_RE = /[A-Z]?[a-z0-9]+|[A-Z]+(?=[A-Z][a-z]|$)/gu;

const nameWords = (name: string) => name.toLowerCase().match(/[^_\-. ]+/gu) ?? [];

export function cardDefinesImageNames(names: readonly string[], cardText: string): boolean {
  const words = new Set(names.flatMap(nameWords));
  if (!words.size) return false;
  const text = cardText.toLowerCase();
  let missing = 0;
  for (const word of words) if (!text.includes(word)) missing++;
  return missing <= words.size * (1 - CARD_WORD_COVERAGE);
}

type Node = { children: Map<string, Node>; end: boolean };

function serialize(node: Node): ImageNameTree {
  const endings: string[] = node.end ? [''] : [];
  const branches: { [part: string]: ImageNameTree } = {};
  for (let [part, child] of node.children) {
    while (!child.end && child.children.size === 1) {
      const [nextPart, next] = [...child.children][0];
      part += nextPart;
      child = next;
    }
    if (child.children.size) branches[part] = serialize(child);
    else endings.push(part);
  }
  if (!Object.keys(branches).length) return endings;
  return endings.length ? { ...branches, '': endings } : branches;
}

export function imageNameTree(names: readonly string[]): ImageNameTree {
  const root: Node = { children: new Map(), end: false };
  for (const name of names) {
    let node = root;
    for (const part of name.match(/[^_\-. ]+[_\-. ]*|[_\-. ]+/gu) ?? []) {
      let child = node.children.get(part);
      if (!child) {
        child = { children: new Map(), end: false };
        node.children.set(part, child);
      }
      node = child;
    }
    node.end = true;
  }
  return serialize(root);
}

export function tokenizeAssetName(name: string): string[] {
  const extMatch = TRAILING_IMAGE_EXT_RE.exec(name);
  const stem = extMatch ? extMatch[1]! : name;
  const ext = extMatch ? extMatch[2]! : '';
  let parts = stem.match(PART_SPLIT_RE) ?? (stem ? [stem] : []);
  if (parts.length === 1 && !DELIMITER_RUN_RE.test(parts[0]!)) {
    const camel = stem.match(CAMEL_CASE_RE);
    if (camel && camel.length > 1 && camel.join('') === stem) parts = camel;
  }
  return ext ? [...parts, ext] : parts;
}

function splitBoundaries(name: string): [string, string][] {
  const parts = tokenizeAssetName(name);
  if (parts.length < 2) return [];
  const splits: [string, string][] = [];
  let acc = '';
  for (let i = 0; i < parts.length - 1; i++) {
    acc += parts[i]!;
    const currentIsDelim = DELIMITER_RUN_RE.test(parts[i]!);
    const nextIsDelim = DELIMITER_RUN_RE.test(parts[i + 1]!);
    if (currentIsDelim || !nextIsDelim) {
      const suffix = parts.slice(i + 1).join('');
      if (acc && suffix) {
        splits.push([acc, suffix]);
        if (splits.length >= MAX_SPLITS_PER_NAME) break;
      }
    }
  }
  return splits;
}

function isSubset(subset: readonly string[], superset: ReadonlySet<string>): boolean {
  if (subset.length > superset.size) return false;
  for (const item of subset) if (!superset.has(item)) return false;
  return true;
}

function factorAxis(names: readonly string[], depth: number): FactoredImageNameAxis {
  const unique = [...new Set(names)].sort();
  if (unique.length < 6 || depth > MAX_FACTOR_DEPTH) return unique;

  const remaining = new Set(unique);
  const groups: FactoredImageNameCatalog['groups'] = [];
  const splitCache = new Map<string, [string, string][]>();
  for (const name of unique) splitCache.set(name, splitBoundaries(name));

  for (let iter = 0; iter < MAX_FACTOR_GROUPS && remaining.size >= 6; iter++) {
    const prefToSufs = new Map<string, Set<string>>();
    for (const name of remaining) {
      for (const [prefix, suffix] of splitCache.get(name) ?? []) {
        let sufs = prefToSufs.get(prefix);
        if (!sufs) prefToSufs.set(prefix, (sufs = new Set()));
        sufs.add(suffix);
      }
    }

    const sigGroups = new Map<string, { sufs: string[]; prefs: string[] }>();
    for (const [prefix, sufs] of prefToSufs) {
      if (sufs.size < 2) continue;
      const sortedSufs = [...sufs].sort();
      const key = sortedSufs.join('\0');
      let entry = sigGroups.get(key);
      if (!entry) sigGroups.set(key, (entry = { sufs: sortedSufs, prefs: [] }));
      entry.prefs.push(prefix);
    }

    const candidateMap = new Map<string, { sufs: string[]; score: number }>();
    for (const [key, entry] of sigGroups) {
      if (entry.prefs.length >= 2) {
        candidateMap.set(key, {
          sufs: entry.sufs,
          score: entry.prefs.length * entry.sufs.length,
        });
      }
    }

    const topPrefs = [...prefToSufs.entries()]
      .filter(([, sufs]) => sufs.size >= 3)
      .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
      .slice(0, MAX_INTERSECTION_SEEDS);
    for (let i = 0; i < topPrefs.length; i++) {
      const left = topPrefs[i]![1];
      for (let j = i + 1; j < topPrefs.length; j++) {
        const right = topPrefs[j]![1];
        const inter: string[] = [];
        for (const item of left) if (right.has(item)) inter.push(item);
        if (inter.length < 3) continue;
        inter.sort();
        const key = inter.join('\0');
        if (!candidateMap.has(key)) {
          candidateMap.set(key, { sufs: inter, score: inter.length * 2 });
        }
      }
    }

    const candidates = [...candidateMap.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_CANDIDATE_SUFS);

    let best: { prefixes: string[]; suffixes: string[]; covered: Set<string> } | undefined;
    let bestSaved = 0;

    for (const { sufs } of candidates) {
      const prefixes: string[] = [];
      for (const [prefix, ps] of prefToSufs) {
        if (isSubset(sufs, ps)) prefixes.push(prefix);
      }
      if (prefixes.length < 2) continue;
      prefixes.sort();
      const covered = new Set<string>();
      let valid = true;
      for (const p of prefixes) {
        for (const s of sufs) {
          const full = p + s;
          if (!remaining.has(full)) {
            valid = false;
            break;
          }
          covered.add(full);
        }
        if (!valid) break;
      }
      if (!valid || covered.size !== prefixes.length * sufs.length) continue;

      let rawChars = 0;
      for (const item of covered) rawChars += item.length + 3;
      let factoredChars = 32;
      for (const p of prefixes) factoredChars += p.length + 3;
      for (const s of sufs) factoredChars += s.length + 3;
      const saved = rawChars - factoredChars;
      if (saved > bestSaved) {
        bestSaved = saved;
        best = { prefixes, suffixes: sufs, covered };
      }
    }

    if (!best || bestSaved < MIN_FACTOR_CHAR_SAVINGS) break;
    groups.push({
      prefix: factorAxis(best.prefixes, depth + 1),
      suffix: factorAxis(best.suffixes, depth + 1),
    });
    for (const item of best.covered) remaining.delete(item);
  }

  if (!groups.length) return unique;
  const extra = [...remaining].sort();
  return extra.length ? { groups, extra } : { groups };
}

export function factorImageNames(names: readonly string[]): FactoredImageNameCatalog | null {
  const result = factorAxis(names, 0);
  return Array.isArray(result) ? null : result;
}

export function expandFactoredImageNames(axis: FactoredImageNameAxis): string[] {
  if (Array.isArray(axis)) return [...axis];
  const out = new Set<string>(axis.extra ?? []);
  for (const group of axis.groups) {
    const prefixes = expandFactoredImageNames(group.prefix);
    const suffixes = expandFactoredImageNames(group.suffix);
    for (const p of prefixes) {
      for (const s of suffixes) out.add(p + s);
    }
  }
  return [...out].sort();
}

export function compressImageNames(names: readonly string[]): CompressedImageNames {
  const unique = [...new Set(names)].sort();
  if (unique.length < FACTORED_IMAGE_NAME_MINIMUM) {
    return { kind: 'flat', items: unique };
  }
  const flatLen = JSON.stringify(unique).length;
  const factored = factorImageNames(unique);
  const factoredLen = factored ? JSON.stringify(factored).length : Number.POSITIVE_INFINITY;
  const tree = unique.length > IMAGE_NAME_TREE_MINIMUM ? imageNameTree(unique) : undefined;
  const treeLen = tree ? JSON.stringify(tree).length : Number.POSITIVE_INFINITY;

  // Prefer factored when it achieves meaningful savings and stays competitive with prefix trie.
  if (factored && factoredLen < flatLen * 0.85 && factoredLen <= treeLen * 1.05) {
    return { kind: 'factored', catalog: factored };
  }
  if (tree && treeLen < flatLen * 0.9) {
    return { kind: 'tree', tree };
  }
  return { kind: 'flat', items: unique };
}

export const IMAGE_NAME_TREE_GUIDANCE =
  'A name tree lists image names without repeating shared beginnings. Join the keys from the top down to one entry of a list, exactly as written and adding nothing, to get one name. The key "" holds the entries that end a name at that level, and an empty entry means the keys so far are already a whole name.';
export const FACTORED_IMAGE_NAMES_GUIDANCE =
  'A factored name catalog lists structured image names compactly. Each entry in groups combines every string in prefix with every string in suffix (prefix + suffix, concatenated verbatim with nothing added). Nested prefix/suffix groups expand recursively in the same way. extra lists standalone names.';
export const CARD_NAMED_IMAGES_GUIDANCE =
  "The card's own image instructions spell out these image names, so they are not listed here. Build names only the way those instructions allow.";
export const IMAGE_PLACEMENT_INLINE_MAX_CHARS = 12_000;
export const ON_DEMAND_ASSETS_GUIDANCE =
  'The asset catalog is large or detailed, so entries are not listed inline. Call assets.search with character, scene, or mood keywords to look up exact existing asset names or tags before emitting images.';

export type AssetGroupBucket = {
  id: string;
  prefixes: string[];
  suffixes: string[];
  count: number;
  names: string[];
};
export type AssetGroupSummary = {
  groups: AssetGroupBucket[];
  standalone: string[];
  compression: {
    total: number;
    unique: number;
    kind: CompressedImageNames['kind'];
    rawChars: number;
    compressedChars: number;
    savedPercent: number;
  };
};

export function analyzeAssetGroups(names: readonly string[]): AssetGroupSummary {
  const unique = [...new Set(names)].sort();
  const rawChars = JSON.stringify(unique).length;
  const compressed = compressImageNames(unique);
  const compressedChars =
    compressed.kind === 'factored'
      ? JSON.stringify(compressed.catalog).length
      : compressed.kind === 'tree'
        ? JSON.stringify(compressed.tree).length
        : rawChars;
  const savedPercent =
    rawChars > 0 ? Math.max(0, Math.round((1 - compressedChars / rawChars) * 100)) : 0;

  const factored = factorImageNames(unique);
  if (!factored) {
    return {
      groups: [],
      standalone: unique,
      compression: {
        total: names.length,
        unique: unique.length,
        kind: compressed.kind,
        rawChars,
        compressedChars,
        savedPercent,
      },
    };
  }
  const groups: AssetGroupBucket[] = factored.groups.map((group, index) => {
    const prefixes = expandFactoredImageNames(group.prefix);
    const suffixes = expandFactoredImageNames(group.suffix);
    const expanded: string[] = [];
    for (const p of prefixes) {
      for (const s of suffixes) expanded.push(p + s);
    }
    return {
      id: `group-${index}`,
      prefixes,
      suffixes,
      count: expanded.length,
      names: expanded,
    };
  });
  return {
    groups,
    standalone: factored.extra ?? [],
    compression: {
      total: names.length,
      unique: unique.length,
      kind: compressed.kind,
      rawChars,
      compressedChars,
      savedPercent,
    },
  };
}
