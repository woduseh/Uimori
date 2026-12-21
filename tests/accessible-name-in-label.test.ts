import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { LoreResetChip } from '../web/features/story/ComposerMore.js';
import { ActivityBar } from '../web/features/workspace/ActivityBar.js';
import { SaveButton } from '../web/ui/SaveButton.js';
import { parseSource, sourceFiles, walkAst, type AstNode } from './fixtures/source-imports.js';

const root = fileURLToPath(new URL('../', import.meta.url));

const INTERACTIVE_TAGS = new Set(['button', 'a', 'summary']);
const SECONDARY_CLASS_RE =
  /(?:^|\s)(?:sr-only|badge|ui-badge|.*-badges?|.*-meta|.*-subtitle|.*-tag|.*-pill|.*-status|.*-count|.*-hint|.*-note|.*-summary|.*-selected)(?:\s|$)/u;
const PUNCTUATION_ONLY_RE = /^[\p{P}\p{S}\p{Z}0-9]+$/u;

function normalizeText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function getAttributes(opening: AstNode): Map<string, AstNode | null> {
  const attrs = new Map<string, AstNode | null>();
  const list = (opening.attributes as AstNode[] | undefined) ?? [];
  for (const attr of list) {
    if (attr.type === 'JSXAttribute') {
      const name = attr.name as AstNode | undefined;
      if (name?.type === 'JSXIdentifier' && typeof name.name === 'string') {
        attrs.set(name.name, (attr.value as AstNode | null | undefined) ?? null);
      }
    }
  }
  return attrs;
}

function isAriaHidden(attrs: Map<string, AstNode | null>): boolean {
  const value = attrs.get('aria-hidden');
  if (!value) return false;
  if (value.type === 'StringLiteral') return value.value === 'true';
  if (value.type === 'JSXExpressionContainer') {
    const expr = value.expression as AstNode | undefined;
    return expr?.type === 'BooleanLiteral' && expr.value === true;
  }
  return false;
}

function getStaticClassName(attrs: Map<string, AstNode | null>): string {
  const value = attrs.get('className');
  if (!value) return '';
  if (value.type === 'StringLiteral' && typeof value.value === 'string') return value.value;
  if (value.type === 'JSXExpressionContainer') {
    const expr = value.expression as AstNode | undefined;
    if (expr?.type === 'StringLiteral' && typeof expr.value === 'string') return expr.value;
    if (expr?.type === 'TemplateLiteral') {
      const quasis = (expr.quasis as AstNode[] | undefined) ?? [];
      return quasis
        .map((q) => {
          const v = q.value as { cooked?: string; raw?: string } | undefined;
          return v?.cooked ?? v?.raw ?? '';
        })
        .join(' ');
    }
  }
  return '';
}

function extractStaticStrings(node: AstNode | null | undefined, includeChildren = false): string[] {
  if (!node) return [];
  if (node.type === 'JSXText' && typeof node.value === 'string') {
    const t = normalizeText(node.value);
    return t ? [t] : [];
  }
  if (node.type === 'StringLiteral' && typeof node.value === 'string') {
    const t = normalizeText(node.value);
    return t ? [t] : [];
  }
  if (node.type === 'TemplateLiteral') {
    const quasis = (node.quasis as AstNode[] | undefined) ?? [];
    const expressions = (node.expressions as AstNode[] | undefined) ?? [];
    const parts: string[] = [];
    for (const q of quasis) {
      const v = q.value as { cooked?: string; raw?: string } | undefined;
      const t = normalizeText(v?.cooked ?? v?.raw ?? '');
      if (t) parts.push(t);
    }
    for (const expr of expressions) {
      parts.push(...extractStaticStrings(expr, includeChildren));
    }
    return parts;
  }
  if (node.type === 'JSXExpressionContainer') {
    return extractStaticStrings(node.expression as AstNode | undefined, includeChildren);
  }
  if (node.type === 'ConditionalExpression') {
    return [
      ...extractStaticStrings(node.consequent as AstNode | undefined, includeChildren),
      ...extractStaticStrings(node.alternate as AstNode | undefined, includeChildren),
    ];
  }
  if (node.type === 'LogicalExpression') {
    return [
      ...extractStaticStrings(node.left as AstNode | undefined, includeChildren),
      ...extractStaticStrings(node.right as AstNode | undefined, includeChildren),
    ];
  }
  if (node.type === 'ParenthesizedExpression') {
    return extractStaticStrings(node.expression as AstNode | undefined, includeChildren);
  }
  if (node.type === 'JSXFragment' && includeChildren) {
    const children = (node.children as AstNode[] | undefined) ?? [];
    return children.flatMap((child) => extractVisibleStrings(child));
  }
  if (node.type === 'JSXElement' && includeChildren) {
    return extractVisibleStrings(node);
  }
  return [];
}

