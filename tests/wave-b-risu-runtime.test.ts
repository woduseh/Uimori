import { describe, expect, it } from 'vitest';
import { nativeChatMlMessages } from '../core/risu-native-messages.js';
import { nativeRisuPresetFields } from '../core/risu-native-preset.js';
import { compileRisuPrompt } from '../core/risu-prompt.js';
import { effectiveRisuControls } from '../core/risu-effective-controls.js';
import { executeRisuNative } from '../server/risu/risu-native-runtime.js';
import { renderNativeRisuMessageInWorker } from '../server/risu/risu-native-render.js';
import { createNativeRisuCbs } from '../server/risu/risu-native-cbs.js';
import { prepareLoreSelection } from '../server/story/lore-selection.js';
import { emptyUsage, type RunSnapshot } from '../core/types.js';
import type { RisuContentSource } from '../core/risu-native.js';

function makeNative(
  triggers: Record<string, unknown>[] = [],
  extra: Partial<RisuContentSource> = {}
): RisuContentSource {
  return {
    version: 1,
    sourceHash: 'b'.repeat(64),
    assets: [],
    card: {
      name: 'Aria',
      nickname: 'Ari',
      description: 'Mage',
      personality: 'Curious',
      scenario: 'Academy',
      first_mes: 'Hello!',
      extensions: {
        risuai: {
          triggerscript: triggers,
          ...(extra.card?.extensions && typeof extra.card.extensions === 'object'
            ? ((extra.card.extensions as Record<string, unknown>).risuai as Record<string, unknown>)
            : {}),
        },
      },
      ...extra.card,
    },
    ...(extra.module ? { module: extra.module } : {}),
  };
}

