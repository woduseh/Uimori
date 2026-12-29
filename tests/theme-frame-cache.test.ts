import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DEFAULT_THEME_TEMPLATE } from '../core/themes.js';

type StubSlot = {
  tagName: 'SLOT';
  name: string;
  cloneNode: () => StubSlot;
};

type StubFragment = {
  children: StubSlot[];
  append: (...nodes: StubSlot[]) => void;
  querySelectorAll: (selector: string) => StubSlot[];
  cloneNode: () => StubFragment;
};

function makeSlot(name = ''): StubSlot {
  const slot: StubSlot = {
    tagName: 'SLOT',
    name,
    cloneNode: () => makeSlot(slot.name),
  };
  return slot;
}

function makeFragment(initial: StubSlot[] = []): StubFragment {
  const frag: StubFragment = {
    children: [...initial],
    append(...nodes: StubSlot[]) {
      this.children.push(...nodes);
    },
    querySelectorAll(selector: string) {
      if (selector === 'slot') return [...this.children];
      return [];
    },
    cloneNode() {
      return makeFragment(this.children.map((child) => child.cloneNode()));
    },
  };
  return frag;
}

function parseSlotNamesFromHtml(html: string): string[] {
  const names: string[] = [];
  for (const match of html.matchAll(/<slot(?:\s+name="([^"]*)")?[^>]*>/giu)) {
    names.push(match[1] ?? '');
  }
  return names;
}

const mockDomPurify = vi.hoisted(() => {
  const obj = {
    removed: [] as unknown[],
    sanitize: vi.fn((input: unknown) => {
      const html = (input as { rawHtml: string }).rawHtml;
      const hadScript = /<script\b/iu.test(html);
      obj.removed = hadScript ? [{ element: {} }] : [];
      return makeFragment(
        parseSlotNamesFromHtml(html).map((name) => makeSlot(name))
      ) as unknown as DocumentFragment;
    }),
  };
  return obj;
});

vi.mock('dompurify', () => ({
  default: mockDomPurify,
}));

import { parseThemeTemplate, themeTemplate } from '../web/features/settings/ThemeFrame.js';

const originalDocument = globalThis.document;

beforeEach(() => {
  mockDomPurify.sanitize.mockClear();
  mockDomPurify.removed = [];
  const stubDocument = {
    createDocumentFragment: () => makeFragment(),
    createElement: (tag: string) => {
      if (tag === 'slot') return makeSlot();
      if (tag === 'template') {
        let raw = '';
        return {
          get innerHTML() {
            return raw;
          },
          set innerHTML(value: string) {
            raw = value;
          },
          get content() {
            return { rawHtml: raw };
          },
        };
      }
      return { tagName: tag.toUpperCase() };
    },
  };
  Object.defineProperty(globalThis, 'document', {
    value: stubDocument,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  if (originalDocument === undefined) {
    Reflect.deleteProperty(globalThis, 'document');
  } else {
    Object.defineProperty(globalThis, 'document', {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
  }
});

describe('ThemeFrame template caching and sanitization', () => {
  test('fast-paths DEFAULT_THEME_TEMPLATE without invoking DOMPurify and returns fresh clones', () => {
    const first = parseThemeTemplate('');
    const second = parseThemeTemplate(DEFAULT_THEME_TEMPLATE);

    expect(mockDomPurify.sanitize).not.toHaveBeenCalled();
    expect(first.strippedCount).toBe(0);
    expect(second.strippedCount).toBe(0);
    expect(first.fragment).not.toBe(second.fragment);

    const slotNames = (frag: DocumentFragment) =>
      [...frag.querySelectorAll('slot')].map((slot) => slot.name);
    expect(slotNames(first.fragment)).toEqual(['request', 'heading', 'body', 'actions', '']);
    expect(slotNames(second.fragment)).toEqual(['request', 'heading', 'body', 'actions', '']);

    // Mutating the returned clone does not affect cached clones
    (first.fragment as unknown as StubFragment).children.length = 0;
    const third = themeTemplate('');
    expect(slotNames(third)).toEqual(['request', 'heading', 'body', 'actions', '']);
  });

  test('caches custom sanitized templates, preserves strippedCount, and validates slots', () => {
    const customHtml =
      '<article class="card"><script>alert(1)</script><slot name="portrait"></slot><slot name="request"></slot><slot name="heading"></slot><slot name="body"></slot><slot name="actions"></slot></article>';

    const first = parseThemeTemplate(customHtml);
    const second = parseThemeTemplate(customHtml);

    expect(mockDomPurify.sanitize).toHaveBeenCalledTimes(1);
    expect(first.strippedCount).toBe(1);
    expect(second.strippedCount).toBe(1);
    const names = [...second.fragment.querySelectorAll('slot')].map((s) => s.name);
    expect(names).toContain('portrait');
    expect(names).toContain('');
    expect(first.fragment).not.toBe(second.fragment);
  });

  test('throws on invalid slot templates without polluting cache', () => {
    expect(() => parseThemeTemplate('<div><slot name="heading"></slot></div>')).toThrow(
      /slot name="request"/
    );
    expect(() =>
      parseThemeTemplate(
        '<slot name="request"></slot><slot name="heading"></slot><slot name="body"></slot><slot name="actions"></slot><slot name="unknown"></slot>'
      )
    ).toThrow(/알 수 없는 레이아웃 슬롯/);
  });
});
