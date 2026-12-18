import {
  extractCustomViewTranslatables,
  scanCustomViewTags,
  type NativeCustomViewDefinition,
} from '../../../core/custom-views.js';
import { extractNativeMediaTokens, stripNativeMediaTokens } from '../../../core/native-media.js';
import { encodeStoryUi, parseStoryUi, validateStoryUiMessages } from './story-ui.js';
import {
  storyUiDisplayValues,
  storyUiNestedTextKeys,
  storyUiTextLists,
  storyUiTextKeys as visibleFields,
} from './story-ui-catalog.js';
import { parseStoryUiExpression } from './story-ui-expression.js';

type Slot = {
  owner: Record<string, unknown> | unknown[];
  key: string | number;
  text: string;
  format?: boolean;
};
const dynamicExpressions = (text: string) =>
  parseStoryUiExpression(text)
    .filter((part) => typeof part !== 'string')
    .map((part) => JSON.stringify(part))
    .sort();
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const humanText = (value: unknown): value is string =>
  typeof value === 'string' &&
  !!value.trim() &&
  !/^[+-]?(?:\d[\d,.]*)(?:\s*%|\s*[a-zA-Z]+)?$/u.test(value.trim()) &&
  !/^(?:https?:\/\/|\/|\$\/)/iu.test(value.trim());

