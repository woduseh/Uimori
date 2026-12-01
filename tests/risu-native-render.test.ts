import { describe, expect, test } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeRisuBackground, type RisuContentSource } from '../core/risu-native.js';
import { defaultProfile } from '../core/product.js';
import type { RunSnapshot } from '../core/types.js';
import { nativeRisuContext } from '../server/risu/risu-native-context.js';
import {
  createNativeRisuCbs,
  createNativeRisuCbsSession,
  evaluateNativeRisuFields,
} from '../server/risu/risu-native-cbs.js';
import { EXECUTION_INPUT_MAX_CHARS } from '../core/content-limits.js';
import {
  processNativeRisuText,
  processNativeRisuTextInWorker,
  renderNativeRisuMessage,
} from '../server/risu/risu-native-render.js';
import { cardZip } from '../server/risu/character-card-file.js';
import { readEmbeddedRisuModule } from '../server/risu/risu-module-file.js';

const native = (extra: Partial<RisuContentSource> = {}): RisuContentSource => ({
  version: 1,
  card: { name: 'Guide', first_mes: 'Choose', extensions: { risuai: {} } },
  assets: [],
  sourceHash: 'a'.repeat(64),
  ...extra,
});

test('a card script that styles quoted speech leaves the story UI slot intact', async () => {
  const result = await renderNativeRisuMessage({
    native: native({
      card: {
        name: 'Guide',
        extensions: {
          risuai: {
            customScripts: [
              {
                type: 'editdisplay',
                in: '"(.+?)"',
                out: '<span class="say">"$1"</span>',
                flag: 'g',
              },
            ],
          },
        },
      },
    }),
    text: '그가 말했다. "왔어."\n\n<div data-uimori-story-ui=0></div>\n\n끝',
    context: { variables: {} },
  });
  expect(result.html).toContain('<span class="say">');
  expect(result.html).toContain('<div data-uimori-story-ui=0></div>');
});

