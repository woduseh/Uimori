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
  evaluateNativeRisuFieldsInWorker,
} from '../server/risu/risu-native-cbs.js';
import { EXECUTION_INPUT_MAX_CHARS } from '../core/content-limits.js';
import { prepareNativeRisuTextInWorker } from '../server/risu/risu-native-prepare.js';
import {
  processNativeRisuText,
  processNativeRisuTextInWorker,
  renderNativeRisuMessage,
  renderNativeRisuMessageInWorker,
} from '../server/risu/risu-native-render.js';
import { trackNativeRisuEntropy } from '../server/risu/risu-native-entropy.js';
import { trackNativeRisuViewportDependency } from '../server/risu/risu-native-viewport.js';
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
      userName: 'Alex',
      variables: {},
      messages: [],
    },
  });
  expect(result.issues).toEqual([]);
  expect(result.text).toContain('*smiles warmly*');
});

function editProcess(pattern: string, replacement: string, flag: string) {
  return { type: 'editprocess', in: pattern, out: replacement, ableFlag: true, flag };
}

test('hoisted prepareNativeRisuTextInWorker matches repeated single-call processing byte-for-byte', () => {
  const inputNative = native({
    card: {
      name: 'Guide',
      first_mes: 'First',
      extensions: {
        risuai: {
          customScripts: [
            editProcess('STATIC_TOKEN', 'STATIC_OK', 'g<order 20>'),
            editProcess(
              'DYN_{{role}}_{{getvar::phase}}',
              'MATCHED_{{role}}_{{chat_index}}',
              'g<cbs><order 15>'
            ),
            editProcess('HEAD:([^|]+)\\|', '@@move_top [TOP:$1]', 'iy<order 10>'),
            editProcess('\\[FOOT:([^\\]]+)\\]', '@@move_bottom [BOT:$1]', 'i<order 9>'),
            editProcess('[unclosed', 'BROKEN', 'g<order 8>'),
            editProcess('\\[emo\\]', '@@emo smile\n*smiles*', 'g<order 7>'),
            editProcess('\\[cmd\\]', '@@unknown_cmd', 'g<order 6>'),
            editProcess('', 'IGNORED', 'g<order 5>'),
          ],
        },
      },
    },
  });

  const preparationInput: Parameters<typeof prepareNativeRisuTextInWorker>[0] = {
    native: inputNative,
    context: {
      variables: { phase: 'init' } as Record<string, string>,
      userName: 'Reader',
      charName: 'Guide',
      messages: [
        {
          role: 'user',
          data: 'head:alpha|STATIC_TOKEN DYN_user_field1 {{chat_index}} {{role}} [FOOT:one] [emo] {{lorebook}}',
        },
        {
          role: 'char',
          data: '{{setvar::phase::msg1}}{{setvar::__uimori_local_lore::[{"content":"local-two"}]}}HEAD:beta|DYN_char_msg1 {{chat_index}} {{role}} [FOOT:two]',
        },
        {
          role: 'user',
          data: 'Plain {{chat_index}} {{role}} {{lorebook}} {{screenwidth}}',
        },
      ],
    },
    fields: [
      {
        key: 'bot:0',
        fields: {
          body: '{{setvar::phase::field1}}{{setvar::__uimori_local_lore::[{"content":"local-one"}]}}Field {{char}} {{user}}',
          lore: '{{lorebook}}',
        },
      },
      {
        key: 'mod:1',
        fields: {
          body: 'Module {{getvar::phase}} {{lorebook}}',
        },
      },
    ],
    greeting: 'HEAD:greet|STATIC_TOKEN DYN_char_field1 {{chat_index}} {{role}} [FOOT:g]',
  };

  // Reference single-call execution (pre-hoisting semantics)
  let refVariables: Record<string, string> = { ...preparationInput.context.variables };
  const refIssues: string[] = [];
  const refFields: Record<string, Record<string, string>> = {};
  for (const entry of preparationInput.fields) {
    const res = evaluateNativeRisuFieldsInWorker({
      native: preparationInput.native,
      fields: entry.fields,
      context: { ...preparationInput.context, variables: refVariables },
    });
    refFields[entry.key] = res.fields;
    refVariables = res.variables;
    refIssues.push(...res.issues);
  }
  const refProcess = (text: string, messageIndex: number) => {
    const res = processNativeRisuTextInWorker({
      native: preparationInput.native,
      text,
      mode: 'editprocess',
      context: { ...preparationInput.context, variables: refVariables, messageIndex },
    });
    refVariables = res.variables;
    refIssues.push(...res.issues);
    return res.text;
  };
  const refGreeting = refProcess(preparationInput.greeting!, -1);
  const refTexts = (preparationInput.context.messages ?? []).map((message, index) =>
    refProcess(message.data, index)
  );
  const reference = {
    fields: refFields,
    greeting: refGreeting,
    texts: refTexts,
    variables: refVariables,
    issues: [...new Set(refIssues)],
  };

  const hoisted = prepareNativeRisuTextInWorker(preparationInput);

  expect(hoisted).toEqual(reference);
  expect(hoisted.greeting).toContain('[TOP:greet]');
  expect(hoisted.greeting).toContain('[BOT:g]');
  expect(hoisted.greeting).toContain('MATCHED_char_-1');
  expect(hoisted.texts[0]).toContain('[TOP:alpha]');
  expect(hoisted.texts[0]).toContain('STATIC_OK');
  expect(hoisted.texts[0]).toContain('MATCHED_user_0');
  expect(hoisted.texts[0]).toContain('local-one');
  expect(hoisted.texts[1]).toContain('[TOP:beta]');
  expect(hoisted.texts[1]).toContain('MATCHED_char_1');
  expect(hoisted.texts[2]).toContain('local-two');
  expect(hoisted.issues).toContain('regex:4');
  expect(hoisted.issues).toContain('regex-command:6');
  expect(hoisted.issues).toContain('screenwidth');
});

