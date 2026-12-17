import { describe, expect, it, vi } from 'vitest';
import { storyUiCatalog, unwrapSchema } from '#story-ui';
import {
  evaluateChecks,
  isSafeStoryUiRegex,
  parseStoryUiExpression,
  resolveAction,
  resolveDynamicValue,
  StoryUiDataModel,
} from '#story-ui';
import { compileStoryUiExpress } from '#story-ui';
import { BUILTIN_PALETTES } from '../core/theme-palettes.js';
import { compileReadingMarkdown } from '../core/reading-markdown.js';
import {
  parseStoryUi,
  projectStoryUiText,
  validateStoryUiAction,
  validateStoryUiMessages,
} from '#story-ui';
import {
  resolveFixedStoryUiPresentation,
  resolveStoryUiPresentation,
  resolveStoryUiStyle,
  scanStoryUi,
  type StoryUiMessage,
} from '#story-ui/scan';
import {
  collectStoryUiBoundVariables,
  createStoryUiMarkerStreamFilter,
  extractStoryUiVariableBindings,
  hydrateStoryUiVariableValue,
  prepareStoryUiTranslation,
  serializeStoryUiVariableValue,
} from '#story-ui';
import { BUILTIN_THEMES } from '../core/builtin-themes.js';
import {
  defaultThemePreferences,
  emptyTheme,
  isStoryUiOnlyTheme,
  type Theme,
  type ThemeCatalog,
} from '../core/themes.js';
import { storyUiCardPreview } from '../web/features/settings/StoryUiThemeSection.js';
import {
  compileStoryUiBlocks,
  normalizeStoryUiOutput,
  storyUiPrompt,
  storyUiReference,
} from '../server/story/story-ui.js';

const OMITTED_FROM_COMPACT_PROMPT = new Set(['formatNumber', 'regex', 'Stage', 'Strip']);

