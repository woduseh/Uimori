import { projectCustomViewPlainText, scanCustomViewTags } from './custom-views.js';
import { stripNativeMediaTokens } from './native-media.js';
import { compileReadingMarkdown } from './reading-markdown.js';
import { parseStoryUi, projectStoryUiText } from '#story-ui';

export type ManuscriptExportMetadata = {
  title: string;
  headRevision: string | null;
  scenes: { number: number }[];
};

export type ManuscriptExportMode = 'source' | 'translation';
export type ManuscriptExportFormat = 'markdown' | 'html' | 'epub';
export type ManuscriptMissingTranslation = 'error' | 'fallback-source' | 'skip';

export type ManuscriptExportResult = { title: string; range: string; markdown: string };

export type ManuscriptExportIllustration = {
  mime: string;
  base64?: string;
  bytes?: Uint8Array;
  title: string;
  afterParagraphIndex?: number;
};

export type ManuscriptExportScene = {
  number: number;
  heading: string;
  paragraphs: string[];
  storyUiCards: string[];
  illustrations: ManuscriptExportIllustration[];
};

export type ManuscriptBookInput = {
  title: string;
  mode: ManuscriptExportMode;
  exportedAt: string;
  scenes: ManuscriptExportScene[];
};

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function summarizeStoryUiBlock(block: string): string | null {
  const cleaned = block.replace(/<\/?uimori-ui\b[^>]*>/giu, '').trim();
  if (!cleaned) return null;
  const textMatches: string[] = [];
  for (const match of cleaned.matchAll(
    /"(?:title|label|text|value|summary|heading)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/gu
  )) {
    const value = match[1].replaceAll('\\n', ' ').replaceAll('\\"', '"').trim();
    if (value && value.length <= 240 && !textMatches.includes(value)) textMatches.push(value);
    if (textMatches.length >= 8) break;
  }
  if (textMatches.length) return textMatches.join(' · ');
  const plain = cleaned
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return plain ? plain.slice(0, 280) : null;
}

function summarizeProjectedStoryUi(raw: string): string | null {
  const projected = projectStoryUiText(raw, 'text');
  const lines: string[] = [];
  for (const part of projected.split(/\r?\n+/u)) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) continue;
    if (!lines.includes(trimmed)) lines.push(trimmed);
    if (lines.length >= 12) break;
  }
  if (lines.length) return lines.join(' · ').slice(0, 600);
  return summarizeStoryUiBlock(raw);
}

export function cleanManuscriptMarkdownText(rawText: string): string {
  return projectCustomViewPlainText(stripNativeMediaTokens(rawText));
}

export function parseManuscriptSceneContent(rawText: string): {
  paragraphs: string[];
  storyUiCards: string[];
} {
  const storyUiCards: string[] = [];
  const proseParts: string[] = [];
  for (const segment of parseStoryUi(rawText)) {
    if (segment.kind === 'ui') {
      // Empty roots have no visible content. A raw-text fallback can otherwise
      // mistake part of a quoted attribute containing '>' for a caption.
      if (segment.doc.nodes.length) {
        const summary = summarizeProjectedStoryUi(rawText.slice(segment.start, segment.end));
        if (summary) storyUiCards.push(summary);
      }
      proseParts.push('\n\n');
    } else if (segment.kind === 'legacy') {
      proseParts.push('\n\n');
    } else {
      const cleanedChunk = stripNativeMediaTokens(segment.text);
      const customOccurrences = scanCustomViewTags(cleanedChunk);
      if (customOccurrences.length === 0) {
        proseParts.push(cleanedChunk);
      } else {
        let cursor = 0;
        for (const occ of customOccurrences) {
          proseParts.push(cleanedChunk.slice(cursor, occ.start));
          const summary = projectCustomViewPlainText(occ.raw).replace(/\s+/gu, ' ').trim();
          if (summary) {
            if (occ.standalone) {
              storyUiCards.push(summary.slice(0, 600));
              proseParts.push('\n\n');
            } else {
              proseParts.push(summary);
            }
          }
          cursor = occ.end;
        }
        proseParts.push(cleanedChunk.slice(cursor));
      }
    }
  }
  const withoutUi = proseParts
    .join('')
    .replace(/<uimori-ui\b[^>]*>[\s\S]*?<\/uimori-ui>/giu, (block) => {
      const summary = summarizeStoryUiBlock(block);
      if (summary) storyUiCards.push(summary);
      return '\n\n';
    });
  const paragraphs = withoutUi
    .replace(/\r\n?/gu, '\n')
    .split(/\n{2,}/u)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  return { paragraphs, storyUiCards };
}

