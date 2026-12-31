import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  compressImageNames,
  expandFactoredImageNames,
  factorImageNames,
  imageNameTree,
} from '../core/image-names.js';
import { buildAssetDirectoryTree } from '../core/asset-tree.js';
import {
  assetGuidanceLoreId,
  assetGuidancePhiId,
  BOT_ASSETS_DISABLED_CONTRACT,
  detectBotAssetGuidanceTargets,
  stripBotAssetTagsForModel,
} from '../core/bot-assets.js';
import { translationInput } from '../core/translation-execution.js';
import {
  nativeIconImageIds,
  nativePackageUsesCardImageSyntax,
  type RisuContentSource,
} from '../core/risu-native.js';
import { buildMainInput, executeTool } from '../core/writer-tools.js';
import { ASSET_SEARCH_TOOL_NAME } from '../core/read-tools.js';
import { NATIVE_STATIC_HOST_CONTEXT_ID } from '../core/provider-messages.js';
import type { RisuContent } from '../core/risu-content.js';
import type { Chat, RunSnapshot } from '../core/types.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { importRisuAssets } from '../server/risu/risu-import-assets.js';
import { createRisuImportFindings } from '../server/risu/risu-import-findings.js';
import { createNativeRisuCbs } from '../server/risu/risu-native-cbs.js';
import { renderNativeRisuMessageInWorker } from '../server/risu/risu-native-render.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { nativeScriptImages } from '../server/risu/risu-native-script-images.js';
import { storyUiAssetResolver } from '../server/story/story-ui-assets.js';
import { createApp } from '../server/app.js';
import { createPackageStart } from '../server/library/package-start.js';
import { loreSelectionTargets, prepareLoreSelection } from '../server/story/lore-selection.js';
import { Store } from '../server/store.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function makeNativePackage(
  id: string,
  names: string[],
  options: {
    role?: 'bot' | 'module';
    body?: string;
    phi?: string;
    lore?: { comment: string; content: string; alwaysActive?: boolean }[];
    regex?: { in: string; out: string; type: string; flag?: string; ableFlag?: boolean }[];
    iconIndices?: number[];
    backgroundHTML?: string;
  } = {}
): RisuContent {
  const iconSet = new Set(options.iconIndices ?? []);
  const images = names.map((name, index) => ({
    id: `img-${index}`,
    title: name,
    description: '',
    blobHash: sha(`${id}:${index}:${name}`),
    mime: 'image/webp' as const,
    allowedUse: 'both' as const,
  }));
  const cardAssets = names.map((name, index) => ({
    type: iconSet.has(index) ? 'icon' : 'x-risu-asset',
    name,
    uri: `embeded://assets/${index}.webp`,
    ext: 'webp',
  }));
  const native: RisuContentSource = {
    version: 1,
    card:
      options.role === 'module'
        ? {}
        : {
            name: id,
            description: options.body ?? `${id} description`,
            ...(options.phi ? { post_history_instructions: options.phi } : {}),
            assets: cardAssets,
            extensions: {
              risuai: {
                ...(options.backgroundHTML ? { backgroundHTML: options.backgroundHTML } : {}),
                ...(options.regex ? { customScripts: options.regex } : {}),
              },
            },
          },
    ...(options.role === 'module'
      ? {
          module: {
            name: id,
            namespace: id,
            assets: names.map((name, index) => [
              name,
              `embeded://module-assets/${index}.webp`,
              'webp',
            ]),
            ...(options.lore ? { lorebook: options.lore } : {}),
            ...(options.regex ? { regex: options.regex } : {}),
          },
        }
      : options.lore
        ? {
            module: {
              lorebook: options.lore,
              ...(options.regex ? { regex: options.regex } : {}),
            },
          }
        : {}),
    assets: names.map((name, index) => ({
      name,
      uri:
        options.role === 'module'
          ? `embeded://module-assets/${index}.webp`
          : `embeded://assets/${index}.webp`,
      imageId: `img-${index}`,
    })),
    sourceHash: sha(`${id}:${names.length}`),
  };
  return {
    version: 2,
    id,
    revision: 1,
    title: id,
    description: '',
    body: options.body ?? `${id} description`,
    ...(options.role !== 'module' ? { identity: { name: id, description: '' } } : {}),
    images,
    lore: (options.lore ?? []).map((entry, idx) => ({
      id: `lore-${idx}`,
      title: entry.comment,
      description: '',
      text: entry.content,
      loading: entry.alwaysActive === false ? ('discoverable' as const) : ('pinned' as const),
    })),
    nativeRisu: native,
  };
}

function baseSnapshot(
  packages: { pkg: RisuContent; role: 'bot' | 'module' }[],
  settings: Partial<RunSnapshot['settings']> = {}
): RunSnapshot {
  return {
    chatId: 'chat-bot-assets',
    parentRevision: 'src-1',
    settingsRevision: 1,
    request: 'Continue the scene.',
    settings: { maxCalls: 4, ...settings },
    history: [
      {
        revision: 'src-1',
        text: '<img="yuuka_smile">\n\nYuuka adjusted her glasses.\n\n[STATUS: Day 1 | Calm]\n\n{{img::mika_blushing}}',
      },
    ],
    logicalHistory: [
      { id: 'request:src-1', role: 'user', text: 'Hello Yuuka.', sourceRevision: 'src-1' },
      {
        id: 'source:src-1',
        role: 'assistant',
        text: '<img="yuuka_smile">\n\nYuuka adjusted her glasses.\n\n[STATUS: Day 1 | Calm]\n\n{{img::mika_blushing}}',
        sourceRevision: 'src-1',
      },
    ],
    resources: [],
    profile: {
      chatId: 'chat-bot-assets',
      revision: 1,
      routes: { main: { id: 'model-main' }, translation: null },
      packageAttachments: packages.map(({ pkg, role }) => ({
        id: pkg.id,
        revision: pkg.revision,
        role,
      })),
      packages: packages.map(({ pkg }) => pkg),
      models: {
        main: {
          id: 'model-main',
          revision: 1,
          title: 'Test Model',
          connectionId: 'conn-1',
          modelId: 'fixture-model',
          maxOutputTokens: 2048,
          temperature: 0.7,
          connection: {
            id: 'conn-1',
            revision: 1,
            title: 'Conn',
            protocol: 'fixture-sse-v1',
            endpoint: '',
            catalog: [],
            catalogError: null,
            enabled: true,
          },
        },
      },
    },
  };
}