test('literal fields before and after CBS preserve limits, aliases, roles and shared writes', () => {
  const input = native();
  const before = structuredClone(input);
  const variables: Record<string, string> = {};
  const cbs = createNativeRisuCbs({
    native: input,
    variables,
    userName: 'Reader',
    messages: [{ role: 'user', data: 'Earlier request' }],
  });
  const issues = cbs.issues;
  expect(() => cbs.parse('가'.repeat(EXECUTION_INPUT_MAX_CHARS + 1))).toThrow(
    'RISU_NATIVE_TEXT_LIMIT'
  );
  expect(cbs.parse('긴 일반 원고.\n\n그대로 남겨요.')).toBe('긴 일반 원고.\n\n그대로 남겨요.');
  expect(cbs.parse('<char>|<user>|{{role}}{{setvar::step::first}}', 'assistant')).toBe(
    'Guide|Reader|char'
  );
  expect(cbs.parse('Next plain field')).toBe('Next plain field');
  expect(cbs.parse('{{getvar::step}}|{{role}}{{setvar::step::last}}')).toBe('first|user');
  expect(cbs.parse('{{screenwidth}}')).toBe('');
  expect(issues).toEqual(['screenwidth']);
  expect(variables).toEqual({ step: 'last' });
  expect(input).toEqual(before);
});
test('viewport CBS aliases drive authored responsive CSS and remain unsupported without a browser', async () => {
  const input = native({
    card: {
      name: 'Guide',
      extensions: {
        risuai: {
          backgroundHTML:
            '<style>.panel { {{#if {{? {{screen_width}} > 768 }} }}width:33%;right:-33%;{{/if}}{{#if {{? {{screen_width}} <= 768 }} }}width:100%;right:-100%;{{/if}} }</style>',
        },
      },
    },
  });
  const text = '{{screenwidth}}|{{screen_width}}|{{screenheight}}|{{screen_height}}';
  for (const [viewport, expected, closed] of [
    [{ width: 1845, height: 1194 }, '1845|1845|1194|1194', 'right:-33%'],
    [{ width: 412, height: 915 }, '412|412|915|915', 'right:-100%'],
  ] as const) {
    const result = await renderNativeRisuMessage({
      native: input,
      text,
      context: { variables: {}, viewport, displaying: true },
    });
    expect(result.html).toContain(expected);
    expect(result.html).toContain(closed);
    expect(result.issues).toEqual([]);
  }
  const withoutBrowser = await renderNativeRisuMessage({
    native: input,
    text,
    context: { variables: {} },
  });
  expect(withoutBrowser.issues).toEqual(['screenwidth', 'screenheight']);
});
test('module backgrounds follow the character background in attachment order as RisuAI joins them', async () => {
  const sources: RisuContentSource[] = [
    native({
      card: { name: 'Guide', extensions: { risuai: { backgroundHTML: '<i>{{char}}</i>' } } },
      module: { backgroundEmbedding: '<u>embedded</u>' },
    }),
    native({ card: {}, module: { backgroundEmbedding: '<b>{{user}}</b>' } }),
    native({ card: {}, module: { regex: [] } }),
    native({ card: {}, module: { backgroundEmbedding: '<s>last</s>' } }),
  ];
  const snapshot: RunSnapshot = {
    chatId: 'backgrounds',
    parentRevision: null,
    settingsRevision: 1,
    settings: { maxCalls: 1 },
    request: '',
    history: [],
    resources: [],
    profile: {
      ...defaultProfile('backgrounds'),
      models: {},
      packages: sources.map((nativeRisu, index) => ({
        version: 2 as const,
        id: `package-${index}`,
        revision: 1,
        title: index ? `Module ${index}` : 'Guide',
        description: '',
        body: '',
        lore: [],
        nativeRisu,
      })),
      packageAttachments: sources.map((_, index) => ({
        id: `package-${index}`,
        revision: 1,
        role: index ? ('module' as const) : ('bot' as const),
      })),
    },
  };
  const context = nativeRisuContext(snapshot)!;
  const result = await renderNativeRisuMessage({
    native: context.native,
    text: 'Scene',
    context: { ...context, userName: 'Reader' },
  });
  const modules = ['<u>embedded</u>', '<b>Reader</b>', '<s>last</s>'];
  const risuAi = `<i>Guide</i>\n${modules.map((part) => `\n${part}\n`).join('')}`;
  expect(result.html.slice(0, result.html.indexOf('<div class="risu-chat'))).toBe(risuAi);
  expect(nativeRisuBackground(context.native)).toBe('<i>{{char}}</i>');
});
test('native CBS preserves shared variable writes across fields and native button/condition markup', async () => {
  const input = native();
  const result = await evaluateNativeRisuFields({
    native: input,
    fields: {
      one: '{{setvar::route::2}}{{char}}',
      two: '{{#if {{equal::{{getvar::route}}::2}}}}{{button::Enter::go}}{{/if}}',
    },
    context: { variables: {}, userName: 'Reader' },
  });
  expect(result.fields.one).toBe('Guide');
  expect(result.fields.two).toContain('risu-trigger="go"');
  expect(result.variables.route).toBe('2');
});
test('explicit preset field roles override the indexed conversation role', async () => {
  const result = await evaluateNativeRisuFields({
    native: native(),
    fields: { system: '{{role}}', user: '{{role}}', assistant: '{{role}}' },
    fieldRoles: { system: 'system', user: 'user', assistant: 'assistant' },
    context: {
      variables: {},
      messageIndex: 0,
      messages: [
        { role: 'user', data: 'Earlier request' },
        { role: 'char', data: 'Later scene' },
      ],
    },
  });
  expect(result.fields).toEqual({ system: 'system', user: 'user', assistant: 'char' });
});