describe('story UI', () => {
  it('keeps the catalog’s positional and required arguments in the writing reference while omitting enterprise form helpers from the compact prompt', () => {
    const promptLines = storyUiPrompt().split('\n');
    const fullLines = storyUiReference().split('\n');
    const entries: [string, Record<string, import('zod').ZodType>][] = [
      ...[...storyUiCatalog.components.values()].map(
        (entry): [string, Record<string, import('zod').ZodType>] => [
          entry.name,
          entry.schema.shape as Record<string, import('zod').ZodType>,
        ]
      ),
      ...[...storyUiCatalog.functions.values()].map(
        (entry): [string, Record<string, import('zod').ZodType>] => [
          entry.name,
          entry.argsSchema.shape as Record<string, import('zod').ZodType>,
        ]
      ),
    ];
    for (const [name, shape] of entries) {
      const fullLine = fullLines.find((entry) => entry.startsWith(`${name}(`));
      expect(fullLine, name).toBeDefined();
      const compactLine = promptLines.find((entry) => entry.startsWith(`${name}(`));
      if (OMITTED_FROM_COMPACT_PROMPT.has(name)) {
        expect(compactLine, name).toBeUndefined();
      } else {
        expect(compactLine, name).toBeDefined();
      }
      const signature = fullLine!
        .split(')')[0]
        .slice(name.length + 1)
        .replace(/\{[^{}]*\}/g, '{}');
      const names = [...signature.matchAll(/(?:^|, )(\w+\??):/g)].map((match) => match[1]);
      const shapeEntries = Object.entries(shape);
      if (storyUiCatalog.components.has(name)) {
        if (shapeEntries.at(-1)?.[0] === 'look') shapeEntries.pop();
        if (shapeEntries.at(-1)?.[0] === 'weight') shapeEntries.pop();
      }
      const expected = shapeEntries.map(
        ([key, schema]) => `${key}${unwrapSchema(schema).optional ? '?' : ''}`
      );
      expect(names, name).toEqual(expected);
    }
  });
  it('keeps decoration and block CSS out of wording and translation, and images on stored paths', () => {
    const block = (frame: string) => `<a2ui>
$/_uimori/css = r"""& { --story-paper: #101018; } .look-plate { letter-spacing: .2em; }"""
root = Frame(body, "관제실", ${frame})
body = Column([
  Hero("제7구역", "접근 제한", "/api/assets/city", "LOCATION"),
  Dialogue("돌아보지 마.", "레이", "/api/assets/ray", "낮게"),
  Ring("동기화", 72, 0, 100, "%"),
  Text("판정", variant="display", look="plate")
])
</a2ui>`;
    const stored = normalizeStoryUiOutput(
      block('surface="glow", ornament="corners", backdrop="/api/assets/city"')
    );
    expect(parseStoryUi(stored)[0].kind).toBe('ui');
    const wording = projectStoryUiText(stored);
    for (const value of ['관제실', '제7구역', 'LOCATION', '레이', '돌아보지 마.', '낮게', '72'])
      expect(wording).toContain(value);
    for (const hidden of ['story-paper', 'look-plate', 'glow', 'corners', '/api/assets'])
      expect(wording).not.toContain(hidden);
    const translation = prepareStoryUiTranslation(stored);
    expect(translation.text).toContain('레이');
    expect(translation.text).not.toContain('story-paper');
    expect(translation.text).not.toContain('plate');
    for (const invalid of ['surface="lava"', 'look="Not Valid!"'])
      expect(parseStoryUi(normalizeStoryUiOutput(block(invalid)))[0].kind).toBe('invalid');
  });
  it('reads relations with their ends, translates map and calendar wording, and pins node portraits', () => {
    const stored = normalizeStoryUiOutput(
      `<a2ui>
root = Column([
  Graph([{id: "me", label: "나"}, {id: "yun", label: "한서윤", text: "소꿉친구", image: "{{img::서윤}}"}, {id: "x", label: "발신인", state: "unknown"}, {id: "yun", label: "중복"}], [{from: "yun", to: "me", label: "짝사랑"}, {from: "x", to: "me", line: "dashed"}, {from: "me", to: "ghost", label: "유령"}, {from: "me", to: "me", label: "독백"}], "관계도", center="me"),
  Map(4, 3, [{x: 0, y: 0, w: 2, label: "교실", terrain: "floor"}], [{x: 1, y: 2, label: "경비원", mark: "경", text: "순찰 중", tone: "danger"}], coords=true),
  Calendar("12월", [{date: 24, title: "크리스마스 공연", time: "19:00"}], month="2026-12", days=["일", "월", "화", "수", "목", "금", "토"], current=19)
])
</a2ui>`,
      (name) => ({ 서윤: '/api/assets/yun' })[name]
    );
    const segment = parseStoryUi(stored)[0];
    if (segment.kind !== 'ui') throw new Error('graph, map and calendar did not validate');
    expect(segment.imageUrls).toEqual({ 서윤: '/api/assets/yun' });
    const wording = projectStoryUiText(stored);
    expect(wording).toContain('한서윤 → 나: 짝사랑');
    expect(wording).toContain('발신인 → 나');
    for (const value of ['중복 →', '유령', '독백']) expect(wording).not.toContain(value);
    expect(wording).toContain('2026-12');
    expect(wording).toContain('24 19:00 크리스마스 공연');
    expect(wording.split('\n')).not.toEqual(expect.arrayContaining(['4', '3']));
    for (const value of [
      '소꿉친구',
      '교실',
      '경비원',
      '순찰 중',
      '12월',
      '크리스마스 공연',
      '19:00',
    ])
      expect(wording).toContain(value);
    for (const value of ['yun', 'dashed', 'floor']) expect(wording).not.toContain(value);
    const translation = prepareStoryUiTranslation(stored);
    const strings: string[] = JSON.parse(
      translation.text.replace(/<\/?UIMORI_UI_TRANSLATION_0>/g, '')
    );
    expect(strings).toEqual(
      expect.arrayContaining([
        '한서윤',
        '짝사랑',
        '교실',
        '경비원',
        '순찰 중',
        '크리스마스 공연',
        '일',
      ])
    );
    for (const value of ['yun', 'me', '경', '2026-12']) expect(strings).not.toContain(value);
  });
  it('reads composed media as wording, or as the expression a writer continues from', () => {
    const expression = `<a2ui>
root = Frame(chat, "한서윤", kind="app", accent="amber")
chat = Column([
  Message("어디야", "한서윤", "23:41"),
  Post("본문", "익명", "제목", tag="목격"),
  Stat("상태", "양호"),
  Gauge("체력", 64, 0, 120),
  KeyValue([{label: "종족", value: "엘프"}]),
  ChoicePicker("진입로", "mutuallyExclusive", [{label: "북쪽 능선", value: "north"}], $/route)
])
</a2ui>`;
    const stored = normalizeStoryUiOutput(`앞
${expression}
뒤`);
    expect(parseStoryUi(stored)[1].kind).toBe('ui');
    const wording = projectStoryUiText(stored);
    for (const value of [
      '한서윤',
      '23:41',
      '어디야',
      '목격',
      '제목',
      '양호',
      '64',
      '엘프',
      '북쪽 능선',
    ])
      expect(wording).toContain(value);
    for (const hidden of ['amber', 'app', 'north', 'Frame']) expect(wording).not.toContain(hidden);
    expect(wording.indexOf('한서윤')).toBeLessThan(wording.indexOf('어디야'));
    expect(projectStoryUiText(stored, 'expression')).toBe(`앞
${expression}
뒤`);
    const prepared = prepareStoryUiTranslation(stored);
    expect(prepared.text).toContain('양호');
    expect(prepared.text).toContain('엘프');
    for (const hidden of ['amber', 'north', '"64"']) expect(prepared.text).not.toContain(hidden);
  });
  it('keeps a block whose portrait is not a stored image, pinning only names the card knows', () => {
    const block = (avatar: string) => {
      const part = parseStoryUi(
        normalizeStoryUiOutput(
          `<a2ui>root = Message("안녕", "미라", avatar=${JSON.stringify(avatar)})</a2ui>`,
          (name) => (name === 'Mira_smile' ? '/api/assets/mira' : undefined)
        )
      )[0];
      return part.kind === 'ui' ? (part.imageUrls ?? {}) : part.kind;
    };
    const pinned = { Mira_smile: '/api/assets/mira' };
    for (const known of [
      '{{img::Mira_smile}}',
      '{{ img::Mira_smile }} ',
      '{{raw::Mira_smile}}',
      '{{emotion::Mira_smile}}',
    ])
      expect(block(known), known).toEqual(pinned);
    for (const unknown of [
      '/api/assets/mira',
      '{{img::Mira_frown}}',
      'Mira_smile',
      '<img src="Mira_smile">',
      'https://example.com/mira.png',
    ])
      expect(block(unknown), unknown).toEqual({});
  });
  it('accepts ordinary event data whose field names resemble function metadata', () => {
    const source = normalizeStoryUiOutput(
      '<a2ui>root = Button(Text("Call"), action=Event("contact", {call: "Mira", functionCall: "phone"}))</a2ui>'
    );
    const segment = parseStoryUi(source)[0];
    expect(segment.kind).toBe('ui');
    expect(
      validateStoryUiAction(source, segment.id, 'contact', { call: 'Mira', functionCall: 'phone' })
    ).not.toBeNull();
  });
  it('persists a model-selected style through translation and honors the chat override', () => {
    const expression = '<a2ui>\n$/_uimori/style = "blue-archive"\nroot = Text("Hello")\n</a2ui>';
    const stored = normalizeStoryUiOutput(expression);
    const segment = parseStoryUi(stored)[0];
    expect(segment.kind).toBe('ui');
    if (segment.kind !== 'ui') throw new Error('UI missing');
    expect(resolveStoryUiStyle(undefined, segment.messages)).toBe('blue-archive');
    expect(resolveStoryUiStyle('auto', segment.messages)).toBe('blue-archive');
    expect(resolveStoryUiStyle('default', segment.messages)).toBe('default');
    expect(resolveStoryUiStyle('modern', segment.messages)).toBe('modern');
    expect(projectStoryUiText(stored)).not.toContain('blue-archive');
    const prepared = prepareStoryUiTranslation(stored);
    expect(prepared.text).not.toContain('blue-archive');
    const restored = prepared.restore(prepared.text.replace('Hello', '안녕'));
    const translated = parseStoryUi(restored)[0];
    if (translated.kind !== 'ui') throw new Error('Translated UI missing');
    expect(resolveStoryUiStyle(undefined, translated.messages)).toBe('blue-archive');
    expect(projectStoryUiText(restored)).toContain('안녕');
    const unknown = normalizeStoryUiOutput(expression.replace('blue-archive', 'unknown'));
    const fallback = parseStoryUi(unknown)[0];
    if (fallback.kind !== 'ui') throw new Error('UI missing');
    expect(resolveStoryUiStyle(undefined, fallback.messages)).toBe('default');
  });
  it('resolves story UI themes in chat, bot and model order', () => {
    const botTheme: Theme = {
      ...emptyTheme('Bot theme'),
      id: 'bot-theme',
      revision: 1,
      storyUi: { baseStyle: 'fantasy', css: ':host { color: red; }' },
    };
    const chatTheme: Theme = {
      ...emptyTheme('Chat theme'),
      id: 'chat-theme',
      revision: 2,
      storyUi: { baseStyle: 'east-asian', css: ':host { color: blue; }' },
    };
    const catalog: ThemeCatalog = {
      themes: [botTheme, chatTheme],
      palettes: BUILTIN_PALETTES,
      preferences: { ...defaultThemePreferences(), botStoryUiThemes: { bot: botTheme.id } },
    };
    const [segment] = parseStoryUi(
      normalizeStoryUiOutput(
        '<a2ui>\n$/_uimori/style = "theme:chat-theme"\nroot = Text("Hello")\n</a2ui>'
      )
    );
    if (segment.kind !== 'ui') throw new Error('UI missing');
    const { messages } = segment;
    expect(resolveStoryUiPresentation('modern', messages, catalog, 'bot')).toEqual({
      style: 'modern',
    });
    expect(resolveStoryUiPresentation('theme:chat-theme', [], catalog, 'bot')).toEqual({
      style: 'east-asian',
      theme: chatTheme,
    });
    for (const setting of ['auto', undefined] as const)
      expect(resolveStoryUiPresentation(setting, messages, catalog, 'bot')).toEqual({
        style: 'fantasy',
        theme: botTheme,
      });
    expect(resolveStoryUiPresentation('auto', messages, catalog, 'another-bot')).toEqual({
      style: 'east-asian',
      theme: chatTheme,
    });
    expect(resolveStoryUiPresentation('theme:deleted', messages, catalog, 'bot')).toEqual({
      style: 'east-asian',
      theme: chatTheme,
    });
    expect(resolveStoryUiPresentation('auto', messages, { ...catalog, themes: [] }, 'bot')).toEqual(
      {
        style: 'default',
      }
    );
    expect(resolveFixedStoryUiPresentation('modern', catalog, 'bot')).toEqual({
      style: 'modern',
    });
    expect(resolveFixedStoryUiPresentation('theme:chat-theme', catalog, 'bot')).toEqual({
      style: 'east-asian',
      theme: chatTheme,
    });
    expect(resolveFixedStoryUiPresentation('auto', catalog, 'bot')).toEqual({
      style: 'fantasy',
      theme: botTheme,
    });
    expect(resolveFixedStoryUiPresentation('auto', catalog, 'another-bot')).toBeUndefined();
    expect(resolveFixedStoryUiPresentation('theme:deleted', catalog, 'bot')).toBeUndefined();
  });
  it('reads a long valid block after storing both expression and compiled content', () => {
    const expression = `<a2ui>root = Column([${Array.from({ length: 10 }, () => `Text("${'x'.repeat(6000)}")`).join(',')}])</a2ui>`;
    const normalized = normalizeStoryUiOutput(expression);
    expect(normalized.length).toBeGreaterThan(100_000);
    expect(parseStoryUi(normalized)[0].kind).toBe('ui');
  });
  it('compiles independent blocks and preserves prose and the original expression', () => {
    const expression =
      '<a2ui>root = Column([Text("Archive"), BarChart(title="Years", items=[{label: "Spring", value: 12}])])</a2ui>';
    const source = `Before\n${expression}\nAfter`;
    const result = normalizeStoryUiOutput(source);
    const segments = parseStoryUi(result);
    expect(segments.map((segment) => segment.kind)).toEqual(['prose', 'ui', 'prose']);
    expect(segments[1]).toMatchObject({ expression });
    expect(projectStoryUiText(result)).toContain('Spring\n12');
    expect(normalizeStoryUiOutput(result)).toBe(result);
  });
  it('renders an inline expression as a block while preserving surrounding text', () => {
    const source = 'Before <a2ui>root=Text("x")</a2ui> After';
    const result = normalizeStoryUiOutput(source);
    const segments = parseStoryUi(result);
    expect(segments.map((part) => part.kind)).toEqual(['prose', 'ui', 'prose']);
    expect(result.startsWith('Before \n')).toBe(true);
    expect(result.endsWith('\n After')).toBe(true);
    expect(normalizeStoryUiOutput(result)).toBe(result);
    const slots = segments
      .filter((part) => part.kind === 'ui')
      .map(({ id, start }) => ({ id, start }));
    expect(compileReadingMarkdown(result, [], [], slots).html).toContain(
      `data-story-ui-slot="${slots[0].id}"`
    );
  });
  it('preserves Markdown inline and fenced code containing expressions', () => {
    for (const source of [
      'Before `<a2ui>root=Text("x")</a2ui>` After',
      'Before ``<a2ui>root=Text("x")</a2ui>`` After',
      'Before `<a2ui>root=Text("x")\n</a2ui>` After',
      '```example\n<a2ui>root = Text("code")</a2ui>\n```',
    ]) {
      expect(normalizeStoryUiOutput(source)).toBe(source);
      expect(parseStoryUi(source).map((part) => part.kind)).toEqual(['prose']);
    }
  });
  it('keeps repeated list data and accepts bound images and icons', () => {
    const expression = `<a2ui>
$/people = [{name: "Mira", portrait: "/api/assets/mira", icon: "person"}, {name: "Sol", portrait: "/api/assets/sol", icon: "person"}]
item = Row([Image($portrait, description=$name), Icon($icon), Text($name)])
root = List(_template($/people, item))
</a2ui>`;
    const result = normalizeStoryUiOutput(expression);
    expect(parseStoryUi(result)[0].kind).toBe('ui');
    expect(projectStoryUiText(result)).toContain('"name":"Mira"');
    expect(projectStoryUiText(result)).toContain('"name":"Sol"');
    const party = normalizeStoryUiOutput(`<a2ui>
$/party = [{name: "Mira", hp: 30, state: "Hurt"}]
row = Row([Stat($name, $state), Gauge($name, $hp, 0, 100)])
root = List(_template($/party, row))
</a2ui>`);
    expect(parseStoryUi(party)[0].kind).toBe('ui');
  });
  it('pins card image names for literal and bound images without rewriting text or action values', () => {
    const expression = `<a2ui>
$/people = [{portrait: "{{img::미라_미소}}"}]
root = Column([List(_template($/people, row)), Avatar("솔", "{{img::솔}}"), Image("{{img::없는그림}}")])
row = Button(Image($portrait), action=Event("select", {original: $portrait}))
</a2ui>`;
    const stored = normalizeStoryUiOutput(
      expression,
      (name) => ({ 미라_미소: '/api/assets/mira', 솔: '/api/assets/sol' })[name]
    );
    const segment = parseStoryUi(stored)[0];
    expect(segment.kind).toBe('ui');
    if (segment.kind !== 'ui') throw new Error('Expected a compiled block');
    expect(segment.imageUrls).toEqual({ 미라_미소: '/api/assets/mira', 솔: '/api/assets/sol' });
    expect(segment.expression).toBe(expression);
    expect(segment.messages[0]).toMatchObject({
      createSurface: { dataModel: { people: [{ portrait: '{{img::미라_미소}}' }] } },
    });
    const translated = prepareStoryUiTranslation(stored);
    expect(parseStoryUi(translated.restore(translated.text))[0]).toEqual(segment);
    expect(
      parseStoryUi(stored.replace('/api/assets/mira', 'https://outside.invalid/1'))[0].kind
    ).toBe('invalid');
  });
  it('keeps invalid and unfinished output visible without losing adjacent text', () => {
    const source = 'A<a2ui>root = Unknown()</a2ui>B<a2ui>root =';
    expect(normalizeStoryUiOutput(source)).toBe(source);
    expect(parseStoryUi(source).map((part) => part.kind)).toEqual([
      'prose',
      'invalid',
      'prose',
      'pending',
    ]);
  });
  it('rejects tampered components', () => {
    const valid = normalizeStoryUiOutput('<a2ui>root = Text("hello")</a2ui>');
    expect(parseStoryUi(valid)[0].kind).toBe('ui');
    expect(parseStoryUi(valid.replace('"component":"Text"', '"component":"Video"'))[0].kind).toBe(
      'invalid'
    );
  });
  it('accepts resolved function context for a declared button event', () => {
    const source = normalizeStoryUiOutput(`<a2ui>
$/name = "Mira"
root = Button(Text("Greet"), action=Event("greet", {message: formatString("Hello \${/name}")}))
</a2ui>`);
    const segment = parseStoryUi(source)[0];
    expect(segment.kind).toBe('ui');
    expect(
      validateStoryUiAction(source, segment.id, 'greet', { message: 'Hello Mira' }, 'root')
    ).not.toBeNull();
    expect(
      validateStoryUiAction(source, segment.id, 'greet', { message: 'Hello Mira' }, 'other')
    ).toBeNull();
    expect(validateStoryUiAction(source, segment.id, 'greet', { other: 'Hello Mira' })).toBeNull();
    expect(
      validateStoryUiAction(source, segment.id, 'other', { message: 'Hello Mira' })
    ).toBeNull();
  });
  it('requires declared fixed dice dimensions and rejects tampered or out-of-range rolls', () => {
    const source = normalizeStoryUiOutput(
      '<a2ui>root=Button(Text("Roll"), action=Event("roll", {sides: 6, count: 2}))</a2ui>'
    );
    const segment = parseStoryUi(source)[0];
    expect(
      validateStoryUiAction(source, segment.id, 'roll', { sides: 6, count: 2 })
    ).not.toBeNull();
    expect(validateStoryUiAction(source, segment.id, 'roll', { sides: 20, count: 2 })).toBeNull();
    const invalid = normalizeStoryUiOutput(
      '<a2ui>root=Button(Text("Roll"), action=Event("roll", {sides: 1001}))</a2ui>'
    );
    expect(
      validateStoryUiAction(invalid, parseStoryUi(invalid)[0].id, 'roll', { sides: 1001 })
    ).toBeNull();
  });
  it('maintains wire compatibility with persisted v1.0 Story UI blocks and compiles full Express syntax', () => {
    // Verbatim persisted v1.0 fence produced prior to replacing @a2ui/*
    const persisted = `\`\`\`uimori-ui
{"version":1,"expression":"<a2ui>\\n$/_uimori/style = \\"fantasy\\"\\n$/_uimori/pin = \\"status\\"\\nroot = Frame(sheet, \\"상태창\\", \\"레벨 12 · 견습 기사\\", kind=\\"system\\", accent=\\"violet\\")\\nsheet = Column([\\n  Gauge(\\"체력\\", 64, 0, 120, tone=\\"danger\\"),\\n  Grid([Stat(\\"근력\\", 14), Stat(\\"민첩\\", 9, \\"-2 부상\\")], columns=2),\\n  Timeline([{title: \\"성문 통과\\", state: \\"done\\"}, {title: \\"길드장 면담\\", state: \\"current\\"}], \\"의뢰 진행\\"),\\n  Button(Text(\\"기척을 숨긴다\\"), action=Event(\\"roll\\", {sides: 20, count: 1})),\\n  Button(Text(\\"검을 뽑는다\\"), action=Event(\\"draw_sword\\"))\\n])\\n</a2ui>","messages":[{"version":"1.0","createSurface":{"surfaceId":"main","catalogId":"urn:uimori:story-ui:1","components":[{"id":"root","component":"Frame","child":"sheet","title":"상태창","subtitle":"레벨 12 · 견습 기사","kind":"system","accent":"violet"},{"id":"sheet","component":"Column","children":["sheet_children_0","sheet_children_1","sheet_children_2","sheet_children_3","sheet_children_4"]},{"id":"sheet_children_0","component":"Gauge","label":"체력","value":64,"min":0,"max":120,"tone":"danger"},{"id":"sheet_children_1","component":"Grid","children":["sheet_children_1_children_0","sheet_children_1_children_1"],"columns":2},{"id":"sheet_children_1_children_0","component":"Stat","label":"근력","value":14},{"id":"sheet_children_1_children_1","component":"Stat","label":"민첩","value":9,"hint":"-2 부상"},{"id":"sheet_children_2","component":"Timeline","items":[{"title":"성문 통과","state":"done"},{"title":"길드장 면담","state":"current"}],"title":"의뢰 진행"},{"id":"sheet_children_3","component":"Button","child":"sheet_children_3_child","action":{"event":{"name":"roll","context":{"sides":20,"count":1}}}},{"id":"sheet_children_3_child","component":"Text","text":"기척을 숨긴다"},{"id":"sheet_children_4","component":"Button","child":"sheet_children_4_child","action":{"event":{"name":"draw_sword"}}},{"id":"sheet_children_4_child","component":"Text","text":"검을 뽑는다"}],"dataModel":{"_uimori":{"style":"fantasy","pin":"status"}}}}]}
\`\`\``;
    const parsed = parseStoryUi(persisted);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].kind).toBe('ui');
    if (parsed[0].kind !== 'ui') throw new Error('Expected persisted block to remain valid');
    // Recompiling the stored expression yields the exact same wire JSON
    expect(normalizeStoryUiOutput(parsed[0].expression)).toBe(persisted);

    // Checks, option coercion, numeric skip, raw/multiline strings, root dataModel, comments, @index
    const rich = compileStoryUiBlocks(`<a2ui>
-- SQL-style comment
# Hash comment
// Slash comment
/* Block comment */
$/ = {user: {name: "미라"}, scores: [10, 20], pick: ["A"], alias: ""}
$/scores/1 = 30
$/_uimori/css = r"""& { --story-paper: #141722; } .look-a { content: "x\\ny"; }"""
row = Row([Text(formatString("\${@index(offset:1)}. \${name}")), Badge($name)])
root = Column([
  Text("""첫 줄
둘째 줄\\n셋째 줄""", look="a"),
  Row([Text("좌", 1), Text("우", 2)]),
  ChoicePicker("선택", _, ["A", "B"], $/pick, displayStyle="chips", filterable=true),
  TextField("호칭", $/alias, "별칭 입력", ?required, ?length(2, 20, "2~20자")),
  TextField("코드", $/code, ?regex("^[A-Z]{3}$", "대문자 3글자"), ?length(3, 3, "3글자")),
  Slider("점수", 0, 100, $/scores/1, ?numeric(1, 99, "범위 초과")),
  Tabs([{title: "첫째", child: Text("A")}, {title: "둘째", child: Text("B")}]),
  Modal(Button(Text("열기"), action=Event("noop")), Text("모달")),
  Details("접기", Text("숨은 글"), open=true),
  List(_template($/items, row)),
  Button(Text("제출"), action=Event("submit", {alias: $/alias}, userMessage=formatString("제출: \${/alias}")))
])
</a2ui>`);
    expect(rich.failures).toEqual([]);
    const richSeg = parseStoryUi(rich.text)[0];
    expect(richSeg.kind).toBe('ui');
    if (richSeg.kind !== 'ui') throw new Error('Expected rich Express block to compile');
    const surface = richSeg.messages[0].createSurface;
    expect(surface.dataModel).toMatchObject({
      user: { name: '미라' },
      scores: [10, 30],
      pick: ['A'],
      _uimori: { css: '& { --story-paper: #141722; } .look-a { content: "x\\ny"; }' },
    });
    const picker = surface.components.find((c) => c.component === 'ChoicePicker');
    expect(picker?.options).toEqual([
      { label: 'A', value: 'A' },
      { label: 'B', value: 'B' },
    ]);
    const aliasField = surface.components.find((c) => c.label === '호칭');
    expect(aliasField?.checks).toEqual([
      {
        condition: { '@call': 'required', args: { value: { '@path': '/alias' } } },
        message: 'Required check failed',
      },
      {
        condition: { '@call': 'length', args: { value: { '@path': '/alias' }, min: 2, max: 20 } },
        message: '2~20자',
      },
    ]);
    const weighted = surface.components.find((c) => c.text === '좌');
    expect(weighted?.weight).toBe(1);
    const multiline = surface.components.find((c) => c.look === 'a');
    expect(multiline?.text).toBe('첫 줄\n둘째 줄\n셋째 줄');
  });
  it('rejects disallowed Express constructs, forbidden bindings, openUrl and prototype pollution', () => {
    for (const bad of [
      '<a2ui>root = Grid([Text("a")], columns=$/cols)</a2ui>',
      '<a2ui>root = Text("hi", ?required)</a2ui>',
      '<a2ui>root = Button(Text("go"), action=openUrl("https://example.com"))</a2ui>',
      '<a2ui>$/__proto__/polluted = true\nroot = Text("x")</a2ui>',
      '<a2ui>deleteSurface("main")</a2ui>',
      '<a2ui>surface("other")\nroot = Text("x")</a2ui>',
      '<a2ui>a = b\nb = a\nroot = Text(a)</a2ui>',
      '<a2ui>root = Text("hi", unknownProp=1)</a2ui>',
    ]) {
      expect(() => compileStoryUiExpress(bad), bad).toThrow();
    }
  });
  it('evaluates data model pointers, client functions, safe regex, checks and dynamic actions', () => {
    const model = new StoryUiDataModel({
      user: { name: '미라', count: 2, price: 1234.5, when: '2026-12-24T19:30:00+09:00' },
      items: [{ name: '검' }, { name: '방패' }],
      'a/b': { 'c~d': 'escaped' },
    });
    let notifications = 0;
    const unsub = model.subscribe(() => {
      notifications += 1;
    });
    expect(model.get('/a~1b/c~0d')).toBe('escaped');
    model.set('/form/note', 'hello');
    expect(model.get('/form/note')).toBe('hello');
    expect(notifications).toBe(1);
    model.set('/form/note', null);
    expect(model.get('/form/note')).toBeUndefined();
    expect(() => model.set('/__proto__/x', 1)).toThrow();
    unsub();

    const ctx = { data: model.root(), basePath: '/items/1' };
    expect(
      resolveDynamicValue(
        {
          '@call': 'formatString',
          args: {
            value: `\${@index(offset:1)}. \${name} - \${/user/name} (\${formatNumber(value:/user/price, decimals:1)}) \\\${raw}`,
          },
        },
        ctx
      )
    ).toBe(`2. 방패 - 미라 (1,234.5) \${raw}`);
    expect(
      resolveDynamicValue(
        {
          '@call': 'and',
          args: {
            values: [
              { '@call': 'required', args: { value: { '@path': '/user/name' } } },
              {
                '@call': 'not',
                args: { value: { '@call': 'numeric', args: { value: 'not-a-number' } } },
              },
            ],
          },
        },
        ctx
      )
    ).toBe(true);

    // Safe regex check blocks ReDoS while allowing ordinary patterns
    expect(isSafeStoryUiRegex('^[A-Z]{3}-\\d{2,4}$')).toBe(true);
    expect(isSafeStoryUiRegex('^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$')).toBe(true);
    expect(isSafeStoryUiRegex('(a+)+$')).toBe(false);
    expect(isSafeStoryUiRegex('(a|aa)+$')).toBe(false);
    expect(isSafeStoryUiRegex('(.*a){10}')).toBe(false);
    expect(isSafeStoryUiRegex('a'.repeat(257))).toBe(false);

    // Expression parser preserves dynamic parts
    expect(parseStoryUiExpression(`Hello \${/user/name}!`)).toEqual([
      'Hello ',
      { path: '/user/name' },
      '!',
    ]);

    // Validation checks & action resolution
    const checkState = evaluateChecks(
      [
        {
          condition: { '@call': 'required', args: { value: '' } },
          message: '필수 입력',
        },
        {
          condition: { '@call': 'length', args: { value: 'a', min: 2 } },
          message: '2자 이상',
        },
      ],
      ctx
    );
    expect(checkState).toEqual({ isValid: false, validationErrors: ['필수 입력', '2자 이상'] });

    expect(
      resolveAction(
        {
          event: {
            name: 'choose',
            userMessage: { '@call': 'formatString', args: { value: `선택: \${name}` } },
            context: {
              item: { '@path': 'name' },
              call: 'Mira',
              functionCall: 'phone',
            },
          },
        },
        ctx
      )
    ).toEqual({
      name: 'choose',
      userMessage: '선택: 방패',
      context: { item: '방패', call: 'Mira', functionCall: 'phone' },
    });
  });

  it('clamps out-of-range decimals in formatNumber and blocks __proto__ tampering', () => {
    const ctx = { data: {}, basePath: '/' };

    expect(
      resolveDynamicValue({ '@call': 'formatNumber', args: { value: 12.34, decimals: -1 } }, ctx)
    ).toBe('12');
    expect(
      resolveDynamicValue({ '@call': 'formatNumber', args: { value: 12.34, decimals: 101 } }, ctx)
    ).toMatch(/^12\.340+$/);
    expect(
      resolveDynamicValue(
        { '@call': 'formatNumber', args: { value: 12.34, decimals: Number.POSITIVE_INFINITY } },
        ctx
      )
    ).toBe('12.34');

    const compiled = normalizeStoryUiOutput(
      '<a2ui>root = Button(Text("x"), action=Event("go", {__proto__: {admin: true}, ok: "yes"}))</a2ui>'
    );
    const segment = parseStoryUi(compiled).find((part) => part.kind === 'ui');
    expect(segment?.kind).toBe('ui');
    if (segment?.kind !== 'ui') return;
    const button = segment.messages[0].createSurface?.components.find(
      (component) => component.id === 'root'
    );
    const resolvedEvent = resolveAction(button?.action, ctx);
    expect(resolvedEvent?.name).toBe('go');
    expect(resolvedEvent?.context).toEqual({ ok: 'yes' });
    expect(Object.getPrototypeOf(resolvedEvent?.context)).toBe(Object.prototype);
    expect((resolvedEvent?.context as Record<string, unknown> | undefined)?.admin).toBeUndefined();

    const unsafeObj = JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","safe":1}');
    const resolvedObj = resolveDynamicValue(unsafeObj, ctx) as Record<string, unknown>;
    expect(resolvedObj).toEqual({ safe: 1 });
    expect(Object.getPrototypeOf(resolvedObj)).toBe(Object.prototype);
    expect(resolvedObj.polluted).toBeUndefined();
    expect(() => parseStoryUiExpression(`\${formatNumber(__proto__: 1)}`)).toThrow(/Forbidden/);
  });

  it('extracts, serializes, and hydrates interactive Story UI widget bindings to chat variables', () => {
    const compiled = normalizeStoryUiOutput(`<a2ui>
$/callsign = "ALPHA"
$/ready = true
$/route = ["북쪽"]
$/tags = ["은신", "야간"]
$/player = { power: 75 }
$/_uimori = { style: "modern" }
root = Column([
  TextField("호출 부호", $/callsign),
  CheckBox("출발 준비", $/ready),
  ChoicePicker("경로", "mutuallyExclusive", ["북쪽", "남쪽"], $/route),
  ChoicePicker("특성", "multipleSelection", ["은신", "야간", "돌파"], $/tags),
  Slider("출력", 0, 100, $/player/power)
])
</a2ui>`);
    const segment = parseStoryUi(compiled).find((part) => part.kind === 'ui');
    expect(segment?.kind).toBe('ui');
    if (segment?.kind !== 'ui') return;

    const bindings = extractStoryUiVariableBindings(segment.messages);
    expect(bindings.map((item) => [item.kind, item.pointer, item.variableName])).toEqual([
      ['TextField', '/callsign', 'callsign'],
      ['CheckBox', '/ready', 'ready'],
      ['ChoicePicker', '/route', 'route'],
      ['ChoicePicker', '/tags', 'tags'],
      ['Slider', '/player/power', 'player.power'],
    ]);

    const collected = collectStoryUiBoundVariables(
      segment.messages,
      segment.messages[0]?.createSurface.dataModel
    );
    expect(collected).toEqual({
      callsign: 'ALPHA',
      ready: 'true',
      route: '북쪽',
      tags: '은신,야간',
      'player.power': '75',
    });

    expect(serializeStoryUiVariableValue('CheckBox', undefined, false)).toBe('false');
    expect(hydrateStoryUiVariableValue('CheckBox', undefined, 'true')).toBe(true);
    expect(hydrateStoryUiVariableValue('CheckBox', undefined, 'false')).toBe(false);
    expect(hydrateStoryUiVariableValue('Slider', undefined, '42')).toBe(42);
    expect(hydrateStoryUiVariableValue('ChoicePicker', 'mutuallyExclusive', '남쪽')).toEqual([
      '남쪽',
    ]);
    expect(hydrateStoryUiVariableValue('ChoicePicker', 'multipleSelection', '은신,돌파')).toEqual([
      '은신',
      '돌파',
    ]);
  });

  it('distinguishes Story UI-only themes from app layout themes', () => {
    const storyUiOnly = {
      ...emptyTheme('이야기 전용'),
      storyUi: { baseStyle: 'modern' as const, css: '& { --story-paper: #111; }' },
    };
    expect(isStoryUiOnlyTheme(storyUiOnly)).toBe(true);
    expect(isStoryUiOnlyTheme(emptyTheme('빈 테마'))).toBe(false);
    expect(
      isStoryUiOnlyTheme({
        ...storyUiOnly,
        colors: { light: { bg: '#ffffff' }, dark: {} },
      })
    ).toBe(false);
    expect(isStoryUiOnlyTheme({ ...storyUiOnly, appCss: '.reader { padding: 0; }' })).toBe(false);
    expect(
      isStoryUiOnlyTheme({
        ...storyUiOnly,
        assets: [{ name: 'bg', kind: 'image', hash: 'a'.repeat(64) }],
      })
    ).toBe(false);
    for (const builtin of BUILTIN_THEMES) {
      expect(isStoryUiOnlyTheme(builtin)).toBe(false);
    }
  });

  it('parses Story UI card swatches and colorScheme cleanly across nested CSS, !important, and modes', () => {
    const nested = storyUiCardPreview(
      {
        baseStyle: 'modern',
        css: '& { .story-ui-card { --story-surface: #000000; } --story-paper: #162230 !important; --story-surface: #1e2d3f; --story-accent: #56b4ff; --story-ink: #eaf2fb; }',
      },
      'dark'
    );
    expect(nested).toEqual({
      swatches: ['#162230', '#1e2d3f', '#56b4ff', '#eaf2fb'],
      colorScheme: 'light',
    });

    const defaultLight = storyUiCardPreview({ baseStyle: 'default', css: '' }, 'light');
    const defaultDark = storyUiCardPreview({ baseStyle: 'default', css: '' }, 'dark');
    expect(defaultLight.colorScheme).toBe('light');
    expect(defaultDark.colorScheme).toBe('dark');
    expect(defaultLight.swatches).not.toEqual(defaultDark.swatches);

    const neon = storyUiCardPreview({ baseStyle: 'neon', css: '' }, 'light');
    expect(neon.colorScheme).toBe('dark');

    const explicitDark = storyUiCardPreview(
      { baseStyle: 'fantasy', css: '& { color-scheme: dark; }' },
      'light'
    );
    expect(explicitDark.colorScheme).toBe('dark');
  });
});