function textSlots(messages: unknown): Slot[] {
  const result: Slot[] = [];
  const add = (owner: Record<string, unknown> | unknown[], key: string | number) => {
    if (!Object.hasOwn(owner, key)) return;
    const value = (owner as Record<string | number, unknown>)[key];
    if (humanText(value)) result.push({ owner, key, text: value });
  };
  if (!Array.isArray(messages) || !record(messages[0]) || !record(messages[0].createSurface))
    return result;
  const components = messages[0].createSurface.components;
  if (!Array.isArray(components)) return result;
  for (const component of components) {
    if (!record(component)) continue;
    for (const key of visibleFields) add(component, key);
    if (storyUiDisplayValues.has(String(component.component))) add(component, 'value');
    for (const [collection, keys] of Object.entries(storyUiNestedTextKeys)) {
      const items = component[collection];
      if (Array.isArray(items))
        for (const item of items) if (record(item)) for (const key of keys) add(item, key);
    }
    for (const key of storyUiTextLists) {
      const list = component[key];
      if (Array.isArray(list))
        list.forEach((_, i) => {
          add(list, i);
        });
    }
    if (component.component === 'DataTable') {
      if (Array.isArray(component.rows))
        for (const row of component.rows)
          if (Array.isArray(row))
            row.forEach((_, i) => {
              add(row, i);
            });
    }
  }
  const visiblePaths = new Map<string, string[]>();
  const protectedPaths = new Map<string, string[]>();
  protectedPaths.set(JSON.stringify(['_uimori']), ['_uimori']);
  const formatted = new Set<Record<string, unknown>>();
  const dataModel = messages[0].createSurface.dataModel;
  const resolve = (path: string, scope: string[]) => {
    const relative = path.replace(/^\//u, '');
    return [
      ...(path.startsWith('/') ? [] : scope),
      ...(relative
        ? relative.split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
        : []),
    ];
  };
  const keyOf = (path: string[]) => JSON.stringify(path);
  const read = (path: string[]) => {
    let current: unknown = dataModel;
    for (const part of path) {
      if ((!record(current) && !Array.isArray(current)) || !Object.hasOwn(current, part))
        return undefined;
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  };
  const bindings = (value: unknown, visible: boolean, scope: string[]) => {
    if (Array.isArray(value)) {
      for (const item of value) bindings(item, visible, scope);
      return;
    }
    if (!record(value)) return;
    if (
      visible &&
      (value['@call'] === 'formatString' || value.call === 'formatString') &&
      record(value.args) &&
      typeof value.args.value === 'string'
    ) {
      const args = value.args;
      if (!formatted.has(args) && humanText(args.value)) {
        try {
          dynamicExpressions(args.value);
          result.push({ owner: args, key: 'value', text: args.value, format: true });
          formatted.add(args);
        } catch {}
      }
      return;
    }
    if (
      !visible &&
      (value['@call'] === 'formatString' || value.call === 'formatString') &&
      record(value.args) &&
      typeof value.args.value === 'string'
    ) {
      try {
        for (const part of parseStoryUiExpression(value.args.value)) bindings(part, false, scope);
      } catch {
        protectedPaths.set(keyOf([]), []);
      }
      return;
    }
    const path =
      typeof value['@path'] === 'string'
        ? value['@path']
        : typeof value.path === 'string'
          ? value.path
          : undefined;
    if (path !== undefined) {
      const resolved = resolve(path, scope);
      (visible ? visiblePaths : protectedPaths).set(keyOf(resolved), resolved);
      return;
    }
    for (const [key, item] of Object.entries(value))
      bindings(item, visibleFields.includes(key), scope);
  };
  const byId = new Map(components.filter(record).map((component) => [component.id, component]));
  const visited = new Set<string>();
  const walk = (id: string, scope: string[]) => {
    const visitKey = JSON.stringify([id, scope]);
    if (visited.has(visitKey)) return;
    visited.add(visitKey);
    const component = byId.get(id);
    if (!component) return;
    for (const [key, value] of Object.entries(component)) {
      if (key !== 'children')
        bindings(
          value,
          visibleFields.includes(key) ||
            (key === 'value' && storyUiDisplayValues.has(String(component.component))),
          scope
        );
    }
    const refs: string[] = [];
    for (const key of ['child', 'trigger', 'content'])
      if (typeof component[key] === 'string') refs.push(component[key] as string);
    if (Array.isArray(component.tabs))
      for (const tab of component.tabs)
        if (record(tab) && typeof tab.child === 'string') refs.push(tab.child);
    if (Array.isArray(component.children))
      refs.push(
        ...component.children.filter((child): child is string => typeof child === 'string')
      );
    for (const ref of refs) walk(ref, scope);
    if (
      record(component.children) &&
      typeof component.children.componentId === 'string' &&
      typeof component.children.path === 'string'
    ) {
      const collectionPath = resolve(component.children.path, scope);
      const collection = read(collectionPath);
      const templateId = component.children.componentId;
      if (Array.isArray(collection))
        collection.forEach((_, index) => {
          walk(templateId, [...collectionPath, String(index)]);
        });
    }
  };
  walk('root', []);
  const overlaps = (left: string[], right: string[]) =>
    left
      .slice(0, Math.min(left.length, right.length))
      .every((part, index) => part === right[index]);
  for (const parts of visiblePaths.values()) {
    if (!parts.length || [...protectedPaths.values()].some((other) => overlaps(parts, other)))
      continue;
    const parent = read(parts.slice(0, -1));
    if (record(parent) || Array.isArray(parent)) add(parent, parts[parts.length - 1]);
  }
  return result;
}

type ProtectedMediaToken = {
  marker: string;
  raw: string;
  standalone: boolean;
  nonMediaParasBefore: number;
  inlineParaIndex: number;
  inlinePosition: 'start' | 'end';
};

function splitParagraphs(text: string): string[] {
  return text
    .replace(/\r\n?/gu, '\n')
    .split(/\n{2,}/u)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
}

export function prepareStoryUiTranslation(
  source: string,
  options: { protectMedia?: boolean; customViews?: readonly NativeCustomViewDefinition[] } = {}
) {
  const protectMedia = options.protectMedia !== false;
  const customViewsByTag = new Map(
    (options.customViews ?? []).map((view) => [view.tag, view] as const)
  );
  const segments = parseStoryUi(source);
  let prefix = 'UIMORI_UI_TRANSLATION';
  while (source.includes(prefix)) prefix += '_X';
  let mediaPrefix = 'UIMORI_MEDIA';
  while (source.includes(mediaPrefix)) mediaPrefix += '_X';

  const blocks: {
    marker: string;
    original: string;
    isCustomView?: boolean;
    expression?: string;
    messages?: unknown;
    imageUrls?: Record<string, string>;
    customViewRebuild?: (translated: readonly string[]) => string;
    slotMediaGroups?: { marker: string; raw: string }[][];
    count: number;
  }[] = [];
  const mediaTokens: ProtectedMediaToken[] = [];
  let nextMediaTokenId = 0;

  // Track prose paragraphs across the whole source (excluding standalone media paragraphs)
  // so dropped media markers can be safely recovered without paid re-translation.
  const proseParagraphCountBefore = (textUpToHere: string): number => {
    const cleaned = stripNativeMediaTokens(textUpToHere);
    return splitParagraphs(cleaned).length;
  };
  let runningNonMediaParas = 0;

  const protectProseChunkMedia = (chunkText: string): string => {
    if (!protectMedia) return chunkText;
    const tokens = extractNativeMediaTokens(chunkText);
    const segNonMediaParas = splitParagraphs(stripNativeMediaTokens(chunkText)).length;
    if (tokens.length === 0) {
      runningNonMediaParas += segNonMediaParas;
      return chunkText;
    }

    let out = '';
    let cursor = 0;
    for (const token of tokens) {
      const marker = `${mediaPrefix}_${nextMediaTokenId++}`;
      const beforeText = chunkText.slice(0, token.start);
      const beforeCleaned = stripNativeMediaTokens(beforeText);
      const beforeTrimmed = beforeCleaned.trimEnd();
      const endsWithBlankLine =
        beforeTrimmed.length === 0 || /\n[ \t]*\n[ \t]*$/u.test(beforeCleaned);
      const parasBefore = proseParagraphCountBefore(beforeText);
      const inlineParaIndex = endsWithBlankLine
        ? runningNonMediaParas + parasBefore
        : runningNonMediaParas + Math.max(0, parasBefore - 1);
      const lineStartIdx = chunkText.lastIndexOf('\n', token.start - 1) + 1;
      const textBeforeOnLine = chunkText.slice(lineStartIdx, token.start).trim();
      mediaTokens.push({
        marker,
        raw: token.raw,
        standalone: token.standalone,
        nonMediaParasBefore: runningNonMediaParas + parasBefore,
        inlineParaIndex,
        inlinePosition: textBeforeOnLine.length === 0 ? 'start' : 'end',
      });
      out += chunkText.slice(cursor, token.start) + `<${marker}/>`;
      cursor = token.end;
    }
    out += chunkText.slice(cursor);
    runningNonMediaParas += segNonMediaParas;
    return out;
  };

  const protectCustomViewSlotMedia = (
    slotText: string
  ): { protectedText: string; group: { marker: string; raw: string }[] } => {
    if (!protectMedia) return { protectedText: slotText, group: [] };
    const tokens = extractNativeMediaTokens(slotText);
    if (tokens.length === 0) return { protectedText: slotText, group: [] };
    const group: { marker: string; raw: string }[] = [];
    let out = '';
    let cursor = 0;
    for (const tok of tokens) {
      const marker = `${mediaPrefix}_${nextMediaTokenId++}`;
      group.push({ marker, raw: tok.raw });
      out += `${slotText.slice(cursor, tok.start)}<${marker}/>`;
      cursor = tok.end;
    }
    out += slotText.slice(cursor);
    return { protectedText: out, group };
  };

  const transformedParts = segments.map((segment) => {
    if (segment.kind === 'prose') {
      const segmentText = segment.text;
      const customOccurrences = scanCustomViewTags(segmentText);
      if (customOccurrences.length === 0) {
        return protectProseChunkMedia(segmentText);
      }
      let withViewMarkers = '';
      let cursor = 0;
      for (const occ of customOccurrences) {
        if (occ.start > cursor) {
          withViewMarkers += segmentText.slice(cursor, occ.start);
        }
        const marker = `${prefix}_${blocks.length}`;
        const extracted = extractCustomViewTranslatables(occ, customViewsByTag.get(occ.tag));
        const slotMediaGroups: { marker: string; raw: string }[][] = [];
        const protectedTexts = extracted.texts.map((t) => {
          const res = protectCustomViewSlotMedia(t);
          slotMediaGroups.push(res.group);
          return res.protectedText;
        });
        blocks.push({
          marker,
          original: occ.raw,
          isCustomView: true,
          customViewRebuild: extracted.rebuild,
          slotMediaGroups,
          count: protectedTexts.length,
        });
        withViewMarkers += `<${marker}>${JSON.stringify(protectedTexts)}</${marker}>`;
        cursor = occ.end;
      }
      if (cursor < segmentText.length) {
        withViewMarkers += segmentText.slice(cursor);
      }
      // Run prose media protection ONCE on the marker-substituted segment so paragraph counts
      // align 1-to-1 with the unexpanded single-line `<UIMORI_UI_TRANSLATION_K>` markers!
      return protectProseChunkMedia(withViewMarkers);
    }

    const marker = `${prefix}_${blocks.length}`;
    const original = source.slice(segment.start, segment.end);
    const messages = segment.kind === 'ui' ? structuredClone(segment.messages) : undefined;
    const slots = messages ? textSlots(messages) : [];
    blocks.push({
      marker,
      original,
      ...(segment.kind === 'ui'
        ? { expression: segment.expression, messages, imageUrls: segment.imageUrls }
        : {}),
      count: slots.length,
    });
    return `<${marker}>${JSON.stringify(slots.map((slot) => slot.text))}</${marker}>`;
  });

  const totalNonMediaParas = runningNonMediaParas;
  const text = transformedParts.join('');

  const allMediaRawById: string[] = [];
  for (const item of mediaTokens) {
    const idx = Number(item.marker.slice(mediaPrefix.length + 1));
    allMediaRawById[idx] = item.raw;
  }
  for (const b of blocks) {
    for (const grp of b.slotMediaGroups ?? []) {
      for (const item of grp) {
        const idx = Number(item.marker.slice(mediaPrefix.length + 1));
        allMediaRawById[idx] = item.raw;
      }
    }
  }

  return {
    text,
    protected: blocks.length > 0 || nextMediaTokenId > 0,
    hasStoryUiBlocks: blocks.length > 0,
    hasMediaTokens: nextMediaTokenId > 0,
    markerPrefix: prefix,
    mediaMarkerPrefix: mediaPrefix,
    mediaRawTokens: allMediaRawById,
    restore(output: string): string {
      let restored = output;
      const escapedMediaPrefix = escapeRegExp(mediaPrefix);

      // 1) Strip any fabricated raw `{{img/bgm/sfx::...}}` tokens BEFORE expanding UI blocks or media markers!
      // Valid media inside prose AND inside custom view slots are currently `<UIMORI_MEDIA_N/>`, so they stay intact.
      if (protectMedia) {
        restored = stripNativeMediaTokens(restored);
      }

      // 2) Restore prose-level `<UIMORI_MEDIA_N/>` markers & align dropped prose media WHILE `<UIMORI_UI_TRANSLATION_K>`
      // markers are still compact single-line JSON (matching `totalNonMediaParas` 1-to-1!).
      if (mediaTokens.length > 0) {
        const missingMedia: ProtectedMediaToken[] = [];
        for (const token of mediaTokens) {
          const escapedMarker = escapeRegExp(token.marker);
          const markerRe = new RegExp(
            `<${escapedMarker}(?:\\s*\\/?>|\\s*>\\s*<\\/${escapedMarker}>)`,
            'u'
          );
          if (markerRe.test(restored)) {
            restored = restored.replace(markerRe, () => token.raw);
          } else {
            missingMedia.push(token);
          }
        }

        if (missingMedia.length > 0 && restored.trim().length > 0) {
          const nonCustomUiMarkers = new Set(
            blocks.filter((b) => !b.isCustomView).map((b) => `<${b.marker}>`)
          );
          const translatedParas = splitParagraphs(restored);
          const nonMediaTranslatedIndices: number[] = [];
          for (let i = 0; i < translatedParas.length; i++) {
            const para = translatedParas[i]!;
            if (para.startsWith('```uimori-ui\n') || para.startsWith('<a2ui>')) continue;
            const openTagEnd = para.indexOf('>');
            if (openTagEnd > 0 && nonCustomUiMarkers.has(para.slice(0, openTagEnd + 1))) continue;
            if (stripNativeMediaTokens(para).trim().length > 0) {
              nonMediaTranslatedIndices.push(i);
            }
          }
          if (totalNonMediaParas > 0 && nonMediaTranslatedIndices.length === totalNonMediaParas) {
            const beforeSlots = new Map<number, string[]>();
            const afterAll: string[] = [];
            for (const token of missingMedia) {
              if (token.standalone) {
                if (token.nonMediaParasBefore >= totalNonMediaParas) {
                  afterAll.push(token.raw);
                } else {
                  const targetIdx = nonMediaTranslatedIndices[token.nonMediaParasBefore]!;
                  const list = beforeSlots.get(targetIdx) ?? [];
                  list.push(token.raw);
                  beforeSlots.set(targetIdx, list);
                }
              } else {
                const clampedPara = Math.min(
                  totalNonMediaParas - 1,
                  Math.max(0, token.inlineParaIndex)
                );
                const targetIdx = nonMediaTranslatedIndices[clampedPara]!;
                const current = translatedParas[targetIdx]!;
                translatedParas[targetIdx] =
                  token.inlinePosition === 'start'
                    ? `${token.raw} ${current}`
                    : `${current} ${token.raw}`;
              }
            }
            const rebuilt: string[] = [];
            for (let i = 0; i < translatedParas.length; i++) {
              const inserted = beforeSlots.get(i);
              if (inserted?.length) rebuilt.push(...inserted);
              rebuilt.push(translatedParas[i]!);
            }
            if (afterAll.length) rebuilt.push(...afterAll);
            restored = rebuilt.join('\n\n');
          } else if (totalNonMediaParas === 0 && translatedParas.length === 0) {
            restored = missingMedia.map((item) => item.raw).join('\n\n');
          }
        }
      }

      // 3) Expand `<UIMORI_UI_TRANSLATION_K>` blocks (restoring any slot-internal `<UIMORI_MEDIA_M/>` tokens!)
      const missingBlocks: string[] = [];
      for (const block of blocks) {
        const startTag = `<${block.marker}>`,
          endTag = `</${block.marker}>`;
        const start = restored.indexOf(startTag);
        if (start < 0) {
          missingBlocks.push(block.original);
          continue;
        }
        const end = restored.indexOf(endTag, start + startTag.length);
        if (end < 0) {
          const fallbackEnd = restored.indexOf('\n\n', start + startTag.length);
          const cutEnd = fallbackEnd >= 0 ? fallbackEnd : restored.length;
          restored = restored.slice(0, start) + block.original + restored.slice(cutEnd);
          continue;
        }
        let replacement = block.original;
        let values: unknown;
        try {
          values = JSON.parse(restored.slice(start + startTag.length, end));
        } catch {
          values = null;
        }
        if (Array.isArray(values) && block.customViewRebuild) {
          const groups = block.slotMediaGroups ?? [];
          const hydratedValues = values.map((v, idx) => {
            if (typeof v !== 'string') return '';
            let slotStr = protectMedia ? stripNativeMediaTokens(v) : v;
            const grp = groups[idx] ?? [];
            for (const item of grp) {
              const escapedMarker = escapeRegExp(item.marker);
              const markerRe = new RegExp(
                `<${escapedMarker}(?:\\s*\\/?>|\\s*>\\s*<\\/${escapedMarker}>)`,
                'u'
              );
              if (markerRe.test(slotStr)) {
                slotStr = slotStr.replace(markerRe, () => item.raw);
              } else {
                slotStr = slotStr.trim() ? `${slotStr} ${item.raw}` : item.raw;
              }
            }
            if (nextMediaTokenId > 0) {
              slotStr = slotStr
                .replace(
                  new RegExp(
                    `<${escapedMediaPrefix}_\\d+(?:\\s*\\/?>|\\s*>\\s*<\\/${escapedMediaPrefix}_\\d+>)`,
                    'gu'
                  ),
                  ''
                )
                .replace(new RegExp(`</${escapedMediaPrefix}_\\d+>`, 'gu'), '');
            }
            return slotStr;
          });
          replacement = block.customViewRebuild(hydratedValues);
        } else if (Array.isArray(values) && block.messages && block.expression) {
          const messages = structuredClone(block.messages);
          const slots = textSlots(messages);
          slots.forEach((slot, index) => {
            const candidate = values[index];
            if (typeof candidate !== 'string' || !candidate.trim()) return;
            if (slot.format) {
              try {
                if (
                  JSON.stringify(dynamicExpressions(slot.text)) !==
                  JSON.stringify(dynamicExpressions(candidate))
                )
                  return;
              } catch {
                return;
              }
            }
            (slot.owner as Record<string | number, unknown>)[slot.key] = candidate;
          });
          if (validateStoryUiMessages(messages)) {
            replacement = encodeStoryUi(block.expression, messages, block.imageUrls);
          }
        }
        restored = restored.slice(0, start) + replacement + restored.slice(end + endTag.length);
      }
      restored = restored
        .replace(new RegExp(`<${prefix}_\\d+>[\\s\\S]*?</${prefix}_\\d+>`, 'gu'), '')
        .replace(new RegExp(`</?${prefix}_\\d+>`, 'gu'), '');

      if (nextMediaTokenId > 0) {
        restored = restored
          .replace(
            new RegExp(
              `<${escapedMediaPrefix}_\\d+(?:\\s*\\/?>|\\s*>\\s*<\\/${escapedMediaPrefix}_\\d+>)`,
              'gu'
            ),
            ''
          )
          .replace(new RegExp(`</${escapedMediaPrefix}_\\d+>`, 'gu'), '');
      }

      if (missingBlocks.length) {
        if (!restored.trim()) throw new Error('OUTPUT_STORY_UI_INVALID');
        restored = `${restored.trimEnd()}\n\n${missingBlocks.join('\n\n')}`;
      }
      return restored;
    },
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function isPartialStoryUiMarkerTag(
  tail: string,
  markerPrefix: string,
  mediaMarkerPrefix?: string
): boolean {
  for (const start of [`<${markerPrefix}_`, `</${markerPrefix}_`]) {
    if (tail.length <= start.length) {
      if (start.startsWith(tail)) return true;
    } else if (tail.startsWith(start) && /^\d+$/u.test(tail.slice(start.length))) {
      return true;
    }
  }
  if (mediaMarkerPrefix) {
    for (const start of [`<${mediaMarkerPrefix}_`, `</${mediaMarkerPrefix}_`]) {
      if (tail.length <= start.length) {
        if (start.startsWith(tail)) return true;
      } else if (tail.startsWith(start) && /^\d+\s*\/?$/u.test(tail.slice(start.length))) {
        return true;
      }
    }
  }
  return false;
}

export function createStoryUiMarkerStreamFilter(
  markerPrefix = 'UIMORI_UI_TRANSLATION',
  mediaMarkerPrefix?: string,
  mediaRawTokens?: readonly string[]
) {
  const escaped = escapeRegExp(markerPrefix);
  const openTagRe = new RegExp(`^<(${escaped}_\\d+)>`, 'u');
  const closeTagRe = new RegExp(`^</${escaped}_\\d+>`, 'u');
  const escapedMedia = mediaMarkerPrefix ? escapeRegExp(mediaMarkerPrefix) : undefined;
  const mediaTagRe = escapedMedia ? new RegExp(`^<${escapedMedia}_(\\d+)\\s*/?>`, 'u') : undefined;
  const mediaCloseTagRe = escapedMedia ? new RegExp(`^</${escapedMedia}_\\d+>`, 'u') : undefined;
  let insideTag: string | null = null;
  let pending = '';
  let emittedOffset = 0;

  return {
    push(delta: string): { text: string; offset: number } | null {
      if (!delta) return null;
      const buf = pending + delta;
      pending = '';
      let out = '';
      let pos = 0;

      while (pos < buf.length) {
        if (insideTag !== null) {
          const closeTag = `</${insideTag}>`;
          const closeIdx = buf.indexOf(closeTag, pos);
          if (closeIdx >= 0) {
            pos = closeIdx + closeTag.length;
            insideTag = null;
            continue;
          }
          const maxKeep = Math.min(buf.length - pos, closeTag.length - 1);
          for (let len = maxKeep; len > 0; len--) {
            if (closeTag.startsWith(buf.slice(buf.length - len))) {
              pending = buf.slice(buf.length - len);
              break;
            }
          }
          break;
        }

        const lt = buf.indexOf('<', pos);
        if (lt < 0) {
          out += buf.slice(pos);
          break;
        }
        if (lt > pos) {
          out += buf.slice(pos, lt);
          pos = lt;
        }
        const slice = buf.slice(pos);
        const openMatch = openTagRe.exec(slice);
        if (openMatch) {
          insideTag = openMatch[1]!;
          pos += openMatch[0].length;
          continue;
        }
        const closeMatch = closeTagRe.exec(slice);
        if (closeMatch) {
          pos += closeMatch[0].length;
          continue;
        }
        if (mediaTagRe) {
          const mediaMatch = mediaTagRe.exec(slice);
          if (mediaMatch) {
            const idx = Number(mediaMatch[1]);
            const raw = mediaRawTokens?.[idx];
            if (raw) out += raw;
            pos += mediaMatch[0].length;
            continue;
          }
        }
        if (mediaCloseTagRe) {
          const mediaCloseMatch = mediaCloseTagRe.exec(slice);
          if (mediaCloseMatch) {
            pos += mediaCloseMatch[0].length;
            continue;
          }
        }
        if (isPartialStoryUiMarkerTag(slice, markerPrefix, mediaMarkerPrefix)) {
          pending = slice;
          break;
        }
        out += '<';
        pos += 1;
      }

      if (!out) return null;
      emittedOffset += out.length;
      return { text: out, offset: emittedOffset };
    },
    flush(): { text: string; offset: number } | null {
      if (insideTag !== null || !pending) return null;
      const text = pending;
      pending = '';
      emittedOffset += text.length;
      return { text, offset: emittedOffset };
    },
  };
}