test('CBS sessions propagate variable writes while each call uses its latest context', async () => {
  const session = createNativeRisuCbsSession();
  const context = {
    native: native(),
    variables: {} as Record<string, string>,
    globalVariables: { route: 'first' },
    now: 1000,
    charName: 'First',
  };
  const expression = '{{getvar::score}}|{{getglobalvar::route}}|{{unixtime}}|{{char}}';
  try {
    expect(await session.evaluate('{{setvar::score::3}}' + expression, context)).toBe(
      '3|first|1|First'
    );
    context.globalVariables.route = 'next';
    context.now = 2000;
    context.charName = 'Next';
    expect(await session.evaluate(expression, context)).toBe('3|next|2|Next');
    expect(await session.evaluate(expression, { ...context, variables: {} })).toBe(
      'null|next|2|Next'
    );
    expect(context.variables).toEqual({ score: '3' });
  } finally {
    await session.close();
  }
});
test('overlapping CBS calls do not terminate the active evaluation', async () => {
  const session = createNativeRisuCbsSession();
  const context = { native: native(), variables: {} };
  try {
    const first = session.evaluate('{{char}}', context);
    await expect(session.evaluate('{{user}}', context)).rejects.toThrow('RISU_NATIVE_WORKER_BUSY');
    expect(await first).toBe('Guide');
    expect(await session.evaluate('{{char}}', context)).toBe('Guide');
  } finally {
    await session.close();
  }
});
test.each(['closed', 'cancelled'] as const)(
  'a failed CBS evaluation cannot restart after its owner is %s',
  async (state) => {
    const controller = new AbortController();
    const session = createNativeRisuCbsSession(controller.signal);
    const context = { native: native(), variables: {} };
    try {
      await expect(session.evaluate('{{cbr::40000000}}x', context)).rejects.toThrow(
        'RISU_CBS_OUTPUT_LIMIT'
      );
      if (state === 'closed') await session.close();
      else controller.abort();
      await expect(session.evaluate('{{char}}', context)).rejects.toThrow(
        state === 'closed' ? 'RISU_NATIVE_WORKER_CLOSED' : 'CANCELLED'
      );
    } finally {
      await session.close();
    }
  }
);
test.each([
  ['editinput', 1, 'user'],
  ['editoutput', 1, 'char'],
  ['editprocess', 1, 'user'],
  ['editdisplay', 0, 'char'],
] as const)(
  '%s evaluates initial text and regex CBS with message %i role %s',
  async (mode, messageIndex, expectedRole) => {
    const input = native({
      module: {
        regex: [
          {
            type: mode,
            in: 'MARKER_{{role}}',
            out: 'AFTER_{{role}}',
            ableFlag: true,
            flag: 'g<cbs>',
          },
        ],
      },
    });
    const result = await processNativeRisuText({
      native: input,
      mode,
      text:
        '{{#if {{equal::{{role}}::' + expectedRole + '}}}}INITIAL{{/if}}|MARKER_' + expectedRole,
      context: {
        variables: {},
        messageIndex,
        messages:
          mode === 'editinput'
            ? [{ role: 'char', data: 'Previous scene' }]
            : [
                { role: 'char', data: 'Previous scene' },
                { role: 'user', data: 'Current input' },
              ],
      },
    });
    expect(result.text).toBe(`INITIAL|AFTER_${expectedRole}`);
    expect(result.issues).toEqual([]);
  }
);

test('native display follows CBS/regex/assets and keeps HTML CSS without mutating durable vars', async () => {
  const input = native({
    assets: [{ name: 'room', uri: 'embeded://room.png', imageId: 'room' }],
    module: {
      regex: [
        {
          in: '<selector>',
          out: '<style>.card {background:url({{raw::room}})}</style><div class="card">{{button::Go::enter}}</div>',
          type: 'editdisplay',
        },
      ],
    },
  });
  const variables = {};
  const result = await renderNativeRisuMessage({
    native: input,
    text: '{{setvar::local::1}}<selector>\n\n**Hello**',
    context: { variables, assetUrls: { room: '/api/package-image-blobs/abc' } },
  });
  expect(result.html).toContain('risu-trigger="enter"');
  expect(result.html).toContain('<style>');
  expect(result.html).toContain('/api/package-image-blobs/abc');
  expect(result.html).toContain('<strong>Hello</strong>');
  expect(variables).toEqual({});
});

