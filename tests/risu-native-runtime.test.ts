import { afterEach, describe, expect, it, vi } from 'vitest';
import { LuaFactory } from 'wasmoon';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NATIVE_LUA_LIMITS } from '../server/risu/risu-native-lua-session.js';
import type { RisuContentSource } from '../core/risu-native.js';
import { defaultProfile } from '../core/product.js';
import { failureLabel } from '../core/failure-label.js';
import type { RunSnapshot } from '../core/types.js';
import { AppError, HttpError } from '../server/app-errors.js';
import { withRisuFailureCode } from '../server/risu/risu-failure-code.js';
import { createNativeRisuHost } from '../server/risu/risu-native-host.js';
import { nativeRisuContext } from '../server/risu/risu-native-context.js';
import { importRisuPresetProgram } from '../server/risu/risu-preset-program.js';
import {
  executeRisuNative,
  disposeNativeRisuSession,
  disposeAllNativeRisuSessions,
  type NativeRisuExecutionInput,
} from '../server/risu/risu-native-runtime.js';
import { Store } from '../server/store.js';
import { appErrorUiMessage } from '../web/lib/api-errors.js';
import { createFixtureChat } from './fixtures/chat.js';
import { readNativeRisuSample } from './fixtures/native-risu.js';
import { trackNativeRisuEntropy } from '../server/risu/risu-native-entropy.js';
import { nativeContent } from './fixtures/native-content.js';

const effectiveFixtures = new WeakMap<RisuContentSource, Record<string, unknown>[]>();
const native = (trigger: Record<string, unknown>[]): RisuContentSource => {
  const content: RisuContentSource = {
    version: 1,
    card: { name: 'Test', first_mes: 'Opening' },
    module: { trigger },
    assets: [],
    sourceHash: 'a'.repeat(64),
  };
  effectiveFixtures.set(content, trigger);
  return content;
};
afterEach(() => disposeAllNativeRisuSessions());

describe.skipIf(!process.env.UIMORI_RISU_SAMPLE_ROOT)('local native CHARX button evidence', () => {
  for (const [relative, buttonNames] of [
    ['Reference/Cheongwon High School.charx', ['setLangToEnglish', 'setFirst1']],
    ['Reference/Harper.charx', ['lang1', 'greeting1']],
    ['Fujimiya Hinano/Fujimiya Hinano_v2.4.3-test.charx', ['onLangEn', 'initAff70']],
  ] as const) {
    it(relative, async () => {
      const path = join(process.env.UIMORI_RISU_SAMPLE_ROOT!, relative);
      const sample = readNativeRisuSample(path);
      let state: NativeRisuExecutionInput = {
        ...input(sample.native),
        variables: sample.variables,
        messages: [],
      };
      for (const argument of buttonNames) {
        const before = JSON.stringify(state.variables);
        const result = await executeRisuNative({ ...state, argument });
        expect(JSON.stringify(result.variables)).not.toBe(before);
        expect(result.effects.reloadDisplay).toBe(true);
        state = { ...state, variables: result.variables, messages: result.messages };
      }
    });
  }
});
const lua = (code: string, lowLevelAccess = false) => ({
  type: 'start',
  lowLevelAccess,
  conditions: [],
  effect: [{ type: 'triggerlua', code }],
});
const input = (
  content: RisuContentSource,
  event: NativeRisuExecutionInput['event'] = 'manual'
): NativeRisuExecutionInput => ({
  native: content,
  ...(effectiveFixtures.has(content) ? { effectiveTriggers: effectiveFixtures.get(content) } : {}),
  variables: {},
  messages: [{ id: 'first', role: 'char', data: 'Opening' }],
  charName: 'Test',
  userName: 'User',
  event,
  argument: 'choose',
});

