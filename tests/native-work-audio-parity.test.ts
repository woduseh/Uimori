import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import {
  createEmptyNativeWork,
  renderNativeWorkAudioGuide,
  toReaderWorkPresentation,
  validateNativeWorkAudio,
  withNativeWorkAudioTracks,
  type NativeWorkAudioTrack,
} from '../core/native-work.js';
import { deleteOrPruneHelperAsset } from '../server/helper/helper-asset-removal.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { storeMediaBlob, validatePackageMediaBytes } from '../server/library/package-media.js';
import { buildWorkAudioSummary } from '../server/work-scripts/work-script-runtime.js';
import { NativeWorkAudioSubpanel } from '../web/features/library/NativeWorkMediaSubpanels.js';
import { WorkAudioPlayer } from '../web/features/reader/WorkAudioPlayer.js';
import { storageKeys } from '../web/lib/storage-keys.js';
import { createTestStore } from './fixtures/story.js';

function mp3(id: string) {
  return Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x10audio-test-' + id, 'binary');
}

function track(id: string, kind: 'bgm' | 'sfx' = 'sfx'): NativeWorkAudioTrack {
  return { id, kind, title: id, blobHash: 'a'.repeat(64), mime: 'audio/mpeg' };
}

function setup(source: string) {
  const store = createTestStore();
  const tracks = [
    { ...track('chime'), aliases: ['Bell'] },
    { ...track('music', 'bgm'), title: 'Night Theme' },
    track('hover'),
    track('focus'),
    track('click'),
    track('unused'),
  ].map((item) => {
    const media = validatePackageMediaBytes('audio', item.mime, mp3(item.id));
    storeMediaBlob(store.db, media);
    return { ...item, blobHash: media.hash };
  });
  const content = store.product.content({
    kind: 'bot',
    format: NATIVE_WORK_FORMAT,
    title: '항구',
    description: '',
    work: {
      ...createEmptyNativeWork(),
      audio: { guideMd: '파도', tracks },
      scripts: { entry: 'main.js', modules: [{ id: 'main.js', source }] },
    },
  });
  const read = () => (store.product.stored('content', content.id) as NativeWorkContent).work.audio;
  return { store, read, contentId: content.id };
}

test('unused audio pruning understands script calls, normalized aliases, and mouse and keyboard sounds', () => {
  const { store, read, contentId } = setup(
    "export function onAction(ctx){ctx.playSfx('ＢＥＬＬ');ctx.setBgm('night theme');}" +
      'export function renderView(){ return \'<button data-ui-hover-sfx="hover" data-ui-focus-sfx="focus" data-ui-sfx="click">Play</button>\'; }'
  );
  expect(
    deleteOrPruneHelperAsset(store, { assetKind: 'work-audio', contentId, pruneUnused: true })
  ).toMatchObject({ removedTracks: ['unused'] });
  expect(read()?.tracks?.map((t) => t.id)).toEqual(['chime', 'music', 'hover', 'focus', 'click']);
});

test.each([
  'ctx.playSfx(ctx.action.name);',
  "ctx.setBgm('theme-' + ctx.state.chapter);",
  'return { sfx: ctx.state.sound };',
  `return { html: \`<button data-ui-hover-sfx="\${ctx.state.sound}">Play</button>\` };`,
  'const playlist = ctx.audio.tracks;',
])('computed audio use skips only automated audio pruning (%s)', (body) => {
  const { store, read, contentId } = setup('export function onAction(ctx){' + body + '}');
  const before = read();
  expect(deleteOrPruneHelperAsset(store, { contentId, pruneUnused: true })).toMatchObject({
    audioPruneSkipped: 'dynamic-script-references',
    removedTracks: [],
    revision: 1,
  });
  expect(read()).toEqual(before);
  expect(
    deleteOrPruneHelperAsset(store, { assetKind: 'work-audio', contentId, assetId: 'unused' })
  ).toMatchObject({ removedTracks: ['unused'] });
});

