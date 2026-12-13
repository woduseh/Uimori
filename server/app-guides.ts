import { splitsSurrogatePair, textPageEnd } from '../core/text-pages.js';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HttpError } from './request-validation.js';
import { storyUiReference } from './story/story-ui.js';
import { nativeRisuCbsFunctionCatalog } from './risu/risu-native-cbs.js';

const DIRECTORY = fileURLToPath(new URL('../docs/', import.meta.url));
const PAGE_CHARS = 32_000;
const MAX_PAGE_CHARS = 100_000;
const MAX_MATCHES = 30;
const PARTIAL_MATCHES = 10;
const MATCH_CHARS = 400;
const EXCERPT_MATCHES = 3;
const EXCERPT_CHARS = 1_200;

type AppGuide = { name: string; title: string; text: string };

let loaded: AppGuide[] | undefined;
function guides(): AppGuide[] {
  loaded ??= readdirSync(DIRECTORY, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name.slice(0, -'.md'.length))
    .sort()
    .map((name) => {
      const text = readFileSync(`${DIRECTORY}${name}.md`, 'utf8').replaceAll('\r\n', '\n');
      return { name, title: /^#\s+(.+)$/mu.exec(text)?.[1]?.trim() ?? name, text };
    })
    .concat(
      {
        name: 'STORY-UI-REFERENCE',
        title: 'Story UI block reference',
        text: ['# Story UI block reference', storyUiReference()].join('\n\n'),
      },
      { name: 'CBS-REFERENCE', title: 'CBS function reference', text: cbsReference() }
    );
  return loaded;
}

function cbsReference() {
  const oneLine = (value: string) => value.replace(/\s+/gu, ' ').trim();
  const entries = nativeRisuCbsFunctionCatalog()
    .functions.filter((entry) => !entry.internal)
    .sort((a, b) => a.name.localeCompare(b.name));
  return [
    '# CBS function reference',
    'Generated from the CBS functions registered in Uimori\'s evaluator, the same list that code_check (action="cbs" and action="diagnose") checks names against. Each entry gives the name, its aliases and the description that ships with the evaluator. Entries marked handled by the parser, such as blocks (#when, #each), :else, // comments, ? math and asset tags, are processed by the parser or the renderer rather than called as functions. Some functions need what a server evaluation does not have, such as the browser screen size; the evaluator then reports them as unsupported, and code_check (action="preview") returns those issues. How CBS meets Lua, triggers and regex scripts is in RISU-RUNTIME-INTEROP.',
    ...entries.map((entry) => {
      const deprecated = entry.deprecated
        ? ` — deprecated: ${oneLine(entry.deprecated.message)}${entry.deprecated.replacement && !entry.deprecated.message.includes(entry.deprecated.replacement) ? ` Use \`${entry.deprecated.replacement}\`.` : ''}`
        : '';
      const aliases = entry.aliases.length
        ? ` (also ${entry.aliases.map((alias) => `\`${alias}\``).join(', ')})`
        : '';
      return `- \`${entry.name}\`${aliases}${deprecated}${entry.documentationOnly ? ' — handled by the parser' : ''}: ${oneLine(entry.description)}`;
    }),
  ].join('\n\n');
}

export const appGuideText = (name: string): string | undefined =>
  guides().find((guide) => guide.name === name)?.text;

export function listAppGuides() {
  return guides().map(({ name, title, text }) => ({ name, title, chars: text.length }));
}

type GuideSection = { name: string; section: string; offset: number; lines: string[] };

function sections(guide: AppGuide): GuideSection[] {
  const found: GuideSection[] = [];
  let current: GuideSection = { name: guide.name, section: guide.title, offset: 0, lines: [] };
  let offset = 0;
  for (const line of guide.text.split('\n')) {
    const heading = /^#{1,6}\s+(.+)$/u.exec(line);
    if (heading) {
      if (current.lines.length) found.push(current);
      current = { name: guide.name, section: heading[1]!.trim(), offset, lines: [] };
    }
    current.lines.push(line);
    offset += line.length + 1;
  }
  if (current.lines.length) found.push(current);
  return found;
}