describe('native Risu execution', () => {
  it.each(['v2StopPromptSending', 'stop'])(
    'preserves preceding variable edits when the native %s effect stops generation',
    async (type) => {
      const content = native([
        {
          type: 'input',
          effect: [
            { type: 'setvar', var: 'choice', operator: '=', value: 'selected' },
            { type, indent: 0 },
          ],
        },
      ]);
      const result = await executeRisuNative(input(content, 'input'));
      expect(result.effects.stopChat).toBe(true);
      expect(result.variables.choice).toBe('selected');
      expect(result.messages).toEqual(input(content).messages);
    }
  );

  it('continues with a fresh CBS evaluation after Lua handles an evaluation error', async () => {
    const content = native([
      lua(`function choose(id)
        local ok = pcall(cbs, '{{setvar::partial::discard}}{{cbr::40000000}}x')
        setChatVar(id, 'caught', tostring(not ok))
        setChatVar(id, 'result', cbs('{{char}}:{{getvar::partial}}'))
      end`),
    ]);
    const result = await executeRisuNative(input(content));
    expect(result.variables).toEqual({ caught: 'true', result: 'Test:null' });
  });

  it('returns the given conversation when a script leaves it alone and its edits when it writes', async () => {
    const content = native([
      lua(`function quiet(id) setChatVar(id, 'ran', 'yes') end
      function read(id)
        setChatVar(id, 'user', getUserLastMessage(id))
        setChatVar(id, 'char', getCharacterLastMessage(id))
        local recent = getRecentChats(id, 2)
        setChatVar(id, 'recent', recent[1].data .. '|' .. recent[2].data)
        setChatVar(id, 'last', cbs('{{lastmessage}}'))
      end
      function edit(id)
        insertChat(id, 1, 'user', 'inserted')
        addChat(id, 'char', 'added')
        setChatVar(id, 'last', cbs('{{lastmessage}}'))
        cutChat(id, 1, 3)
      end`),
    ]);
    const conversation = [
      { id: 'a', role: 'char' as const, data: 'Opening' },
      { id: 'b', role: 'user' as const, data: 'Question' },
      { id: 'c', role: 'char' as const, data: 'Answer' },
    ];
    const options = { sessionKey: 'conversation-on-demand' };
    const run = (argument: string, messages = conversation) =>
      executeRisuNative({ ...input(content), messages, argument }, options);

    const quiet = await run('quiet');
    expect(quiet.variables.ran).toBe('yes');
    expect(quiet.messages).toEqual(conversation);

    const read = await run('read');
    expect(read.variables).toMatchObject({
      user: 'Question',
      char: 'Answer',
      recent: 'Question|Answer',
      last: 'Answer',
    });
    expect(read.messages).toEqual(conversation);

    const edited = await run('edit');
    expect(edited.variables.last).toBe('added');
    expect(edited.messages).toEqual([
      { role: 'user', data: 'inserted' },
      { id: 'b', role: 'user', data: 'Question' },
    ]);

    expect((await run('read', conversation.slice(0, 2))).variables).toMatchObject({
      user: 'Question',
      char: 'Opening',
      last: 'Question',
    });
  });

  it('keeps a growing conversation intact across Lua sessions and full-chat reads and writes', async () => {
    const content = native([
      lua(`local calls = 0
      function choose(id)
        calls = calls + 1
        local messages = getFullChat(id)
        setChatVar(id, 'before', getChatData(id, 0))
        messages[1].data = 'copy edit'
        setChatVar(id, 'after', getChatData(id, 0))
        setFullChatMain(id, getFullChatMain(id))
        setChat(id, -1, getChatData(id, -1) .. ':edited')
        addChat(id, 'user', 'next')
        setChatVar(id, 'calls', calls)
        setChatVar(id, 'length', getChatLength(id))
      end`),
    ]);
    const options = { sessionKey: 'growing-native-history' };
    const first = await executeRisuNative(input(content), options);
    expect(first.variables.calls).toBe('1');
    const messages = Array.from({ length: 100 }, (_, index) => ({
      id: `long-scene-${index}`,
      role: 'char' as const,
      data: `장면 ${index}: ` + '가'.repeat(7100),
    }));
    expect(Buffer.byteLength(JSON.stringify(messages))).toBeGreaterThan(2 * 1024 * 1024);
    const result = await executeRisuNative({ ...input(content), messages }, options);
    expect(result.variables).toEqual({
      before: messages[0].data,
      after: messages[0].data,
      calls: '2',
      length: '101',
    });
    expect(result.messages.slice(0, -2)).toEqual(messages.slice(0, -1));
    expect(result.messages.at(-2)).toEqual({
      ...messages.at(-1),
      data: messages.at(-1)!.data + ':edited',
    });
    expect(result.messages.at(-1)).toEqual({ role: 'user', data: 'next' });
    const fresh = await executeRisuNative(input(content), options);
    expect(fresh.variables.calls).toBe('3');
    expect(fresh.messages).toEqual([
      { id: 'first', role: 'char', data: 'Opening:edited' },
      { role: 'user', data: 'next' },
    ]);
  });

  it('round-trips native history containing Unicode and escaped characters', async () => {
    const text =
      '미라는 비가 그친 부두에서 오래된 장부를 펼쳤다. 선장이 약속한 날짜와 창고지기가 기억하는 날짜는 달랐다. 그녀는 어느 쪽도 지우지 않고 두 진술 옆에 물음표를 남겼다.\n\n'.repeat(
        123
      );
    const escapes = '"\\\n\t\b\f\r\u0000\u001f한글🌊\ud800끝\udfff';
    const messages = Array.from({ length: 30 }, (_, index) => ({
      id: `long-scene-${index}`,
      role: 'char' as const,
      data: `장면 ${index}: ${escapes}\n${text}${escapes}`,
    }));
    expect(messages.reduce((sum, message) => sum + message.data.length, 0)).toBeGreaterThan(300000);
    const invocation = {
      ...input(
        native([
          lua(`listenEdit('editDisplay', function(id, value)
        return value .. ':' .. tostring(getChatLength(id))
      end)`),
        ]),
        'display'
      ),
      messages,
      text: 'Visible',
    };
    expect(Buffer.byteLength(JSON.stringify(invocation))).toBeLessThan(
      NATIVE_LUA_LIMITS.guestJsonBytes
    );
    const result = await executeRisuNative(invocation, { sessionKey: 'long-native-history' });
    expect(result.text).toBe('Visible:30');
    expect(result.messages).toEqual(messages);
    expect(result.variables).toEqual({});
  });

  it('rejects guest JSON that exceeds the byte limit after escaping', async () => {
    const count = Math.floor(NATIVE_LUA_LIMITS.guestJsonBytes / 4);
    expect(count).toBeLessThan(NATIVE_LUA_LIMITS.guestJsonBytes);
    expect(count * 6).toBeGreaterThan(NATIVE_LUA_LIMITS.guestJsonBytes);
    await expect(
      executeRisuNative(
        input(
          native([
            lua(`function choose(id)
        setChatVar(id, 'escaped', json.encode(string.rep(string.char(0), ${count})))
      end`),
          ])
        )
      )
    ).rejects.toThrow('JSON_SIZE');
  });

  it.each(['128', '244, 144, 128, 128'])(
    'rejects invalid UTF-8 bytes returned from Lua (%s)',
    async (bytes) => {
      await expect(
        executeRisuNative(
          input(
            native([
              lua(`function choose(id)
          setChatVar(id, 'invalid', string.char(${bytes}))
        end`),
            ])
          )
        )
      ).rejects.toThrow(/RISU_LUA_PROGRAM_/);
    }
  );
  it('preserves script locals across redraws with fresh snapshots and isolated chat sessions', async () => {
    const content = native([
      lua(`local count = 0
      function choose(id)
        count = count + 1
        setChatVar(id, 'count', count)
        setChatVar(id, 'fresh', getChatVar(id, 'caller'))
        if getChatLength(id) > 0 then setChat(id, 0, 'Count ' .. count) end
      end
      listenEdit('editDisplay', function(id, value) return value .. ':' .. count end)`),
    ]);
    const first = await executeRisuNative(input(content), { sessionKey: 'chat-a:main:rev1' });
    expect(first.variables.count).toBe('1');
    const rendered = await executeRisuNative(
      { ...input(content, 'display'), text: 'View' },
      { sessionKey: 'chat-a:main:rev1' }
    );
    expect(rendered.text).toBe('View:1');
    const second = await executeRisuNative(
      {
        ...input(content),
        variables: { caller: 'new' },
        messages: [{ id: 'new-message', role: 'user', data: 'New snapshot' }],
      },
      { sessionKey: 'chat-a:main:rev1' }
    );
    expect(second.variables).toEqual({ caller: 'new', count: '2', fresh: 'new' });
    expect(second.messages).toEqual([{ id: 'new-message', role: 'user', data: 'Count 2' }]);
    const other = await executeRisuNative(input(content), { sessionKey: 'chat-b:main:rev1' });
    expect(other.variables.count).toBe('1');
  });
  it('resets host and CPU budgets each invocation and discards failed or changed sessions', async () => {
    const content = native([
      lua(`local count = 0
      function choose(id)
        count = count + 1
        if getChatVar(id,'fail') == '1' then error('intentional') end
        setChatVar(id,'count',count)
      end`),
    ]);
    for (let n = 1; n <= 135; n++) {
      const result = await executeRisuNative(input(content), { sessionKey: 'persistent-budget' });
      expect(result.variables.count).toBe(String(n));
    }
    await expect(
      executeRisuNative(
        { ...input(content), variables: { fail: '1' } },
        { sessionKey: 'persistent-budget' }
      )
    ).rejects.toThrow('intentional');
    expect(
      (await executeRisuNative(input(content), { sessionKey: 'persistent-budget' })).variables.count
    ).toBe('1');
    const revised = native([lua(`function choose(id) setChatVar(id,'revision','2') end`)]);
    expect(
      (await executeRisuNative(input(revised), { sessionKey: 'persistent-budget' })).variables
    ).toEqual({ revision: '2' });
  });
  it('does not let a cancelled invocation discard the next invocation session', async () => {
    const content = native([
      lua(
        `function choose(id)
        local result = LLM(id, getChatVar(id, 'label'))
        setChatVar(id, 'answer', result.result)
      end`,
        true
      ),
    ]);
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const old = executeRisuNative(
      { ...input(content), variables: { label: 'old' } },
      {
        sessionKey: 'cancelled-owner-race',
        signal: controller.signal,
        host: async () => {
          started();
          await gate;
          return { success: true, result: 'old' };
        },
      }
    ).catch((error: unknown) => error);
    try {
      await entered;
      controller.abort();
      const next = executeRisuNative(
        { ...input(content), variables: { label: 'next' } },
        {
          sessionKey: 'cancelled-owner-race',
          host: async () => ({ success: true, result: 'next' }),
        }
      );
      const outcome = next.then(
        (value) => value,
        (error: unknown) => error
      );
      release();
      expect(await old).toBeInstanceOf(Error);
      expect(await outcome).toMatchObject({ variables: { label: 'next', answer: 'next' } });
    } finally {
      release();
      controller.abort();
    }
  });
  it('discards idle Lua state when its owning run is cancelled before a later run starts', async () => {
    const content = native([
      lua(`local count = 0
      function choose(id)
        count = count + 1
        setChatVar(id, 'count', count)
      end`),
    ]);
    const key = 'cancelled-idle-owner';
    const oldOwner = {};
    const newOwner = {};
    const controller = new AbortController();
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const old = (async () => {
      try {
        const result = await executeRisuNative(input(content), {
          sessionKey: key,
          sessionOwner: oldOwner,
          signal: controller.signal,
        });
        expect(result.variables.count).toBe('1');
        started();
        await gate;
      } finally {
        disposeNativeRisuSession(key, oldOwner);
      }
    })();
    try {
      await entered;
      controller.abort();
      const next = await executeRisuNative(input(content), {
        sessionKey: key,
        sessionOwner: newOwner,
      });
      expect(next.variables.count).toBe('1');
      release();
      await old;
      const again = await executeRisuNative(input(content), {
        sessionKey: key,
        sessionOwner: newOwner,
      });
      expect(again.variables.count).toBe('2');
    } finally {
      release();
      await old;
    }
  });
  it('keeps successful Lua state when a later run takes ownership', async () => {
    const content = native([
      lua(`local count = 0
      function choose(id)
        count = count + 1
        setChatVar(id, 'count', count)
      end`),
    ]);
    const key = 'successful-owner-transfer';
    const previous = new AbortController();
    const first = await executeRisuNative(input(content), {
      sessionKey: key,
      sessionOwner: {},
      signal: previous.signal,
    });
    const current = {};
    const second = await executeRisuNative(input(content), {
      sessionKey: key,
      sessionOwner: current,
    });
    expect(first.variables.count).toBe('1');
    expect(second.variables.count).toBe('2');
    previous.abort();
    const third = await executeRisuNative(input(content), {
      sessionKey: key,
      sessionOwner: current,
    });
    expect(third.variables.count).toBe('3');
  });
  it('does not reserve sessions for invocations already cancelled before admission', async () => {
    const content = native([
      lua(`local count = 0
      function choose(id)
        count = count + 1
        setChatVar(id, 'count', count)
      end`),
    ]);
    const key = 'successful-session-before-cancelled-admissions';
    expect((await executeRisuNative(input(content), { sessionKey: key })).variables.count).toBe(
      '1'
    );
    const signal = AbortSignal.abort();
    for (let index = 0; index < 32; index++)
      await expect(
        executeRisuNative(input(content), { sessionKey: `cancelled-admission-${index}`, signal })
      ).rejects.toThrow('RISU_NATIVE_ABORTED');
    expect((await executeRisuNative(input(content), { sessionKey: key })).variables.count).toBe(
      '2'
    );
  });
  it('runs original Lua button functions, preserves state, message ids and explicit reload', async () => {
    const content = native([
      lua(`function choose(id)
      local count = getState(id, 'count') or 0
      setState(id, 'count', count + 1)
      setChatVar(id, 'choice', 'selected')
      setChat(id, 0, 'Chosen')
      addChat(id, 'user', 'Continue')
      reloadDisplay(id)
    end`),
    ]);
    const first = await executeRisuNative(input(content));
    expect(first.variables).toEqual({ __count: '1', choice: 'selected' });
    expect(first.messages).toEqual([
      { id: 'first', role: 'char', data: 'Chosen' },
      { role: 'user', data: 'Continue' },
    ]);
    expect(first.effects.reloadDisplay).toBe(true);
    const second = await executeRisuNative({
      ...input(content),
      variables: first.variables,
      messages: first.messages,
    });
    expect(second.variables.__count).toBe('2');
  });
  it('dispatches risu-btn separately and composes edit callbacks over strings and requests', async () => {
    const content = native([
      lua(`function onButtonClick(id, data) setChatVar(id, 'button', data) end
      listenEdit('editDisplay', function(id, value) return value .. '!' end)
      listenEdit('editDisplay', function(id, value) return value .. '?' end)
      listenEdit('editRequest', function(id, value) value[1].content = 'Edited'; return value end)`),
    ]);
    expect(
      (await executeRisuNative({ ...input(content, 'button'), argument: 'x' })).variables.button
    ).toBe('x');
    expect((await executeRisuNative({ ...input(content, 'display'), text: 'Text' })).text).toBe(
      'Text!?'
    );
    expect(
      (
        await executeRisuNative({
          ...input(content, 'request'),
          request: [{ role: 'system', content: 'Original' }],
        })
      ).request
    ).toEqual([{ role: 'system', content: 'Edited' }]);
  });
  it('keeps the last string through invalid editDisplay callbacks but leaves other edits unchanged', async () => {
    const content = native([
      lua(`listenEdit('editDisplay', function(id, value) return value .. ':first' end)
      listenEdit('editDisplay', function() return nil end)
      listenEdit('editDisplay', function(id, value) return value .. ':after-nil' end)
      listenEdit('editDisplay', function() return false end)
      listenEdit('editInput', function() return 42 end)`),
    ]);
    expect((await executeRisuNative({ ...input(content, 'display'), text: 'Text' })).text).toBe(
      'Text:first:after-nil'
    );
    await expect(
      executeRisuNative({ ...input(content, 'editInput'), text: 'Input' })
    ).rejects.toThrow('RISU_NATIVE_EDIT_RESULT');
  });
  it('supports SHA-256 and model tokenizer awaitables without granting model calls', async () => {
    const content = native([
      lua(`function choose(id)
        local read = async(function()
          setChatVar(id, 'hash', hash(id, '안녕하세요 🌊'):await())
          setChatVar(id, 'tokens', getTokens(id, '안녕하세요 세계 🌊'):await())
          assert(getTokens('wrong-id', 'hello'):await() == nil)
        end)
        load('return function(f) f() end')()(read)
      end
      listenEdit('editDisplay', function(id, value)
        assert(getTokens(id, 'hello'):await() == nil)
        return value .. ':' .. hash(id, '안녕하세요 🌊'):await()
      end)`),
    ]);
    const sha = '675c48e2c80d4743763ebb9d9467e1b0fbf9cd7600e55a4c2365c5a214bc002a';
    const selected = await executeRisuNative({
      ...input(content),
      tokenizerProfile: 'openai-cl100k',
    });
    expect(selected.variables).toEqual({ hash: sha, tokens: '12' });
    expect((await executeRisuNative(input(content))).variables.tokens).toBe('5');
    const display = await executeRisuNative({ ...input(content, 'display'), text: 'View' });
    expect(display.text).toBe(`View:${sha}`);
    expect(display.variables).toEqual({});
    expect(display.messages).toEqual(input(content).messages);
  });
  it('reads frozen persona, raw author note, selected tokenizer and converted card/module lore', async () => {
    const script = lua(`function choose(id)
      setChatVar(id, 'persona', getPersonaDescription(id))
      setChatVar(id, 'rawNote', getAuthorsNote(id))
      setChatVar(id, 'effectiveNote', cbs('{{authornote}}'))
      setChatVar(id, 'triggerId', cbs('{{trigger_id}}'))
      setChatVar(id, 'tokens', getTokens(id, '안녕하세요 세계 🌊'):await())
      local books = getLoreBooks(id, 'entry')
      setChatVar(id, 'books', json.encode(books))
      books[1].content = 'changed locally'
      setChatVar(id, 'copied', getLoreBooks(id, 'entry')[1].content)
      setChatVar(id, 'caseCount', #getLoreBooks(id, 'Entry'))
      setChatVar(id, 'nilCount', #getLoreBooks(id, nil))
    end`);
    const bot = nativeContent(
      {
        name: 'Test',
        character_book: {
          entries: [
            {
              name: 'entry',
              keys: ['one', 'two'],
              secondary_keys: ['other'],
              content: 'Hi {{user}}',
              insertion_order: 8,
              constant: true,
              selective: true,
              extensions: { delay: 3 },
              enabled: true,
            },
            {
              name: 'Entry',
              keys: [],
              content: 'Other',
              insertion_order: 0,
              extensions: {},
              enabled: true,
            },
          ],
        },
        extensions: { risuai: { triggerscript: [script] } },
      },
      { id: 'bot' }
    );
    const persona = nativeContent(
      { name: 'Navigator', description: '{{char}} with {{user}}' },
      { id: 'persona' },
      'persona'
    );
    const module = {
      ...nativeContent({ name: 'Module' }, { id: 'module' }, 'module'),
      nativeRisu: {
        version: 1 as const,
        card: {},
        assets: [],
        sourceHash: 'b'.repeat(64),
        module: {
          trigger: [],
          lorebook: [
            {
              comment: 'entry',
              content: 'Module {{char}}',
              key: 'module',
              alwaysActive: false,
              insertorder: 4,
            },
            { comment: null, content: 'nil comment' },
            { content: 'missing comment' },
          ],
        },
      },
    };
    const preset = importRisuPresetProgram({
      name: 'preset',
      promptTemplate: [{ type: 'authornote', defaultText: 'preset fallback' }],
    });
    const snapshot = {
      chatId: 'read-api',
      parentRevision: null,
      settingsRevision: 1,
      settings: {},
      request: '',
      history: [],
      resources: [],
      profile: {
        ...defaultProfile('read-api'),
        authorNote: '',
        models: { main: { modelId: 'gpt-4-0613', connection: { protocol: 'openai' } } },
        packages: [module, bot, persona],
        packageAttachments: [
          { id: 'module', revision: 1, role: 'module' },
          { id: 'bot', revision: 1, role: 'bot' },
          { id: 'persona', revision: 1, role: 'persona' },
        ],
        promptPresets: {
          main: {
            id: 'preset',
            revision: 1,
            title: 'Preset',
            role: 'main',
            program: preset.program,
          },
        },
      },
    } as unknown as RunSnapshot;
    const context = nativeRisuContext(snapshot)!;
    snapshot.profile!.models.main!.modelId = 'gpt-4o';
    const result = await executeRisuNative({
      ...context,
      event: 'manual',
      argument: 'choose',
      triggerId: 'manual-42',
    });
    expect(result.variables).toMatchObject({
      persona: 'Test with Navigator',
      rawNote: '',
      effectiveNote: 'preset fallback',
      triggerId: 'manual-42',
      tokens: '12',
      copied: '@@activate_only_after 3\nHi Navigator',
      caseCount: '1',
      nilCount: '1',
    });
    expect(JSON.parse(result.variables.books)).toMatchObject([
      {
        comment: 'entry',
        key: 'one, two',
        secondkey: 'other',
        insertorder: 8,
        alwaysActive: true,
        selective: true,
        content: '@@activate_only_after 3\nHi Navigator',
      },
      {
        comment: 'entry',
        key: 'module',
        insertorder: 4,
        alwaysActive: false,
        content: 'Module Test',
      },
    ]);
    const ordinary = await executeRisuNative({
      ...context,
      event: 'manual',
      argument: 'choose',
      chatAuthorNote: 'chat note',
    });
    expect(ordinary.variables.rawNote).toBe('chat note');
    expect(ordinary.variables.triggerId).toBe('null');
  });
  it('executes Harper-style V2 named triggers and real CBS without translating records', async () => {
    const content = native([
      {
        type: 'manual',
        comment: 'choose',
        conditions: [],
        effect: [
          {
            type: 'v2SetVar',
            var: 'choice',
            value: '2',
            valueType: 'value',
            operator: '=',
            indent: 0,
          },
          {
            type: 'v2IfAdvanced',
            source: 'choice',
            sourceType: 'var',
            target: '2.0',
            targetType: 'value',
            condition: '=',
            indent: 0,
          },
          {
            type: 'v2Impersonate',
            role: 'user',
            value: 'Selected {{getvar::choice}}',
            valueType: 'value',
            indent: 1,
          },
          { type: 'v2EndIndent', indent: 0 },
        ],
      },
    ]);
    const result = await executeRisuNative(input(content));
    expect(result.variables.choice).toBe('2');
    expect(result.messages.at(-1)).toEqual({ role: 'user', data: 'Selected 2' });
  });
  it('routes original LLM arguments through an explicit async host and never invents a result', async () => {
    const content = native([
      lua(
        `function choose(id)
      local result = LLM(id, {{role='user',content='Prompt'}}, false, {temperature=0.5})
      setChatVar(id, 'result', result.result)
    end`,
        true
      ),
    ]);
    const calls: unknown[] = [];
    const result = await executeRisuNative(input(content), {
      host: async (method, args) => {
        calls.push({ method, args });
        return { success: true, result: 'Answer' };
      },
    });
    expect(calls).toEqual([
      {
        method: 'LLM',
        args: {
          prompt: [{ role: 'user', content: 'Prompt' }],
          useMultimodal: false,
          options: { temperature: 0.5 },
        },
      },
    ]);
    expect(result.variables.result).toBe('Answer');
    await expect(executeRisuNative(input(content))).rejects.toThrow('RISU_NATIVE_HOST_UNAVAILABLE');
  });
  it('rejects unavailable APIs, unsupported trigger effects and prototype keys', async () => {
    await expect(
      executeRisuNative(input(native([lua('function choose(id) request(id, "url") end')])))
    ).rejects.toThrow('RISU_NATIVE_API_UNSUPPORTED:request');
    await expect(
      executeRisuNative(
        input(native([{ type: 'manual', comment: 'choose', effect: [{ type: 'v2Unknown' }] }]))
      )
    ).rejects.toThrow('RISU_NATIVE_EFFECT_UNSUPPORTED');
    await expect(
      executeRisuNative(
        input(native([lua('function choose(id) setChatVar(id,"__proto__","x") end')]))
      )
    ).rejects.toThrow('RISU_NATIVE_VARIABLE_INVALID');
  });
  it.each([
    [
      "function allowed(id) return LLM(id, 'allowed') end",
      "function choose(id) LLM(id, 'denied') end",
      'manual',
    ],
    [
      "function allowed(id) return LLM(id, 'allowed') end",
      'function choose(id) allowed(id) end',
      'manual',
    ],
    ['function choose(id) denied(id) end', "function denied(id) LLM(id, 'denied') end", 'manual'],
    [
      "function allowed(id) return LLM(id, 'allowed') end",
      "listenEdit('editInput', function(id, text) LLM(id, 'denied'); return text end)",
      'editInput',
    ],
    [
      "function allowed(id) return LLM(id, 'allowed') end",
      "function choose(id) load(\"return simpleLLM('id', 'denied')\")() end",
      'manual',
    ],
  ] as const)(
    'keeps source permissions when privileged and unprivileged scripts share a VM (%s)',
    async (allowed, denied, event) => {
      let calls = 0;
      const content = native([lua(allowed, true), lua(denied, false)]);
      await expect(
        executeRisuNative(
          { ...input(content, event), text: 'Input' },
          {
            host: async () => {
              calls++;
              return { success: true, result: 'Must not run' };
            },
          }
        )
      ).rejects.toThrow('RISU_NATIVE_MODEL_DENIED');
      expect(calls).toBe(0);
    }
  );
  it('restores caller permissions after a denied nested callback and hides private RPC from authored loads', async () => {
    const content = native([
      lua("function denied(id) LLM(id, 'denied') end", false),
      lua(
        `local count = 0
        function choose(id)
          assert(api == nil and __host == nil and __input == nil)
          assert(load('return api or __host or __input')() == nil)
          local ok = pcall(denied, id)
          assert(not ok)
          local value = LLM(id, 'allowed')
          count = count + 1
          setChatVar(id, 'count', count)
          setChatVar(id, 'result', value.result)
        end`,
        true
      ),
    ]);
    let calls = 0;
    const options = {
      sessionKey: 'permissions-persist',
      host: async () => {
        calls++;
        return { success: true, result: 'Allowed' };
      },
    };
    expect((await executeRisuNative(input(content), options)).variables).toMatchObject({
      count: '1',
      result: 'Allowed',
    });
    expect((await executeRisuNative(input(content), options)).variables).toMatchObject({
      count: '2',
      result: 'Allowed',
    });
    expect(calls).toBe(2);
  });
  it('keeps Lua sandboxed and terminates infinite execution', async () => {
    const content = native([
      lua(`function choose(id)
      assert(io == nil and debug == nil and package == nil)
      assert(os ~= nil and os.execute == nil and os.getenv == nil and os.remove == nil and os.exit == nil)
      assert(type(os.time) == 'function' and type(os.date) == 'function')
      setChatVar(id, 'isolated', 'yes')
    end`),
    ]);
    expect((await executeRisuNative(input(content))).variables.isolated).toBe('yes');
    await expect(
      executeRisuNative(input(native([lua('function choose(id) while true do end end')])))
    ).rejects.toThrow(/TIMEOUT/);
  });
  it('lets an awaiting host model own its deadline beyond five minutes', async () => {
    vi.useFakeTimers();
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = executeRisuNative(
      input(
        native([
          lua(
            "function choose(id) local response = LLM(id, 'Wait'); setChatVar(id, 'result', response.result) end",
            true
          ),
        ])
      ),
      {
        host: async () => {
          started();
          await pending;
          return { success: true, result: 'Complete model response' };
        },
      }
    );
    const outcome = running.then(
      (value) => value,
      (error: unknown) => error
    );
    try {
      await entered;
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
      release();
      expect(await outcome).toMatchObject({ variables: { result: 'Complete model response' } });
    } finally {
      release();
      vi.useRealTimers();
    }
  });
  it('waits for explicit UI input, reports authored alerts, and provides bounded random values', async () => {
    const content = native([
      lua(`function choose(id)
      local value = alertInput(id, 'Value'):await()
      setChatVar(id, 'input', value)
      local number = math.random(3, 3)
      setChatVar(id, 'random', number)
      alertNormal(id, 'Done')
    end`),
    ]);
    const result = await executeRisuNative(input(content), {
      host: async (method, args) => {
        expect(method).toBe('alertInput');
        expect(args).toEqual({ value: 'Value' });
        return '55';
      },
    });
    expect(result.variables).toEqual({ input: '55', random: '3' });
    expect(result.effects.notifications).toEqual([{ kind: 'normal', text: 'Done' }]);
    await expect(executeRisuNative(input(content))).rejects.toThrow('RISU_NATIVE_HOST_UNAVAILABLE');
  });
  it('spreads the first Lua die roll across all faces on cold and reused button sessions', async () => {
    const content = native([
      lua(`function onButtonClick(id)
        setChatVar(id, 'face', math.random(1, 6))
        math.randomseed()
        setChatVar(id, 'replay', math.random(6))
      end`),
    ]);
    const random = vi.spyOn(Math, 'random');
    const roll = async (sample: number, sessionKey?: string) => {
      random.mockReturnValue(sample);
      const { variables } = await executeRisuNative(input(content, 'button'), { sessionKey });
      expect(variables.replay).toBe(variables.face);
      return Number(variables.face);
    };
    try {
      // Deterministic host inputs. The old 31-bit seed only reached face 1 on every event.
      const faces = new Set<number>();
      for (let i = 0; i < 64; i++) faces.add(await roll(i / 64, i % 16 ? 'dice' : undefined));
      expect(faces).toEqual(new Set([1, 2, 3, 4, 5, 6]));
      expect(await roll(0.75, 'dice')).toBe(await roll(0.75));
    } finally {
      random.mockRestore();
    }
  });

  it('matches Lua 5.4 for explicit seeds and keeps the Risu integer range checks', async () => {
    const draws = `local values = {}
      for _, seed in ipairs({0, 1, -17, 2147483647, 1}) do
        math.randomseed(seed)
        values[#values+1] = table.concat({math.random(), math.random(8), math.random(-6, 6)}, ',')
      end`;
    const engine = await new LuaFactory().createEngine();
    try {
      const expected = await engine.doString(`${draws} return table.concat(values, '|')`);
      const content = native([
        lua(`function choose(id)
          ${draws}
          setChatVar(id, 'results', table.concat(values, '|'))
          for _, args in ipairs({{0}, {1.5}, {4, 3}, {0, 2^48 + 1}, {math.mininteger, math.maxinteger}}) do
            local ok, err = pcall(math.random, table.unpack(args))
            assert(not ok and err == 'RISU_NATIVE_RANDOM_ARGUMENT')
          end
        end`),
      ]);
      expect((await executeRisuNative(input(content))).variables.results).toBe(expected);
    } finally {
      engine.global.close();
    }
  });

  it.each([
    ['a Lua random draw', 'setChatVar(id, "n", math.random(1, 6))', true],
    ['a CBS random draw', 'setChatVar(id, "n", cbs("{{random::a,b,c}}"))', true],
    ['a Lua wall-clock os.time() read', 'setChatVar(id, "n", tostring(os.time()))', true],
    [
      'a pure Lua calendar os.time(tbl) calculation',
      'setChatVar(id, "n", tostring(os.time({year=2026,month=1,day=1})))',
      false,
    ],
    ['a Lua wall-clock os.date() read', 'setChatVar(id, "n", os.date("%Y"))', true],
    [
      'a pure Lua epoch os.date(fmt, epoch) format',
      'setChatVar(id, "n", os.date("%Y", 1700000000))',
      false,
    ],
    ['a CBS unixtime read', 'setChatVar(id, "n", cbs("{{unixtime}}"))', true],
    ['a fixed CBS value', 'setChatVar(id, "n", cbs("{{char}}"))', false],
  ])('reports %s to the enclosing entropy scope', async (_label, body, expected) => {
    const content = native([
      lua(`function choose(id)
${body}
end`),
    ]);
    const { entropyUsed } = await trackNativeRisuEntropy(() => executeRisuNative(input(content)));
    expect(entropyUsed).toBe(expected);
  });

  it('gives Lua os.time() and Lua-invoked cbs("{{unixtime}}") the same live clock when now is omitted', async () => {
    const content = native([
      lua(`function choose(id)
  setChatVar(id, "lua_t", tostring(os.time()))
  setChatVar(id, "cbs_t", tostring(cbs("{{unixtime}}")))
end`),
    ]);
    const before = Math.floor(Date.now() / 1000) - 1;
    const result = await executeRisuNative(input(content));
    const after = Math.ceil(Date.now() / 1000) + 1;
    const luaT = Number(result.variables.lua_t);
    const cbsT = Number(result.variables.cbs_t);
    expect(luaT).toBeGreaterThanOrEqual(before);
    expect(luaT).toBeLessThanOrEqual(after);
    expect(Math.abs(cbsT - luaT)).toBeLessThanOrEqual(1);
  });

  it('propagates CBS entropy/clock reads into the active scope across reused warm Lua sessions', async () => {
    const content = native([
      lua(`listenEdit('editDisplay', function(id, text)
  if getChatVar(id, 'dynamic') == '1' then
    return text .. ':' .. cbs('{{unixtime}}')
  end
  return text .. ':static'
end)`),
    ]);
    const options = { sessionKey: 'warm-session-entropy-propagation' };

    const first = await trackNativeRisuEntropy(() =>
      executeRisuNative(
        { ...input(content, 'editDisplay'), text: 'hello', variables: { dynamic: '0' } },
        options
      )
    );
    expect(first.entropyUsed).toBe(false);
    expect(first.value.text).toBe('hello:static');

    const second = await trackNativeRisuEntropy(() =>
      executeRisuNative(
        {
          ...input(content, 'editDisplay'),
          text: 'hello',
          variables: { dynamic: '1' },
          now: 1_800_000_000_000,
        },
        options
      )
    );
    expect(second.entropyUsed).toBe(true);
    expect(second.value.text).toBe('hello:1800000000');

    const third = await trackNativeRisuEntropy(() =>
      executeRisuNative(
        { ...input(content, 'editDisplay'), text: 'hello', variables: { dynamic: '0' } },
        options
      )
    );
    expect(third.entropyUsed).toBe(false);
    expect(third.value.text).toBe('hello:static');
  });

  it('supports log, logMain, getCharacterImage, getPersonaImage, loadLoreBooks, and upsertLocalLoreBook', async () => {
    const content = {
      card: {
        name: 'Mira',
        description: 'Desc',
        first_mes: 'Hello',
        extensions: {
          risuai: {
            triggerscript: [
              {
                comment: 'compat',
                type: 'start',
                conditions: [],
                effect: [
                  {
                    type: 'triggerlua',
                    code: `
function onStart(id)
  log('debug', 123)
  logMain('debug-main')
  local img = getCharacterImage(id):await()
  local pimg = getPersonaImage(id):await()
  local books = loadLoreBooks(id, 1000):await()
  upsertLocalLoreBook(id, 'SessionFact', 'She remembered the lantern.', { keys = { 'lantern' }, constant = true }):await()
  setChatVar(id, 'char_img', img)
  setChatVar(id, 'persona_img', pimg)
  setChatVar(id, 'lore_count', tostring(#books))
end
`,
                  },
                ],
              },
            ],
          },
        },
        character_book: {
          entries: [
            {
              comment: 'Pier',
              keys: ['pier'],
              content: 'The pier has a golden lantern.',
              enabled: true,
            },
          ],
        },
      },
      assets: [{ name: 'mira_portrait.webp', ext: 'webp', imageId: 'img-1' }],
    };

    const result = await executeRisuNative({
      native: content as never,
      event: 'start',
      charName: 'Mira',
      userName: 'Alex',
      variables: {},
      messages: [{ role: 'char', data: 'Hello' }],
    });

    expect(result.variables.char_img).toBe('mira_portrait.webp');
    expect(result.variables.persona_img).toBe('');
    expect(result.variables.lore_count).toBe('1');
    expect(result.variables.__uimori_local_lore).toContain('SessionFact');
  });

  it('axLLM accepts submodel/emotion modes and streaming=false without artificial rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-risu-axllm-'));
    const store = new Store(join(dir, 'app.sqlite'));
    try {
      const chat = createFixtureChat(store, 'axLLM Compat');
      const host = createNativeRisuHost(
        store,
        'run-1',
        {
          chatId: chat.id,
          parentRevision: null,
          settingsRevision: 1,
          settings: { maxCalls: 3 },
          request: 'hi',
          history: [],
          resources: [],
          profile: {
            ...store.profiles.snapshot(chat.id),
            models: {},
          },
        },
        { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
        {},
        'start'
      );
      const submodelRes = (await host(
        'axLLM',
        { prompt: 'hello', options: { mode: 'submodel', streaming: false } },
        new AbortController().signal
      )) as { success: boolean; result: string };
      expect(submodelRes.result).not.toContain('RISU_NATIVE_MODEL_MODE_UNSUPPORTED');
      expect(submodelRes.result).not.toContain('RISU_NATIVE_NONSTREAMING_UNSUPPORTED');
      expect(submodelRes.result).toContain('RISU_NATIVE_MODEL_REQUIRED');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports yielding host RPCs inside string.gsub and method :gsub callbacks', async () => {
    const content = native([
      lua(`
      local function buildOpening(id)
        local u = cbs('{{user}}')
        local digest = hash(id, u):await()
        return ('Hello {{user}} (' .. digest:sub(1, 8) .. ')'):gsub('{{user}}', function()
          return cbs('{{user}}')
        end)
      end
      listenEdit('editDisplay', function(id, data)
        if data:find('<opening') then
          data = data:gsub('<opening%s*/?>', function() return buildOpening(id) end)
        end
        return string.gsub(data, '%[char%]', function() return cbs('{{char}}') end)
      end)
      listenEdit('editRequest', function(id, messages)
        for i = 1, #messages do
          messages[i].content = messages[i].content:gsub('<opening%s*/?>', function()
            return buildOpening(id)
          end)
        end
        return messages
      end)
      function choose(id)
        local co = coroutine.create(function()
          return ('x'):gsub('x', function() return cbs('{{user}}') end)
        end)
        local ok, err = coroutine.resume(co)
        assert(not ok and tostring(err):find('RISU_LUA_HOST_COROUTINE_DENIED', 1, true))
        string.find = function() error('hijacked') end
        setChatVar(id, 'safe', ('a'):gsub('a', function() return cbs('{{char}}') end))
      end`),
    ]);

    const display = await executeRisuNative({
      ...input(content, 'editDisplay'),
      text: 'Intro <opening/> by [char]',
    });
    expect(display.text).toBe('Intro Hello User (b512d97e) by Test');

    const request = await executeRisuNative({
      ...input(content, 'editRequest'),
      request: [{ role: 'assistant', content: 'Req <opening/>' }],
    });
    expect(request.request).toEqual([{ role: 'assistant', content: 'Req Hello User (b512d97e)' }]);

    const manual = await executeRisuNative(input(content));
    expect(manual.variables.safe).toBe('Test');
  });

  it('matches Lua 5.4 C string.gsub semantics across function replacement edge cases', async () => {
    const luaLit = (v: string | number) =>
      typeof v === 'number' ? String(v) : JSON.stringify(v).replace(/\\u0000/gu, '\\0');
    const cases: Array<[string | number, string | number, string, number | string | undefined]> = [
      ['hello world', '(%w+)', 'function(w) return "["..w.."]" end', undefined],
      ['hello world', '%w+', 'function(w) return "["..w.."]" end', 1],
      ['hello world', '%w+', 'function(w) return "["..w.."]" end', '1'],
      ['hello world', '%w+', 'function(w) return "["..w.."]" end', 0],
      ['hello world', '%w+', 'function(w) return "["..w.."]" end', -1],
      ['ab', 'a*', 'function(m) return "["..m.."]" end', undefined],
      ['ab', 'b*', 'function(m) return "["..m.."]" end', undefined],
      ['aba', 'b?', 'function(m) return "["..m.."]" end', undefined],
      ['aab', 'a?', 'function(m) return "["..m.."]" end', undefined],
      ['ab', '', 'function(m) return "["..m.."]" end', undefined],
      ['ab', '', 'function(m) return "["..m.."]" end', 10],
      ['', 'a*', 'function(m) return "["..m.."]" end', 5],
      ['ab', '$', 'function(m) return "["..m.."]" end', undefined],
      ['ab', '^', 'function(m) return "["..m.."]" end', undefined],
      ['aa', '^a', 'function(m) return "["..m.."]" end', undefined],
      ['ba', '^a', 'function(m) return "["..m.."]" end', undefined],
      ['abc', '^b*', 'function(m) return "["..m.."]" end', undefined],
      ['a1b', '%f[%a]', 'function(m) return "["..m.."]" end', undefined],
      ['aa', '%f[%a]a', 'function(m) return "["..m.."]" end', undefined],
      ['ab', '%f[%z]', 'function(m) return "["..m.."]" end', undefined],
      ['ab', '.-', 'function(m) return "["..m.."]" end', undefined],
      ['aab', 'a-$', 'function(m) return "["..m.."]" end', undefined],
      ['ba', 'a*$', 'function(m) return "["..m.."]" end', undefined],
      ['ab', '(a?)(b?)', 'function(a, b) return "("..a..","..b..")" end', undefined],
      ['a', '()a()', 'function(s, e) return s.."-"..e end', undefined],
      ['abc', '^(a?)()', 'function(a, p) return a.."@"..p end', undefined],
      ['hello', '[a', 'function(m) return m end', 0],
      ['a1b2', '(%a)(%d)', 'function(a, b) return b..a end', undefined],
      ['abc', '()', 'function(pos) return "("..pos..")" end', undefined],
      [
        'a=1, b=2',
        '(%w+)=(%d+)',
        'function(k) if k == "a" then return false else return nil end end',
        undefined,
      ],
      ['x1y2', '%d', 'function(d) return tonumber(d) * 10 end', undefined],
      ['abc', 'b', 'function() return "%1%%" end', undefined],
      [12345, 23, 'function(m) return "("..m..")" end', undefined],
      ['a\0b\0c', '%z', 'function() return "-" end', undefined],
    ];
    const body = cases
      .map(([s, pat, fn, n], index) => {
        const nArg = n === undefined ? '' : `, ${luaLit(n)}`;
        return `do local r, c = string.gsub(${luaLit(s)}, ${luaLit(pat)}, ${fn}${nArg}); results[${index + 1}] = {r, c} end`;
      })
      .join('\n');

    const engine = await new LuaFactory().createEngine();
    let expected: Array<[string, number]>;
    try {
      expected = (await engine.doString(`local results = {}\n${body}\nreturn results`)) as Array<
        [string, number]
      >;
    } finally {
      engine.global.close();
    }

    const content = native([
      lua(`function choose(id)
        local results = {}
        ${body}
        setChatVar(id, 'results', json.encode(results))
        local badBool = pcall(string.gsub, 'a', 'a', function() return true end)
        local badTbl = pcall(string.gsub, 'a', 'a', function() return {} end)
        local badN = pcall(string.gsub, 'a', 'a', function() return 'b' end, 1.5)
        local badFloatStr, badFloatErr = pcall(string.gsub, 'a', 'a', function() return 'b' end, '1.5')
        local badS = pcall(string.gsub, nil, 'a', function() return 'b' end)
        local callableTbl = setmetatable({ a = 'T' }, { __call = function() return 'F' end })
        local tblRes = string.gsub('a', 'a', callableTbl)
        assert(not badBool and not badTbl and not badN and not badFloatStr and not badS)
        assert(tostring(badFloatErr):find('integer representation', 1, true))
        setChatVar(id, 'tblRes', tblRes)
      end`),
    ]);

    const result = await executeRisuNative(input(content));
    expect(JSON.parse(result.variables.results)).toEqual(expected);
    expect(result.variables.tblRes).toBe('T');
  });

  it('classifies uncaught Lua runtime errors under RISU_NATIVE_LUA_FAILED without leaking detail to presentation logs', async () => {
    const content = native([
      lua(`listenEdit('editDisplay', function()
        local x = nil
        return x.missing_field
      end)`),
    ]);

    const raw = await executeRisuNative({
      ...input(content, 'editDisplay'),
      text: 'Hello',
    }).catch((error: unknown) => error);
    expect(raw).toBeInstanceOf(Error);
    expect((raw as { code?: string }).code).toBe('RISU_NATIVE_LUA_FAILED');
    expect((raw as Error).message).toMatch(/^RISU_NATIVE_LUA_FAILED:/u);

    const presentationError = await withRisuFailureCode(
      () => executeRisuNative({ ...input(content, 'editDisplay'), text: 'Hello' }),
      'presentation'
    ).catch((error: unknown) => error);
    expect(presentationError).toBeInstanceOf(AppError);
    expect((presentationError as AppError).statusCode).toBe(500);
    expect((presentationError as AppError).code).toBe('RISU_NATIVE_LUA_FAILED');
    expect(failureLabel(presentationError)).toBe('RISU_NATIVE_LUA_FAILED');
    expect(appErrorUiMessage('RISU_NATIVE_LUA_FAILED')).toContain('Risu 스크립트');

    const actionError = await withRisuFailureCode(
      () => executeRisuNative({ ...input(content, 'editDisplay'), text: 'Hello' }),
      'action'
    ).catch((error: unknown) => error);
    expect(actionError).toBeInstanceOf(AppError);
    expect((actionError as AppError).statusCode).toBe(400);
    expect((actionError as AppError).code).toBe('RISU_NATIVE_LUA_FAILED');

    const unsupportedError = await withRisuFailureCode(
      () => executeRisuNative(input(native([lua('function choose(id) request(id, "url") end')]))),
      'presentation'
    ).catch((error: unknown) => error);
    expect(unsupportedError).toBeInstanceOf(HttpError);
    expect((unsupportedError as HttpError).statusCode).toBe(500);
    expect((unsupportedError as HttpError).message).toBe('RISU_NATIVE_API_UNSUPPORTED');

    const preservedAppError = await withRisuFailureCode(async () => {
      throw new AppError(400, 'RISU_CONTENT_INVALID');
    }, 'presentation').catch((error: unknown) => error);
    expect(preservedAppError).toBeInstanceOf(AppError);
    expect((preservedAppError as AppError).statusCode).toBe(400);
    expect((preservedAppError as AppError).code).toBe('RISU_CONTENT_INVALID');
  });

  it('does not let a pcall-handled host failure mask a subsequent Lua error or dispose a live session', async () => {
    const content = native([
      lua(`local runs = 0
      listenEdit('editDisplay', function(id, text)
        runs = runs + 1
        local mode = getChatVar(id, 'mode')
        if mode == 'handled_then_lua_error' then
          local ok = pcall(cbs, '{{cbr::40000000}}x')
          assert(not ok)
          error('later_lua_error')
        elseif mode == 'unhandled_host_error' then
          cbs('{{cbr::40000000}}x')
        end
        return text .. ':' .. tostring(runs)
      end)`),
    ]);
    const options = { sessionKey: 'handled-host-failure-masking' };

    expect(
      (await executeRisuNative({ ...input(content, 'editDisplay'), text: 'v' }, options)).text
    ).toBe('v:1');

    const luaErr = await executeRisuNative(
      {
        ...input(content, 'editDisplay'),
        text: 'v',
        variables: { mode: 'handled_then_lua_error' },
      },
      options
    ).catch((error: unknown) => error);
    expect((luaErr as { code?: string }).code).toBe('RISU_NATIVE_LUA_FAILED');
    expect((luaErr as Error).message).toContain('later_lua_error');

    expect(
      (await executeRisuNative({ ...input(content, 'editDisplay'), text: 'v' }, options)).text
    ).toBe('v:3');

    const hostErr = await executeRisuNative(
      {
        ...input(content, 'editDisplay'),
        text: 'v',
        variables: { mode: 'unhandled_host_error' },
      },
      options
    ).catch((error: unknown) => error);
    expect((hostErr as Error).message).toBe('RISU_CBS_OUTPUT_LIMIT');

    expect(
      (await executeRisuNative({ ...input(content, 'editDisplay'), text: 'v' }, options)).text
    ).toBe('v:1');
  });
});