describe('structured image name factorization (core/image-names.ts)', () => {
  test('factors large character x expression matrices losslessly with >90% compression vs prefix trie', () => {
    const chars = Array.from({ length: 120 }, (_, i) => `char${String(i).padStart(3, '0')}`);
    const tags = [
      'angry',
      'annoyed',
      'aroused',
      'blushing',
      'default',
      'embarrassed',
      'happy_smile',
      'head_pat',
      'hug',
      'laughing',
      'pouting',
      'sad',
      'serious',
      'smile',
      'smug',
      'sobbing',
      'surprised',
      'worried',
    ];
    const names = [...chars.flatMap((c) => tags.map((t) => `${c}_${t}`)), 'mai_default'];

    const factored = factorImageNames(names);
    expect(factored).not.toBeNull();
    expect(expandFactoredImageNames(factored!)).toEqual([...new Set(names)].sort());

    const compressed = compressImageNames(names);
    expect(compressed.kind).toBe('factored');
    const treeLen = JSON.stringify(imageNameTree(names)).length;
    const factoredLen = JSON.stringify(factored).length;
    expect(factoredLen).toBeLessThan(treeLen * 0.12);
  });

  test('recursively factors 3-axis and CamelCase asset names losslessly', () => {
    const poses = ['cowgirl', 'doggystyle', 'missionary', 'standing'];
    const states = ['after sex', 'happy sex', 'hard sex', 'imminent', 'soft', 'normal'];
    const chars = [
      'akane',
      'cecilia',
      'cordelia',
      'elizabella',
      'estelle',
      'fiona',
      'hanna',
      'irene',
    ];
    const multiAxis = chars.flatMap((c) => [
      `${c}_angry.png`,
      `${c}_smile.png`,
      ...poses.flatMap((p) => states.map((s) => `${c}_${p}_${s}.png`)),
    ]);

    const multiFactored = factorImageNames(multiAxis);
    expect(multiFactored).not.toBeNull();
    expect(expandFactoredImageNames(multiFactored!)).toEqual([...new Set(multiAxis)].sort());

    const camelChars = Array.from({ length: 20 }, (_, i) => `Hero${String(i).padStart(2, '0')}`);
    const camelNames = [
      ...camelChars.flatMap((c) => [`${c}Casual`, `${c}Persona`, `${c}Signature`]),
      'logo',
    ];
    const camelCompressed = compressImageNames(camelNames);
    expect(camelCompressed.kind).toBe('factored');
    if (camelCompressed.kind === 'factored') {
      expect(expandFactoredImageNames(camelCompressed.catalog)).toEqual(
        [...new Set(camelNames)].sort()
      );
      expect(JSON.stringify(camelCompressed.catalog).length).toBeLessThan(
        JSON.stringify(camelNames).length * 0.5
      );
    }
  });

  test('is deterministic regardless of input order and stays flat for tiny lists', () => {
    const names = ['a_smile', 'a_sad', 'b_smile', 'b_sad'];
    expect(compressImageNames(names)).toEqual({ kind: 'flat', items: [...names].sort() });

    const matrix = ['a', 'b', 'c', 'd', 'e', 'f'].flatMap((p) =>
      ['happy', 'sad', 'angry', 'blush'].map((s) => `${p}_${s}`)
    );
    const reversed = [...matrix].reverse();
    expect(compressImageNames(matrix)).toEqual(compressImageNames(reversed));
  });
});