function extractVisibleStrings(node: AstNode | null | undefined): string[] {
  if (!node) return [];
  if (node.type === 'JSXText' || node.type === 'JSXExpressionContainer') {
    return extractStaticStrings(node, true);
  }
  if (node.type === 'JSXFragment') {
    const children = (node.children as AstNode[] | undefined) ?? [];
    return children.flatMap((child) => extractVisibleStrings(child));
  }
  if (node.type === 'JSXElement') {
    const opening = node.openingElement as AstNode | undefined;
    const name = opening?.name as AstNode | undefined;
    if (name?.type !== 'JSXIdentifier' || typeof name.name !== 'string') return [];
    // Skip PascalCase custom components (icons, badges, avatars)
    if (!/^[a-z]/u.test(name.name)) return [];
    // Skip <small> secondary descriptions / card metadata
    if (name.name === 'small') return [];
    const attrs = getAttributes(opening!);
    if (isAriaHidden(attrs)) return [];
    const cls = getStaticClassName(attrs);
    if (SECONDARY_CLASS_RE.test(cls)) return [];
    const children = (node.children as AstNode[] | undefined) ?? [];
    return children.flatMap((child) => extractVisibleStrings(child));
  }
  return [];
}

function findStrongElements(nodes: AstNode[]): AstNode[] {
  const found: AstNode[] = [];
  for (const node of nodes) {
    if (node.type !== 'JSXElement') continue;
    const opening = node.openingElement as AstNode | undefined;
    const name = opening?.name as AstNode | undefined;
    if (name?.type === 'JSXIdentifier' && name.name === 'strong') {
      found.push(node);
      continue;
    }
    if (opening && isAriaHidden(getAttributes(opening))) continue;
    found.push(...findStrongElements((node.children as AstNode[] | undefined) ?? []));
  }
  return found;
}

type LabelInNameViolation = {
  file: string;
  line: number;
  tag: string;
  missing: string[];
  ariaLabelParts: string[];
};

function findLabelInNameViolations(source: string, file: string): LabelInNameViolation[] {
  const ast = parseSource(source, file);
  const violations: LabelInNameViolation[] = [];

  walkAst(ast.program, (node) => {
    if (node.type !== 'JSXElement') return;
    const opening = node.openingElement as AstNode | undefined;
    const name = opening?.name as AstNode | undefined;
    const tag = name?.type === 'JSXIdentifier' && typeof name.name === 'string' ? name.name : '';
    if (!opening) return;

    const attrs = getAttributes(opening);
    const roleAttr = attrs.get('role');
    const roleValue =
      roleAttr?.type === 'StringLiteral' && typeof roleAttr.value === 'string'
        ? roleAttr.value
        : null;

    if (!INTERACTIVE_TAGS.has(tag) && roleValue !== 'button') return;
    if (!attrs.has('aria-label')) return;

    const ariaValue = attrs.get('aria-label');
    const ariaParts = extractStaticStrings(ariaValue, false);
    // Opaque runtime props (e.g. aria-label={label}) cannot be statically compared
    if (ariaParts.length === 0) return;

    const children = (node.children as AstNode[] | undefined) ?? [];
    const strongTitles = findStrongElements(children);
    const labelNodes = strongTitles.length > 0 ? strongTitles : children;
    const visibleParts = labelNodes
      .flatMap((child) => extractVisibleStrings(child))
      .filter((part) => !PUNCTUATION_ONLY_RE.test(part));
    if (visibleParts.length === 0) return;

    const ariaJoined = ariaParts.join(' ').toLowerCase();
    const missing = visibleParts.filter((part) => !ariaJoined.includes(part.toLowerCase()));
    if (missing.length > 0) {
      violations.push({
        file,
        line: node.loc?.start?.line ?? 0,
        tag: tag || `role="${roleValue}"`,
        missing,
        ariaLabelParts: ariaParts,
      });
    }
  });

  return violations;
}

