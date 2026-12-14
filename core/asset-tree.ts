import {
  compressImageNames,
  factorImageNames,
  type AssetGroupSummary,
  type FactoredImageNameAxis,
} from './image-names.js';

export type AssetTreeNode = {
  id: string;
  label: string;
  children: AssetTreeNode[];
  directCount: number;
  totalCount: number;
};

export type AssetTreeItem = {
  name: string;
  path: string[];
  folderId: string;
  leaf: string;
  variant: string | null;
};

export type AssetDirectoryTree = {
  root: AssetTreeNode;
  ungroupedCount: number;
  folderCount: number;
  hasTree: boolean;
  items: Record<string, AssetTreeItem>;
  compression: AssetGroupSummary['compression'];
};

const TRAILING_IMAGE_EXT_RE = /^(.*?)(\.(?:webp|png|jpg|jpeg|gif|avif))$/iu;
const DELIMITER_PREFIX_RE = /^([^_\-/\s]+)[_\-/]+(.+)$/u;
const CAMEL_PREFIX_RE = /^([A-Z][a-z0-9]+)([A-Z][a-z0-9].*)$/u;
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function cleanSegmentLabel(raw: string): string {
  const cleaned = raw.replace(/^[_\-./\s]+|[_\-./\s]+$/gu, '');
  return cleaned || raw.trim() || raw;
}

function cleanLeafLabel(raw: string): string {
  const withoutExt = raw.replace(TRAILING_IMAGE_EXT_RE, '$1');
  const cleaned = withoutExt.replace(/^[_\-/\s]+|[_\-/\s]+$/gu, '');
  return cleaned || raw;
}

type ExpandedPrefix = { raw: string; segments: string[] };
type ExpandedSuffix = { raw: string; subPath: string[]; leaf: string; variant: string };

function splitFlatPrefixesByDelimiter(prefixes: readonly string[]): ExpandedPrefix[] {
  const buckets = new Map<string, { raw: string; head: string; rest: string }[]>();
  for (const raw of prefixes) {
    const trimmed = cleanSegmentLabel(raw);
    const match = DELIMITER_PREFIX_RE.exec(trimmed);
    if (!match) continue;
    const head = match[1]!;
    const rest = match[2]!;
    let list = buckets.get(head);
    if (!list) buckets.set(head, (list = []));
    list.push({ raw, head, rest });
  }
  const splitMap = new Map<string, string[]>();
  for (const [head, list] of buckets) {
    if (list.length < 2) continue;
    for (const item of list) {
      const sub = cleanSegmentLabel(item.rest);
      splitMap.set(item.raw, sub ? [head, sub] : [head]);
    }
  }
  return prefixes.map((raw) => ({
    raw,
    segments: splitMap.get(raw) ?? [cleanSegmentLabel(raw)],
  }));
}

function expandPrefixAxis(axis: FactoredImageNameAxis): ExpandedPrefix[] {
  if (Array.isArray(axis)) return splitFlatPrefixesByDelimiter(axis);
  const out: ExpandedPrefix[] = [];
  for (const group of axis.groups) {
    const outer = expandPrefixAxis(group.prefix);
    const inner = expandPrefixAxis(group.suffix);
    for (const p of outer) {
      for (const s of inner) {
        out.push({ raw: p.raw + s.raw, segments: [...p.segments, ...s.segments] });
      }
    }
  }
  if (axis.extra?.length) {
    out.push(...splitFlatPrefixesByDelimiter(axis.extra));
  }
  return out;
}

function expandSuffixAxis(axis: FactoredImageNameAxis): ExpandedSuffix[] {
  if (Array.isArray(axis)) {
    return axis.map((raw) => {
      const leaf = cleanLeafLabel(raw);
      return { raw, subPath: [], leaf, variant: leaf };
    });
  }
  const out: ExpandedSuffix[] = [];
  for (const group of axis.groups) {
    const outer = expandPrefixAxis(group.prefix);
    const inner = expandSuffixAxis(group.suffix);
    for (const p of outer) {
      for (const s of inner) {
        out.push({
          raw: p.raw + s.raw,
          subPath: [...p.segments, ...s.subPath],
          leaf: s.leaf,
          variant: s.variant,
        });
      }
    }
  }
  if (axis.extra?.length) {
    for (const raw of axis.extra) {
      const leaf = cleanLeafLabel(raw);
      out.push({ raw, subPath: [], leaf, variant: leaf });
    }
  }
  return out;
}

type PrefixCandidate = { name: string; rest: string };