test.each([
  [' SCENE - ANNOYED.PNG ', ['scene_annoyed.webp'], 0],
  ['portrait-1.webp', ['portrait_1.png', 'portrait-1.webp'], 1],
  ['portrait-3.webp', ['portrait_1.png', 'portrait_2.png'], 0],
  ['portrait-3.webp', ['portrait_2.png', 'portrait_1.png'], 0],
  ['abWXYZ.webp', ['abcdef.png'], 0],
  ['aVWXYZ.webp', ['abcdef.png'], -1],
  ['abc.webp', ['abcdefg.png'], 0],
] as const)(
  'native asset resolution matches Risu exact-first and bounded distance: %s / %j',
  async (query, names, selected) => {
    const input = native({
      assets: names.map((name, index) => ({
        name,
        uri: `embeded://${index}.png`,
        imageId: `${index}`,
      })),
    });
    const result = await renderNativeRisuMessage({
      native: input,
      text: `{{img::${query}}}`,
      context: {
        variables: {},
        assetUrls: Object.fromEntries(
          names.map((name, index) => [name, `/api/package-image-blobs/asset-${index}`])
        ),
      },
    });
    if (selected < 0) {
      expect(result.html).not.toContain('<img');
      expect(result.issues).toContain(`asset:${query.trim()}`);
    } else {
      expect(result.html).toContain(`src="/api/package-image-blobs/asset-${selected}"`);
      expect(result.issues).toEqual([]);
    }
  }
);

test('native asset fallback admits only imported assets with local URLs', async () => {
  const input = native({
    assets: [{ name: 'portrait.png', uri: 'embeded://portrait.png', imageId: 'portrait' }],
  });
  for (const url of [
    'https://example.test/portrait.png',
    'data:image/png;base64,AAAA',
    '/api/package-image-blobs/x?redirect=1',
  ]) {
    const result = await renderNativeRisuMessage({
      native: input,
      text: '{{img::portriat.png}}{{img::unlisted.png}}',
      context: {
        variables: {},
        assetUrls: { 'portrait.png': url, 'unlisted.png': '/api/package-image-blobs/unlisted' },
      },
    });
    expect(result.html).not.toContain('<img');
    expect(result.issues).toEqual(['asset:portriat.png', 'asset:unlisted.png']);
  }
});

test('native Risu completed text retains inline ruby and reading markup', async () => {
  const result = await renderNativeRisuMessage({
    native: native(),
    text:
      'Han Byeol jabbed two fingers into the projected interface—her ' +
      '<ruby>Runtime Overlay<rt>runtime overlay</rt></ruby> sparking, ' +
      '<u>underlined</u> and <mark>highlighted</mark>.',
    context: { variables: {} },
  });
  expect(result.html).toContain('<ruby>Runtime Overlay<rt>runtime overlay</rt></ruby>');
  expect(result.html).toContain('<u>underlined</u>');
  expect(result.html).toContain('<mark>highlighted</mark>');
  expect(result.html).not.toContain('&lt;ruby&gt;');
});

test('indented native selector HTML stays interactive while explicit Markdown fences stay code', async () => {
  const result = await renderNativeRisuMessage({
    native: native(),
    text: '    <div class="selector">\n        <button risu-trigger="choose">Choose</button>\n    </div>\n\n```html\n<button risu-trigger="example">Example</button>\n```',
    context: { variables: {} },
  });
  expect(result.html).toContain('<button risu-trigger="choose">Choose</button>');
  expect(result.html).not.toContain('risu-trigger=&quot;choose&quot;');
  expect(result.html).toContain(
    '<pre><code class="language-html">&lt;button risu-trigger=&quot;example&quot;'
  );
});
test('catastrophic native regex is terminated without blocking the host', async () => {
  const input = native({ module: { regex: [{ in: '^(a+)+$', out: 'x', type: 'editdisplay' }] } });
  let hostTick = false;
  const timer = setTimeout(() => {
    hostTick = true;
  }, 30);
  await expect(
    renderNativeRisuMessage({
      native: input,
      text: `${'a'.repeat(100_000)}!`,
      context: { variables: {} },
      timeoutMs: 300,
    })
  ).rejects.toThrow('RISU_NATIVE_TIMEOUT');
  clearTimeout(timer);
  expect(hostTick).toBe(true);
});