test('removing the last track removes empty themes and keeps the writer guide', () => {
  const bgm = track('song', 'bgm');
  const work = {
    ...createEmptyNativeWork(),
    audio: {
      guideMd: '비가 내린다.',
      tracks: [bgm],
      themes: { rain: { label: '비', trackIds: ['song'], crossfadeMs: 0 } },
    },
  };
  const empty = withNativeWorkAudioTracks(work, []);
  expect(empty.audio).toEqual({ guideMd: '비가 내린다.' });
  expect(renderNativeWorkAudioGuide(empty.audio)).toBe('비가 내린다.');
  expect(work.audio.themes.rain.trackIds).toEqual(['song']);
});

test('explicit ambient sound effects remain playable when an unrelated track is deleted', () => {
  const audio = {
    tracks: [track('song', 'bgm'), track('click')],
    themes: {
      mixed: { label: 'mixed', trackIds: ['click', 'song'], crossfadeMs: 0 },
      only: { label: 'effects only', trackIds: ['click'] },
    },
  };
  const work = withNativeWorkAudioTracks(
    { ...createEmptyNativeWork(), audio: validateNativeWorkAudio(audio) },
    [track('click')]
  );
  expect(
    toReaderWorkPresentation(undefined, undefined, { audio: work.audio })?.audio?.themes
  ).toEqual({
    mixed: { label: 'mixed', trackIds: ['click'], crossfadeMs: 0 },
    only: { label: 'effects only', trackIds: ['click'] },
  });
  expect(buildWorkAudioSummary(work).themes).toEqual({
    mixed: { label: 'mixed', trackIds: ['click'] },
    only: { label: 'effects only', trackIds: ['click'] },
  });
  expect(renderNativeWorkAudioGuide(work.audio)).toContain('effects only');
});

test('re-upload preserves track usage and aliases', async () => {
  const { store, read, contentId } = setup('export function onAction(ctx) {ctx.playSfx("Bell")}');
  const upload = async (opts: Record<string, unknown>) =>
    executeMcpTool(
      'resource_save',
      {
        action: 'asset_upload_batch',
        assetKind: 'work-audio',
        contentId,
        items: [
          {
            assetId: 'chime',
            base64: mp3('new').toString('base64'),
            ...opts,
          },
        ],
      },
      {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
      }
    );
  const prior = read();
  expect((await upload({})).isError).not.toBe(true);
  expect(read()?.tracks?.[0]).toMatchObject({ id: 'chime', kind: 'sfx', aliases: ['Bell'] });
  expect(read()?.tracks?.[0]?.blobHash).not.toBe(prior?.tracks?.[0]?.blobHash);
});

test('an effect-only work cannot create a theme and the studio displays guide and crossfade values', () => {
  const render = (audioTracks: NativeWorkAudioTrack[]) =>
    renderToStaticMarkup(
      createElement(NativeWorkAudioSubpanel, {
        audioTracks,
        guideMd: '새벽의 새소리',
        audioThemes:
          audioTracks[0]!.kind === 'bgm'
            ? { dawn: { label: '새벽', trackIds: ['song'], crossfadeMs: 4321 } }
            : {},
        disabled: false,
        uploadBusy: false,
        onUploadFiles: async () => {},
        onChangeWork: () => {},
      })
    );
  const effects = render([track('bird')]);
  expect(effects).toContain('새벽의 새소리');
  expect(effects).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*테마 추가/u);
  expect(render([track('song', 'bgm')])).toContain('value="4321"');
});

test.each([
  [null, '0.65'],
  ['0', '0'],
  ['', '0.65'],
  ['0.42', '0.42'],
])('audio player distinguishes absent volume from explicit silence (%s)', (stored, expected) => {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => (key === storageKeys.workAudioVolume ? stored : null),
  });
  try {
    const html = renderToStaticMarkup(
      createElement(WorkAudioPlayer, {
        chatId: 'test',
        audio: { tracks: [track('bird')] },
        sources: [],
      })
    );
    expect(html).toContain('value="' + expected + '"');
    expect(html).not.toContain('BGM 재생');
  } finally {
    vi.unstubAllGlobals();
  }
});