function groupRemainingByPrefix(
  candidates: readonly PrefixCandidate[],
  parentPath: readonly string[],
  depth: number,
  placed: Map<string, AssetTreeItem>
): void {
  const minBucket = depth === 0 ? 2 : 3;
  const buckets = new Map<string, PrefixCandidate[]>();
  const unbucketed: PrefixCandidate[] = [];

  for (const item of candidates) {
    const stem = item.rest.replace(TRAILING_IMAGE_EXT_RE, '$1');
    const delim = DELIMITER_PREFIX_RE.exec(stem);
    let token: string | undefined;
    let nextRest: string | undefined;
    if (delim) {
      token = cleanSegmentLabel(delim[1]!);
      nextRest = delim[2]!;
    } else if (depth === 0) {
      const camel = CAMEL_PREFIX_RE.exec(stem);
      if (camel) {
        token = camel[1]!;
        nextRest = camel[2]!;
      }
    }
    if (token && nextRest) {
      let list = buckets.get(token);
      if (!list) buckets.set(token, (list = []));
      list.push({ name: item.name, rest: nextRest });
    } else {
      unbucketed.push(item);
    }
  }

  for (const [token, list] of buckets) {
    if (list.length < minBucket) {
      unbucketed.push(...list);
      continue;
    }
    const nextPath = [...parentPath, token];
    if (depth < 1 && list.length >= 6) {
      groupRemainingByPrefix(list, nextPath, depth + 1, placed);
    } else {
      const folderId = nextPath.join('/');
      for (const entry of list) {
        placed.set(entry.name, {
          name: entry.name,
          path: nextPath,
          folderId,
          leaf: cleanLeafLabel(entry.rest),
          variant: null,
        });
      }
    }
  }

  if (parentPath.length > 0) {
    const folderId = parentPath.join('/');
    for (const entry of unbucketed) {
      placed.set(entry.name, {
        name: entry.name,
        path: [...parentPath],
        folderId,
        leaf: cleanLeafLabel(entry.rest),
        variant: null,
      });
    }
  }
}

type MutableNode = {
  id: string;
  label: string;
  children: Map<string, MutableNode>;
  directCount: number;
  totalCount: number;
};

function freezeNode(node: MutableNode): AssetTreeNode {
  const children = [...node.children.values()]
    .sort((a, b) => COLLATOR.compare(a.label, b.label))
    .map(freezeNode);
  return {
    id: node.id,
    label: node.label,
    children,
    directCount: node.directCount,
    totalCount: node.totalCount,
  };
}

