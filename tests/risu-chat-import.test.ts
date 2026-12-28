import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CHAT_AUTHOR_NOTE_MAX_CHARS, CHAT_VARIABLE_LIMITS } from '#contracts';
import { CHAT_TRANSCRIPT_LIMITS } from '../core/chat-transcript.js';
import { validateChatVariableValues } from '../core/chat-variables.js';
import {
  isRisuChatExportPayload,
  parseRisuChatExport,
  RisuChatImportError,
  type RisuChatLengthIssue,
} from '../core/risu-chat-import.js';
import { importChatTranscript } from '../server/chat/chat-transcript.js';
import { readChatVariables } from '../server/chat/chat-variables.js';
import { Store } from '../server/store.js';
import { fixtureBotInput } from './fixtures/chat.js';

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTestStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-risu-chat-import-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

describe('RisuAI chat JSON export parser and transcript import', () => {
  test('converts single risuChat v2 with opening, user-char turns, consecutive messages, scriptstate ($ prefix), note, and localLore', () => {
    const payload = {
      type: 'risuChat',
      ver: 2,
      data: {
        name: '아카데미 1회차',
        note: '주인공은 2학년 전학생이다.',
        fmIndex: 0,
        scriptstate: {
          $hp: 85,
          $affection: '42',
          $unlocked: true,
        },
        localLore: [
          {
            comment: '학생회실 규칙',
            key: '학생회, 학생회실',
            content: '방과 후에만 출입할 수 있다.',
            alwaysActive: true,
          },
        ],
        message: [
          { role: 'char', data: '전학생이구나. 반가워!' },
          { role: 'user', data: '안녕, 잘 부탁해.' },
          { role: 'char', data: '이쪽이 네 자리야.' },
          { role: 'char', data: '[상태창: 호감도 +2]' },
          { role: 'user', data: '고마워.' },
          { role: 'user', data: '혹시 매점은 어디야?' },
          { role: 'char', data: '1층 복도 끝으로 가면 있어.' },
          { role: 'user', data: '아직 응답받지 못한 마지막 입력' },
        ],
      },
    };

    expect(isRisuChatExportPayload(payload)).toBe(true);
    expect(isRisuChatExportPayload({ format: 'uimori-chat-transcript', version: 2 })).toBe(false);

    const parsed = parseRisuChatExport(payload, {
      bot: { id: 'bot-1', revision: 1 },
      fallbackTitle: '기본 제목',
    });
    expect(parsed).toHaveLength(1);
    const chat = parsed[0]!;
    expect(chat.title).toBe('아카데미 1회차');
    expect(chat.authorNote).toBe('주인공은 2학년 전학생이다.');
    expect(chat.stats).toEqual({
      scenes: 3,
      variables: 3,
      localLore: 1,
      trailingUnansweredInputs: 1,
      droppedMessages: 0,
      droppedVariables: 0,
      droppedLocalLore: 0,
      shortenedLocalLore: 0,
      shortenedTitle: false,
    });
    expect(chat.transcript.entries).toEqual([
      {
        request: '',
        text: '전학생이구나. 반가워!',
        translation: null,
      },
      {
        request: '안녕, 잘 부탁해.',
        text: '이쪽이 네 자리야.\n\n[상태창: 호감도 +2]',
        translation: null,
      },
      {
        request: '고마워.\n\n혹시 매점은 어디야?',
        text: '1층 복도 끝으로 가면 있어.',
        translation: null,
      },
    ]);
    expect(chat.variables.hp).toBe('85');
    expect(chat.variables.affection).toBe('42');
    expect(chat.variables.unlocked).toBe('true');
    expect(JSON.parse(chat.variables.__uimori_local_lore!)).toEqual([
      {
        comment: '학생회실 규칙',
        key: '학생회, 학생회실',
        content: '방과 후에만 출입할 수 있다.',
        alwaysActive: true,
      },
    ]);
  });

  test('checks the full joined scene and note without clipping, and keeps other conversations available', () => {
    const bot = { id: 'bot-1', revision: 1 };
    const request = 'a'.repeat(CHAT_TRANSCRIPT_LIMITS.request);
    const text = 'b'.repeat(CHAT_TRANSCRIPT_LIMITS.text);
    const note = 'c'.repeat(CHAT_AUTHOR_NOTE_MAX_CHARS);
    const user = { role: 'user', data: request };
    const reply = { role: 'char', data: text };
    const invalid = [
      { name: '요청', message: [user, { role: 'user', data: 'x' }, reply] },
      { name: '본문', message: [reply, { role: 'assistant', data: 'y' }] },
      { name: '노트', message: [], note: note + 'z' },
    ];
    const issues: RisuChatLengthIssue[] = [];
    for (const data of invalid) {
      expect(() => parseRisuChatExport({ type: 'risuChat', data }, { bot })).toThrowError(
        'RISU_CHAT_TOO_LONG'
      );
    }
    const chats = parseRisuChatExport(
      { type: 'risuAllChats', data: [...invalid, { name: '정상', message: [user, reply], note }] },
      { bot, onOversizedChat: (issue) => issues.push(issue) }
    );
    expect(issues).toEqual([
      { index: 0, title: '요청', field: 'request', maxChars: request.length, scene: 1 },
      { index: 1, title: '본문', field: 'text', maxChars: text.length, scene: 1 },
      { index: 2, title: '노트', field: 'authorNote', maxChars: note.length },
    ]);
    expect(chats).toHaveLength(1);
    expect(chats[0]!.index).toBe(3);
    expect(chats[0]!.authorNote).toBe(note);
    expect(chats[0]!.transcript.entries[0]).toEqual({ request, text, translation: null });
  });

  test('keeps the latest local lore in original order and counts shortened or skipped entries', () => {
    const localLore = Array.from({ length: 257 }, (_, i) => ({
      comment: String(i),
      key: 'key',
      content: 'content',
    }));
    const long = 'a'.repeat(19_999) + '🌸';
    localLore[256]!.content = long;
    localLore[255]!.comment = 'a'.repeat(201);
    localLore[255]!.key = 'a'.repeat(501);
    const [chat] = parseRisuChatExport(
      { type: 'risuChat', data: { message: [], localLore } },
      { bot: { id: 'bot-1', revision: 1 } }
    );
    const kept = JSON.parse(chat!.variables.__uimori_local_lore!);
    expect(chat!.stats).toMatchObject({
      localLore: 256,
      droppedLocalLore: 1,
      shortenedLocalLore: 2,
    });
    expect(kept[0].comment).toBe('1');
    expect(kept[254].comment).toHaveLength(200);
    expect(kept[254].key).toHaveLength(500);
    expect(kept[255].content).toBe('a'.repeat(19_999));
    expect(localLore[256]!.content).toBe(long);
  });

  test('a full local lore variable keeps complete entries that fit instead of dropping everything', () => {
    const localLore = Array.from({ length: 110 }, (_, i) => ({
      comment: String(i),
      content: 'a'.repeat(20_000),
    }));
    const [chat] = parseRisuChatExport(
      { type: 'risuChat', data: { message: [], localLore } },
      { bot: { id: 'bot-1', revision: 1 } }
    );
    const kept = JSON.parse(chat!.variables.__uimori_local_lore!);
    expect(chat!.stats).toMatchObject({
      localLore: 99,
      droppedLocalLore: 11,
      shortenedLocalLore: 0,
    });
    expect(kept[0].comment).toBe('11');
    expect(kept[98].comment).toBe('109');
    expect(validateChatVariableValues(chat!.variables)).toEqual(chat!.variables);
  });

  test('accounts for unsupported messages, normalized key collisions, reserved names and JSON escapes in storage limits', () => {
    const quotes = '"'.repeat(CHAT_VARIABLE_LIMITS.maxValueChars);
    const [chat] = parseRisuChatExport(
      {
        type: 'risuChat',
        data: {
          message: [
            { role: 'system', data: 'system' },
            { role: 'user', data: 'unanswered' },
          ],
          name: 'x'.repeat(201),
          scriptstate: {
            $var: 'old',
            var: 'new',
            $__uimori_local_lore: 'bad',
            $constructor: 'bad',
            $__proto__: 'bad',
            $: 1,
            empty: null,
            a: quotes,
            b: quotes,
            c: quotes,
            d: quotes,
            tooLong: quotes + '!',
            last: true,
          },
        },
      },
      { bot: { id: 'bot-1', revision: 1 } }
    );
    expect(chat!.stats).toMatchObject({
      droppedMessages: 1,
      trailingUnansweredInputs: 1,
      shortenedTitle: true,
      droppedVariables: 8,
      variables: 5,
    });
    expect(validateChatVariableValues(chat!.variables)).toEqual({
      var: 'new',
      a: quotes,
      b: quotes,
      c: quotes,
      last: 'true',
    });
  });

  test('supports risuAllChats multi-chat exports and rejects unsupported or empty payloads', () => {
    const allChats = parseRisuChatExport(
      {
        type: 'risuAllChats',
        ver: 1,
        data: [
          {
            name: '',
            note: '',
            localLore: [],
            message: [{ role: 'char', data: '첫 번째 대화 오프닝' }],
          },
          {
            name: '두 번째 분기',
            note: '분기 메모',
            localLore: [],
            message: [
              { role: 'user', data: '출발하자' },
              { role: 'char', data: '좋아, 가자.' },
            ],
          },
        ],
      },
      { bot: { id: 'bot-1', revision: 1 }, fallbackTitle: '백업 대화' }
    );
    expect(allChats.map((c) => c.title)).toEqual(['백업 대화', '두 번째 분기']);
    expect(allChats[0]!.stats.scenes).toBe(1);
    expect(allChats[1]!.stats.scenes).toBe(1);

    expect(() =>
      parseRisuChatExport(
        { type: 'risuChat', ver: 99, data: { message: [] } },
        { bot: { id: 'bot-1', revision: 1 } }
      )
    ).toThrowError(RisuChatImportError);

    expect(() =>
      parseRisuChatExport(
        { type: 'risuChat', ver: 2, data: { message: [], note: '' } },
        { bot: { id: 'bot-1', revision: 1 } }
      )
    ).toThrowError(RisuChatImportError);
  });

  test('persists imported Risu chat scenes, opening flag, profile authorNote, and chat variables atomically', () => {
    const store = createTestStore();
    const bot = store.product.content(fixtureBotInput('테스트 봇'));

    const [converted] = parseRisuChatExport(
      {
        type: 'risuChat',
        ver: 2,
        data: {
          name: '이관된 세이브',
          note: '작가 노트 복원 확인',
          scriptstate: { $stage: '챕터2', $gold: 350 },
          localLore: [
            { comment: '비밀 설정', key: '비밀', content: '숨겨진 진실', alwaysActive: false },
          ],
          message: [
            { role: 'char', data: '오프닝 대사' },
            { role: 'user', data: '첫 행동' },
            { role: 'char', data: '첫 응답' },
          ],
        },
      },
      { bot: { id: bot.id, revision: bot.revision } }
    );

    const imported = importChatTranscript(
      store,
      {
        transcript: converted!.transcript,
        authorNote: converted!.authorNote,
        variables: converted!.variables,
        idempotencyKey: 'risu-import-key-1',
      },
      'library'
    );
    expect(imported.created).toBe(true);
    expect(imported.chat.title).toBe('이관된 세이브');

    const profile = store.profiles.get(imported.chat.id);
    expect(profile.authorNote).toBe('작가 노트 복원 확인');

    const vars = readChatVariables(store, imported.chat.id);
    expect(vars.revision).toBe(1);
    expect(vars.values.stage).toBe('챕터2');
    expect(vars.values.gold).toBe('350');
    expect(JSON.parse(vars.values.__uimori_local_lore!)[0]!.comment).toBe('비밀 설정');

    const history = store.history(imported.chat.headRevision);
    expect(history).toHaveLength(2);
    expect(history[0]!.text).toBe('오프닝 대사');
    expect(history[1]!.text).toBe('첫 응답');

    const openingSource = store.source(history[0]!.revision);
    expect(openingSource.isOpening).toBe(true);

    // Idempotent replay returns existing chat without duplicating scenes
    const replayed = importChatTranscript(
      store,
      {
        transcript: converted!.transcript,
        authorNote: converted!.authorNote,
        variables: converted!.variables,
        idempotencyKey: 'risu-import-key-1',
      },
      'library'
    );
    expect(replayed.created).toBe(false);
    expect(replayed.chat.id).toBe(imported.chat.id);
  });
});
