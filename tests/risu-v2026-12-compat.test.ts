import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSafeRegex } from '../core/safe-regex.js';
import { nativeChatMlMessages, replaceThoughtBlocks } from '../core/risu-native-messages.js';
import {
  getActiveRisuOnboarding,
  isOnboardingQuestionAnswered,
  normalizeRisuOnboarding,
  toggleOnboardingMultipleValue,
} from '../core/risu-onboarding.js';
import { createApp } from '../server/app.js';
import { executeRisuNative } from '../server/risu/risu-native-runtime.js';
import { stripDisabledAssetHtml } from '../server/risu/risu-native-render.js';
import { tryConvertRisuPersonaToNative } from '../server/risu/risu-persona-conversion.js';
import { activateLore } from '../third_party/risuai/cad8595a/lore-activation.js';
import { nativeContent } from './fixtures/native-content.js';
import { createTestDirectory } from './fixtures/test-directory.js';

async function createTestApp() {
  const { directory, remove } = createTestDirectory('risu-v2026-12-compat');
  const app = await createApp({
    dbPath: join(directory, 'story.sqlite'),
    instanceId: randomUUID(),
    buildId: 'test',
    testMode: true,
  });
  return {
    app,
    close: async () => {
      await app.close();
      remove();
    },
  };
}

const luaTrigger = (code: string, comment = 'run') => ({
  comment,
  type: 'manual',
  conditions: [],
  effect: [{ type: 'triggerlua', code }],
});

const baseNative = (
  triggerscript: Record<string, unknown>[],
  cardExtra: Record<string, unknown> = {}
) => ({
  version: 1 as const,
  sourceHash: createHash('sha256')
    .update(JSON.stringify([triggerscript, cardExtra]))
    .digest('hex'),
  card: {
    name: 'Mira',
    description: 'Harbor archivist',
    first_mes: 'First greeting',
    alternate_greetings: ['Alt greeting 0', 'Alt greeting 1'],
    extensions: { risuai: { triggerscript } },
    ...cardExtra,
  },
  assets: [],
});

describe('RisuAI v2026.10~v2026.12 lorebook activation fixes (#1532, #1552)', () => {
  it('parses /pattern/flags and empty-flag /pattern/ regex keys without mutating keys or leaving a leading slash (#1532)', () => {
    const entries = [
      {
        key: '/harbor/i, /lantern/g',
        secondkey: '',
        insertorder: 10,
        comment: 'Harbor regex',
        content: 'Harbor lore body',
        mode: 'normal' as const,
        alwaysActive: false,
        selective: false,
        useRegex: true,
      },
      {
        key: '/Clocktower/',
        secondkey: '',
        insertorder: 20,
        comment: 'Empty-flag regex',
        content: 'Clocktower lore body',
        mode: 'normal' as const,
        alwaysActive: false,
        selective: false,
        useRegex: true,
      },
      {
        key: '/missing-slash',
        secondkey: '',
        insertorder: 30,
        comment: 'Malformed regex',
        content: 'Should not activate',
        mode: 'normal' as const,
        alwaysActive: false,
        selective: false,
        useRegex: true,
      },
    ];
    const result = activateLore(
      {
        entries,
        messages: [
          { role: 'user', data: 'We walked past the HARBOR at dusk.' },
          { role: 'char', data: 'The Clocktower chimed twice.' },
        ],
        settings: {
          scanDepth: 5,
          tokenBudget: 1000,
          recursiveScanning: false,
          fullWordMatching: false,
        },
      },
      {
        estimateTokens: () => 5,
        random: () => 0.5,
        getChatVar: () => '',
        isSafeRegex: (pattern) => isSafeRegex(pattern, { maxLength: 1024 }),
      }
    );
    expect(result.activated.map((item) => item.source)).toEqual([
      'Harbor regex',
      'Empty-flag regex',
    ]);
    // Verify input entries were not mutated
    expect(entries[0]!.key).toBe('/harbor/i, /lantern/g');
  });

  it('scopes @@keep_activate_after_match and @@dont_activate_after_match per entry (#1552)', () => {
    const result = activateLore(
      {
        entries: [
          {
            id: 'entry-a',
            key: 'alpha',
            secondkey: '',
            insertorder: 10,
            comment: 'Keep Entry',
            content: '@@keep_activate_after_match\nKeep me active',
            mode: 'normal' as const,
            alwaysActive: false,
            selective: false,
            useRegex: false,
          },
          {
            id: 'entry-b',
            key: 'beta',
            secondkey: '',
            insertorder: 20,
            comment: 'Normal Entry',
            content: 'Normal lore body',
            mode: 'normal' as const,
            alwaysActive: false,
            selective: false,
            useRegex: false,
          },
          {
            id: 'entry-c',
            key: 'gamma',
            secondkey: '',
            insertorder: 30,
            comment: 'Once Entry',
            content: '@@dont_activate_after_match\nOnly once',
            mode: 'normal' as const,
            alwaysActive: false,
            selective: false,
            useRegex: false,
          },
          {
            id: 'entry-d',
            key: 'delta',
            secondkey: '',
            insertorder: 40,
            comment: 'Trailing Normal',
            content: 'Trailing body',
            mode: 'normal' as const,
            alwaysActive: false,
            selective: false,
            useRegex: false,
          },
        ],
        messages: [{ role: 'user', data: 'alpha beta gamma delta' }],
        settings: {
          scanDepth: 5,
          tokenBudget: 1000,
          recursiveScanning: false,
          fullWordMatching: false,
        },
      },
      {
        estimateTokens: () => 5,
        random: () => 0.5,
        getChatVar: () => '',
      }
    );
    expect(result.activated.map((item) => item.source)).toEqual([
      'Keep Entry',
      'Normal Entry',
      'Once Entry',
      'Trailing Normal',
    ]);
    expect(result.variableWrites).toEqual([
      { key: '__internal_ka_entry-a', value: 'true' },
      { key: '__internal_da_entry-c', value: 'true' },
    ]);
  });
});