describe('Story UI marker stream filter across arbitrary SSE split points', () => {
  const PREFIX = 'UIMORI_UI_TRANSLATION';
  const CUSTOM = `${PREFIX}_X`;
  const samples = [
    {
      name: 'two markers between prose with a literal "<"',
      prefix: PREFIX,
      text: `미라 <${PREFIX}_0>["상태","준비"]</${PREFIX}_0> x < y <${PREFIX}_12>["벨"]</${PREFIX}_12> 끝<`,
    },
    {
      name: 'lookalike tags, a stray close tag and a truncated tag at the end',
      prefix: PREFIX,
      text: `<b>굵게</b> <${PREFIX}_x> </${PREFIX}_3> <${PREFIX}_7]> 꼬리 <${PREFIX.slice(0, 12)}`,
    },
    {
      name: 'a custom prefix next to a default-prefix tag that is ordinary text for it',
      prefix: CUSTOM,
      text: `앞 <${PREFIX}_0>보임</${PREFIX}_0> <${CUSTOM}_1>["숨김"]</${CUSTOM}_1> 뒤`,
    },
    {
      name: 'a marker left open at the end of the response',
      prefix: CUSTOM,
      text: `본문 🙂 <${CUSTOM}_0>["비밀`,
    },
  ];

  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const publicProjection = (text: string, prefix: string) => {
    const name = `${escapeRegExp(prefix)}_\\d+`;
    return text
      .replace(new RegExp(`<(${name})>[\\s\\S]*?(?:</\\1>|$)`, 'gu'), '')
      .replace(new RegExp(`</?${name}>`, 'gu'), '');
  };
  const couldStillBecomeTag = (withheld: string, prefix: string) =>
    !withheld ||
    [`<${prefix}_`, `</${prefix}_`].some((head) =>
      withheld.length <= head.length
        ? head.startsWith(withheld)
        : withheld.startsWith(head) && /^\d+$/u.test(withheld.slice(head.length))
    );

  const streamThrough = (text: string, prefix: string, cuts: number[]) => {
    const filter = createStoryUiMarkerStreamFilter(prefix);
    const boundaries = [0, ...cuts, text.length];
    let emitted = '';
    const accept = (next: { text: string; offset: number } | null, consumed: string) => {
      if (next) {
        expect(next.text, 'an emitted delta is never empty').not.toBe('');
        expect(next.offset, 'offsets are contiguous').toBe(emitted.length + next.text.length);
        emitted += next.text;
      }
      const seen = publicProjection(consumed, prefix);
      expect(seen.startsWith(emitted)).toBe(true);
      expect(couldStillBecomeTag(seen.slice(emitted.length), prefix)).toBe(true);
    };
    for (let index = 1; index < boundaries.length; index++) {
      accept(
        filter.push(text.slice(boundaries[index - 1], boundaries[index])),
        text.slice(0, boundaries[index])
      );
    }
    const tail = filter.flush();
    if (tail) {
      expect(tail.offset).toBe(emitted.length + tail.text.length);
      emitted += tail.text;
    }
    expect(emitted).toBe(publicProjection(text, prefix));
  };

  describe.each(samples)('$name', ({ text, prefix }) => {
    it('preserves contiguous public projection across every single split point', () => {
      for (let cut = 1; cut < text.length; cut++) streamThrough(text, prefix, [cut]);
    });

    it('preserves contiguous public projection across every pair of split points', () => {
      for (let first = 1; first < text.length; first++)
        for (let second = first + 1; second < text.length; second++)
          streamThrough(text, prefix, [first, second]);
    });

    it('preserves contiguous public projection when every character is its own delta', () => {
      streamThrough(
        text,
        prefix,
        Array.from({ length: text.length - 1 }, (_, index) => index + 1)
      );
    });
  });
});