test('prepareNativeRisuTextInWorker initializes CBS once and compiles static regex scripts once across messages', () => {
  const staticCount = 12;
  const messageCount = 25;
  const customScripts = [
    ...Array.from({ length: staticCount }, (_, i) =>
      editProcess(`STATIC_${i}_(\\w+)`, `REPLACED_${i}_$1`, `g<order ${staticCount - i}>`)
    ),
    editProcess('MOVE_(\\w+)', '@@move_top MOVED_$1', 'i'),
    editProcess('DYN_{{role}}', 'OK_{{role}}', 'g<cbs>'),
  ];
  const input: Parameters<typeof prepareNativeRisuTextInWorker>[0] = {
    native: native({
      card: {
        name: 'Guide',
        extensions: { risuai: { customScripts } },
      },
    }),
    context: {
      variables: {},
      userName: 'Reader',
      charName: 'Guide',
      messages: Array.from({ length: messageCount }, (_, i) => ({
        role: i % 2 === 0 ? ('user' as const) : ('char' as const),
        data: `MOVE_m${i} STATIC_${i % staticCount}_val DYN_${i % 2 === 0 ? 'user' : 'char'} {{chat_index}}`,
      })),
    },
    fields: [
      { key: 'bot:0', fields: { body: 'Hello {{char}}', lore: 'For {{user}}' } },
      { key: 'mod:1', fields: { body: 'Mod {{char}}' } },
    ],
    greeting: 'MOVE_g STATIC_0_g DYN_char {{chat_index}}',
  };

  const OriginalRegExp = globalThis.RegExp;
  const originalStructuredClone = globalThis.structuredClone;
  let cloneCount = 0;
  let totalRegexCount = 0;
  const staticPatternCompiles = new Map<string, number>();

  globalThis.RegExp = new Proxy(OriginalRegExp, {
    construct(target, args, newTarget) {
      totalRegexCount++;
      const pattern = String(args[0] ?? '');
      if (pattern.startsWith('STATIC_') || pattern === 'MOVE_(\\w+)') {
        staticPatternCompiles.set(pattern, (staticPatternCompiles.get(pattern) ?? 0) + 1);
      }
      return Reflect.construct(target, args, newTarget);
    },
  });
  globalThis.structuredClone = ((...args: Parameters<typeof structuredClone>) => {
    cloneCount++;
    return originalStructuredClone(...args);
  }) as typeof structuredClone;

  try {
    const result = prepareNativeRisuTextInWorker(input);
    expect(result.texts).toHaveLength(messageCount);
    expect(result.greeting).toContain('MOVED_g');
    expect(result.texts[0]).toContain('MOVED_m0');
    expect(result.texts[0]).toContain('REPLACED_0_val');
    expect(result.texts[0]).toContain('OK_user');
  } finally {
    globalThis.RegExp = OriginalRegExp;
    globalThis.structuredClone = originalStructuredClone;
  }

  expect(cloneCount).toBe(1);
  // Each static script (12) + static moving script (1) compiles exactly once
  expect(staticPatternCompiles.size).toBe(staticCount + 1);
  for (const [, count] of staticPatternCompiles) {
    expect(count).toBe(1);
  }
  // 12 static + 1 moving + (messageCount + 1 greeting) dynamic <cbs> scripts
  expect(totalRegexCount).toBe(staticCount + 1 + (messageCount + 1));
});