const SEARCH_GUIDANCE =
  'The guides are written mostly in Korean, with English only for identifiers and file names. No match or a partial match does not show that a feature is absent: search again with the Korean wording the user or the interface uses, or a synonym, or list the guides and read the likely one.';

export function searchAppGuides(query: string, name?: string) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/u).filter(Boolean))];
  if (!terms.length) throw new HttpError(400, 'GUIDE_QUERY_REQUIRED');
  let targetGuides = guides();
  let scopedName: string | undefined;
  if (name !== undefined) {
    const wanted = name.replace(/\.md$/iu, '').toUpperCase();
    const matchedGuide = targetGuides.find((item) => item.name === wanted);
    if (!matchedGuide)
      throw new HttpError(404, `GUIDE_NOT_FOUND: ${name}. List the guides without a name.`);
    targetGuides = [matchedGuide];
    scopedName = matchedGuide.name;
  }
  const phrase = query.toLowerCase().trim().split(/ +/u).join(' ');
  const scored = targetGuides
    .flatMap(sections)
    .map((section) => {
      const lines = section.lines.map((line) => line.toLowerCase());
      const matched = terms.filter((term) => lines.some((line) => line.includes(term)));
      const heading = section.section.toLowerCase();
      return {
        section,
        matched,
        lines,
        inHeading: terms.filter((term) => heading.includes(term)).length,
        phrase: lines.some((line) => line.includes(phrase)),
      };
    })
    .filter((item) => item.matched.length > 0)
    .sort(
      (a, b) =>
        b.matched.length - a.matched.length ||
        Number(b.phrase) - Number(a.phrase) ||
        b.inHeading - a.inHeading ||
        a.lines.length - b.lines.length
    );
  const complete = scored.filter((item) => item.matched.length === terms.length);
  const ranked = complete.length ? complete : scored;
  const partial = !complete.length;
  return {
    query,
    ...(scopedName ? { name: scopedName } : {}),
    matches: ranked.slice(0, partial ? PARTIAL_MATCHES : MAX_MATCHES).map((item, rank) => {
      const index = item.lines.findIndex(
        (line, at) => at > 0 && item.matched.some((term) => line.includes(term))
      );
      const body = item.section.lines.join('\n');
      const excerpt =
        rank < EXCERPT_MATCHES
          ? (() => {
              let end = Math.min(body.length, EXCERPT_CHARS);
              if (end < body.length && /[\uD800-\uDBFF]/u.test(body[end - 1]!)) end--;
              return { text: body.slice(0, end), sectionChars: body.length };
            })()
          : { text: item.section.lines[index < 0 ? 0 : index]!.trim().slice(0, MATCH_CHARS) };
      return {
        name: item.section.name,
        section: item.section.section,
        offset: item.section.offset,
        ...excerpt,
        ...(partial ? { matchedTerms: item.matched } : {}),
      };
    }),
    totalMatches: complete.length,
    ...(partial ? { partialMatches: scored.length, guidance: SEARCH_GUIDANCE } : {}),
  };
}

export function readAppGuide(name: string, offset = 0, limit = PAGE_CHARS) {
  const wanted = name.replace(/\.md$/iu, '').toUpperCase();
  const guide = guides().find((item) => item.name === wanted);
  if (!guide) throw new HttpError(404, `GUIDE_NOT_FOUND: ${name}. List the guides without a name.`);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > guide.text.length ||
    splitsSurrogatePair(guide.text, offset)
  )
    throw new HttpError(400, 'GUIDE_OFFSET_INVALID');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_CHARS)
    throw new HttpError(400, 'GUIDE_LIMIT_INVALID');
  const end = textPageEnd(guide.text, offset, limit);
  return {
    name: guide.name,
    title: guide.title,
    text: guide.text.slice(offset, end),
    offset,
    totalChars: guide.text.length,
    nextOffset: end < guide.text.length ? end : null,
  };
}