export function buildAssetDirectoryTree(names: readonly string[]): AssetDirectoryTree {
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
  const compression: AssetGroupSummary['compression'] = {
    total: names.length,
    unique: unique.length,
    kind: compressed.kind,
    rawChars,
    compressedChars,
    savedPercent,
  };

  const placed = new Map<string, AssetTreeItem>();
  const factored = compressed.kind === 'factored' ? compressed.catalog : factorImageNames(unique);

  // Layer 1: Factored Cartesian product groups preserve exact multi-word & multi-axis boundaries.
  if (factored) {
    for (const group of factored.groups) {
      const prefixes = expandPrefixAxis(group.prefix);
      const suffixes = expandSuffixAxis(group.suffix);
      for (const prefix of prefixes) {
        for (const suffix of suffixes) {
          const name = prefix.raw + suffix.raw;
          if (placed.has(name)) continue;
          const path = [...prefix.segments, ...suffix.subPath].filter(Boolean);
          placed.set(name, {
            name,
            path,
            folderId: path.join('/'),
            leaf: suffix.leaf,
            variant: suffix.variant || null,
          });
        }
      }
    }
  }

  // Fold single-segment prefixes (e.g. leehana_maid) under an existing multi-child parent (leehana/*).
  const multiChildTops = new Set<string>();
  for (const item of placed.values()) {
    if (item.path.length >= 2) multiChildTops.add(item.path[0]!);
  }
  if (multiChildTops.size > 0) {
    for (const [name, item] of placed) {
      if (item.path.length !== 1) continue;
      const delim = DELIMITER_PREFIX_RE.exec(item.path[0]!);
      if (!delim) continue;
      const head = cleanSegmentLabel(delim[1]!);
      const sub = cleanSegmentLabel(delim[2]!);
      if (multiChildTops.has(head) && sub) {
        const nextPath = [head, sub];
        placed.set(name, { ...item, path: nextPath, folderId: nextPath.join('/') });
      }
    }
  }

  // Layer 2: Delimiter/CamelCase prefix fallback for non-matrix assets (e.g. bg_*, cg_*).
  const remaining: PrefixCandidate[] = [];
  for (const name of unique) {
    if (!placed.has(name)) remaining.push({ name, rest: name });
  }
  const layer2Placed = new Map<string, AssetTreeItem>();
  if (remaining.length >= 2) {
    groupRemainingByPrefix(remaining, [], 0, layer2Placed);
  }
  // Assign cross-axis variant to Layer 2 items when the same leaf repeats across >= 2 folders.
  const leafFolders = new Map<string, Set<string>>();
  for (const item of placed.values()) {
    if (!item.variant) continue;
    let folders = leafFolders.get(item.variant);
    if (!folders) leafFolders.set(item.variant, (folders = new Set()));
    folders.add(item.folderId);
  }
  for (const item of layer2Placed.values()) {
    let folders = leafFolders.get(item.leaf);
    if (!folders) leafFolders.set(item.leaf, (folders = new Set()));
    folders.add(item.folderId);
  }
  for (const [name, item] of layer2Placed) {
    const repeatsAcrossFolders = (leafFolders.get(item.leaf)?.size ?? 0) >= 2;
    placed.set(name, repeatsAcrossFolders ? { ...item, variant: item.leaf } : item);
  }

  // Layer 2.5: Attach leftover singleton siblings (e.g. blanca_saint, Hinano_Kitchen_default,
  // YuuSignature2) to an already-established top-level folder instead of stranding them at root.
  const existingTopFolders = new Set<string>();
  for (const item of placed.values()) {
    if (item.path.length > 0) existingTopFolders.add(item.path[0]!);
  }
  if (existingTopFolders.size > 0) {
    const spacedTopFolders = [...existingTopFolders]
      .filter((label) => label.includes(' '))
      .sort((a, b) => b.length - a.length);
    for (const name of unique) {
      if (placed.has(name)) continue;
      const stem = name.replace(TRAILING_IMAGE_EXT_RE, '$1');
      let folder: string | undefined;
      let rest: string | undefined;
      const delim = DELIMITER_PREFIX_RE.exec(stem);
      if (delim) {
        const candidate = cleanSegmentLabel(delim[1]!);
        if (existingTopFolders.has(candidate)) {
          folder = candidate;
          rest = delim[2]!;
        }
      }
      if (!folder) {
        const camel = CAMEL_PREFIX_RE.exec(stem);
        if (camel && existingTopFolders.has(camel[1]!)) {
          folder = camel[1]!;
          rest = camel[2]!;
        }
      }
      if (!folder && spacedTopFolders.length > 0) {
        for (const candidate of spacedTopFolders) {
          if (stem.startsWith(`${candidate} `) && stem.length > candidate.length + 1) {
            folder = candidate;
            rest = stem.slice(candidate.length + 1);
            break;
          }
        }
      }
      if (folder && rest) {
        const leaf = cleanLeafLabel(rest);
        let folders = leafFolders.get(leaf);
        if (!folders) leafFolders.set(leaf, (folders = new Set()));
        folders.add(folder);
        placed.set(name, {
          name,
          path: [folder],
          folderId: folder,
          leaf,
          variant: folders.size >= 2 ? leaf : null,
        });
      }
    }
  }

  // Layer 3: Remaining singletons stay ungrouped at root.
  let ungroupedCount = 0;
  for (const name of unique) {
    if (!placed.has(name)) {
      ungroupedCount++;
      placed.set(name, {
        name,
        path: [],
        folderId: '',
        leaf: name,
        variant: null,
      });
    }
  }

  // Build sorted directory tree.
  const root: MutableNode = {
    id: '',
    label: '전체 에셋',
    children: new Map(),
    directCount: ungroupedCount,
    totalCount: unique.length,
  };
  let folderCount = 0;

  for (const item of placed.values()) {
    if (!item.path.length) continue;
    let cursor = root;
    let acc = '';
    for (const seg of item.path) {
      acc = acc ? `${acc}/${seg}` : seg;
      let child = cursor.children.get(seg);
      if (!child) {
        child = { id: acc, label: seg, children: new Map(), directCount: 0, totalCount: 0 };
        cursor.children.set(seg, child);
        folderCount++;
      }
      cursor = child;
      cursor.totalCount++;
    }
    cursor.directCount++;
  }

  const frozenRoot = freezeNode(root);
  const items: Record<string, AssetTreeItem> = Object.create(null);
  for (const [name, item] of placed) items[name] = item;

  return {
    root: frozenRoot,
    ungroupedCount,
    folderCount,
    hasTree: frozenRoot.children.length > 0,
    items,
    compression,
  };
}