describe('bot assets syntax detection, deduplication, hybrid omission, and disable mode', () => {
  test('importRisuAssets marks icon-typed assets as profile and keeps inline assets as both', () => {
    const findings = createRisuImportFindings();
    const members = new Map<string, () => Buffer>([
      ['assets/main.png', () => ONE_PIXEL_PNG],
      ['assets/iconx.png', () => ONE_PIXEL_PNG],
      ['assets/yuuka_smile.png', () => ONE_PIXEL_PNG],
    ]);
    const imported = importRisuAssets({
      card: {
        assets: [
          { type: 'icon', name: 'main', uri: 'embeded://assets/main.png', ext: 'png' },
          { type: 'icon', name: 'iconx', uri: 'embeded://assets/iconx.png', ext: 'png' },
          {
            type: 'x-risu-asset',
            name: 'yuuka_smile',
            uri: 'embeded://assets/yuuka_smile.png',
            ext: 'png',
          },
        ],
      },
      kind: 'bot',
      members,
      findings,
      native: true,
    });
    expect(imported.portraitImageId).toBe('image-0');
    expect(imported.packageImages.map((img) => [img.title, img.allowedUse])).toEqual([
      ['main', 'profile'],
      ['iconx', 'profile'],
      ['yuuka_smile', 'both'],
    ]);
  });

  test('filters icon-typed card assets and deduplicates duplicate native names', () => {
    const pkg = makeNativePackage(
      'dup-icons',
      ['iconx', 'iconx', 'iconx', 'hero_smile', 'hero_smile'],
      {
        iconIndices: [0, 1, 2],
      }
    );
    expect(nativeIconImageIds(pkg.nativeRisu)).toEqual(new Set(['img-0', 'img-1', 'img-2']));
    const input = buildMainInput(baseSnapshot([{ pkg, role: 'bot' }]));
    expect(input.imagePlacement?.catalog).toEqual([
      { name: 'hero_smile', tag: '{{img::hero_smile}}' },
    ]);
  });

  test('detects cardSyntax via editdisplay bridge and omits catalog when card PHI + lore covers >=95%', async () => {
    const chars = ['yuuka', 'mika', 'hoshino', 'shiroko', 'arona', 'noa'];
    const tags = ['smile', 'angry', 'blushing', 'sad'];
    const names = chars.flatMap((c) => tags.map((t) => `${c}_${t}`));
    const bot = makeNativePackage('kivo-bot', [], {
      body: `Characters: ${chars.join(', ')}.`,
    });
    const mod = makeNativePackage('kivo-mod', names, {
      role: 'module',
      lore: [
        {
          comment: 'Sprite Output Rules',
          content: `## Sprite Display\nSyntax: <img="name_tag">\nTags: ${tags.join(', ')}`,
          alwaysActive: true,
        },
      ],
      regex: [
        {
          type: 'editdisplay',
          in: '<img="([^"]+)">',
          out: '<img src="{{raw::$1}}">',
        },
      ],
    });
    expect(nativePackageUsesCardImageSyntax(mod.nativeRisu)).toBe(true);
    expect(nativePackageUsesCardImageSyntax(bot.nativeRisu)).toBe(false);

    const prepared = await prepareNativeRisuRun(
      baseSnapshot([
        { pkg: bot, role: 'bot' },
        { pkg: mod, role: 'module' },
      ]),
      { preview: true }
    );
    const { request } = buildMainProviderRequest(compileSnapshotPrompt(prepared));
    const staticMsg = request.prompt!.messages.find((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID);
    const staticText = (staticMsg!.content[0] as { type: 'text'; text: string }).text;
    const parsed = JSON.parse(staticText.slice(staticText.indexOf('{')));
    expect(parsed.imagePlacement.cardNamedImages).toBeDefined();
    expect(parsed.imagePlacement.cardNamedImages.count).toBe(names.length);
    expect(parsed.imagePlacement.factoredNames).toBeUndefined();
    expect(parsed.imagePlacement.nameTrees).toBeUndefined();
  });

  test('falls back to factoredNames.cardSyntax when bridge exists without authored image guidance', async () => {
    const chars = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
    const tags = ['smile', 'angry', 'sad', 'surprised'];
    const names = chars.flatMap((c) => tags.map((t) => `${c}_${t}`));
    const bot = makeNativePackage('no-guide-bot', names, {
      body: 'A fantasy adventure world with kingdoms and ruins.',
      regex: [{ type: 'editdisplay', in: '<img="([^"]+)">', out: '<img src="{{raw::$1}}">' }],
    });

    const prepared = await prepareNativeRisuRun(baseSnapshot([{ pkg: bot, role: 'bot' }]), {
      preview: true,
    });
    const { request } = buildMainProviderRequest(compileSnapshotPrompt(prepared));
    const staticMsg = request.prompt!.messages.find((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID);
    const staticText = (staticMsg!.content[0] as { type: 'text'; text: string }).text;
    const parsed = JSON.parse(staticText.slice(staticText.indexOf('{')));
    expect(parsed.imagePlacement.cardNamedImages).toBeUndefined();
    expect(parsed.imagePlacement.factoredNames.cardSyntax).toBeDefined();
    expect(parsed.imagePlacement.factoredNames.tag).toBeUndefined();
    expect(expandFactoredImageNames(parsed.imagePlacement.factoredNames.cardSyntax)).toEqual(
      [...names].sort()
    );
  });

  test('botAssets=false strips imagePlacement, adds suppression contract, strips history tags non-destructively, blocks Story UI & translation image policy', async () => {
    const chars = ['yuuka', 'mika', 'hoshino', 'shiroko', 'arona', 'noa'];
    const tags = ['smile', 'angry', 'blushing', 'sad'];
    const names = chars.flatMap((c) => tags.map((t) => `${c}_${t}`));
    const bot = makeNativePackage('asset-heavy-bot', names, {
      body: 'Characters live in the academy.',
    });
    const snapshot = baseSnapshot([{ pkg: bot, role: 'bot' }], {
      botAssets: false,
      storyUi: true,
    });
    const prepared = await prepareNativeRisuRun(snapshot, { preview: true });
    const compiled = compileSnapshotPrompt(prepared);
    const { request } = buildMainProviderRequest(compiled);

    expect(request.stable.contract).toContain(BOT_ASSETS_DISABLED_CONTRACT);
    expect(request.stable.contract).toContain('Bot card assets are disabled for this chat');
    const staticMsg = request.prompt!.messages.find((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID);
    const staticText = staticMsg ? (staticMsg.content[0] as { text: string }).text : '';
    expect(staticText).not.toContain('imagePlacement');

    const historyAssistant = request.prompt!.messages.find(
      (m) => m.role === 'assistant' && m.provenance.origin === 'history'
    );
    const historyText = (historyAssistant!.content[0] as { text: string }).text;
    expect(historyText).not.toContain('<img="yuuka_smile">');
    expect(historyText).not.toContain('{{img::mika_blushing}}');
    expect(historyText).toContain('Yuuka adjusted her glasses.');
    expect(historyText).toContain('[STATUS: Day 1 | Calm]');

    // Saved snapshot history remains untouched (non-destructive).
    expect(snapshot.history[0]!.text).toContain('<img="yuuka_smile">');

    // Story UI asset resolver returns undefined when botAssets is disabled.
    const resolveUiAsset = storyUiAssetResolver(() => snapshot);
    expect(resolveUiAsset('yuuka_smile')).toBeUndefined();

    // Translation image policy ignores package assets when botAssets is disabled.
    const trInput = translationInput(
      {
        id: 'src-1',
        chatId: 'chat-bot-assets',
        text: '<img="yuuka_smile">\nHello world.',
        hash: sha('<img="yuuka_smile">\nHello world.'),
      },
      {
        revision: 'rev-1',
        instructionRevision: 'inst-1',
        modelPresetRevision: 'preset-1',
        bot: null,
        persona: null,
        references: [],
        previousSources: [],
        scene: '',
      },
      snapshot
    );
    expect(trInput.contract).toBe('');
  });

  test('stripBotAssetTagsForModel removes pure image tags but keeps structured tags and prose', () => {
    const raw =
      '<scene:clubroom>\n<img="yuuka_smile">\n\nHello!\n![alt](/api/package-image-blobs/' +
      'a'.repeat(64) +
      ')\n{{img::mika_hug}}\n[STATUS: OK]';
    const cleaned = stripBotAssetTagsForModel(raw);
    expect(cleaned).toBe('<scene:clubroom>\n\nHello!\n\n[STATUS: OK]');
  });
});

describe('native Risu CBS, inlay, and render asset suppression', () => {
  test('CBS returns empty JSON array for asset lists when disableAssets is true', () => {
    const mod = makeNativePackage('cbs-mod', ['a_smile', 'b_angry'], { role: 'module' });
    const enabledCbs = createNativeRisuCbs({
      native: mod.nativeRisu,
      variables: {},
    });
    expect(enabledCbs.parse('{{assetlist}}')).toContain('a_smile');

    const disabledCbs = createNativeRisuCbs({
      native: mod.nativeRisu,
      variables: {},
      disableAssets: true,
    });
    expect(disabledCbs.parse('{{assetlist}}')).toBe('[]');
    expect(disabledCbs.parse('{{moduleassetlist::cbs-mod}}')).toBe('[]');
  });

  test('renderNativeRisuMessageInWorker removes package asset images, bg styles, and empty wrappers while preserving status UI and non-package images', () => {
    const pkg = makeNativePackage('render-bot', ['yuuka_smile', 'bg_room'], {
      backgroundHTML:
        "<style>.status-box{color:red}.bg-layer{background-image:url('{{raw::bg_room}}');}</style>",
      regex: [
        {
          type: 'editdisplay',
          in: '<img="([^"]+)">',
          out: '<figure class="hn-stage"><img src="{{raw::$1}}" alt="$1"></figure>',
        },
        {
          type: 'editdisplay',
          in: '<bgbox="([^"]+)">',
          out: '<div class="image-container" style="background-image: url(\'{{raw::$1}}\');" tabindex="0"></div>',
        },
      ],
    });
    const text =
      '<img="yuuka_smile">\n<bgbox="bg_room">\n{{img::yuuka_smile}}\n\nHello Yuuka.\n\n<div class="status-box">HP 100</div>\n<button risu-btn="open">Menu</button>\n<img src="/api/illustration-images/ill-1" alt="Illustration">';
    const blobHash = pkg.images![0]!.blobHash;

    const renderedOn = renderNativeRisuMessageInWorker({
      native: pkg.nativeRisu,
      text,
      context: {
        variables: {},
        assetUrls: {
          yuuka_smile: `/api/package-image-blobs/${blobHash}`,
          bg_room: `/api/package-image-blobs/${pkg.images![1]!.blobHash}`,
        },
      },
    });
    expect(renderedOn.html).toContain(`/api/package-image-blobs/${blobHash}`);

    const renderedOff = renderNativeRisuMessageInWorker({
      native: pkg.nativeRisu,
      text,
      disableAssets: true,
      context: {
        variables: {},
        assetUrls: {},
        disableAssets: true,
      },
    });
    expect(renderedOff.html).not.toContain('package-image-blobs');
    expect(renderedOff.html).not.toContain('__uimori_disabled_asset__');
    expect(renderedOff.html).not.toContain('hn-stage');
    expect(renderedOff.html).not.toContain('image-container');
    expect(renderedOff.html).toContain('Hello Yuuka.');
    expect(renderedOff.html).toContain('<div class="status-box">HP 100</div>');
    expect(renderedOff.html).toContain('risu-btn="open"');
    expect(renderedOff.html).toContain('/api/illustration-images/ill-1');
    expect(renderedOff.issues.filter((i) => i.startsWith('asset:'))).toEqual([]);
  });

  test('nativeScriptImages strips package inlay tags cleanly when botAssets is false', async () => {
    const { directory, remove } = createTestDirectory('bot-assets-inlay');
    onTestFinished(remove);
    const store = new Store(join(directory, 'story.sqlite'));
    onTestFinished(() => store.close());
    const bot = makeNativePackage('inlay-bot', ['hero_cg']);
    const snapshot = baseSnapshot([{ pkg: bot, role: 'bot' }], { botAssets: false });
    const prepared = await nativeScriptImages(
      store,
      snapshot,
      [
        {
          id: 'm1',
          role: 'user',
          content: [{ type: 'text', text: 'Look {{inlay::hero_cg}} here.' }],
          completion: 'complete',
          provenance: { blockId: 'u1', origin: 'current' },
        },
      ],
      new AbortController().signal
    );
    expect(prepared.messages[0]!.content).toEqual([{ type: 'text', text: 'Look  here.' }]);
  });
});

describe('HTTP settings & live presentation toggle integration for botAssets', () => {
  test('global default and per-chat botAssets toggle updates presentationRevisions and live rendered HTML non-destructively', async () => {
    const { directory, remove } = createTestDirectory('bot-assets-http');
    onTestFinished(remove);
    const app = await createApp({
      dbPath: join(directory, 'story.sqlite'),
      instanceId: randomUUID(),
      buildId: 'unit-bot-assets',
      testMode: true,
    });
    onTestFinished(() => app.close());

    const blobHash = sha(ONE_PIXEL_PNG.toString('base64'));
    app.store.db
      .prepare('INSERT OR IGNORE INTO image_blobs(hash,mime,bytes) VALUES(?,?,?)')
      .run(blobHash, 'image/png', ONE_PIXEL_PNG);

    const botInput = fixtureBotInput('Sprite Toggle Bot');
    botInput.package.images = [
      {
        id: 'img-yuuka',
        title: 'yuuka_smile',
        description: '',
        blobHash,
        mime: 'image/png',
        allowedUse: 'both',
      },
    ];
    botInput.package.nativeRisu.assets = [
      { name: 'yuuka_smile', uri: 'embeded://assets/yuuka_smile.png', imageId: 'img-yuuka' },
    ];
    botInput.package.nativeRisu.card.first_mes =
      '<img="yuuka_smile">\n\nGood morning, Sensei.\n<div class="hud">Status OK</div>';
    botInput.package.nativeRisu.card.extensions = {
      risuai: {
        customScripts: [
          {
            type: 'editdisplay',
            in: '<img="([^"]+)">',
            out: '<figure class="sprite-box"><img src="{{raw::$1}}"></figure>',
          },
        ],
      },
    };
    const createdBot = await app.inject({
      method: 'POST',
      url: '/api/content',
      payload: botInput,
    });
    expect(createdBot.statusCode).toBe(200);
    const bot = createdBot.json();

    const createdChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { title: 'Asset Toggle Chat', botId: bot.id },
    });
    expect(createdChat.statusCode).toBe(200);
    const chat = createdChat.json() as Chat;
    expect(chat.settings.botAssets).toBeUndefined();

    const profile = app.store.profiles.get(chat.id);
    const started = await createPackageStart(app.store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: bot.package.starts[0].id,
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: 'bot-assets-start-0',
    });
    expect(started.created).toBe(true);

    const detailOn = await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/reader` });
    expect(detailOn.statusCode).toBe(200);
    const detailOnJson = detailOn.json();
    const sourceId = detailOnJson.sources[0].id as string;
    const revOn = detailOnJson.reader.presentationRevisions[sourceId];

    const presOn = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${sourceId}/presentation`,
    });
    expect(presOn.statusCode).toBe(200);
    expect(presOn.json().original.html).toContain(`/api/package-image-blobs/${blobHash}`);

    // Turn off via global default -> inherited chat immediately updates presentationRevision & hides asset.
    const defaultsBefore = (
      await app.inject({ method: 'GET', url: '/api/chat-generation-defaults' })
    ).json();
    expect(defaultsBefore.botAssets).toBe(true);
    const { revision: defRev, ...defRest } = defaultsBefore;
    const defaultsOff = await app.inject({
      method: 'PUT',
      url: '/api/chat-generation-defaults',
      payload: { ...defRest, botAssets: false, expectedRevision: defRev },
    });
    expect(defaultsOff.statusCode).toBe(200);
    expect(defaultsOff.json().botAssets).toBe(false);

    const detailInheritedOff = (
      await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/reader` })
    ).json();
    const revInheritedOff = detailInheritedOff.reader.presentationRevisions[sourceId];
    expect(revInheritedOff).not.toBe(revOn);

    const presInheritedOff = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${sourceId}/presentation`,
    });
    expect(presInheritedOff.statusCode).toBe(200);
    expect(presInheritedOff.json().original.html).not.toContain('package-image-blobs');
    expect(presInheritedOff.json().original.html).not.toContain('sprite-box');
    expect(presInheritedOff.json().original.html).toContain('Good morning, Sensei.');
    expect(presInheritedOff.json().original.html).toContain('Status OK');

    // Per-chat override back ON restores the exact asset non-destructively!
    const overrideOn = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/settings`,
      payload: {
        ...chat.settings,
        botAssets: true,
        expectedSettingsRevision: chat.settingsRevision,
      },
    });
    expect(overrideOn.statusCode).toBe(200);
    expect(overrideOn.json().settings.botAssets).toBe(true);

    const presRestored = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${sourceId}/presentation`,
    });
    expect(presRestored.statusCode).toBe(200);
    expect(presRestored.json().original.html).toContain(`/api/package-image-blobs/${blobHash}`);
  });
});