export function renderManuscriptProseHtml(paragraph: string, xhtml = false): string {
  const cleaned = stripNativeMediaTokens(paragraph).trim();
  if (!cleaned) return '';
  let html = compileReadingMarkdown(cleaned, [], [], [], { unresolvedImagePolicy: 'omit' })
    .html.replace(/<span data-reading-literal>([\s\S]*?)<\/span>/gu, '$1')
    .replace(/\sdata-prose-(?:start|end)="[^"]*"/gu, '')
    .replace(/\sdata-uimori-prose=""/gu, '')
    .trim();
  if (!html) html = `<p>${escapeHtml(cleaned).replaceAll('\n', '<br>')}</p>`;
  if (!xhtml) return html;
  return html
    .replace(/<br\s*\/?>/giu, '<br/>')
    .replace(/<hr(\s[^/>]*?)?\s*\/?>/giu, '<hr$1/>')
    .replace(/<img(\s[^/>]*?)?\s*\/?>/giu, '<img$1/>')
    .replace(/<input(\s[^/>]*?)?\s*\/?>/giu, '<input$1/>')
    .replace(/\sdisabled(?=(?:\s|\/?>))/gu, ' disabled="disabled"')
    .replace(/\schecked=""/gu, ' checked="checked"')
    .replace(/\sopen(?=(?:\s|\/?>))/gu, ' open="open"');
}

