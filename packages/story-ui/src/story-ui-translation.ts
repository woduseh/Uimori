import {
  extractCustomViewTranslatables,
  scanCustomViewTags,
  type NativeCustomViewDefinition,
} from '../../../core/custom-views.js';
import { extractNativeMediaTokens, stripNativeMediaTokens } from '../../../core/native-media.js';
import { decodeHtmlEntities } from './story-ui-markup.js';
import { encodeStoryUi, scanStoryUi } from './story-ui-scan.js';

const TRANSLATABLE_ATTRS = new Set([
  'title',
  'subtitle',
  'label',
  'caption',
  'sender',
  'author',
  'tag',
  'meta',
  'hint',
  'status',
  'placeholder',
  'alt',
  'aria-label',
]);

const STAT_VALUE_TAGS = new Set(['stat', 'metric']);

const humanText = (value: string): boolean => {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^[+-]?(?:\d[\d,.]*)(?:\s*%|\s*[a-zA-Z]+)?$/u.test(trimmed)) return false;
  if (/^(?:https?:\/\/|\/|\{\{\s*(?:img|image|asset|emotion|raw|path|bgm|sfx)::)/iu.test(trimmed)) {
    return false;
  }
  return true;
};

type MarkupSlot = {
  start: number;
  end: number;
  text: string;
  kind: 'attr' | 'text';
  quote?: '"' | "'";
};

function escapeXmlAttr(value: string, quote: '"' | "'"): string {
  const base = value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
  return quote === '"' ? base.replace(/"/gu, '&quot;') : base.replace(/'/gu, '&#39;');
}

function escapeXmlText(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

/**
 * Extracts translatable attribute values and visible text nodes from `<story-ui>` markup
 * (including visible text inside `<Canvas>` HTML/SVG while skipping `<style>`, `<script>`,
 * attributes like `data-action`/`style`/`pin`, and structural markup).
 */
export function extractStoryUiMarkupTranslatables(markup: string): {
  texts: string[];
  rebuild: (translated: readonly string[]) => string;
} {
  const slots: MarkupSlot[] = [];
  const n = markup.length;
  let pos = 0;

  while (pos < n) {
    const lt = markup.indexOf('<', pos);
    const textEnd = lt < 0 ? n : lt;
    if (textEnd > pos) {
      const rawSlice = markup.slice(pos, textEnd);
      const lead = rawSlice.length - rawSlice.trimStart().length;
      const trail = rawSlice.length - rawSlice.trimEnd().length;
      const innerStart = pos + lead;
      const innerEnd = textEnd - trail;
      if (innerEnd > innerStart) {
        const decoded = decodeHtmlEntities(markup.slice(innerStart, innerEnd));
        if (humanText(decoded)) {
          slots.push({ start: innerStart, end: innerEnd, text: decoded, kind: 'text' });
        }
      }
    }
    if (lt < 0) break;

    // Comment
    if (markup.startsWith('<!--', lt)) {
      const end = markup.indexOf('-->', lt + 4);
      pos = end < 0 ? n : end + 3;
      continue;
    }

    // Closing tag
    if (markup[lt + 1] === '/') {
      const gt = markup.indexOf('>', lt + 2);
      pos = gt < 0 ? n : gt + 1;
      continue;
    }

    const tagMatch = /^<([A-Za-z][A-Za-z0-9_-]*)/u.exec(markup.slice(lt));
    if (!tagMatch) {
      pos = lt + 1;
      continue;
    }
    const tagLower = tagMatch[1]!.toLowerCase();

    // Scan attributes within the opening tag
    let i = lt + 1 + tagMatch[1]!.length;
    let quote: '"' | "'" | null = null;
    let braceDepth = 0;
    let tagEnd = -1;
    while (i < n) {
      const ch = markup[i]!;
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        braceDepth++;
      } else if (ch === '}' && braceDepth > 0) {
        braceDepth--;
      } else if (ch === '>' && braceDepth === 0) {
        tagEnd = i;
        break;
      }
      i++;
    }
    if (tagEnd < 0) break;

    // Skip raw `<style>` and `<script>` bodies completely
    if (tagLower === 'style' || tagLower === 'script') {
      const closeRe = new RegExp(`</${tagLower}\\s*>`, 'giu');
      closeRe.lastIndex = tagEnd + 1;
      const cm = closeRe.exec(markup);
      pos = cm ? cm.index + cm[0].length : n;
      continue;
    }

    // Inspect quoted attributes inside opening tag
    if (tagLower !== 'story-ui') {
      const attrRegionStart = lt + 1 + tagMatch[1]!.length;
      const attrRegionEnd = markup[tagEnd - 1] === '/' ? tagEnd - 1 : tagEnd;
      let a = attrRegionStart;
      while (a < attrRegionEnd) {
        while (a < attrRegionEnd && /\s/u.test(markup[a]!)) a++;
        const nameStart = a;
        while (a < attrRegionEnd && /[A-Za-z0-9_:-]/u.test(markup[a]!)) a++;
        const attrName = markup.slice(nameStart, a).toLowerCase();
        while (a < attrRegionEnd && /\s/u.test(markup[a]!)) a++;
        if (a >= attrRegionEnd || markup[a] !== '=') {
          if (a === nameStart) a++;
          continue;
        }
        a++; // skip '='
        while (a < attrRegionEnd && /\s/u.test(markup[a]!)) a++;
        if (a >= attrRegionEnd) break;
        const q = markup[a]!;
        if (q === '"' || q === "'") {
          const valStart = a + 1;
          a++;
          while (a < attrRegionEnd && markup[a] !== q) {
            if (markup[a] === '\\' && a + 1 < attrRegionEnd) {
              a += 2;
              continue;
            }
            a++;
          }
          const valEnd = a;
          if (a < attrRegionEnd) a++;
          const shouldTranslate =
            TRANSLATABLE_ATTRS.has(attrName) ||
            (attrName === 'value' && STAT_VALUE_TAGS.has(tagLower));
          if (shouldTranslate && valEnd > valStart) {
            const decoded = decodeHtmlEntities(markup.slice(valStart, valEnd));
            if (humanText(decoded)) {
              slots.push({ start: valStart, end: valEnd, text: decoded, kind: 'attr', quote: q });
            }
          }
        } else {
          while (a < attrRegionEnd && !/[\s/>]/u.test(markup[a]!)) a++;
        }
      }
    }

    pos = tagEnd + 1;
  }

  return {
    texts: slots.map((slot) => slot.text),
    rebuild(translated: readonly string[]): string {
      if (slots.length === 0) return markup;
      let out = markup;
      for (let idx = slots.length - 1; idx >= 0; idx--) {
        const candidate = translated[idx];
        if (typeof candidate !== 'string' || !candidate.trim()) continue;
        const slot = slots[idx]!;
        const encoded =
          slot.kind === 'attr'
            ? escapeXmlAttr(candidate, slot.quote ?? '"')
            : escapeXmlText(candidate);
        out = out.slice(0, slot.start) + encoded + out.slice(slot.end);
      }
      return out;
    },
  };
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
  const segments = scanStoryUi(source);
  let prefix = 'UIMORI_UI_TRANSLATION';
  while (source.includes(prefix)) prefix += '_X';
  let mediaPrefix = 'UIMORI_MEDIA';
  while (source.includes(mediaPrefix)) mediaPrefix += '_X';

  const blocks: {
    marker: string;
    original: string;
    isCustomView?: boolean;
    imageUrls?: Record<string, string>;
    rebuild?: (translated: readonly string[]) => string;
    slotMediaGroups?: { marker: string; raw: string }[][];
    count: number;
  }[] = [];
  const mediaTokens: ProtectedMediaToken[] = [];
  let nextMediaTokenId = 0;

  const proseParagraphCountBefore = (textUpToHere: string): number =>
    splitParagraphs(stripNativeMediaTokens(textUpToHere)).length;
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

  const protectSlotMedia = (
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
          const res = protectSlotMedia(t);
          slotMediaGroups.push(res.group);
          return res.protectedText;
        });
        blocks.push({
          marker,
          original: occ.raw,
          isCustomView: true,
          rebuild: extracted.rebuild,
          slotMediaGroups,
          count: protectedTexts.length,
        });
        withViewMarkers += `<${marker}>${JSON.stringify(protectedTexts)}</${marker}>`;
        cursor = occ.end;
      }
      if (cursor < segmentText.length) {
        withViewMarkers += segmentText.slice(cursor);
      }
      return protectProseChunkMedia(withViewMarkers);
    }

    const marker = `${prefix}_${blocks.length}`;
    const original = source.slice(segment.start, segment.end);
    if (segment.kind === 'ui') {
      const extracted = extractStoryUiMarkupTranslatables(segment.markup);
      const slotMediaGroups: { marker: string; raw: string }[][] = [];
      const protectedTexts = extracted.texts.map((t) => {
        const res = protectSlotMedia(t);
        slotMediaGroups.push(res.group);
        return res.protectedText;
      });
      blocks.push({
        marker,
        original,
        imageUrls: segment.imageUrls,
        rebuild: (translated) => encodeStoryUi(extracted.rebuild(translated), segment.imageUrls),
        slotMediaGroups,
        count: protectedTexts.length,
      });
      return `<${marker}>${JSON.stringify(protectedTexts)}</${marker}>`;
    }

    // Legacy block: preserve verbatim without asking the model to translate it
    blocks.push({ marker, original, count: 0 });
    return `<${marker}>[]</${marker}>`;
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

      if (protectMedia) {
        restored = stripNativeMediaTokens(restored);
      }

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
            if (para.startsWith('```uimori-ui\n') || para.startsWith('<story-ui')) continue;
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
        if (Array.isArray(values) && block.rebuild) {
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
          replacement = block.rebuild(hydratedValues);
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