describe('Balanced <Thoughts> matching in chatML (#1664)', () => {
  it('handles nested, sequential, empty, unbalanced-mention, and unclosed <Thoughts> blocks', () => {
    expect(
      replaceThoughtBlocks('<Thoughts>outer<Thoughts>inner</Thoughts>tail</Thoughts> OK', () => '')
    ).toBe(' OK');
    expect(
      replaceThoughtBlocks('<Thoughts>use <Thoughts> tag carefully</Thoughts> OK', () => '')
    ).toBe(' OK');
    expect(replaceThoughtBlocks('prefix <Thoughts>unclosed', () => '')).toBe(
      'prefix <Thoughts>unclosed'
    );
    expect(
      nativeChatMlMessages(
        '<|im_start|>assistant<|im_sep|>Start <Thoughts>outer<Thoughts>inner</Thoughts>tail</Thoughts> Mid <Thoughts></Thoughts> End<|im_end|>'
      )
    ).toEqual([{ role: 'assistant', text: 'Start  Mid  End' }]);
  });
});

describe('stripDisabledAssetHtml CSS hardening (#1635)', () => {
  it('strips mask-image, image-set, and CSS-escaped url() while preserving strings and comments', () => {
    const html = [
      '<style>',
      ".keep{content:'url(/api/package-image-blobs/abc)';color:red}",
      ".comment{/* url(' */background-image:url(/api/package-image-blobs/abc);color:blue}",
      '.escaped{mask-image:u\\72 l(/api/package-image-blobs/abc);opacity:0.5}',
      '.escaped-prop{m\\61 sk-image:\\75\\72\\6c (/api/package-image-blobs/abc);z-index:2}',
      '.nested{background:var(--bg, url(/api/package-image-blobs/abc));padding:4px}',
      '.imgset{background:-webkit-image-set(url(__uimori_disabled_asset__) 1x);display:block}',
      '</style>',
      '<div style="mask-image:url(\'/api/package-image-blobs/xyz\');color:green">hi</div>',
    ].join('');
    const cleaned = stripDisabledAssetHtml(html);
    expect(cleaned).toContain("content:'url(/api/package-image-blobs/abc)'");
    expect(cleaned).toContain('color:red');
    expect(cleaned).toContain('color:blue');
    expect(cleaned).toContain('opacity:0.5');
    expect(cleaned).toContain('z-index:2');
    expect(cleaned).toContain('padding:4px');
    expect(cleaned).toContain('display:block');
    expect(cleaned).toContain('style="color:green"');
    expect(cleaned).not.toContain('mask-image:');
    expect(cleaned).not.toContain('m\\61 sk-image:');
    expect(cleaned).not.toContain('var(--bg,');
    expect(cleaned).not.toContain('-webkit-image-set');
    expect(cleaned).not.toContain('background-image:url(/api/package-image-blobs/abc)');
  });
});