describe('Story UI raw-block validation cache', () => {
  const makeBlock = (label: string, withImage = false) =>
    normalizeStoryUiOutput(
      `<a2ui>\nroot = Column([Text(${JSON.stringify(label)})${withImage ? ', Image("{{img::portrait}}", description="초상화")' : ''}])\n</a2ui>`,
      withImage ? (name) => (name === 'portrait' ? '/api/assets/portrait' : undefined) : undefined
    );

  const createCountedValidator = () => {
    const spy = vi.fn(validateStoryUiMessages);
    const validate = (value: unknown): value is StoryUiMessage[] => spy(value);
    return { spy, validate };
  };

  it('hits cache for identical canonical blocks across streaming frames and keeps cached payloads read-only', () => {
    const blockA = makeBlock('첫 번째 패널', true);
    const blockB = makeBlock('두 번째 패널');
    const { spy, validate } = createCountedValidator();

    let text = `도입 문단\n\n${blockA}\n\n중간 문단\n\n${blockB}\n\n`;
    let firstUi: Extract<ReturnType<typeof scanStoryUi>[number], { kind: 'ui' }>[] = [];
    for (let frame = 0; frame < 200; frame++) {
      text += `프레임 ${frame} 서술. `;
      const uiSegments = scanStoryUi(text, validate).filter((segment) => segment.kind === 'ui');
      expect(uiSegments).toHaveLength(2);
      if (frame === 0) {
        firstUi = uiSegments;
      } else {
        expect(uiSegments[0].messages).toBe(firstUi[0].messages);
        expect(uiSegments[0].imageUrls).toBe(firstUi[0].imageUrls);
        expect(uiSegments[1].messages).toBe(firstUi[1].messages);
      }
    }

    expect(spy).toHaveBeenCalledTimes(2);
    expect(Object.isFrozen(firstUi[0].messages)).toBe(true);
    expect(Object.isFrozen(firstUi[0].messages[0])).toBe(true);
    expect(Object.isFrozen(firstUi[0].imageUrls)).toBe(true);
  });

  it('misses cache for modified blocks, caches invalid blocks, and isolates validators', () => {
    const validBlock = makeBlock('원본 블록');
    const modifiedBlock = makeBlock('수정된 블록');
    const invalidBlock =
      '```uimori-ui\n{"version":1,"expression":"<a2ui>bad</a2ui>","messages":[]}\n```';

    const { spy, validate } = createCountedValidator();
    const neverCompiled = (_value: unknown): _value is StoryUiMessage[] => false;

    const first = scanStoryUi(validBlock, validate);
    const modified = scanStoryUi(modifiedBlock, validate);
    expect(first[0].kind).toBe('ui');
    expect(modified[0].kind).toBe('ui');
    expect(spy).toHaveBeenCalledTimes(2);

    // Invalid canonical block is cached after the first validation attempt
    expect(scanStoryUi(invalidBlock, validate)[0].kind).toBe('invalid');
    expect(scanStoryUi(invalidBlock, validate)[0].kind).toBe('invalid');
    expect(spy).toHaveBeenCalledTimes(3);

    // Different validator does not poison parseStoryUi's cache
    expect(scanStoryUi(validBlock, neverCompiled)[0].kind).toBe('invalid');
    expect(parseStoryUi(validBlock)[0].kind).toBe('ui');
  });

  it('evicts the oldest cache entry once distinct canonical blocks exceed 64 entries', () => {
    const { spy, validate } = createCountedValidator();
    const blocks = Array.from({ length: 65 }, (_, index) => makeBlock(`패널-${index}`));

    for (const block of blocks) {
      const segments = scanStoryUi(block, validate);
      expect(segments[0].kind).toBe('ui');
    }
    expect(spy).toHaveBeenCalledTimes(65);

    // Most recent 64 entries (indices 1..64) remain cached
    for (let index = 1; index < blocks.length; index++) {
      scanStoryUi(blocks[index], validate);
    }
    expect(spy).toHaveBeenCalledTimes(65);

    // Oldest entry (index 0) was evicted and must revalidate on next scan
    scanStoryUi(blocks[0], validate);
    expect(spy).toHaveBeenCalledTimes(66);
  });

  it('preserves exact fenced markdown code and inline backtick exclusion rules', () => {
    const realBlock = makeBlock('실제 패널');
    const sample = [
      '설명 `inline <a2ui>ignored</a2ui> code` 계속',
      '',
      '````markdown',
      realBlock,
      '````',
      '',
      '~~~',
      realBlock,
      '~~~',
      '',
      realBlock,
    ].join('\n');

    const freshValidator = (value: unknown): value is StoryUiMessage[] =>
      validateStoryUiMessages(value);
    const cached = parseStoryUi(sample);
    const uncached = scanStoryUi(sample, freshValidator);
    expect(cached).toEqual(uncached);
    expect(cached.filter((segment) => segment.kind === 'ui')).toHaveLength(1);
  });
});