test('renderNativeRisuMessageInWorker reuses compiled context across scenes and bounds LRU cache', () => {
  const displayCount = 8;
  const transCount = 4;
  const sceneCount = 20;
  const customScripts = [
    ...Array.from({ length: displayCount }, (_, i) => ({
      type: 'editdisplay',
      in: `DISP_${i}_(\\w+)`,
      out: `<span class="d${i}">$1</span>`,
      ableFlag: true,
      flag: `g<order ${displayCount - i}>`,
    })),
    ...Array.from({ length: transCount }, (_, i) => ({
      type: 'edittrans',
      in: `TRANS_${i}_(\\w+)`,
      out: `<em class="t${i}">$1</em>`,
      ableFlag: true,
      flag: `g<order ${transCount - i}>`,
    })),
  ];
  const cardForHash = (hex: string) =>
    native({
      sourceHash: hex.repeat(64),
      card: {
        name: `Guide-${hex}`,
        extensions: {
          risuai: {
            backgroundHTML: '<style>.card { color: inherit; }</style>',
            customScripts,
          },
        },
      },
      assets: [{ name: 'room.png', uri: 'embeded://room.png', imageId: 'room' }],
    });

  const cardA = cardForHash('1');
  const cardB = cardForHash('2');
  const cardC = cardForHash('3');
  const assetUrls = { 'room.png': '/api/package-image-blobs/room-blob' };

  const OriginalRegExp = globalThis.RegExp;
  const originalStructuredClone = globalThis.structuredClone;
  let cloneCount = 0;
  const displayCompiles = new Map<string, number>();
  const transCompiles = new Map<string, number>();

  globalThis.RegExp = new Proxy(OriginalRegExp, {
    construct(target, args, newTarget) {
      const pattern = String(args[0] ?? '');
      if (pattern.startsWith('DISP_')) {
        displayCompiles.set(pattern, (displayCompiles.get(pattern) ?? 0) + 1);
      } else if (pattern.startsWith('TRANS_')) {
        transCompiles.set(pattern, (transCompiles.get(pattern) ?? 0) + 1);
      }
      return Reflect.construct(target, args, newTarget);
    },
  });
  globalThis.structuredClone = ((...args: Parameters<typeof structuredClone>) => {
    cloneCount++;
    return originalStructuredClone(...args);
  }) as typeof structuredClone;

  try {
    for (let i = 0; i < sceneCount; i++) {
      const result = renderNativeRisuMessageInWorker({
        native: cardA,
        text: `DISP_${i % displayCount}_val TRANS_${i % transCount}_tr {{char}} {{chat_index}} {{img::room.png}}`,
        translation: i % 2 === 1,
        context: {
          variables: { scene: String(i) },
          messageIndex: i,
          messages: [{ role: 'char', data: `msg ${i}` }],
          assetUrls,
          displaying: true,
        },
      });
      expect(result.html).toContain(`<span class="d${i % displayCount}">val</span>`);
      if (i % 2 === 1) {
        expect(result.html).toContain(`<em class="t${i % transCount}">tr</em>`);
      }
      expect(result.html).toContain('/api/package-image-blobs/room-blob');
    }

    // Across 20 scenes (10 original + 10 translated), cardA is cloned and compiled only once.
    expect(cloneCount).toBe(1);
    expect(displayCompiles.size).toBe(displayCount);
    for (const [, count] of displayCompiles) expect(count).toBe(1);
    expect(transCompiles.size).toBe(transCount);
    for (const [, count] of transCompiles) expect(count).toBe(1);

    // Loading two more distinct cards evicts cardA from the 2-entry LRU cache.
    renderNativeRisuMessageInWorker({
      native: cardB,
      text: 'DISP_0_b',
      context: { variables: {}, assetUrls },
    });
    renderNativeRisuMessageInWorker({
      native: cardC,
      text: 'DISP_0_c',
      context: { variables: {}, assetUrls },
    });
    expect(cloneCount).toBe(3);

    // cardC is still hot in cache (no additional clone), while cardA was evicted and recompiles once.
    renderNativeRisuMessageInWorker({
      native: cardC,
      text: 'DISP_1_c',
      context: { variables: {}, assetUrls },
    });
    expect(cloneCount).toBe(3);
    renderNativeRisuMessageInWorker({
      native: cardA,
      text: 'DISP_0_a',
      context: { variables: {}, assetUrls },
    });
    expect(cloneCount).toBe(4);
  } finally {
    globalThis.RegExp = OriginalRegExp;
    globalThis.structuredClone = originalStructuredClone;
  }
});

