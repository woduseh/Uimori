import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import {
  illustrationReferences,
  updateIllustrationReferences,
} from '../server/illustration/illustrations.js';
import { createNativeRisuHost } from '../server/risu/risu-native-host.js';
import { processNativeRisuTextInWorker } from '../server/risu/risu-native-render.js';
import { executeRisuNative } from '../server/risu/risu-native-runtime.js';
import { Store } from '../server/store.js';
import {
  parseRefreshedWorldState,
  readChatWorldState,
  saveChatWorldState,
} from '../server/story/world-state.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-wave4-'));
  dirs.push(dir);
  return new Store(join(dir, 'app.sqlite'));
}

test('chat world state persists, syncs character outfits to illustration profiles, and survives backup copy/restore', () => {
  const store = createStore();
  try {
    const chat = createFixtureChat(store, 'World Hub Story');
    completedSource(store, chat.id, 'Mira wore a navy coat at the lantern pier.');
    updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references: [],
      chatCharacterProfiles: [
        {
          id: 'mira-id',
          name: 'Mira',
          appearance: 'silver hair, blue eyes',
        },
      ],
    });

    const saved = saveChatWorldState(store, chat.id, {
      expectedRevision: 0,
      time: '비 오는 밤',
      location: '등불 부두',
      summary: '두 사람이 부두에서 재회했다.',
      goals: [{ text: '오래된 열쇠의 행방 찾기', done: false }],
      characters: [
        {
          name: 'Mira',
          role: '주인공',
          location: '등불 부두',
          outfit: 'navy coat, white scarf',
          relation: '오랜 친구',
          affection: '높음',
          mood: '반가움',
          note: '우산을 들고 있음',
        },
      ],
    });
    expect(saved.revision).toBe(1);
    expect(saved.location).toBe('등불 부두');
    expect(saved.characters[0].outfit).toBe('navy coat, white scarf');

    const refs = illustrationReferences(store, chat.id);
    expect(refs.characterProfiles[0].activeOutfitId).toBe('world-current');
    expect(refs.characterProfiles[0].outfits?.[0].prompt).toBe('navy coat, white scarf');

    const copy = captureChatCopy(store, chat.id);
    expect(copy.state.worldState?.location).toBe('등불 부두');
    const restored = restoreChatCopy(store, copy, 'world-copy-key', 'Restored World Story');
    expect(readChatWorldState(store, restored.id).location).toBe('등불 부두');
  } finally {
    store.close();
  }
});

test('parseRefreshedWorldState extracts fenced JSON cleanly', () => {
  const parsed = parseRefreshedWorldState(
    '```json\n{"time":"오후 4시","location":"청원고 교실","summary":"방과 후 대화","goals":[{"text":"동아리 등록","done":false}],"characters":[{"name":"하늘","role":"부원","location":"교실","outfit":"동복","relation":"선후배","affection":"호감","mood":"밝음","note":""}]}\n```'
  );
  expect(parsed.location).toBe('청원고 교실');
  expect(parsed.characters).toHaveLength(1);
  expect(parsed.goals).toHaveLength(1);
});

test('Risu Lua supports log, logMain, getCharacterImage, getPersonaImage, loadLoreBooks, and upsertLocalLoreBook', async () => {
  const native = {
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
    native: native as never,
    event: 'start',
    charName: 'Mira',
    userName: 'Jaeyeon',
    variables: {},
    messages: [{ role: 'char', data: 'Hello' }],
  });

  expect(result.variables.char_img).toBe('mira_portrait.webp');
  expect(result.variables.persona_img).toBe('');
  expect(result.variables.lore_count).toBe('1');
  expect(result.variables.__uimori_local_lore).toContain('SessionFact');
});

test('Risu axLLM accepts submodel/emotion modes and streaming=false without artificial rejection', async () => {
  const store = createStore();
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
          ...store.product.snapshot(chat.id),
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
  }
});

test('Risu regex renderer handles @@emo and @@inject without spurious regex-command issues', () => {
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
