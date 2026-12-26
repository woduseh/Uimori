import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import {
  bgmTrackKey,
  parseBgmDirectorResponse,
  parseBgmRerankResponse,
  resolveBgmProviderOrder,
  youtubeEmbedUrl,
  type BgmMoodBrief,
  type BgmSettingsView,
  type ChatBgmState,
} from '../core/bgm.js';
import { createApp } from '../server/app.js';
import {
  clearJamendoStreamCache,
  isSafeJamendoStreamUrl,
  parseIso8601DurationSec,
  searchJamendoTracks,
  searchYouTubeTracks,
  type BgmFetch,
} from '../server/bgm/bgm-providers.js';
import { readChatBgmState } from '../server/bgm/bgm-settings.js';
import { injectWithFixtureBot } from './fixtures/chat.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';

const tempDirs: string[] = [];
const apps: FastifyInstance[] = [];
const closeCallbacks: (() => Promise<void>)[] = [];

afterEach(async () => {
  clearJamendoStreamCache();
  for (const close of closeCallbacks.splice(0)) await close();
  for (const app of apps.splice(0)) await app.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-bgm-'));
  tempDirs.push(dir);
  return join(dir, 'app.sqlite');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('core/bgm parsers and helpers', () => {
  test('parses director keep, silence, and fenced change responses safely', () => {
    expect(
      parseBgmDirectorResponse('{"action":"keep","reason":"같은 카페 대화가 이어짐"}')
    ).toEqual({
      action: 'keep',
      reason: '같은 카페 대화가 이어짐',
    });
    expect(parseBgmDirectorResponse('{"action":"silence","reason":"숨 막히는 정적"}')).toEqual({
      action: 'silence',
      reason: '숨 막히는 정적',
    });

    const fenced = [
      'Here is the selection:',
      '```json',
      JSON.stringify({
        action: 'change',
        mood: '비 오는 밤의 쓸쓸함',
        reason: '빗소리 속에서 두 사람이 속마음을 털어놓는 장면',
        genre: 'solo piano',
        tempo: 'slow',
        vocal: 'instrumental',
        jamendoTags: ['Piano!', 'Rain', 'Ambient', 'melancholic'],
        youtubeQueries: ['quiet rainy night piano ost instrumental'],
      }),
      '```',
    ].join('\n');
    const parsed = parseBgmDirectorResponse(fenced);
    expect(parsed?.action).toBe('change');
    if (parsed?.action === 'change') {
      expect(parsed.brief.tempo).toBe('slow');
      expect(parsed.brief.jamendoTags).toEqual(['piano', 'rain', 'ambient', 'melancholic']);
      expect(parsed.brief.youtubeQueries).toEqual(['quiet rainy night piano ost instrumental']);
    }
  });

  test('parses rerank indices while dropping duplicates and out-of-range indices', () => {
    expect(
      parseBgmRerankResponse(
        '{"rankedIndices":[2,0,2,99,-1,1],"reason":"차분한 피아노 선율이 가장 잘 맞아요"}',
        3
      )
    ).toEqual({
      rankedIndices: [2, 0, 1],
      reason: '차분한 피아노 선율이 가장 잘 맞아요',
    });
    expect(parseBgmRerankResponse('not json', 3)).toBeNull();
  });

  test('resolves provider priority order based on mode and configured credentials', () => {
    expect(
      resolveBgmProviderOrder('youtube-then-jamendo', { jamendo: true, youtube: true })
    ).toEqual(['youtube', 'jamendo']);
    expect(
      resolveBgmProviderOrder('jamendo-then-youtube', { jamendo: true, youtube: true })
    ).toEqual(['jamendo', 'youtube']);
    expect(
      resolveBgmProviderOrder('youtube-then-jamendo', { jamendo: true, youtube: false })
    ).toEqual(['jamendo']);
    expect(resolveBgmProviderOrder('youtube', { jamendo: true, youtube: false })).toEqual([]);
  });

  test('validates safe Jamendo stream URLs and ISO durations', () => {
    expect(isSafeJamendoStreamUrl('https://prod-1.storage.jamendo.com/?trackid=123')).toBe(true);
    expect(isSafeJamendoStreamUrl('http://prod-1.storage.jamendo.com/?trackid=123')).toBe(false);
    expect(isSafeJamendoStreamUrl('https://evil.example/jamendo.com/track')).toBe(false);
    expect(parseIso8601DurationSec('PT3M42S')).toBe(222);
    expect(parseIso8601DurationSec('PT1H2M5S')).toBe(3725);
    expect(parseIso8601DurationSec('invalid')).toBeNull();
    expect(youtubeEmbedUrl('dQw4w9WgXcQ', 'https://uimori.local')).toContain('enablejsapi=1');
    expect(youtubeEmbedUrl('dQw4w9WgXcQ', 'https://uimori.local')).toContain(
      'origin=https%3A%2F%2Fuimori.local'
    );
  });
});

describe('BGM provider search filtering', () => {
  const sampleBrief: BgmMoodBrief = {
    mood: 'melancholic rain',
    reason: '비 오는 밤',
    genre: 'piano',
    tempo: 'slow',
    vocal: 'instrumental',
    jamendoTags: ['piano', 'rain'],
    youtubeQueries: ['rainy night piano ost instrumental'],
  };

  test('YouTube search filters out non-embeddable, shorts, 10h mixes, live, and reaction videos', async () => {
    const fetchMock: BgmFetch = async (input) => {
      const url = String(input);
      if (url.includes('/youtube/v3/search')) {
        expect(url).toContain('videoEmbeddable=true');
        return jsonResponse({
          items: [
            { id: { videoId: 'goodTrack01' } },
            { id: { videoId: 'noEmbedId02' } },
            { id: { videoId: 'shortVid003' } },
            { id: { videoId: 'tenHour0004' } },
            { id: { videoId: 'reaction005' } },
            { id: { videoId: 'liveStrm006' } },
          ],
        });
      }
      if (url.includes('/youtube/v3/videos')) {
        return jsonResponse({
          items: [
            {
              id: 'goodTrack01',
              snippet: {
                title: 'Rain &amp; Quiet Piano &#39;Nocturne&#39;',
                channelTitle: 'Studio &amp; OST',
                liveBroadcastContent: 'none',
                tags: ['piano', 'ost'],
              },
              contentDetails: { duration: 'PT3M45S' },
              status: { embeddable: true, privacyStatus: 'public' },
            },
            {
              id: 'noEmbedId02',
              snippet: {
                title: 'Blocked OST',
                channelTitle: 'Label',
                liveBroadcastContent: 'none',
              },
              contentDetails: { duration: 'PT4M00S' },
              status: { embeddable: false, privacyStatus: 'public' },
            },
            {
              id: 'shortVid003',
              snippet: { title: 'Short clip', channelTitle: 'Clip', liveBroadcastContent: 'none' },
              contentDetails: { duration: 'PT30S' },
              status: { embeddable: true, privacyStatus: 'public' },
            },
            {
              id: 'tenHour0004',
              snippet: {
                title: 'Rain Piano 10 Hours Loop',
                channelTitle: 'Ambient',
                liveBroadcastContent: 'none',
              },
              contentDetails: { duration: 'PT10H0M0S' },
              status: { embeddable: true, privacyStatus: 'public' },
            },
            {
              id: 'reaction005',
              snippet: {
                title: 'First Time Reaction to Piano OST',
                channelTitle: 'React',
                liveBroadcastContent: 'none',
              },
              contentDetails: { duration: 'PT6M10S' },
              status: { embeddable: true, privacyStatus: 'public' },
            },
            {
              id: 'liveStrm006',
              snippet: {
                title: '24/7 Lofi Radio',
                channelTitle: 'Radio',
                liveBroadcastContent: 'live',
              },
              contentDetails: { duration: 'PT4M00S' },
              status: { embeddable: true, privacyStatus: 'public' },
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const tracks = await searchYouTubeTracks('yt-test-key', sampleBrief, 'instrumental', {
      fetchImpl: fetchMock,
    });
    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({
      key: bgmTrackKey('youtube', 'goodTrack01'),
      provider: 'youtube',
      trackId: 'goodTrack01',
      title: "Rain & Quiet Piano 'Nocturne'",
      artist: 'Studio & OST',
      durationSec: 225,
    });
  });

  test('Jamendo search relaxes tags on empty results and rejects unsafe audio URLs', async () => {
    const calls: string[] = [];
    const fetchMock: BgmFetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (calls.length === 1) {
        return jsonResponse({ headers: { status: 'success' }, results: [] });
      }
      return jsonResponse({
        headers: { status: 'success' },
        results: [
          {
            id: '991001',
            name: 'Unsafe Mirror',
            artist_name: 'Bad',
            duration: 180,
            audio: 'https://evil.example/a.mp3',
          },
          {
            id: '991002',
            name: 'Too Short',
            artist_name: 'Short',
            duration: 15,
            audio: 'https://prod-1.storage.jamendo.com/?trackid=991002',
          },
          {
            id: '991003',
            name: 'Midnight Rain',
            artist_name: 'Solitude',
            duration: 214,
            audio: 'https://prod-1.storage.jamendo.com/?trackid=991003&format=mp32',
            shareurl: 'https://www.jamendo.com/track/991003',
            musicinfo: { tags: { genres: ['ambient'], instruments: ['piano'] } },
          },
        ],
      });
    };

    const tracks = await searchJamendoTracks('jamendo-client', sampleBrief, 'instrumental', {
      fetchImpl: fetchMock,
    });
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[0]).toContain('vocalinstrumental=instrumental');
    expect(tracks).toHaveLength(1);
    expect(tracks[0]?.trackId).toBe('991003');
    expect(tracks[0]?.tags).toEqual(['ambient', 'piano']);
  });
});

describe('end-to-end BGM API, 2-stage director+rerank, caching, proxy, and lifecycle', () => {
  test('selects, reranks, caches, streams via proxy without exposing keys, skips/blocks, and cleans up on chat delete', async () => {
    let providerCallIndex = 0;
    const provider = await loopbackProvider((_req, res) => {
      providerCallIndex++;
      if (providerCallIndex === 1) {
        return writeSse(res, [
          {
            type: 'text_delta',
            delta: JSON.stringify({
              action: 'change',
              mood: '서늘한 저택의 긴장감',
              reason: '촛불이 꺼지며 복도 끝에서 발소리가 다가오는 장면',
              genre: 'dark orchestral',
              tempo: 'slow',
              vocal: 'instrumental',
              jamendoTags: ['dark', 'orchestral'],
              youtubeQueries: ['dark gothic mansion tension strings ost instrumental'],
            }),
          },
          { type: 'usage', inputTokens: 120, outputTokens: 60, costUsd: null },
          { type: 'done', reason: 'stop' },
        ]);
      }
      if (providerCallIndex === 2) {
        return writeSse(res, [
          {
            type: 'text_delta',
            delta: JSON.stringify({
              rankedIndices: [1, 0],
              reason: '낮은 현악기가 서늘한 저택의 긴장감을 가장 잘 살려줘요',
            }),
          },
          { type: 'usage', inputTokens: 90, outputTokens: 30, costUsd: null },
          { type: 'done', reason: 'stop' },
        ]);
      }
      // Subsequent manual refresh: reuse same query to exercise search cache
      return writeSse(res, [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            action: 'change',
            mood: '서늘한 저택의 긴장감',
            reason: '같은 분위기의 다른 후보 탐색',
            genre: 'dark orchestral',
            tempo: 'slow',
            vocal: 'instrumental',
            jamendoTags: ['dark', 'orchestral'],
            youtubeQueries: ['dark gothic mansion tension strings ost instrumental'],
          }),
        },
        { type: 'usage', inputTokens: 80, outputTokens: 40, costUsd: null },
        { type: 'done', reason: 'stop' },
      ]);
    });
    closeCallbacks.push(provider.close);

    let ytSearchCalls = 0;
    let ytFailMode = false;
    const audioPayload = Buffer.from('0123456789abcdef-mp3-stream-bytes');

    const bgmFetch: BgmFetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/youtube/v3/search')) {
        ytSearchCalls++;
        if (ytFailMode) return jsonResponse({ error: 'quota' }, 403);
        return jsonResponse({
          items: [{ id: { videoId: 'ytTrackAAA1' } }, { id: { videoId: 'ytTrackBBB2' } }],
        });
      }
      if (url.includes('/youtube/v3/videos')) {
        return jsonResponse({
          items: [
            {
              id: 'ytTrackAAA1',
              snippet: {
                title: 'Bright Sunny Tavern',
                channelTitle: 'Folk OST',
                liveBroadcastContent: 'none',
              },
              contentDetails: { duration: 'PT3M10S' },
              status: { embeddable: true, privacyStatus: 'public' },
            },
            {
              id: 'ytTrackBBB2',
              snippet: {
                title: 'Gothic Manor Dark Strings OST',
                channelTitle: 'Shadow Composer',
                liveBroadcastContent: 'none',
              },
              contentDetails: { duration: 'PT4M05S' },
              status: { embeddable: true, privacyStatus: 'public' },
            },
          ],
        });
      }
      if (url.includes('api.jamendo.com/v3.0/tracks')) {
        return jsonResponse({
          headers: { status: 'success' },
          results: [
            {
              id: '777001',
              name: 'Candlelight Cello',
              artist_name: 'Nocturne Ensemble',
              duration: 198,
              audio: 'https://prod-1.storage.jamendo.com/?trackid=777001&format=mp32',
              shareurl: 'https://www.jamendo.com/track/777001',
              musicinfo: { tags: { genres: ['classical'], instruments: ['cello'] } },
            },
          ],
        });
      }
      if (url.startsWith('https://prod-1.storage.jamendo.com/')) {
        const rangeHeader = (init?.headers as Record<string, string> | undefined)?.Range;
        if (rangeHeader === 'bytes=0-9') {
          return new Response(audioPayload.subarray(0, 10), {
            status: 206,
            headers: {
              'content-type': 'audio/mpeg',
              'content-length': '10',
              'content-range': `bytes 0-9/${audioPayload.length}`,
              'accept-ranges': 'bytes',
            },
          });
        }
        return new Response(audioPayload, {
          status: 200,
          headers: {
            'content-type': 'audio/mpeg',
            'content-length': String(audioPayload.length),
            'accept-ranges': 'bytes',
          },
        });
      }
      throw new Error(`Unexpected bgmFetch URL: ${url}`);
    };

    const app = await createApp({
      dbPath: createTempDbPath(),
      buildId: 'test-bgm',
      testMode: true,
      bgmFetch,
    });
    apps.push(app);

    // 1. Register loopback connection + bgmModel in model workspace
    const connRes = await app.inject({
      method: 'POST',
      url: '/api/connections',
      payload: {
        title: 'Fixture Helium',
        protocol: 'fixture-sse-v1',
        endpoint: provider.endpoint,
        enabled: true,
      },
    });
    expect(connRes.statusCode).toBe(200);
    const connectionId = connRes.json().id as string;

    const modelRes = await app.inject({
      method: 'POST',
      url: '/api/model-presets',
      payload: {
        title: 'Helium BGM Selector',
        connectionId,
        modelId: 'fixture-helium',
        maxOutputTokens: 2048,
        temperature: null,
      },
    });
    expect(modelRes.statusCode).toBe(200);
    const modelId = modelRes.json().id as string;

    const wsRead = await app.inject({ method: 'GET', url: '/api/model-workspace' });
    const wsUpdate = await app.inject({
      method: 'PUT',
      url: '/api/model-workspace',
      payload: {
        expectedRevision: wsRead.json().revision,
        routes: wsRead.json().routes,
        bgmModel: { id: modelId },
      },
    });
    expect(wsUpdate.statusCode).toBe(200);
    expect(wsUpdate.json().bgmModel).toEqual({ id: modelId });

    // 2. Save BGM settings & credentials and verify zero credential leakage
    const secretJamendo = 'jamendo_secret_client_98765';
    const secretYoutube = 'AIzaSyTestSecretYoutubeKey123';
    const saveJ = await app.inject({
      method: 'PUT',
      url: '/api/bgm/credentials/jamendo',
      payload: { apiKey: secretJamendo },
    });
    expect(saveJ.statusCode).toBe(200);
    expect(saveJ.json().configured).toBe(true);

    const saveY = await app.inject({
      method: 'PUT',
      url: '/api/bgm/credentials/youtube',
      payload: { apiKey: secretYoutube },
    });
    expect(saveY.statusCode).toBe(200);
    expect(saveY.json().configured).toBe(true);

    const settingsRes = await app.inject({ method: 'GET', url: '/api/bgm/settings' });
    expect(settingsRes.statusCode).toBe(200);
    expect(settingsRes.body).not.toContain(secretJamendo);
    expect(settingsRes.body).not.toContain(secretYoutube);
    const settingsView = settingsRes.json() as BgmSettingsView;
    expect(settingsView.credentials.jamendo.configured).toBe(true);
    expect(settingsView.credentials.youtube.configured).toBe(true);

    const updateSettings = await app.inject({
      method: 'PUT',
      url: '/api/bgm/settings',
      payload: {
        expectedRevision: settingsView.revision,
        enabled: true,
        providerMode: 'youtube-then-jamendo',
        minTurnsBetweenAutoChanges: 2,
      },
    });
    expect(updateSettings.statusCode).toBe(200);
    expect(updateSettings.json().enabled).toBe(true);

    // Stale revision conflict guard
    const conflict = await app.inject({
      method: 'PUT',
      url: '/api/bgm/settings',
      payload: { expectedRevision: 0, enabled: false },
    });
    expect(conflict.statusCode).toBe(409);

    // 3. Create chat with an initial scene
    const chatRes = await injectWithFixtureBot(app, {
      method: 'POST',
      url: '/api/chats',
      payload: { title: '어두운 저택 테스트' },
    });
    expect(chatRes.statusCode).toBe(200);
    const chatId = chatRes.json().id as string;
    const sourceId = 'src-bgm-1';
    app.store.db
      .prepare(
        'INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening) VALUES(?,?,NULL,NULL,?,?,?,?,0)'
      )
      .run(
        sourceId,
        chatId,
        '복도 끝 촛불이 바람도 없이 꺼졌다. 젖은 석조 바닥 위로 느린 발소리가 울려 퍼졌다.',
        'hash-bgm-1',
        new Date().toISOString(),
        '저택 안으로 들어간다.'
      );
    app.store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(sourceId, chatId);

    // 4. Trigger 2-stage selection (Director + Rerank promotes candidate index 1 to #1)
    const selectRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/bgm/select`,
      payload: { force: true },
    });
    expect(selectRes.statusCode).toBe(200);
    const selected = selectRes.json() as ChatBgmState;
    expect(selected.status).toBe('playing');
    expect(selected.currentTrack?.trackId).toBe('ytTrackBBB2');
    expect(selected.candidates.map((t) => t.trackId)).toEqual(['ytTrackBBB2', 'ytTrackAAA1']);
    expect(selected.reason).toBe('낮은 현악기가 서늘한 저택의 긴장감을 가장 잘 살려줘요');
    expect(ytSearchCalls).toBe(1);

    // Usage accounting recorded under 'bgm'
    const attempts = app.store.db
      .prepare('SELECT role, usage_kind FROM attempts WHERE chat_id=?')
      .all(chatId) as { role: string; usage_kind: string }[];
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    expect(attempts.every((a) => a.role === 'bgm' && a.usage_kind === 'bgm')).toBe(true);

    // 5. Next candidate + block current track (zero extra LLM/search calls)
    const advanceRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/bgm/next`,
      payload: { blockCurrent: true },
    });
    expect(advanceRes.statusCode).toBe(200);
    const advanced = advanceRes.json() as ChatBgmState;
    expect(advanced.currentTrack?.trackId).toBe('ytTrackAAA1');
    expect(advanced.candidates.map((t) => t.trackId)).toEqual(['ytTrackAAA1']);

    const afterBlockSettings = (
      await app.inject({ method: 'GET', url: '/api/bgm/settings' })
    ).json() as BgmSettingsView;
    expect(afterBlockSettings.blockedTracks.map((t) => t.trackId)).toContain('ytTrackBBB2');

    // Unblock track
    const unblockRes = await app.inject({
      method: 'DELETE',
      url: '/api/bgm/block/youtube/ytTrackBBB2',
    });
    expect(unblockRes.statusCode).toBe(200);
    expect((unblockRes.json() as BgmSettingsView).blockedTracks).toHaveLength(0);

    // 6. Verify search cache hits on same query (ytSearchCalls stays 1)
    const cachedSelect = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/bgm/select`,
      payload: { force: true },
    });
    expect(cachedSelect.statusCode).toBe(200);
    expect(ytSearchCalls).toBe(1);

    // 7. Verify YouTube failure automatically falls back to Jamendo in youtube-then-jamendo mode
    ytFailMode = true;
    app.store.db.prepare("DELETE FROM app_metadata WHERE key='bgm-search-cache'").run();
    const fallbackSelect = await app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/bgm/select`,
      payload: { force: true, providerMode: 'youtube-then-jamendo' },
    });
    expect(fallbackSelect.statusCode).toBe(200);
    const jamendoSelected = fallbackSelect.json() as ChatBgmState;
    expect(jamendoSelected.currentTrack?.provider).toBe('jamendo');
    expect(jamendoSelected.currentTrack?.trackId).toBe('777001');

    // Lock current track and verify PATCH persistence
    const lockRes = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chatId}/bgm`,
      payload: { locked: true },
    });
    expect(lockRes.statusCode).toBe(200);
    expect((lockRes.json() as ChatBgmState).locked).toBe(true);

    const streamRes = await app.inject({
      method: 'GET',
      url: '/api/bgm/stream/jamendo/777001',
      headers: { range: 'bytes=0-9' },
    });
    expect(streamRes.statusCode).toBe(206);
    expect(streamRes.headers['content-type']).toBe('audio/mpeg');
    expect(streamRes.headers['content-range']).toBe(`bytes 0-9/${audioPayload.length}`);
    expect(streamRes.rawPayload.toString('utf8')).toBe('0123456789');

    // 8. Deleting chat removes chat-bgm-state cleanly
    const delChat = await app.inject({ method: 'DELETE', url: `/api/chats/${chatId}` });
    expect(delChat.statusCode).toBe(200);
    expect(readChatBgmState(app.store.db, chatId).revision).toBe(0);

    // 9. Deleting bgmModel clears workspace.bgmModel cleanly
    const modelLatest = app.store.product.stored('model', modelId);
    const delModel = await app.inject({
      method: 'DELETE',
      url: `/api/model-presets/${modelId}`,
      payload: { expectedRevision: modelLatest.revision },
    });
    expect(delModel.statusCode).toBe(200);
    const wsAfterDelete = (await app.inject({ method: 'GET', url: '/api/model-workspace' })).json();
    expect(wsAfterDelete.bgmModel).toBeNull();
  });
});