test('reused compiled render context produces byte-identical output to uncached compiles across varied inputs', () => {
  const buildCard = (sourceHash: string) =>
    native({
      sourceHash,
      card: {
        name: 'Elena',
        extensions: {
          risuai: {
            backgroundHTML:
              '<style>.bg { background-image: url({{raw::bg.png}}); {{#if {{? {{screen_width}} > 768 }} }}width:50%;{{/if}} }</style>',
            defaultVariables: 'mood=calm',
            customScripts: [
              {
                type: 'edittrans',
                in: '\\[tr:([^\\]]+)\\]',
                out: '<em class="tr">$1</em>',
                ableFlag: true,
                flag: 'g',
              },
              {
                type: 'editdisplay',
                in: '"([^"]+)"',
                out: '<span class="say">"$1"</span>',
                ableFlag: true,
                flag: 'g',
              },
            ],
          },
        },
      },
      assets: [{ name: 'bg.png', uri: 'embeded://bg.png', imageId: 'bg' }],
    });

  const sharedCard = buildCard('4'.repeat(64));
  const assetUrls = { 'bg.png': '/api/package-image-blobs/bg-blob' };
  const cases: Array<{
    text: string;
    translation?: boolean;
    disableAssets?: boolean;
    context: Parameters<typeof renderNativeRisuMessageInWorker>[0]['context'];
  }> = [
    {
      text: '"First" {{getvar::mood}} {{chat_index}} {{unixtime}} {{img::bg.png}}',
      context: {
        variables: { mood: 'bright' },
        messages: [{ role: 'char', data: 'a' }],
        messageIndex: 0,
        viewport: { width: 1280, height: 800 },
        now: 1_700_000_000_000,
        assetUrls,
        displaying: true,
      },
    },
    {
      text: '[tr:Second] "Reply" {{getvar::mood}} {{chat_index}} {{unixtime}} {{img::bg.png}}',
      translation: true,
      context: {
        variables: {},
        messages: [
          { role: 'user', data: 'u' },
          { role: 'char', data: 'c' },
        ],
        messageIndex: 1,
        viewport: { width: 412, height: 915 },
        now: 1_700_000_060_000,
        assetUrls,
        displaying: true,
      },
    },
    {
      text: '"Disabled" {{img::bg.png}} {{screen_width}}',
      disableAssets: true,
      context: {
        variables: { mood: 'quiet' },
        messages: [{ role: 'user', data: 'only' }],
        messageIndex: 0,
        assetUrls,
        disableAssets: true,
        displaying: true,
      },
    },
  ];

  cases.forEach((entry, index) => {
    const reused = renderNativeRisuMessageInWorker({
      native: sharedCard,
      ...entry,
    });
    const uncached = renderNativeRisuMessageInWorker({
      native: buildCard(String(5 + index).repeat(64)),
      ...entry,
    });
    expect(reused).toEqual(uncached);
  });
});