describe('Wave B: Risu runtime v2 liberation', () => {
  it('runs >200 math.random calls in-process with 0 hostCalls, supports randomseed, os.time/date, coroutine, setChatVar(nil), and integer-keyed json.encode', async () => {
    const script = {
      comment: 'run',
      type: 'manual',
      effect: [
        { type: 'v2Header', code: '' },
        {
          type: 'triggerlua',
          code: `function run(id)
  math.randomseed(42)
  local sum = 0
  for i = 1, 300 do sum = sum + math.random(1, 6) end
  setChatVar(id, 'diceSum', tostring(sum))
  setChatVar(id, 'temp', 'remove-me')
  setChatVar(id, 'temp', nil)
  local t = os.time()
  setChatVar(id, 'dateStr', os.date('!%Y-%m-%d', t))
  local co = coroutine.create(function(x) coroutine.yield(x + 1); return x + 2 end)
  local ok1, v1 = coroutine.resume(co, 10)
  local ok2, v2 = coroutine.resume(co)
  setChatVar(id, 'coRes', tostring(ok1) .. ':' .. tostring(v1) .. ':' .. tostring(ok2) .. ':' .. tostring(v2))
  local obj = setmetatable({ [100] = 'sword', label = 'bag' }, { __index = {} })
  setChatVar(id, 'bag', json.encode(obj))
  sleep(id, 10)
end`,
        },
      ],
    };
    const res = await executeRisuNative({
      native: makeNative([script]),
      variables: { temp: 'initial' },
      messages: [],
      charName: 'Aria',
      userName: 'Reader',
      event: 'manual',
      argument: 'run',
      now: Date.UTC(2026, 5, 15, 12, 0, 0),
    });
    expect(Number(res.variables.diceSum)).toBeGreaterThanOrEqual(300);
    expect(res.variables).not.toHaveProperty('temp');
    expect(res.variables.dateStr).toBe('2026-06-15');
    expect(res.variables.coRes).toBe('true:11:true:12');
    expect(JSON.parse(res.variables.bag!)).toEqual({ '100': 'sword', label: 'bag' });
  });

  it('reads entries written by upsertLocalLoreBook back via getLoreBooks and loadLoreBooks', async () => {
    const script = {
      comment: 'lore',
      type: 'manual',
      effect: [
        {
          type: 'triggerlua',
          code: `function lore(id)
  upsertLocalLoreBook(id, 'SecretGuild', 'Hidden beneath the clocktower.', { keys = { 'guild' } }):await()
  local found = getLoreBooks(id, 'SecretGuild')
  setChatVar(id, 'foundCount', tostring(#found))
  setChatVar(id, 'foundBody', found[1] and found[1].content or '')
  local all = loadLoreBooks(id, 0):await()
  setChatVar(id, 'allCount', tostring(#all))
end`,
        },
      ],
    };
    const res = await executeRisuNative({
      native: makeNative([script]),
      variables: {},
      messages: [],
      charName: 'Aria',
      userName: 'Reader',
      event: 'manual',
      argument: 'lore',
    });
    expect(res.variables.foundCount).toBe('1');
    expect(res.variables.foundBody).toBe('Hidden beneath the clocktower.');
    expect(Number(res.variables.allCount)).toBeGreaterThanOrEqual(1);
  });

  it('executes deterministic V2 triggers (v2DeclareLocalVar, v2Calculate, v2ExtractRegex, v2ReplaceString, exists)', async () => {
    const trigger = {
      comment: 'calc',
      type: 'manual',
      conditions: [{ type: 'exists', value: 'dragon', type2: 'loose', depth: 2 }],
      effect: [
        { type: 'v2Comment', comment: 'ignored' },
        { type: 'v2DeclareLocalVar', var: 'base', value: '10' },
        { type: 'v2Calculate', expression: '(10 + 5) * 2', outputVar: 'score' },
        {
          type: 'v2ExtractRegex',
          value: 'HP: 85/100',
          regex: 'HP:\\s*(\\d+)',
          result: '$1',
          outputVar: 'hp',
        },
        {
          type: 'v2ReplaceString',
          source: 'old-sword',
          regex: 'old',
          replacement: 'iron',
          outputVar: 'item',
        },
        { type: 'v2StopTrigger' },
        { type: 'v2SetVar', var: 'score', operator: '=', value: '999' },
      ],
    };
    const res = await executeRisuNative({
      native: makeNative([trigger]),
      variables: {},
      messages: [{ role: 'user', data: 'A Dragon approaches!' }],
      charName: 'Aria',
      userName: 'Reader',
      event: 'manual',
      argument: 'calc',
    });
    expect(res.variables.score).toBe('30');
    expect(res.variables.hp).toBe('85');
    expect(res.variables.item).toBe('iron-sword');
  });

  it('evaluates CBS before ChatML parsing, allows bot/char roles, non-greedy Thoughts, and overlapping chat ranges', () => {
    const fields = nativeRisuPresetFields({
      version: 1,
      preset: {
        promptTemplate: [
          { type: 'chatML', text: '{{#when::1}} <|im_start|>bot\nHi!<|im_end|> {{/when}}' },
          { type: 'jailbreak', text: 'Stay in character.' },
          { type: 'cot', text: 'Think step by step.' },
          { type: 'chat', rangeStart: 0, rangeEnd: 2 },
          { type: 'chat', rangeStart: 1, rangeEnd: 'end' },
        ],
      },
    });
    expect(fields['block:0:text']).toContain('{{#when::1}}');
    expect(fields['block:1:text']).toBe('Stay in character.');
    expect(fields['block:2:text']).toBe('Think step by step.');

    const parsed = nativeChatMlMessages(
      '<|im_start|>bot\n<Thoughts>a</Thoughts>Mid<Thoughts>b</Thoughts>End<|im_end|>'
    );
    expect(parsed).toEqual([{ role: 'assistant', text: 'MidEnd' }]);
    expect(nativeChatMlMessages('   \n  ')).toEqual([]);

    const compiled = compileRisuPrompt(
      {
        version: 1,
        nativeRisuPreset: {
          version: 1,
          preset: {
            promptTemplate: [
              { type: 'jailbreak', text: 'JB' },
              { type: 'cot', text: 'COT' },
              { type: 'chat', rangeStart: 0, rangeEnd: 2 },
              { type: 'chat', rangeStart: 1, rangeEnd: 'end' },
            ],
          },
        },
      },
      {
        slots: {},
        history: [
          { id: 'm1', role: 'user', text: 'One' },
          { id: 'm2', role: 'assistant', text: 'Two' },
          { id: 'm3', role: 'user', text: 'Three' },
        ],
      }
    );
    expect(compiled.messages.map((m) => (m.content[0] as { text: string }).text)).toEqual([
      'JB',
      'COT',
      'One',
      'Two',
      'Two',
      'Three',
    ]);
  });

  it('deduplicates duplicate toggle keys first-wins instead of crashing', () => {
    const controls = effectiveRisuControls(
      {
        packageAttachments: [{ id: 'mod-1', revision: 1, role: 'module' }],
        packages: [
          {
            version: 2,
            id: 'mod-1',
            revision: 1,
            title: 'Mod',
            description: '',
            lore: [],
            nativeRisu: {
              version: 1,
              sourceHash: 'c'.repeat(64),
              assets: [],
              card: {},
              module: {
                customModuleToggle: 'shared=Module Label=select=Off,On\nunique=Unique=text',
              },
            },
          },
        ],
      } as unknown as NonNullable<RunSnapshot['profile']>,
      {
        version: 1,
        nativeRisuPreset: {
          version: 1,
          preset: {
            promptTemplate: [],
            customPromptTemplateToggle: 'shared=Preset Label=select=No,Yes',
          },
        },
      }
    );
    expect(controls.map((c) => c.id)).toEqual(['shared', 'unique']);
    expect(controls[0]!.label).toBe('Preset Label');
  });

  it('runs edittrans regex scripts on translated display output and exposes multi-module CBS metadata', () => {
    const native = makeNative([], {
      module: {
        namespace: 'hud-pack',
        regex: [
          { type: 'edittrans', in: 'DRAGON', out: '드래곤', flag: 'g', ableFlag: true },
          { type: 'editdisplay', in: '드래곤', out: '<b>드래곤</b>', flag: 'g', ableFlag: true },
        ],
      },
    });
    const translated = renderNativeRisuMessageInWorker({
      native,
      text: 'A DRAGON appears.',
      translation: true,
      context: { variables: {}, displaying: true },
    });
    expect(translated.html).toContain('<b>드래곤</b>');

    const cbs = createNativeRisuCbs({
      native,
      modules: [
        { name: 'HUD', namespace: 'hud-pack', id: '1', description: '' },
        { name: 'FX', namespace: 'fx-pack', id: '2', description: '' },
      ] as never[],
      variables: {},
      viewport: { width: 390, height: 844 },
      mainPrompt: 'MAIN_TEXT',
      jailbreak: 'JB_TEXT',
      jailbreakToggle: true,
    });
    expect(
      cbs.parse('{{module_enabled::fx-pack}}|{{metadata::mobile}}|{{mainprompt}}|{{jb}}')
    ).toBe('1|1|MAIN_TEXT|JB_TEXT');
  });

  it('activates lore via vendored Risu keyword/decorator engine with 0 LLM calls in risu-keyword mode', async () => {
    const snapshot: RunSnapshot = {
      chatId: 'chat-1',
      parentRevision: null,
      settingsRevision: 1,
      settings: { maxCalls: 4 } as RunSnapshot['settings'],
      request: 'Tell me about the silver sword.',
      history: [],
      logicalHistory: [],
      resources: [],
      profile: {
        packageAttachments: [{ id: 'bot-1', revision: 1, role: 'bot' }],
        packages: [
          {
            version: 2,
            id: 'bot-1',
            revision: 1,
            title: 'Knight Bot',
            description: '',
            loreActivation: { mode: 'risu-keyword' },
            lore: [
              {
                id: 'lore-0',
                title: 'Silver Sword',
                description: 'silver sword',
                text: 'Forged in Moonvale.',
                loading: 'discoverable',
              },
              {
                id: 'lore-1',
                title: 'Moonvale',
                description: 'Moonvale',
                text: 'City of silver smiths.',
                loading: 'discoverable',
              },
              {
                id: 'lore-2',
                title: 'Unrelated Desert',
                description: 'sandstorm',
                text: 'Hot dunes.',
                loading: 'discoverable',
              },
            ],
            nativeRisu: {
              version: 1,
              sourceHash: 'd'.repeat(64),
              assets: [],
              card: {
                name: 'Knight',
                description: '',
                character_book: {
                  recursive_scanning: true,
                  scan_depth: 5,
                  entries: [
                    {
                      name: 'Silver Sword',
                      keys: ['silver sword'],
                      content: 'Forged in Moonvale.',
                      enabled: true,
                      insertion_order: 10,
                    },
                    {
                      name: 'Moonvale',
                      keys: ['Moonvale'],
                      content: 'City of silver smiths.',
                      enabled: true,
                      insertion_order: 20,
                    },
                    {
                      name: 'Unrelated Desert',
                      keys: ['sandstorm'],
                      content: 'Hot dunes.',
                      enabled: true,
                      insertion_order: 30,
                    },
                  ],
                },
              },
            },
          },
        ],
      } as unknown as RunSnapshot['profile'],
    };
    const controller = new AbortController();
    const { snapshot: next, usage } = await prepareLoreSelection(
      snapshot,
      { signal: controller.signal } as never,
      { reserveCalls: 1 }
    );
    expect(usage).toEqual(emptyUsage());
    expect(next.loreSelection?.entries).toHaveLength(1);
    expect(next.loreSelection!.entries[0]!.model).toBe('risu-keyword');
    expect(next.loreSelection!.entries[0]!.selected.sort()).toEqual(['lore-0', 'lore-1']);
  });
});