describe('Lua API v2026.12 extensions (#1700, #1674, #1611)', () => {
  it('supports getCharacterFirstMessage(id, index?) and getCharacterLastMessage active greeting fallback (#1700)', async () => {
    const native = baseNative([
      luaTrigger(`function run(id)
        setChatVar(id, 'default', getCharacterFirstMessage(id))
        setChatVar(id, 'minus1', getCharacterFirstMessage(id, -1))
        setChatVar(id, 'alt0', getCharacterFirstMessage(id, 0))
        setChatVar(id, 'alt1', getCharacterFirstMessage(id, 1))
        setChatVar(id, 'oob', getCharacterFirstMessage(id, 5))
        setChatVar(id, 'lastChar', getCharacterLastMessage(id))
      end`),
    ]);
    const res = await executeRisuNative({
      native,
      variables: {},
      messages: [{ id: 'm1', role: 'user', data: 'hello' }],
      charName: 'Mira',
      userName: 'Reader',
      event: 'manual',
      argument: 'run',
      fmIndex: 1,
    });
    expect(res.variables).toEqual({
      default: 'First greeting',
      minus1: 'First greeting',
      alt0: 'Alt greeting 0',
      alt1: 'Alt greeting 1',
      oob: '',
      lastChar: 'Alt greeting 1',
    });
  });

  it('passes optional defaultValue through alertInput (#1674)', async () => {
    const native = baseNative([
      luaTrigger(`function run(id)
        local answer = alertInput(id, 'Enter codename', 'Raven'):await()
        setChatVar(id, 'codename', answer)
      end`),
    ]);
    const received: unknown[] = [];
    const res = await executeRisuNative(
      {
        native,
        variables: {},
        messages: [],
        charName: 'Mira',
        userName: 'Reader',
        event: 'manual',
        argument: 'run',
      },
      {
        host: async (method, args) => {
          received.push({ method, args });
          return 'Raven-2';
        },
      }
    );
    expect(received).toEqual([
      { method: 'alertInput', args: { value: 'Enter codename', defaultValue: 'Raven' } },
    ]);
    expect(res.variables.codename).toBe('Raven-2');
  });

  it('exposes chatId, preserves metadata by chatId in setFullChat, and avoids aliasing duplicates (#1611)', async () => {
    const native = baseNative([
      luaTrigger(`function run(id)
        local chat = getFullChat(id)
        setChatVar(id, 'seenChatId', chat[1].chatId or '')
        local rewritten = {
          { role = 'char', data = 'prepended' },
          { role = chat[1].role, data = 'edited-first', chatId = chat[1].chatId, time = 9999 },
          { role = chat[1].role, data = 'duplicate-copy', chatId = chat[1].chatId },
        }
        setFullChat(id, rewritten)
      end`),
    ]);
    const res = await executeRisuNative({
      native,
      variables: {},
      messages: [
        { id: 'msg-1', role: 'user', data: 'first', time: 100 },
        { id: 'msg-2', role: 'char', data: 'second', time: 200 },
      ],
      charName: 'Mira',
      userName: 'Reader',
      event: 'manual',
      argument: 'run',
    });
    expect(res.variables.seenChatId).toBe('msg-1');
    expect(res.messages).toEqual([
      { role: 'char', data: 'prepended' },
      { id: 'msg-1', role: 'user', data: 'edited-first', time: 100 },
      { role: 'user', data: 'duplicate-copy' },
    ]);
  });
});