export function renderManuscriptHtmlBook(input: ManuscriptBookInput): string {
  const safeTitle = escapeHtml(input.title || '원고');
  const modeLabel = input.mode === 'source' ? '원문' : '번역';
  const tocItems = input.scenes
    .map(
      (scene, index) => `<li><a href="#scene-${index + 1}">${escapeHtml(scene.heading)}</a></li>`
    )
    .join('\n');

  const renderFigure = (ill: ManuscriptExportIllustration, sceneHeading: string) => {
    const alt = escapeHtml(ill.title || `${sceneHeading} 삽화`);
    const mime = /^image\/[a-z0-9.+-]+$/iu.test(ill.mime) ? ill.mime : 'image/webp';
    return `<figure class="scene-figure"><img src="data:${mime};base64,${ill.base64 ?? ''}" alt="${alt}" loading="lazy">${
      ill.title ? `<figcaption>${escapeHtml(ill.title)}</figcaption>` : ''
    }</figure>`;
  };

  const sceneHtml = input.scenes
    .map((scene, index) => {
      const topFigures: string[] = [];
      const inlineFigures = new Map<number, string[]>();
      const maxIndex = Math.max(0, scene.paragraphs.length - 1);
      for (const ill of scene.illustrations) {
        const rendered = renderFigure(ill, scene.heading);
        if (
          ill.afterParagraphIndex !== undefined &&
          Number.isInteger(ill.afterParagraphIndex) &&
          scene.paragraphs.length > 0
        ) {
          const target = Math.max(0, Math.min(maxIndex, ill.afterParagraphIndex));
          const list = inlineFigures.get(target) ?? [];
          list.push(rendered);
          inlineFigures.set(target, list);
        } else {
          topFigures.push(rendered);
        }
      }
      const bodyParts = scene.paragraphs.map((paragraph, pIdx) => {
        const blockHtml = renderManuscriptProseHtml(paragraph, false);
        const after = inlineFigures.get(pIdx);
        return after?.length ? `${blockHtml}\n${after.join('\n')}` : blockHtml;
      });
      const cards = scene.storyUiCards
        .map(
          (card) =>
            `<aside class="story-ui-card" aria-label="스토리 카드"><p>${escapeHtml(card)}</p></aside>`
        )
        .join('\n');
      return `<section class="scene" id="scene-${index + 1}">
  <h2>${escapeHtml(scene.heading)}</h2>
  ${topFigures.join('\n')}
  <div class="scene-body">${bodyParts.join('\n')}</div>
  ${cards}
</section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="ko" data-theme="sepia">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle} — ${modeLabel}</title>
  <style>
    :root, html[data-theme="sepia"] {
      --bg: #f6f1e7;
      --paper: #fcf9f2;
      --ink: #2c241b;
      --muted: #6f6254;
      --line: #e2d7c5;
      --accent: #8b5a2b;
      --card: #f1e9da;
    }
    html[data-theme="light"] {
      --bg: #f4f5f7;
      --paper: #ffffff;
      --ink: #1b1d22;
      --muted: #616774;
      --line: #e3e6ec;
      --accent: #2d5aa0;
      --card: #f7f9fc;
    }
    html[data-theme="dark"] {
      --bg: #121417;
      --paper: #191c21;
      --ink: #e7e3da;
      --muted: #9b978f;
      --line: #2d323b;
      --accent: #d4a36a;
      --card: #21252c;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: "Noto Serif KR", "Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", Georgia, serif;
      line-height: 1.88;
      -webkit-font-smoothing: antialiased;
    }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 10;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 20px;
      background: color-mix(in srgb, var(--paper) 90%, transparent);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--line);
      font-family: "Pretendard", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .topbar-title {
      font-size: 0.92rem;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .theme-switch {
      display: inline-flex;
      gap: 4px;
      flex-shrink: 0;
    }
    .theme-switch button {
      border: 1px solid var(--line);
      background: var(--paper);
      color: var(--ink);
      border-radius: 999px;
      padding: 4px 11px;
      font-size: 0.8rem;
      cursor: pointer;
    }
    .theme-switch button[aria-pressed="true"] {
      border-color: var(--accent);
      background: var(--accent);
      color: #fff;
    }
    main {
      max-width: 44rem;
      margin: 28px auto 64px;
      padding: 40px 32px 56px;
      background: var(--paper);
      border: 1px solid var(--line);
      border-radius: 14px;
      box-shadow: 0 12px 36px rgba(0, 0, 0, 0.06);
    }
    .book-header {
      padding-bottom: 24px;
      margin-bottom: 28px;
      border-bottom: 1px solid var(--line);
    }
    .book-header h1 {
      margin: 0 0 8px;
      font-size: 1.85rem;
      line-height: 1.3;
    }
    .book-meta {
      margin: 0;
      color: var(--muted);
      font-size: 0.88rem;
      font-family: "Pretendard", -apple-system, sans-serif;
    }
    .toc {
      margin: 0 0 32px;
      padding: 14px 18px;
      background: var(--card);
      border-radius: 10px;
      font-family: "Pretendard", -apple-system, sans-serif;
      font-size: 0.9rem;
    }
    .toc summary { cursor: pointer; font-weight: 600; }
    .toc ol { margin: 10px 0 0; padding-left: 20px; }
    .toc a { color: var(--ink); text-decoration: none; }
    .toc a:hover { color: var(--accent); text-decoration: underline; }
    .scene + .scene {
      margin-top: 44px;
      padding-top: 32px;
      border-top: 1px solid var(--line);
    }
    .scene h2 {
      margin: 0 0 18px;
      font-size: 1.2rem;
      color: var(--accent);
      letter-spacing: -0.01em;
    }
    .scene-body p {
      margin: 0 0 1.15em;
      text-align: justify;
      word-break: keep-all;
      overflow-wrap: anywhere;
    }
    .scene-body blockquote {
      margin: 1em 0 1.25em;
      padding: 0.6em 1em;
      border-left: 3px solid var(--accent);
      background: var(--card);
      border-radius: 0 8px 8px 0;
    }
    .scene-body blockquote > p:last-child { margin-bottom: 0; }
    .scene-body ul, .scene-body ol { margin: 0 0 1.15em; padding-left: 1.5em; }
    .scene-body hr { border: 0; border-top: 1px solid var(--line); margin: 1.8em 0; }
    .scene-body pre {
      margin: 0 0 1.2em;
      padding: 12px 14px;
      background: var(--card);
      border-radius: 8px;
      overflow-x: auto;
      font-size: 0.88em;
    }
    .scene-body code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
    .scene-body .prose-table-wrap { overflow-x: auto; margin: 0 0 1.2em; }
    .scene-body table { border-collapse: collapse; width: 100%; font-size: 0.92em; }
    .scene-body th, .scene-body td { border: 1px solid var(--line); padding: 6px 10px; text-align: left; }
    .scene-body th { background: var(--card); }
    .scene-body details { margin: 0 0 1.1em; padding: 10px 14px; background: var(--card); border-radius: 8px; }
    .scene-body summary { cursor: pointer; font-weight: 600; }
    .scene-figure {
      margin: 0 0 22px;
      text-align: center;
    }
    .scene-figure img {
      max-width: 100%;
      height: auto;
      border-radius: 10px;
      border: 1px solid var(--line);
    }
    .scene-figure figcaption {
      margin-top: 6px;
      color: var(--muted);
      font-size: 0.82rem;
      font-family: "Pretendard", -apple-system, sans-serif;
    }
    .story-ui-card {
      margin: 18px 0 0;
      padding: 12px 16px;
      border-left: 3px solid var(--accent);
      background: var(--card);
      border-radius: 0 8px 8px 0;
      font-family: "Pretendard", -apple-system, sans-serif;
      font-size: 0.88rem;
      color: var(--muted);
    }
    .story-ui-card p { margin: 0; }
    @media (max-width: 640px) {
      main { margin: 0; border: 0; border-radius: 0; padding: 24px 18px 48px; box-shadow: none; }
    }
    @media print {
      .topbar, .toc { display: none; }
      body { background: #fff; color: #000; }
      main { border: 0; box-shadow: none; margin: 0; padding: 0; max-width: none; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <span class="topbar-title">${safeTitle}</span>
    <div class="theme-switch" role="group" aria-label="읽기 테마">
      <button type="button" data-set-theme="light" aria-pressed="false">밝게</button>
      <button type="button" data-set-theme="sepia" aria-pressed="true">종이</button>
      <button type="button" data-set-theme="dark" aria-pressed="false">어둡게</button>
    </div>
  </header>
  <main>
    <div class="book-header">
      <h1>${safeTitle}</h1>
      <p class="book-meta">${modeLabel} · ${input.scenes.length}개 장면 · ${escapeHtml(input.exportedAt.slice(0, 10))}</p>
    </div>
    ${
      input.scenes.length > 1
        ? `<details class="toc"><summary>목차 (${input.scenes.length}장면)</summary><ol>${tocItems}</ol></details>`
        : ''
    }
    ${sceneHtml}
  </main>
  <script>
    (function(){
      var root = document.documentElement;
      var buttons = document.querySelectorAll('[data-set-theme]');
      function apply(theme) {
        root.setAttribute('data-theme', theme);
        buttons.forEach(function(btn){
          btn.setAttribute('aria-pressed', btn.getAttribute('data-set-theme') === theme ? 'true' : 'false');
        });
      }
      buttons.forEach(function(btn){
        btn.addEventListener('click', function(){ apply(btn.getAttribute('data-set-theme') || 'sepia'); });
      });
    })();
  </script>
</body>
</html>
`;
}
