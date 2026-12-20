import { describe, expect, it } from 'vitest';
import {
  collectStoryUiDeclaredActions,
  createStoryUiMarkerStreamFilter,
  encodeStoryUi,
  latestStoryUiPins,
  normalizeStoryUiStyle,
  normalizeStoryUiStyleSetting,
  parseStoryUi,
  parseStoryUiMarkup,
  prepareStoryUiTranslation,
  projectStoryUiText,
  resolveFixedStoryUiPresentation,
  resolveStoryUiPresentation,
  resolveStoryUiStyle,
  scanStoryUi,
  validateStoryUiAction,
} from '#story-ui';
import { BUILTIN_PALETTES } from '../core/theme-palettes.js';
import { BUILTIN_THEMES } from '../core/builtin-themes.js';
import {
  defaultThemePreferences,
  emptyTheme,
  isStoryUiOnlyTheme,
  type Theme,
  type ThemeCatalog,
} from '../core/themes.js';
import {
  compileStoryUiBlocks,
  normalizeStoryUiOutput,
  storyUiPrompt,
  storyUiReference,
} from '../server/story/story-ui.js';
import { storyUiCardPreview } from '../web/features/settings/StoryUiThemeSection.js';

describe('Story UI v2 — Model-Native core, Canvas & safety', () => {
  it('parses core tags, inline Markdown, block CSS, and <Canvas> without crashing on malformed markup', () => {
    const raw = `<story-ui style="modern" pin="status">
  <style>& { --story-paper: #101018; } .look-plate { letter-spacing: .2em; }</style>
  <Frame title="관제실" subtitle="제7구역">
    <Notice tone="caution" title="경보">**접근 제한** 구역입니다.</Notice>
    <Message sender="레이" avatar="{{img::ray}}" time="23:41">돌아보지 마.</Message>
    <Post title="목격담" author="익명" tag="긴급">본문 내용</Post>
    <Row>
      <Stat label="동기화" value="72%" />
      <Gauge label="체력" value="64" max="120" />
    </Row>
    <KeyValue>
      <Item label="종족">엘프</Item>
    </KeyValue>
    <Tabs>
      <Tab title="현황">첫 번째 탭</Tab>
      <Tab title="기록">두 번째 탭</Tab>
    </Tabs>
    <Canvas>
      <style>.hud { color: var(--story-accent); }</style>
      <div class="hud">LIVE RADAR</div>
      <button data-action="scan" data-sector="B2">스캔</button>
    </Canvas>
    <Button action="inspect" target="gate">문 조사</Button>
  </Frame>
</story-ui>`;

    const stored = normalizeStoryUiOutput(raw, (name) =>
      name === 'ray' ? '/api/assets/ray' : undefined
    );
    const segments = parseStoryUi(stored);
    expect(segments).toHaveLength(1);
    const seg = segments[0]!;
    expect(seg.kind).toBe('ui');
    if (seg.kind !== 'ui') throw new Error('expected ui segment');

    expect(seg.doc.style).toBe('modern');
    expect(seg.doc.pin).toBe('status');
    expect(seg.doc.css).toContain('--story-paper: #101018');
    expect(seg.imageUrls).toEqual({ ray: '/api/assets/ray' });

    const declared = collectStoryUiDeclaredActions(seg.doc);
    expect(declared.actions.map((a) => a.name)).toEqual(['scan', 'inspect']);
    expect(declared.actions[0]).toMatchObject({
      name: 'scan',
      context: { sector: 'B2' },
      source: 'canvas',
    });

    const wording = projectStoryUiText(stored);
    for (const visible of [
      '관제실',
      '제7구역',
      '경보',
      '접근 제한',
      '레이',
      '돌아보지 마.',
      '목격담',
      '72%',
      '엘프',
      'LIVE RADAR',
      '문 조사',
    ]) {
      expect(wording).toContain(visible);
    }
    for (const hidden of [
      'story-paper',
      'look-plate',
      'color: var(--story-accent)',
      '/api/assets',
    ]) {
      expect(wording).not.toContain(hidden);
    }

    // Expression projection restores the clean raw <story-ui> markup
    expect(projectStoryUiText(`앞\n${stored}\n뒤`, 'expression')).toBe(`앞\n${raw}\n뒤`);
  });

  it('strips dangerous tags and event handlers while preserving safe SVG and Canvas markup', () => {
    const raw = `<story-ui>
  <script>alert('xss')</script>
  <iframe src="https://evil.invalid"></iframe>
  <Text onclick="steal()">안전한 문구</Text>
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" /></svg>
  <Canvas><div onclick="bad()">캔버스 내용</div><script>evil()</script></Canvas>
</story-ui>`;
    const doc = parseStoryUiMarkup(raw);
    const renderedTags = doc.nodes.map((n) => (n.kind === 'element' ? n.tag : n.kind));
    expect(renderedTags).toContain('Text');
    expect(renderedTags).toContain('canvas');
    expect(renderedTags).not.toContain('script');
    expect(renderedTags).not.toContain('iframe');

    const textNode = doc.nodes.find((n) => n.kind === 'element' && n.tag === 'Text');
    if (textNode?.kind === 'element') {
      expect(textNode.attrs.onclick).toBeUndefined();
    }
    const wording = projectStoryUiText(raw);
    expect(wording).toContain('안전한 문구');
    expect(wording).toContain('캔버스 내용');
    expect(wording).not.toContain('alert');
    expect(wording).not.toContain('evil');
  });

  it('supports progressive streaming auto-close and drops incomplete trailing tags', () => {
    const partial =
      '서문\n\n<story-ui style="tactical">\n  <Frame title="브리핑">\n    <Stat label="HP" value="80/100" />\n    <Text>진행 중<But';
    const streamed = scanStoryUi(partial, { streaming: true });
    expect(streamed).toHaveLength(2);
    expect(streamed[0]?.kind).toBe('prose');
    expect(streamed[1]?.kind).toBe('ui');
    if (streamed[1]?.kind === 'ui') {
      expect(streamed[1].streaming).toBe(true);
      expect(streamed[1].doc.style).toBe('tactical');
      const frame = streamed[1].doc.nodes[0];
      expect(frame?.kind).toBe('element');
      if (frame?.kind === 'element') {
        expect(frame.tag).toBe('Frame');
        expect(frame.attrs.title).toBe('브리핑');
      }
      // Incomplete `<But` tail is dropped cleanly rather than rendered as raw markup
      expect(projectStoryUiText(streamed[1].markup)).not.toContain('<But');
    }

    // Non-streaming scan also leniently auto-closes unclosed <story-ui> while marking streaming: true
    const committed = scanStoryUi(partial, { streaming: false });
    expect(committed[1]?.kind).toBe('ui');
    if (committed[1]?.kind === 'ui') {
      expect(committed[1].streaming).toBe(true);
    }
  });

  it('classifies legacy v1 <a2ui> and uimori-ui v1 fences as kind: "legacy" without crashing', () => {
    const legacyRaw = '앞 문장\n\n<a2ui>\nroot = Text("구버전")\n</a2ui>\n\n뒤 문장';
    const legacyFence =
      '```uimori-ui\n{"version":1,"expression":"<a2ui>root = Text(\\"구버전\\")</a2ui>","messages":[]}\n```';

    const segsRaw = parseStoryUi(legacyRaw);
    expect(segsRaw.map((s) => s.kind)).toEqual(['prose', 'legacy', 'prose']);
    const segsFence = parseStoryUi(legacyFence);
    expect(segsFence.map((s) => s.kind)).toEqual(['legacy']);
  });

  it('pins only known card image names and handles image policy sanitization', () => {
    const check = (avatar: string) => {
      const part = parseStoryUi(
        normalizeStoryUiOutput(
          `<story-ui><Message sender="미라" avatar=${JSON.stringify(avatar)}>안녕</Message></story-ui>`,
          (name) => (name === 'Mira_smile' ? '/api/assets/mira' : undefined)
        )
      )[0]!;
      return part.kind === 'ui' ? (part.imageUrls ?? {}) : part.kind;
    };
    const pinned = { Mira_smile: '/api/assets/mira' };
    for (const known of [
      '{{img::Mira_smile}}',
      '{{ img::Mira_smile }} ',
      '{{raw::Mira_smile}}',
      '{{emotion::Mira_smile}}',
    ]) {
      expect(check(known), known).toEqual(pinned);
    }
    for (const unknown of [
      '/api/assets/mira',
      '{{img::Mira_frown}}',
      'Mira_smile',
      'https://example.com/mira.png',
    ]) {
      expect(check(unknown), unknown).toEqual({});
    }
  });

  it('validates Button, Field, roll, and Canvas form/data-action payloads accurately', () => {
    const source = normalizeStoryUiOutput(`<story-ui>
  <Field name="callsign" label="호출 부호" />
  <Button action="contact" call="Mira" channel="phone">Call</Button>
  <Button action="roll" roll="2d6+1">판정</Button>
  <Canvas>
    <button data-action="hack" data-node="core">침투</button>
    <button data-roll="1d20" data-skill="stealth">은신</button>
    <form data-action="login">
      <input name="pin" />
      <button type="submit">접속</button>
    </form>
  </Canvas>
</story-ui>`);
    const seg = parseStoryUi(source)[0]!;
    expect(seg.kind).toBe('ui');

    // Button with declared static attributes + Field value
    expect(
      validateStoryUiAction(source, seg.id, 'contact', {
        call: 'Mira',
        channel: 'phone',
        callsign: 'FOX',
      })
    ).toMatchObject({
      name: 'contact',
      context: { call: 'Mira', channel: 'phone', callsign: 'FOX' },
    });

    // Undeclared action rejected
    expect(validateStoryUiAction(source, seg.id, 'undeclared', {})).toBeNull();

    // Button roll spec
    const rollValidated = validateStoryUiAction(source, seg.id, 'roll', {
      sides: 6,
      count: 2,
      modifier: 1,
    });
    expect(rollValidated).toMatchObject({
      name: 'roll',
      roll: { sides: 6, count: 2, modifier: 1 },
    });

    // Canvas data-action
    expect(validateStoryUiAction(source, seg.id, 'hack', { node: 'core' })).toMatchObject({
      name: 'hack',
      context: { node: 'core' },
    });

    // Canvas data-roll
    expect(
      validateStoryUiAction(source, seg.id, 'roll', { sides: 20, count: 1, skill: 'stealth' })
    ).toMatchObject({
      name: 'roll',
      roll: { sides: 20, count: 1 },
    });

    // Canvas <form data-action>
    expect(validateStoryUiAction(source, seg.id, 'login', { pin: '0451' })).toMatchObject({
      name: 'login',
      context: { pin: '0451' },
    });
  });

  it('extracts and restores translations while protecting CSS, attributes, SVG geometry, and {{img::...}}', () => {
    const raw = `<story-ui style="editorial">
  <style>.title { color: gold; }</style>
  <Frame title="Old Garden" subtitle="Record">
    <Notice title="Alert" tone="caution">Glass roof is **cracked**.</Notice>
    <Image src="{{img::garden}}" caption="Moonlit fountain" alt="fountain" />
    <Button action="enter" target="north">Enter greenhouse</Button>
    <Canvas>
      <style>.badge { font-weight: 700; }</style>
      <div class="badge" data-action="inspect">Inspect lock</div>
      <svg viewBox="0 0 10 10"><rect width="10" height="10" /></svg>
    </Canvas>
  </Frame>
</story-ui>`;
    const stored = normalizeStoryUiOutput(raw, (name) =>
      name === 'garden' ? '/api/assets/garden' : undefined
    );
    const prepared = prepareStoryUiTranslation(stored);
    expect(prepared.text).toContain('Old Garden');
    expect(prepared.text).toContain('Enter greenhouse');
    expect(prepared.text).toContain('Inspect lock');
    expect(prepared.text).not.toContain('color: gold');
    expect(prepared.text).not.toContain('font-weight: 700');
    expect(prepared.text).not.toContain('{{img::garden}}');
    expect(prepared.text).not.toContain('caution');
    expect(prepared.text).not.toContain('editorial');

    const slots: string[] = JSON.parse(prepared.text.replace(/<\/?UIMORI_UI_TRANSLATION_0>/g, ''));
    const translatedSlots = slots.map((s) =>
      s === 'Old Garden'
        ? '오래된 정원'
        : s === 'Enter greenhouse'
          ? '온실로 들어간다'
          : s === 'Inspect lock'
            ? '자물쇠를 살핀다'
            : s
    );
    const restored = prepared.restore(
      `<UIMORI_UI_TRANSLATION_0>${JSON.stringify(translatedSlots)}</UIMORI_UI_TRANSLATION_0>`
    );
    const reparsed = parseStoryUi(restored)[0]!;
    expect(reparsed.kind).toBe('ui');
    if (reparsed.kind !== 'ui') throw new Error('expected ui');
    expect(reparsed.doc.style).toBe('editorial');
    expect(reparsed.doc.css).toContain('color: gold');
    expect(reparsed.imageUrls).toEqual({ garden: '/api/assets/garden' });
    expect(reparsed.markup).toContain('action="enter"');
    expect(reparsed.markup).toContain('data-action="inspect"');
    expect(projectStoryUiText(restored)).toContain('오래된 정원');
    expect(projectStoryUiText(restored)).toContain('온실로 들어간다');
    expect(projectStoryUiText(restored)).toContain('자물쇠를 살핀다');
  });

  it('normalizes legacy built-in style aliases and resolves theme precedence cleanly', () => {
    expect(normalizeStoryUiStyle('fantasy')).toBe('editorial');
    expect(normalizeStoryUiStyle('period')).toBe('editorial');
    expect(normalizeStoryUiStyle('romance')).toBe('editorial');
    expect(normalizeStoryUiStyle('blue-archive')).toBe('modern');
    expect(normalizeStoryUiStyle('idol')).toBe('modern');
    expect(normalizeStoryUiStyle('pop')).toBe('modern');
    expect(normalizeStoryUiStyle('horror')).toBe('neon');
    expect(normalizeStoryUiStyle('tactical')).toBe('tactical');
    expect(normalizeStoryUiStyleSetting('auto')).toBe('auto');
    expect(normalizeStoryUiStyleSetting('blue-archive')).toBe('modern');
    expect(normalizeStoryUiStyleSetting('theme:custom-1')).toBe('theme:custom-1');

    const customTheme: Theme = {
      ...emptyTheme(),
      id: 'theme-custom',
      revision: 1,
      title: '커스텀 UI',
      storyUi: { baseStyle: 'neon', css: '& { --story-accent: #ff0; }' },
    };
    expect(isStoryUiOnlyTheme(customTheme)).toBe(true);
    expect(storyUiCardPreview(customTheme.storyUi!, 'dark').swatches).toHaveLength(4);

    const catalog: ThemeCatalog = {
      themes: [...BUILTIN_THEMES, customTheme],
      palettes: BUILTIN_PALETTES,
      preferences: { ...defaultThemePreferences(), botStoryUiThemes: { bot1: customTheme.id } },
    };

    expect(resolveStoryUiStyle('auto', { style: 'blue-archive' })).toBe('modern');
    expect(resolveStoryUiStyle('tactical', { style: 'modern' })).toBe('tactical');
    expect(resolveStoryUiPresentation('auto', { style: 'modern' }, catalog, 'bot1').theme?.id).toBe(
      customTheme.id
    );
    expect(resolveStoryUiPresentation('editorial', { style: 'modern' }, catalog, 'bot1')).toEqual({
      style: 'editorial',
    });
    expect(resolveFixedStoryUiPresentation(`theme:${customTheme.id}`, catalog)?.theme?.id).toBe(
      customTheme.id
    );
  });

  it('tracks latest pinned Story UI blocks per slot across scenes', () => {
    const s1 =
      '<story-ui pin="status"><Frame title="1일차"><Stat label="HP" value="100" /></Frame></story-ui>';
    const s2 =
      '<story-ui pin="status"><Frame title="2일차"><Stat label="HP" value="80" /></Frame></story-ui>\n' +
      '<story-ui pin="map"><Frame title="지도"><Text>북문</Text></Frame></story-ui>';
    const pins = latestStoryUiPins([
      { id: 'rev-1', text: s1 },
      { id: 'rev-2', text: s2 },
    ]);
    expect(pins.map((p) => [p.slot, p.sourceId])).toEqual([
      ['map', 'rev-2'],
      ['status', 'rev-2'],
    ]);
    expect(pins[1]!.segment.markup).toContain('2일차');
  });

  it('keeps storyUiPrompt concise and storyUiReference complete', () => {
    const prompt = storyUiPrompt();
    const ref = storyUiReference();
    expect(prompt.length).toBeLessThan(4500);
    expect(prompt).toContain('<story-ui');
    expect(prompt).toContain('<Canvas>');
    expect(prompt).toContain('entirely in prose');
    expect(ref).toContain('<story-ui');
    expect(ref).toContain('uimori.prefillComposer');
    expect(ref).toContain('uimori.openPanel');
  });

  it('preserves fenced markdown code and inline backtick exclusion rules', () => {
    const realBlock = '<story-ui><Card>실제 패널</Card></story-ui>';
    const sample = [
      '설명 `inline <story-ui>ignored</story-ui> code` 계속',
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

    const segments = parseStoryUi(sample);
    const uiSegments = segments.filter((segment) => segment.kind === 'ui');
    expect(uiSegments).toHaveLength(1);
    expect(uiSegments[0]!.markup).toBe(realBlock);

    // compileStoryUiBlocks leaves code-fenced examples untouched
    const compiled = compileStoryUiBlocks(sample);
    expect(compiled.failures).toEqual([]);
    expect(compiled.text).toBe(sample);
  });

  it('caches parsed Story UI segments across repeated streaming scans and respects encodeStoryUi round-trip', () => {
    const raw = '<story-ui><Card>첫 번째 패널</Card></story-ui>';
    const withImg = encodeStoryUi('<story-ui><Image src="{{img::p}}" /></story-ui>', {
      p: '/api/assets/p',
    });
    expect(withImg).toContain('```uimori-ui');
    expect(encodeStoryUi(raw)).toBe(raw);

    let text = `도입\n\n${withImg}\n\n`;
    let firstDoc: unknown;
    for (let i = 0; i < 20; i++) {
      text += `이어지는 문장 ${i}. `;
      const segs = scanStoryUi(text).filter((s) => s.kind === 'ui');
      expect(segs).toHaveLength(1);
      if (i === 0) firstDoc = segs[0]!.doc;
      else expect(segs[0]!.doc).toBe(firstDoc);
    }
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