describe('Axis 4 extensions: assets.search fallback, selective guidance exclusion, and structured asset groups', () => {
  test('4-A: oversized unstructured catalog falls back to onDemand and offers assets.search tool', async () => {
    const names = Array.from(
      { length: 420 },
      (_, i) =>
        `unique${String(i).padStart(3, '0')}_${sha(`asset-name-${i}`).slice(0, 12)}_${i % 2 === 0 ? 'rooftop' : 'hallway'}`
    );
    const bot = makeNativePackage('huge-unstructured', names, {
      body: 'An exploration story with hundreds of one-off CG illustrations.',
    });
    const snapshot = baseSnapshot([{ pkg: bot, role: 'bot' }]);
    const prepared = await prepareNativeRisuRun(snapshot, { preview: true });
    const compiled = compileSnapshotPrompt(prepared);
    const { request } = buildMainProviderRequest(compiled);

    expect(request.stable.tools.map((t) => t.name)).toContain(ASSET_SEARCH_TOOL_NAME);
    const staticMsg = request.prompt!.messages.find((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID);
    const staticText = (staticMsg!.content[0] as { text: string }).text;
    const parsed = JSON.parse(staticText.slice(staticText.indexOf('{')));
    expect(parsed.imagePlacement.onDemand).toMatchObject({
      total: 420,
      tool: 'assets.search',
      appSyntaxCount: 420,
      tag: '{{img::NAME}}',
    });
    expect(parsed.imagePlacement.catalog).toBeUndefined();
    expect(parsed.imagePlacement.factoredNames).toBeUndefined();

    // Story Guide (delivery: 'direct') must never receive assets.search.
    const guideInput = buildMainInput(compiled, [], undefined, {
      delivery: 'direct',
      families: ['knowledge', 'story'],
    });
    expect(guideInput.tools).not.toContain(ASSET_SEARCH_TOOL_NAME);

    // Search, pagination, and partial-match fallback.
    const searchHit = executeTool(
      compiled,
      { callId: 'c1', name: 'assets.search', args: { query: 'unique004 rooftop', limit: 5 } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    expect(searchHit.denied).toBe(false);
    expect(searchHit.result).toMatchObject({
      total: 420,
      matched: 1,
      offset: 0,
      limit: 5,
      nextOffset: null,
    });
    expect((searchHit.result as { items: { name: string }[] }).items[0]!.name).toContain(
      'unique004'
    );

    const browsePage = executeTool(
      compiled,
      { callId: 'c2', name: 'assets.search', args: { offset: 0, limit: 10 } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    expect(browsePage.denied).toBe(false);
    expect(browsePage.result).toMatchObject({ total: 420, matched: 420, nextOffset: 10 });

    const partialFallback = executeTool(
      compiled,
      { callId: 'c3', name: 'assets.search', args: { query: 'unique004 nonexistentword' } },
      undefined,
      'main',
      undefined,
      [ASSET_SEARCH_TOOL_NAME]
    );
    expect(partialFallback.denied).toBe(false);
    expect((partialFallback.result as { matched: number }).matched).toBe(1);

    // Denied when arguments invalid, when not offered, when role is translation, or when botAssets=false.
    expect(
      executeTool(
        compiled,
        { callId: 'c4', name: 'assets.search', args: { limit: 99 } },
        undefined,
        'main',
        undefined,
        [ASSET_SEARCH_TOOL_NAME]
      )
    ).toMatchObject({ denied: true, result: { code: 'INVALID_ARGUMENTS' } });

    expect(
      executeTool(
        compiled,
        { callId: 'c5', name: 'assets.search', args: { query: 'rooftop' } },
        undefined,
        'main',
        undefined,
        ['knowledge.search']
      )
    ).toMatchObject({ denied: true, result: { code: 'TOOL_NOT_ALLOWED' } });

    expect(
      executeTool(
        compiled,
        { callId: 'c6', name: 'assets.search', args: { query: 'rooftop' } },
        undefined,
        'translation',
        undefined,
        [ASSET_SEARCH_TOOL_NAME]
      )
    ).toMatchObject({ denied: true, result: { code: 'TOOL_NOT_ALLOWED' } });

    const disabledSnap = { ...compiled, settings: { ...compiled.settings, botAssets: false } };
    expect(
      executeTool(
        disabledSnap,
        { callId: 'c7', name: 'assets.search', args: { query: 'rooftop' } },
        undefined,
        'main',
        undefined,
        [ASSET_SEARCH_TOOL_NAME]
      )
    ).toMatchObject({ denied: true, result: { code: 'TOOL_NOT_ALLOWED' } });
  });

  test('4-A: structured large matrix compresses below inline cap and does not offer assets.search', async () => {
    const chars = Array.from({ length: 60 }, (_, i) => `char${String(i).padStart(2, '0')}`);
    const tags = ['smile', 'angry', 'sad', 'blush', 'surprised', 'serious', 'cry', 'laugh'];
    const names = chars.flatMap((c) => tags.map((t) => `${c}_${t}`));
    const bot = makeNativePackage('structured-matrix', names);
    const prepared = await prepareNativeRisuRun(baseSnapshot([{ pkg: bot, role: 'bot' }]), {
      preview: true,
    });
    const { request } = buildMainProviderRequest(compileSnapshotPrompt(prepared));
    expect(request.stable.tools.map((t) => t.name)).not.toContain(ASSET_SEARCH_TOOL_NAME);
    const staticMsg = request.prompt!.messages.find((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID);
    const staticText = (staticMsg!.content[0] as { text: string }).text;
    expect(staticText).toContain('"factoredNames"');
    expect(staticText).not.toContain('"onDemand"');
  });

  test('4-B: detects asset guidance PHI & lore and excludes them only while botAssets is OFF', async () => {
    const bot = makeNativePackage('guidance-bot', ['hero_smile', 'hero_angry'], {
      phi: '[Image Output Rule]\nAlways output <img="hero_smile"> or <img="hero_angry"> after dialogue.',
      lore: [
        {
          comment: '이미지 출력 규칙',
          content: '표정 에셋을 출력할 때는 {{img::hero_smile}} 형식을 반드시 사용하세요.',
          alwaysActive: true,
        },
        {
          comment: '에셋 목록 가이드',
          content: 'Available sprite tags for expressions: <img="hero_smile">, <img="hero_angry">.',
          alwaysActive: false,
        },
        {
          comment: '왕국의 역사',
          content: '북쪽 산맥 너머에는 천 년 전 세워진 고대 도서관이 자리하고 있다.',
          alwaysActive: true,
        },
      ],
    });
    bot.loreActivation = { mode: 'risu-keyword' };
    bot.lore[1]!.description = 'hero, expression';
    (bot.nativeRisu!.module!.lorebook as Record<string, unknown>[])[1] = {
      key: 'hero, expression',
      comment: '에셋 목록 가이드',
      content: 'Available sprite tags for expressions: <img="hero_smile">, <img="hero_angry">.',
      alwaysActive: false,
    };

    const targets = detectBotAssetGuidanceTargets([bot]);
    expect(targets.map((t) => t.id)).toEqual([
      assetGuidancePhiId(bot.id),
      assetGuidanceLoreId(bot.id, 'lore-0'),
      assetGuidanceLoreId(bot.id, 'lore-1'),
    ]);
    expect(targets.every((t) => t.estimatedTokens >= 1 && t.preview.length > 0)).toBe(true);

    const excludedIds = targets.map((t) => t.id);
    const nativePresetProgram = {
      version: 1 as const,
      nativeRisuPreset: {
        version: 1 as const,
        preset: {
          name: 'Test Preset',
          promptTemplate: [
            { type: 'plain', role: 'system', type2: 'main', text: 'System main prompt.' },
            { type: 'lorebook' },
            { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
            { type: 'plain', role: 'system', type2: 'globalNote', text: '{{original}}' },
          ],
        },
      },
    };

    // With botAssets=false + excludedAssetGuidanceIds, PHI, pinned lore, discoverable lore, and retained lore are all excluded!
    const snapOff = baseSnapshot([{ pkg: bot, role: 'bot' }], {
      botAssets: false,
      excludedAssetGuidanceIds: excludedIds,
    });
    snapOff.request = 'Show hero expression now.';
    snapOff.profile!.promptPresets = {
      main: {
        id: 'preset-1',
        revision: 1,
        role: 'main',
        title: 'Preset',
        program: nativePresetProgram,
        values: {},
      },
    };
    snapOff.loreContext = {
      version: 1,
      canonHash: sha('canon'),
      dependencies: [],
      policy: {
        enabled: true,
        maxPinnedTokens: 4000,
        maxRetainedTokens: 4000,
        maxRetainedEntries: 16,
        tokenEstimator: 'o200k_base-text-v1',
        judgment: { threshold: 0.5, maxSelectedTokens: 2000, maxInputTokens: 4000 },
      },
      entries: [
        {
          id: `package:${bot.id}:bot:lore:lore-1`,
          revision: 1,
          hash: sha(bot.lore[1]!.text),
          title: bot.lore[1]!.title,
          start: 0,
          end: bot.lore[1]!.text.length,
          text: bot.lore[1]!.text,
          retention: 'selection',
          origin: { sourceRevision: 'src-1', sourceHash: '', runId: 'r1', callId: 'c1' },
          lastUsed: '',
        },
      ],
      stats: {
        retainedChars: bot.lore[1]!.text.length,
        retainedTokens: 20,
        retainedEntries: 1,
        appendedChars: 0,
        droppedEntries: 0,
        reasons: [],
      },
    };

    expect(loreSelectionTargets(snapOff)).toEqual([]);
    const preparedOff = await prepareNativeRisuRun(snapOff, { preview: true });
    const compiledOff = compileSnapshotPrompt(preparedOff);
    const allTextOff = compiledOff
      .promptCompilation!.messages.flatMap((m) =>
        m.content.map((p) => (p.type === 'text' ? p.text : ''))
      )
      .join('\n');
    expect(allTextOff).toContain('고대 도서관');
    expect(allTextOff).not.toContain('Image Output Rule');
    expect(allTextOff).not.toContain('표정 에셋을 출력할 때는');
    expect(allTextOff).not.toContain('Available sprite tags for expressions');

    // Turning botAssets back ON restores PHI & lore automatically even if excludedAssetGuidanceIds stays saved!
    const snapOn = baseSnapshot([{ pkg: bot, role: 'bot' }], {
      botAssets: true,
      excludedAssetGuidanceIds: excludedIds,
    });
    snapOn.request = 'Show hero expression now.';
    snapOn.profile!.promptPresets = snapOff.profile!.promptPresets;
    expect(loreSelectionTargets(snapOn)).toHaveLength(1);
    const { snapshot: withSelection } = await prepareLoreSelection(
      snapOn,
      {
        signal: new AbortController().signal,
        onInput: () => {},
        onToolEvent: () => {},
        authorize: (conn) => conn,
        onAttemptStart: () => 'a1',
        onAttemptFinish: () => {},
      },
      { reserveCalls: 1 }
    );
    expect(withSelection.loreSelection?.entries[0]?.selected).toContain('lore-1');
    const preparedOn = await prepareNativeRisuRun(withSelection, { preview: true });
    const compiledOn = compileSnapshotPrompt(preparedOn);
    const allTextOn = compiledOn
      .promptCompilation!.messages.flatMap((m) =>
        m.content.map((p) => (p.type === 'text' ? p.text : ''))
      )
      .join('\n');
    expect(allTextOn).toContain('Image Output Rule');
    expect(allTextOn).toContain('표정 에셋을 출력할 때는');
    expect(allTextOn).toContain('Available sprite tags for expressions');
  });

  test('4-B: HTTP endpoint lists asset guidance targets and settings round-trips excludedAssetGuidanceIds', async () => {
    const { directory, remove } = createTestDirectory('bot-assets-guidance-http');
    onTestFinished(remove);
    const app = await createApp({
      dbPath: join(directory, 'story.sqlite'),
      instanceId: randomUUID(),
      buildId: 'unit-bot-assets-guidance',
      testMode: true,
    });
    onTestFinished(() => app.close());

    const botInput = fixtureBotInput('Guidance Bot');
    botInput.package.nativeRisu.card.post_history_instructions =
      '[Sprite Rule] Always emit <img="hero_smile"> at the start of every turn.';
    botInput.package.nativeRisu.card.character_book = {
      entries: [
        {
          comment: '이미지 출력 지침',
          content: '표정 이미지를 출력할 때는 <img="hero_smile"> 태그를 사용합니다.',
          constant: true,
          enabled: true,
          keys: [],
        },
        {
          comment: '도시 배경',
          content: '항구 도시는 안개가 짙고 밤마다 등대가 켜진다.',
          constant: true,
          enabled: true,
          keys: [],
        },
      ],
    };
    const botRes = await app.inject({ method: 'POST', url: '/api/content', payload: botInput });
    expect(botRes.statusCode).toBe(200);
    const bot = botRes.json();

    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { title: 'Guidance Chat', botId: bot.id },
    });
    expect(chatRes.statusCode).toBe(200);
    const chat = chatRes.json() as Chat;

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/asset-guidance-targets`,
    });
    expect(listRes.statusCode).toBe(200);
    const targets = listRes.json().targets as { id: string; kind: string }[];
    expect(targets.map((t) => t.id)).toEqual([
      assetGuidancePhiId(bot.id),
      assetGuidanceLoreId(bot.id, 'lore-0'),
    ]);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/settings`,
      payload: {
        ...chat.settings,
        botAssets: false,
        excludedAssetGuidanceIds: [targets[0]!.id, targets[1]!.id, targets[0]!.id],
        expectedSettingsRevision: chat.settingsRevision,
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().settings.excludedAssetGuidanceIds).toEqual([
      targets[0]!.id,
      targets[1]!.id,
    ]);

    const invalidPatch = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/settings`,
      payload: {
        ...patchRes.json().settings,
        excludedAssetGuidanceIds: ['bad-id-format'],
        expectedSettingsRevision: patchRes.json().settingsRevision,
      },
    });
    expect(invalidPatch.statusCode).toBe(400);
  });

  test('4-C: directory grouping and prompt compression agree on matrix assets and standalone names', () => {
    const chars = Array.from({ length: 20 }, (_, i) => `char${String(i).padStart(2, '0')}`);
    const moods = ['smile', 'angry', 'sad', 'blush', 'surprised', 'serious'];
    const names = [...chars.flatMap((c) => moods.map((m) => `${c}_${m}`)), 'icon', 'title_cover'];

    const compressed = compressImageNames(names);
    expect(compressed.kind).toBe('factored');
    if (compressed.kind !== 'factored') return;
    expect(compressed.catalog.groups).toHaveLength(1);
    const group = compressed.catalog.groups[0]!;
    expect(expandFactoredImageNames(group.prefix)).toHaveLength(20);
    expect(expandFactoredImageNames(group.suffix)).toEqual([...moods].sort());
    expect(expandFactoredImageNames({ groups: [group] })).toHaveLength(120);
    expect(compressed.catalog.extra).toEqual(['icon', 'title_cover']);
    const tree = buildAssetDirectoryTree(names);
    expect(tree.compression.kind).toBe('factored');
    expect(tree.compression.savedPercent).toBeGreaterThan(70);

    const flat = buildAssetDirectoryTree(['a', 'b', 'c']);
    expect(flat.root.children).toEqual([]);
    expect(Object.keys(flat.items).sort()).toEqual(['a', 'b', 'c']);
    expect(flat.compression.kind).toBe('flat');
  });

  test('4-C: buildAssetDirectoryTree handles 3-level nested, space-separated full names, non-matrix bg/cg prefixes, and CamelCase', () => {
    // 1. 3-level character -> outfit -> expression + standalone
    const nestedNames = [
      ...['Home', 'School', 'Date'].flatMap((loc) =>
        ['angry', 'blush', 'default', 'smile', 'sad', 'surprised'].map((m) => `Hinano_${loc}_${m}`)
      ),
      'main',
    ];
    const nestedTree = buildAssetDirectoryTree(nestedNames);
    expect(nestedTree.hasTree).toBe(true);
    expect(nestedTree.root.children.map((c) => c.label)).toEqual(['Hinano']);
    expect(nestedTree.root.children[0]!.children.map((c) => c.label)).toEqual([
      'Date',
      'Home',
      'School',
    ]);
    expect(nestedTree.items['Hinano_Home_smile']).toMatchObject({
      path: ['Hinano', 'Home'],
      folderId: 'Hinano/Home',
      leaf: 'smile',
      variant: 'smile',
    });
    expect(nestedTree.ungroupedCount).toBe(1);

    // 2. Space-separated full character names + multi-word emotions stay intact without splitting on spaces
    const chars = [
      'Ahn Do-hyun',
      'Baek Seol-a',
      'Cha Yeon-woo',
      'Han Seo-jin',
      'Kang Tae-oh',
      'Yoon Ji-a',
    ];
    const moods = ['acting coy', 'angry', 'blushing shyly', 'laughing'];
    const hunterTree = buildAssetDirectoryTree([
      ...chars.flatMap((c) => moods.map((m) => `${c} ${m}`)),
      'iconx',
    ]);
    expect(hunterTree.root.children.map((c) => c.label)).toEqual(chars);
    expect(hunterTree.items['Ahn Do-hyun blushing shyly']).toMatchObject({
      path: ['Ahn Do-hyun'],
      folderId: 'Ahn Do-hyun',
      leaf: 'blushing shyly',
      variant: 'blushing shyly',
    });

    // 3. Non-matrix bg/cg/character prefixes fall back to Layer 2 prefix folders + cross-folder variants
    const mixedTree = buildAssetDirectoryTree([
      'bg_camp_day',
      'bg_canyon_front',
      'bg_royal_hall',
      'cg_canyon_ambush',
      'cg_dawn_departure',
      'architect_default',
      'architect_cold',
      'seraphina_default',
      'seraphina_cold',
      'main',
    ]);
    expect(mixedTree.hasTree).toBe(true);
    expect(mixedTree.root.children.map((c) => c.label)).toEqual([
      'architect',
      'bg',
      'cg',
      'seraphina',
    ]);
    expect(mixedTree.items['architect_default']?.variant).toBe('default');
    expect(mixedTree.items['bg_camp_day']?.variant).toBeNull();
    expect(mixedTree.ungroupedCount).toBe(1);

    // 4. Flat unrelated set stays flat (hasTree: false)
    const tiny = buildAssetDirectoryTree(['main', 'cover', 'map']);
    expect(tiny.hasTree).toBe(false);
    expect(tiny.ungroupedCount).toBe(3);

    // 5. Singleton siblings attach to existing folders (delimiter, CamelCase, spaced) and
    //    multi-outfit prefixes fold cleanly under an existing multi-child parent folder.
    const siblingNames = [
      ...['blanca', 'divya', 'regina'].flatMap((c) =>
        ['angry', 'blush', 'default', 'smile'].map((e) => `${c}_${e}`)
      ),
      'blanca_saint',
      'divya_work',
      'mai_default',
      'main',
    ];
    const siblingTree = buildAssetDirectoryTree(siblingNames);
    expect(siblingTree.items['blanca_saint']).toMatchObject({
      path: ['blanca'],
      folderId: 'blanca',
      leaf: 'saint',
    });
    expect(siblingTree.items['divya_work']).toMatchObject({
      path: ['divya'],
      folderId: 'divya',
      leaf: 'work',
    });
    expect(siblingTree.items['mai_default']?.folderId).toBe('');
    expect(siblingTree.ungroupedCount).toBe(2);

    const camelSiblingTree = buildAssetDirectoryTree([
      ...['Airi', 'Hana', 'Yuu'].flatMap((c) =>
        ['Casual', 'Persona', 'Signature'].map((m) => `${c}${m}`)
      ),
      'YuuSignature2',
      'logo',
    ]);
    expect(camelSiblingTree.items['YuuSignature2']).toMatchObject({
      path: ['Yuu'],
      folderId: 'Yuu',
      leaf: 'Signature2',
    });
    expect(camelSiblingTree.ungroupedCount).toBe(1);

    const hinanoSiblingTree = buildAssetDirectoryTree([
      ...['Home', 'School', 'Date'].flatMap((loc) =>
        ['angry', 'blush', 'default', 'smile'].map((m) => `Hinano_${loc}_${m}`)
      ),
      'Hinano_Kitchen_default',
      'main',
    ]);
    expect(hinanoSiblingTree.items['Hinano_Kitchen_default']).toMatchObject({
      path: ['Hinano'],
      folderId: 'Hinano',
      leaf: 'Kitchen_default',
    });
    expect(hinanoSiblingTree.ungroupedCount).toBe(1);

    const multiOutfitTree = buildAssetDirectoryTree([
      ...['asuka', 'bunny', 'casual'].flatMap((o) =>
        ['angry', 'blush', 'default', 'smile'].map((e) => `leehana_${o}_${e}`)
      ),
      ...['baechaeri_casual', 'doremi_casual', 'leehana_maid'].flatMap((p) =>
        ['angry', 'blush', 'default', 'smile', 'sad', 'surprised'].map((e) => `${p}_${e}`)
      ),
    ]);
    expect(multiOutfitTree.items['leehana_maid_smile']).toMatchObject({
      path: ['leehana', 'maid'],
      folderId: 'leehana/maid',
      leaf: 'smile',
      variant: 'smile',
    });
    expect(multiOutfitTree.items['baechaeri_casual_smile']).toMatchObject({
      path: ['baechaeri_casual'],
      folderId: 'baechaeri_casual',
    });
  });
});