test('reused worker render context isolates setChatVar, chat_index, lastmessageid, isfirstmsg, localLore, entropyUsed, and viewportDependency per message', async () => {
  const sharedCard = native({
    sourceHash: '9'.repeat(64),
    card: {
      name: 'Isolator',
      extensions: {
        risuai: {
          defaultVariables: 'tag=default',
        },
      },
    },
  });

  // Message 1: mutates chat var, populates localLore, uses entropy (unixtime) and exact viewport (screen_width), and hits an unsupported macro.
  const msg1Vars: Record<string, string> = {
    __uimori_local_lore: JSON.stringify([{ content: 'scene1-secret-lore' }]),
  };
  const msg1 = await trackNativeRisuEntropy(() =>
    trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: sharedCard,
        text:
          '{{setvar::tag::mutated}}{{setvar::secret::leaked}}' +
          'idx={{chat_index}}|lastId={{lastmessageid}}|first={{isfirstmsg}}|time={{unixtime}}|w={{screen_width}}|lore={{lorebook}}|bad={{unknown_macro_one}}',
        context: {
          variables: msg1Vars,
          messages: [
            { role: 'user', data: 'm0' },
            { role: 'char', data: 'm1' },
          ],
          messageIndex: 0,
          firstMessage: true,
          now: 1_700_000_000_000,
          viewport: { width: 1280, height: 800 },
          displaying: true,
        },
      })
    )
  );
  expect(msg1.entropyUsed).toBe(true);
  expect(msg1.value.viewportDependency).toBe('exact');
  expect(msg1.value.value.html).toContain('idx=0|lastId=1|first=1|time=1700000000|w=1280|lore=');
  expect(msg1.value.value.html).toContain('scene1-secret-lore');
  expect(msg1.value.value.issues).toContain('unknownmacroone');
  expect(msg1Vars).toEqual({
    __uimori_local_lore: JSON.stringify([{ content: 'scene1-secret-lore' }]),
  });

  // Message 2 on the same card & pooled worker: must see clean defaults, its own index/lastId/first status, no localLore, no entropy, no viewport dependency, and no stale issues.
  const msg2 = await trackNativeRisuEntropy(() =>
    trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: sharedCard,
        text: 'tag={{getvar::tag}}|secret={{getvar::secret}}|idx={{chat_index}}|lastId={{lastmessageid}}|first={{isfirstmsg}}|lore=[{{lorebook}}]',
        context: {
          variables: {},
          messages: [
            { role: 'user', data: 'm0' },
            { role: 'char', data: 'm1' },
            { role: 'char', data: 'm2' },
          ],
          messageIndex: 2,
          displaying: true,
        },
      })
    )
  );
  expect(msg2.entropyUsed).toBe(false);
  expect(msg2.value.viewportDependency).toBe('none');
  expect(msg2.value.value.html).toContain(
    'tag=default|secret=null|idx=2|lastId=2|first=0|lore=[[]]'
  );
  expect(msg2.value.value.html).not.toContain('scene1-secret-lore');
  expect(msg2.value.value.issues).toEqual([]);

  // Message 3: mobile viewport dependency only (must not inherit 'exact' from Message 1).
  const msg3 = await trackNativeRisuEntropy(() =>
    trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: sharedCard,
        text: 'mobile={{metadata::mobile}}',
        context: {
          variables: {},
          viewport: { width: 412, height: 915 },
          displaying: true,
        },
      })
    )
  );
  expect(msg3.entropyUsed).toBe(false);
  expect(msg3.value.viewportDependency).toBe('mobile');
  expect(msg3.value.value.html).toContain('mobile=1');

  // Message 4: omits viewport completely — must not leak viewport from Message 1 or Message 3.
  const msg4 = await trackNativeRisuEntropy(() =>
    trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: sharedCard,
        text: 'w={{screen_width}}',
        context: {
          variables: {},
          displaying: true,
        },
      })
    )
  );
  expect(msg4.entropyUsed).toBe(false);
  expect(msg4.value.viewportDependency).toBe('exact');
  expect(msg4.value.value.issues).toEqual(['screenwidth']);
});