describe('Character onboarding core & HTTP integration', () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it('normalizes onboarding schema, toggles JSON array answers, and prevents lossy persona conversion', () => {
    const ob = normalizeRisuOnboarding({
      enabled: true,
      mode: 'html',
      title: 'Intro',
      html: '<div>Hi</div>',
      fullCustomHTML: true,
      floatingButton: true,
      floatingButtonHTML: '<button>Open</button>',
    });
    expect(ob).toMatchObject({
      enabled: true,
      mode: 'html',
      fullCustomHTML: true,
      floatingButton: true,
      floatingButtonHTML: '<button>Open</button>',
    });
    expect(
      getActiveRisuOnboarding({
        extensions: { risuai: { onboarding: { enabled: false, mode: 'html', html: '<p>x</p>' } } },
      })
    ).toBeNull();
    let multi = toggleOnboardingMultipleValue(undefined, 'magic');
    expect(JSON.parse(multi)).toEqual(['magic']);
    multi = toggleOnboardingMultipleValue(multi, 'stealth');
    expect(JSON.parse(multi)).toEqual(['magic', 'stealth']);
    multi = toggleOnboardingMultipleValue(multi, 'magic');
    expect(JSON.parse(multi)).toEqual(['stealth']);
    expect(
      isOnboardingQuestionAnswered({ type: 'multiple', varName: 'tags' }, { tags: multi })
    ).toBe(true);
    expect(
      isOnboardingQuestionAnswered({ type: 'multiple', varName: 'tags' }, { tags: '[]' })
    ).toBe(false);

    const personaPkg = nativeContent({
      name: 'Onboarding Persona',
      description: 'Plain persona',
      extensions: {
        risuai: {
          onboarding: {
            enabled: true,
            mode: 'form',
            questions: [
              {
                id: 'q1',
                title: 'Class',
                type: 'single',
                varName: 'class',
                options: [{ label: 'Mage', value: 'mage' }],
              },
            ],
          },
        },
      },
    });
    expect(
      tryConvertRisuPersonaToNative({
        title: 'Onboarding Persona',
        description: '',
        pkg: personaPkg,
      })
    ).toBeNull();
  });

  it('supports form onboarding skip/done and preserves risuOnboardingDone across normal chat settings updates', async () => {
    const ctx = await createTestApp();
    cleanup = ctx.close;
    const botRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/content',
      payload: {
        kind: 'bot',
        title: 'Form Onboarding Bot',
        description: '',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent({
          name: 'Form Onboarding Bot',
          first_mes: 'Hello {{getvar::route}}',
          extensions: {
            risuai: {
              defaultVariables: 'route=harbor',
              onboarding: {
                enabled: true,
                mode: 'form',
                title: 'Start Setup',
                description: 'Pick a starting route.',
                floatingButton: true,
                questions: [
                  {
                    id: 'q-route',
                    title: 'Starting Route',
                    type: 'single',
                    varName: 'route',
                    required: true,
                    options: [
                      { label: 'Harbor', value: 'harbor' },
                      { label: 'Citadel', value: 'citadel' },
                    ],
                  },
                  {
                    id: 'q-tags',
                    title: 'Traits',
                    type: 'multiple',
                    varName: 'traits',
                    options: [
                      { label: 'Brave', value: 'brave' },
                      { label: 'Cautious', value: 'cautious' },
                    ],
                  },
                ],
              },
            },
          },
        }),
      },
    });
    expect(botRes.statusCode).toBe(200);
    const bot = botRes.json() as { id: string };

    const chatRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { title: 'Onboarding Chat', botId: bot.id },
    });
    expect(chatRes.statusCode).toBe(200);
    const chat = chatRes.json() as { id: string; settingsRevision: number };

    // Reader exposes pending onboarding
    const readerBefore = await ctx.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/reader`,
    });
    expect(readerBefore.statusCode).toBe(200);
    expect(readerBefore.json().reader.risuOnboarding).toMatchObject({
      enabled: true,
      mode: 'form',
      title: 'Start Setup',
      done: false,
      pending: true,
      floatingButton: true,
      hasFloatingButtonHTML: false,
    });

    // Skip marks done without mutating variables
    const skipRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/risu-onboarding/apply`,
      payload: { action: 'skip' },
    });
    expect(skipRes.statusCode).toBe(200);
    expect(skipRes.json()).toMatchObject({ done: true, variables: {} });

    // Re-open and submit answers with done
    const doneRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/risu-onboarding/apply`,
      payload: {
        action: 'done',
        set: { route: 'citadel', traits: '["brave"]' },
      },
    });
    expect(doneRes.statusCode).toBe(200);
    expect(doneRes.json()).toMatchObject({
      done: true,
      variables: { route: 'citadel', traits: '["brave"]' },
      resolved: { route: 'citadel', traits: '["brave"]' },
    });

    // Updating normal chat settings preserves risuOnboardingDone = true
    const latestChat = ctx.app.store.chat(chat.id);
    const { risuOnboardingDone: _omitDone, ...otherSettings } = latestChat.settings;
    const settingsRes = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/settings`,
      payload: {
        ...otherSettings,
        expectedSettingsRevision: latestChat.settingsRevision,
        maxCalls: 6,
      },
    });
    expect(settingsRes.statusCode).toBe(200);
    const readerAfter = await ctx.app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/reader`,
    });
    expect(readerAfter.json().reader.risuOnboarding).toMatchObject({
      done: true,
      pending: false,
    });
  });

  it('renders HTML onboarding and floatingButtonHTML with live CBS updates after set-vars', async () => {
    const ctx = await createTestApp();
    cleanup = ctx.close;
    const botRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/content',
      payload: {
        kind: 'bot',
        title: 'HTML Onboarding Bot',
        description: '',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent({
          name: 'HTML Onboarding Bot',
          first_mes: 'Class is {{getvar::class}}',
          extensions: {
            risuai: {
              defaultVariables: 'class=warrior',
              onboarding: {
                enabled: true,
                mode: 'html',
                title: 'Hero Select',
                fullCustomHTML: true,
                floatingButton: true,
                floatingButtonHTML: '<div class="fab-pill">Class: {{getvar::class}}</div>',
                html: `<style>.box .selected{font-weight:bold}</style>