const sampleRoot = process.env.UIMORI_NATIVE_CARD_ROOT;
const cases = [
  ['Cheongwon High School', 'Reference/Cheongwon High School.charx'],
  ['Harper', 'Reference/Harper.charx'],
  ['Fujimiya Hinano', 'Fujimiya Hinano/Fujimiya Hinano_v2.4.3-test.charx'],
] as const;
describe('local native CHARX display evidence (optional private fixtures)', () => {
  for (const [title, path] of cases)
    test.skipIf(!sampleRoot || !existsSync(join(sampleRoot, path)))(title, async () => {
      const zip = cardZip(readFileSync(join(sampleRoot!, path)));
      const document = JSON.parse(zip.get('card.json')!().toString('utf8'));
      const card = document.data ?? document;
      const module = zip.has('module.risum')
        ? readEmbeddedRisuModule(zip.get('module.risum')!()).module
        : undefined;
      const input = native({ card, module });
      const result = await renderNativeRisuMessage({
        native: input,
        text: card.first_mes,
        context: { variables: {}, userName: 'Reader' },
        timeoutMs: 10000,
      });
      expect(result.html.length).toBeGreaterThan(200);
      expect(result.html).toMatch(/<[^>]+\srisu-(?:trigger|btn)=["'][^"']+["']/u);
      expect(result.html).not.toContain('<hinano-selector>');
      expect(result.issues.filter((issue) => issue.startsWith('regex:'))).toEqual([]);
    });
});

test.each(['\n', '\r\n'])(
  'Markdown blocks and styles render intact across newline conventions (%j)',
  async (newline) => {
    const text = [
      '**Mira** opened the window.',
      '---',
      '# Lanterns',
      '> A quiet voice.',
      '- One\n- Two',
      '| A | B |\n| - | - |\n| 1 | 2 |',
      '```txt\nA\n\nB\n```',
      '<style>p { letter-spacing: .01em; }</style>',
      'Yuna took her hand. 🌙',
    ]
      .join('\n\n')
      .replaceAll('\n', newline);
    const result = await renderNativeRisuMessage({
      native: native({
        card: {
          name: 'Guide',
          extensions: { risuai: { backgroundHTML: '<style>p { font-family: serif; }</style>' } },
        },
      }),
      text,
      context: { variables: {}, userName: 'Reader' },
    });
    expect(result.html).toContain('<strong>Mira</strong> opened the window.');
    expect(result.html).toContain('<hr>');
    expect(result.html).toContain('Lanterns</h1>');
    expect(result.html).toContain('<blockquote>');
    expect(result.html).toContain('<table>');
    expect(result.html).toContain('<style>p { letter-spacing: .01em; }</style>');
    expect(result.html).toContain('<style>p { font-family: serif; }</style>');
  }
);

test('storyUiTokenPrefix protects Story UI slots from editdisplay quote and wrapper regexes', async () => {
  const tokenPrefix = 'UIMORISTORYUI12345678I';
  const rendered = await renderNativeRisuMessage({
    native: native({
      card: {
        name: 'Guide',
        extensions: {
          risuai: {
            customScripts: [
              {
                type: 'editdisplay',
                in: '"([^"]+)"',
                out: '<span class="say">"$1"</span>',
                flag: 'g',
              },
              {
                type: 'editdisplay',
                in: '^[\\s\\S]+$',
                out: '<div class="novel-wrap">$&</div>',
                flag: 'g',
              },
            ],
          },
        },
      },
    }),
    text: `{{char}} 말했다. "안녕."\n\n${tokenPrefix}0END\n\n끝.`,
    storyUiTokenPrefix: tokenPrefix,
    context: { variables: {}, charName: '미라' },
  });
  expect(rendered.html).toContain('<div class="novel-wrap">');
  expect(rendered.html).toContain('<span class="say">"안녕."</span>');
  expect(rendered.html).toContain('<div data-uimori-story-ui="0"></div>');
  expect(rendered.html).not.toContain(tokenPrefix);
});

test('regex renderer handles @@emo and @@inject without spurious regex-command issues', () => {
  const result = processNativeRisuTextInWorker({
    native: {
      card: {
        extensions: {
          risuai: {
            customScripts: [
              {
                comment: 'emo',
                in: '\\[happy\\]',
                out: '@@emo happy\n*smiles warmly*',
                type: 'editdisplay',
                ableFlag: true,
                flag: 'g',
              },
            ],
          },
        },
      },
      assets: [],
    } as never,
    text: 'Mira [happy] waved.',
    mode: 'editdisplay',
    context: {
      charName: 'Mira',
      userName: 'Jaeyeon',
      variables: {},
      messages: [],
    },
  });
  expect(result.issues).toEqual([]);
  expect(result.text).toContain('*smiles warmly*');
});