describe('WCAG 2.2 SC 2.5.3 Label in Name AST guard', () => {
  test('rejects synthetic F96 violations across button, a, summary, and role="button"', () => {
    const badFixture = `
      export function BadControls({ checking, count }: { checking: boolean; count: number }) {
        return (
          <div>
            <button type="button" aria-label="새 삽화 프리셋"><span>새 프리셋</span></button>
            <button type="button" aria-label="조회 로어 다시 포함">조회 로어 제외</button>
            <button type="button" aria-label={\`진행 중 \${count}개\`}>{\`진행 중 \${count}건\`}</button>
            <button type="button" aria-label="Codex 상태 다시 확인">
              {checking ? '확인 중…' : '다시 확인'}
            </button>
            <summary aria-label="입력 번역 언어: 한국어">KO</summary>
            <a href="/docs" aria-label="문서 열기">가이드</a>
            <div role="button" aria-label="닫기">취소</div>
          </div>
        );
      }
    `;
    const violations = findLabelInNameViolations(badFixture, 'fixture.tsx');
    expect(violations).toHaveLength(7);
    expect(violations.map((v) => v.missing)).toEqual([
      ['새 프리셋'],
      ['조회 로어 제외'],
      ['건'],
      ['확인 중…'],
      ['KO'],
      ['가이드'],
      ['취소'],
    ]);
  });

  test('accepts compliant G208, G211, sr-only, and icon-only controls', () => {
    const goodFixture = `
      export function GoodControls({ checking, count }: { checking: boolean; count: number }) {
        return (
          <div>
            <button type="button"><span>새 프리셋</span></button>
            <button type="button" aria-label="원문 초안 있음. 이어서 편집">원문 초안 있음</button>
            <button type="button" aria-label={\`작업 현황: 진행 중 \${count}건\`}>
              {\`진행 중 \${count}건\`}
            </button>
            <button type="button">
              조회 로어 제외<span className="sr-only"> 해제</span>
            </button>
            <button type="button">
              <span className="sr-only">Codex 상태 </span>
              {checking ? '확인 중…' : '다시 확인'}
            </button>
            <button type="button" aria-label="닫기">
              <CloseIcon aria-hidden="true" />
            </button>
          </div>
        );
      }
    `;
    expect(findLabelInNameViolations(goodFixture, 'good.tsx')).toEqual([]);
  });

  test('web/**/*.tsx has zero static SC 2.5.3 Label in Name violations', () => {
    const tsxFiles = sourceFiles(root, 'web').filter((file) => file.endsWith('.tsx'));
    const allViolations = tsxFiles.flatMap((file) =>
      findLabelInNameViolations(readFileSync(join(root, file), 'utf8'), file)
    );
    expect(allViolations).toEqual([]);
  });
});

describe('Dynamic accessible name component rendering', () => {
  test('SaveButton omits aria-label when visible text is shown and keeps it in icon-only mode', () => {
    const idleHtml = renderToStaticMarkup(createElement(SaveButton, { label: '프리셋 저장' }));
    expect(idleHtml).not.toContain('aria-label=');
    expect(idleHtml).toContain('<span class="sr-only">프리셋 </span><span>저장</span>');

    const busyHtml = renderToStaticMarkup(
      createElement(SaveButton, { label: '프리셋 저장', 'aria-busy': true })
    );
    expect(busyHtml).not.toContain('aria-label=');
    expect(busyHtml).toContain('<span class="sr-only">프리셋 </span><span>저장 중…</span>');

    const customBusyHtml = renderToStaticMarkup(
      createElement(SaveButton, { label: '이미지 등록', text: '등록', 'aria-busy': true })
    );
    expect(customBusyHtml).not.toContain('aria-label=');
    expect(customBusyHtml).toContain('<span class="sr-only">이미지 </span><span>처리 중…</span>');

    const suffixHtml = renderToStaticMarkup(
      createElement(SaveButton, { label: '고급 설정 적용하기', text: '저장' })
    );
    expect(suffixHtml).not.toContain('aria-label=');
    expect(suffixHtml).toContain(
      '<span>저장</span><span class="sr-only">, 고급 설정 적용하기</span>'
    );

    const iconOnlyHtml = renderToStaticMarkup(
      createElement(SaveButton, { label: '빠른 저장', text: '' })
    );
    expect(iconOnlyHtml).toContain('aria-label="빠른 저장"');
  });

  test('ActivityBar toggle button exposes visible status label alongside sr-only toggleLabel', () => {
    const html = renderToStaticMarkup(
      createElement(ActivityBar, {
        tone: 'running',
        issue: false,
        label: '응답 생성 중',
        extra: 0,
        expanded: true,
        collapsed: false,
        toggleLabel: '작업 상태 숨기기',
        toggleTitle: '상태 표시만 숨겨요.',
        onToggle: () => {},
      })
    );
    const toggleButtonMatch = html.match(
      /<button[^>]*class="activity-toggle"[^>]*>[\s\S]*?<\/button>/u
    );
    expect(toggleButtonMatch).not.toBeNull();
    const toggleHtml = toggleButtonMatch![0];
    expect(toggleHtml).not.toContain('aria-label=');
    expect(toggleHtml).toContain('<span class="activity-label">응답 생성 중</span>');
    expect(toggleHtml).toContain('<span class="sr-only"> 작업 상태 숨기기</span>');
  });

  test('LoreResetChip exposes visible exclusion label with sr-only release suffix', () => {
    const html = renderToStaticMarkup(
      createElement(LoreResetChip, { selected: true, disabled: false, onChange: () => {} })
    );
    expect(html).not.toContain('aria-label=');
    expect(html).toContain('조회 로어 제외<span class="sr-only"> 해제</span>');
  });
});