<div class="box">
  <button risu-change-var-name="class" risu-change-var-value="mage">Mage</button>
  <span>Current: {{getvar::class}}</span>
  {{#when::class::vis::mage}}<p>Mage branch</p>{{:else}}<p>Other branch</p>{{/when}}
</div>`,
              },
            },
          },
        }),
      },
    });
    expect(botRes.statusCode).toBe(200);
    const bot = botRes.json() as { id: string };

    const chatRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { title: 'HTML Onboarding Chat', botId: bot.id },
    });
    expect(chatRes.statusCode).toBe(200);
    const chat = chatRes.json() as { id: string };

    const initialRender = await ctx.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/risu-onboarding/render`,
      payload: { target: 'modal', viewportWidth: 1280, viewportHeight: 800 },
    });
    expect(initialRender.statusCode).toBe(200);
    const initialBody = initialRender.json();
    expect(initialBody.html).toContain('Current: warrior');
    expect(initialBody.html).toContain('Other branch');
    expect(initialBody.html).not.toContain('Mage branch');

    // Update variable via set-vars with live CBS re-render
    const updated = await ctx.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/risu-onboarding/apply`,
      payload: {
        action: 'set-vars',
        set: { class: 'mage' },
        renderModal: true,
        viewportWidth: 1280,
        viewportHeight: 800,
      },
    });
    expect(updated.statusCode).toBe(200);
    const updatedBody = updated.json();
    expect(updatedBody.done).toBe(false);
    expect(updatedBody.html).toContain('Current: mage');
    expect(updatedBody.html).toContain('Mage branch');
    expect(updatedBody.html).not.toContain('Other branch');

    // Custom floating button reflects updated chat variable via CBS
    const fabRender = await ctx.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/risu-onboarding/render`,
      payload: { target: 'floating-button' },
    });
    expect(fabRender.statusCode).toBe(200);
    expect(fabRender.json().html).toContain('Class: mage');
  });
});
