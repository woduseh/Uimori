import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Content, ModelPreset } from '../../core/product.js';
import { editableResource } from '../../core/resource-editing.js';
import { fontCatalog, registerFont } from '../../server/fonts.js';
import { listIllustrationCuts } from '../../server/helper-illustration-cuts.js';
import { invokeHelperSceneTool } from '../../server/helper-scene-tools.js';
import { illustrationPresentation } from '../../server/illustration-presentation.js';
import {
  runIllustrationJob,
  type IllustrationRunnerHooks,
} from '../../server/illustration-runner.js';
import {
  queuedIllustrations,
  reserveIllustrationPlan,
  updateIllustrationSettings,
} from '../../server/illustrations.js';
import type { McpAppOperation } from '../../server/mcp-app-operations.js';
import { putImageBlob } from '../../server/package-images.js';
import { promptWorkspace } from '../../server/prompt-workspace.js';
import { readResource } from '../../server/resource-service.js';
import { latestTranslation } from '../../server/source-editing.js';
import type { Chat, Source, Store, VolatileChange } from '../../server/store.js';
import { paletteCatalog, savePalette } from '../../server/themes.js';
import { createFixtureChat, fixtureBotInput } from './chat.js';
import { completedSource, fixtureSettings, PNG_BASE64 } from './illustration.js';

export type McpWriteSeed = {
  bot: Content;
  imageId: string;
  disposableBot: Content;
  chat: Chat;
  source: Source;
  secondSource: Source;
  disposableChat: Chat;
  model: ModelPreset;
  combination: { id: string; revision: number };
  palette: { id: string; revision: number };
  font: { id: string };
  folder: { id: string };
  placedCut: {
    latestJobId: string;
    presentationRevision: number;
  };
};

export type McpWriteWorld = McpWriteSeed & {
  store: Store;
  sceneTarget: (sourceId: string, target: 'original' | 'translation') => Record<string, unknown>;
};

export type ExpectedLiveFrame =
  | { event: 'invalidate'; name: VolatileChange }
  | { event: 'chats'; kind: string; chatId?: string | null }
  | { event: 'message'; kind: string; entityId?: string };

export type ExpectedLiveFrames =
  | ExpectedLiveFrame[]
  | ((world: McpWriteWorld, result: unknown) => ExpectedLiveFrame[]);

export type McpWriteSample = {
  label?: string;
  state: string;
  arguments: Record<string, unknown>;
  deletes?: boolean;
  chatStream?: string;
  expectFrames?: ExpectedLiveFrames;
  verify: (world: McpWriteWorld, result: unknown) => void;
};

export type McpWriteSampleBuilder = (world: McpWriteWorld) => McpWriteSample[];

export function bindMcpWriteWorld(store: Store, seed: McpWriteSeed): McpWriteWorld {
  return {
    ...seed,
    store,
    sceneTarget: (sourceId, target) =>
      (
        invokeHelperSceneTool(store, seed.chat.id, 'scene.read', { sourceId, target }) as {
          editTarget: Record<string, unknown>;
        }
      ).editTarget,
  };
}

export async function seedMcpWriteWorld(store: Store): Promise<McpWriteSeed> {
  const blob = putImageBlob(store.product, { mime: 'image/png', base64: PNG_BASE64 });
  const botInput = fixtureBotInput('Harbor keeper', 'The keeper waits beside the lantern.');
  const imageId = 'portrait';
  botInput.package.images = [
    {
      id: imageId,
      title: 'Original lantern',
      description: 'Brass lantern at dusk.',
      blobHash: blob.hash,
      mime: blob.mime,
      allowedUse: 'profile',
    },
  ];
  const bot = store.product.content(botInput) as Content;
  const disposableBot = store.product.content(fixtureBotInput('Disposable card')) as Content;
  const chat = createFixtureChat(store, 'Harbor night', { botId: bot.id });
  const initial = completedSource(
    store,
    chat.id,
    'Earlier draft by the harbor.\n\nMira waited by the stone wall.'
  );
  store.editSource(initial.id, {
    text: 'A lantern swung above the quiet river.\n\nMira waited on the pier.',
    expectedRevision: 0,
  });
  const source = store.source(initial.id);
  const secondSource = completedSource(
    store,
    chat.id,
    'Fog drifted over the old harbor.\n\nNo ship answered the bell.'
  );
  store.editTranslation(secondSource.id, {
    expectedRevision: 0,
    expectedSourceHash: secondSource.hash,
    text: '낡은 항구 위로 안개가 번졌다.\n\n종소리에 답하는 배는 없었다.',
  });

  const { revision: illustrationRevision, ...illustration } = fixtureSettings({
    maxPerSource: 3,
    maxAutoRetries: 0,
  });
  updateIllustrationSettings(
    store,
    { expectedRevision: illustrationRevision, ...illustration },
    true
  );
  const hooks: IllustrationRunnerHooks = {
    signal: new AbortController().signal,
    allowFixture: true,
    authorize: (connection) => connection,
    onAttemptStart: (wire) => store.product.startAttempt('', null, null, wire),
    onAttemptFinish: (id, result) => store.product.finishAttempt(id, result),
  };
  const plan = reserveIllustrationPlan(store, source, 'manual', {
    testMode: true,
    maxTargets: 2,
  });
  await runIllustrationJob(store, plan.id, 'worker', hooks);
  const finishIllustrations = async () => {
    for (const id of queuedIllustrations(store))
      await runIllustrationJob(store, id, 'worker', hooks);
  };
  await finishIllustrations();
  store.editTranslation(source.id, {
    expectedRevision: 0,
    expectedSourceHash: source.hash,
    text: '강 위에 등불이 흔들렸다.\n\n부두에 미라가 서 있었다.',
  });
  await finishIllustrations();
  if (queuedIllustrations(store).length)
    throw new Error('MCP write fixture left queued illustration jobs');
  if (!illustrationPresentation(store, source.id)?.translation)
    throw new Error('MCP write fixture did not place illustrations on the translation');
  const cut = listIllustrationCuts(store, chat.id, { sourceId: source.id }).cuts[0]!;

  const disposableChat = createFixtureChat(store, 'Disposable chat');
  const connection = store.product.connection({
    title: 'Unused provider',
    protocol: 'openai-chat-v1',
    endpoint: 'http://127.0.0.1:44997/v1',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Disposable model',
    connectionId: connection.id,
    modelId: 'disposable-1',
    maxOutputTokens: 512,
    temperature: null,
  }) as ModelPreset;
  const combination = store.product.promptCombination({
    workspaceRevision: promptWorkspace(store).revision,
    title: 'Disposable options',
    role: 'main',
    values: {},
  }) as { id: string; revision: number };
  const palette = savePalette(store, {
    title: 'Disposable palette',
    description: '',
    colors: { light: {}, dark: {} },
  });
  const font = registerFont(store, {
    title: 'Disposable font',
    bytes: readFileSync(join(import.meta.dirname, 'appearance-synthetic.ttf')),
  });
  const folder = store.libraryOrganization
    .createFolder({
      expectedRevision: store.libraryOrganization.snapshot().revision,
      category: 'bot',
      title: 'Disposable folder',
    })
    .folders.find((item) => item.title === 'Disposable folder')!;

  return {
    bot,
    imageId,
    disposableBot,
    chat,
    source,
    secondSource,
    disposableChat,
    model,
    combination,
    palette,
    font,
    folder,
    placedCut: {
      latestJobId: cut.latestJobId,
      presentationRevision: cut.presentationRevision,
    },
  };
}

const expectMissing = (run: () => unknown, message: string) => {
  let threw = false;
  try {
    run();
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(message);
};

export const MCP_WRITE_SAMPLES: Record<string, McpWriteSampleBuilder> = {
  'model.delete': ({ store, model }) => [
    {
      state: 'model preset catalog',
      deletes: true,
      arguments: { modelId: model.id, expectedRevision: model.revision },
      expectFrames: [{ event: 'invalidate', name: 'resources' }],
      verify: () =>
        expectMissing(
          () => store.product.available('model', model.id),
          'model.delete left the model behind'
        ),
    },
  ],
  'resource.save': ({ store, bot }) => {
    const editedBot = structuredClone(editableResource('content', bot)) as Content;
    editedBot.package.nativeRisu.card.description = 'Updated over MCP';
    const workspace = promptWorkspace(store);
    const editedWorkspace = editableResource('prompt-workspace', workspace);
    return [
      {
        label: 'content',
        state: 'library content card',
        arguments: {
          kind: 'content',
          id: bot.id,
          expectedRevision: bot.revision,
          model: editedBot,
        },
        expectFrames: [{ event: 'invalidate', name: 'resources' }],
        verify: () => {
          const saved = readResource(store, 'content', bot.id) as Content;
          if (saved.package.nativeRisu.card.description !== 'Updated over MCP')
            throw new Error('resource.save did not update card description');
        },
      },
      {
        label: 'prompt-workspace',
        state: 'prompt workspace',
        arguments: {
          kind: 'prompt-workspace',
          expectedRevision: workspace.revision,
          model: editedWorkspace,
        },
        expectFrames: [{ event: 'chats', kind: 'prompt-workspace.updated', chatId: null }],
        verify: () => {
          if (promptWorkspace(store).revision <= workspace.revision)
            throw new Error('resource.save did not advance prompt-workspace revision');
        },
      },
    ];
  },
  'resource.delete': ({ store, disposableBot }) => [
    {
      state: 'library content catalog',
      deletes: true,
      arguments: {
        kind: 'content',
        id: disposableBot.id,
        expectedRevision: disposableBot.revision,
      },
      expectFrames: [{ event: 'invalidate', name: 'resources' }],
      verify: () =>
        expectMissing(
          () => store.product.available('content', disposableBot.id),
          'resource.delete left the content behind'
        ),
    },
  ],
  'image.update-metadata': ({ store, bot, imageId }) => [
    {
      state: 'library content image metadata',
      arguments: {
        contentId: bot.id,
        imageId,
        expectedRevision: bot.revision,
        title: 'Harbor lantern',
        description: 'Warm brass lantern over the pier.',
      },
      expectFrames: [{ event: 'invalidate', name: 'resources' }],
      verify: () => {
        const saved = readResource(store, 'content', bot.id) as Content;
        const image = saved.package.images?.find((item) => item.id === imageId);
        if (
          image?.title !== 'Harbor lantern' ||
          image?.description !== 'Warm brass lantern over the pier.'
        )
          throw new Error('image.update-metadata did not update metadata');
      },
    },
  ],
  'font.delete': ({ store, font }) => [
    {
      state: 'font catalog',
      deletes: true,
      arguments: { id: font.id },
      expectFrames: [{ event: 'invalidate', name: 'fonts' }],
      verify: () => {
        if (JSON.stringify(fontCatalog(store)).includes(font.id))
          throw new Error('font.delete left the font in the catalog');
      },
    },
  ],
  'palette.delete': ({ store, palette }) => [
    {
      state: 'theme palette catalog',
      deletes: true,
      arguments: { id: palette.id, expectedRevision: palette.revision },
      expectFrames: [{ event: 'invalidate', name: 'themes' }],
      verify: () => {
        if (JSON.stringify(paletteCatalog(store)).includes(palette.id))
          throw new Error('palette.delete left the palette in the catalog');
      },
    },
  ],
  'prompt.combination.delete': ({ store, combination }) => [
    {
      state: 'prompt combination catalog',
      deletes: true,
      arguments: { id: combination.id, expectedRevision: combination.revision },
      expectFrames: [{ event: 'invalidate', name: 'resources' }],
      verify: () =>
        expectMissing(
          () => store.product.available('prompt-combination', combination.id),
          'prompt.combination.delete left the combination behind'
        ),
    },
  ],
  'chat.delete': ({ store, disposableChat }) => [
    {
      state: 'chat list and open chat stream',
      deletes: true,
      chatStream: disposableChat.id,
      arguments: { chatId: disposableChat.id },
      expectFrames: [
        { event: 'invalidate', name: 'chats' },
        { event: 'message', kind: 'chat.deleted' },
      ],
      verify: () =>
        expectMissing(() => store.chat(disposableChat.id), 'chat.delete left the chat behind'),
    },
  ],
  'chat.rename': ({ store, chat }) => [
    {
      state: 'chat title',
      chatStream: chat.id,
      arguments: {
        chatId: chat.id,
        title: 'Harbor dawn',
        expectedRevision: chat.titleRevision ?? 0,
      },
      verify: () => {
        if (store.chat(chat.id).title !== 'Harbor dawn')
          throw new Error('chat.rename did not save the new title');
      },
    },
  ],
  'library.organize': ({ store, bot, folder }) => {
    const revision = store.libraryOrganization.snapshot().revision;
    return [
      {
        label: 'create-folder',
        state: 'library folder organization',
        deletes: false,
        arguments: {
          action: 'create-folder',
          body: { expectedRevision: revision, category: 'bot', title: 'Created folder' },
        },
        expectFrames: [{ event: 'invalidate', name: 'resources' }],
        verify: () => {
          if (
            !store.libraryOrganization
              .snapshot()
              .folders.some((item) => item.title === 'Created folder')
          )
            throw new Error('library.organize create-folder did not create the folder');
        },
      },
      {
        label: 'update-folder',
        state: 'library folder organization',
        deletes: false,
        arguments: {
          action: 'update-folder',
          body: {
            expectedRevision: revision,
            category: 'bot',
            folderId: folder.id,
            title: 'Renamed folder',
          },
        },
        expectFrames: [{ event: 'invalidate', name: 'resources' }],
        verify: () => {
          const updated = store.libraryOrganization
            .snapshot()
            .folders.find((item) => item.id === folder.id);
          if (updated?.title !== 'Renamed folder')
            throw new Error('library.organize update-folder did not rename the folder');
        },
      },
      {
        label: 'move',
        state: 'library folder organization',
        deletes: false,
        arguments: {
          action: 'move',
          body: {
            expectedRevision: revision,
            category: 'bot',
            items: [{ kind: 'content', id: bot.id }],
            folderId: folder.id,
          },
        },
        expectFrames: [{ event: 'invalidate', name: 'resources' }],
        verify: () => {
          const placed = store.libraryOrganization
            .snapshot()
            .items.find((item) => item.kind === 'content' && item.id === bot.id);
          if (placed?.folderId !== folder.id)
            throw new Error('library.organize move did not move the item');
        },
      },
      {
        label: 'delete-folder',
        state: 'library folder organization',
        deletes: true,
        arguments: {
          action: 'delete-folder',
          body: {
            expectedRevision: revision,
            category: 'bot',
            folderId: folder.id,
          },
        },
        expectFrames: [{ event: 'invalidate', name: 'resources' }],
        verify: () => {
          if (store.libraryOrganization.snapshot().folders.some((item) => item.id === folder.id))
            throw new Error('library.organize delete-folder left the folder behind');
        },
      },
    ];
  },
  'illustration.cut.delete': ({ store, chat, source, placedCut }) => [
    {
      state: 'scene illustration layout',
      deletes: true,
      chatStream: chat.id,
      arguments: {
        chatId: chat.id,
        expectedLatestJobId: placedCut.latestJobId,
        expectedSourceHash: source.hash,
        expectedPresentationRevision: placedCut.presentationRevision,
      },
      expectFrames: [
        { event: 'message', kind: 'illustration-layout.updated', entityId: source.id },
      ],
      verify: () => {
        if (listIllustrationCuts(store, chat.id, { sourceId: source.id }).cuts.length !== 1)
          throw new Error('illustration.cut.delete did not remove the cut');
      },
    },
  ],
  'scene.patch': ({ store, chat, source, sceneTarget }) => {
    const original = sceneTarget(source.id, 'original');
    const translation = sceneTarget(source.id, 'translation');
    const previousTranslationId = latestTranslation(store, source.id)!.id;
    return [
      {
        label: 'original',
        state: 'scene original text',
        chatStream: chat.id,
        arguments: {
          ...original,
          changes: [{ oldText: 'quiet river', newText: 'silver river' }],
        },
        expectFrames: [{ event: 'message', kind: 'source.edited', entityId: source.id }],
        verify: () => {
          if (!store.source(source.id).text.includes('silver river'))
            throw new Error('scene.patch did not update the original scene');
        },
      },
      {
        label: 'translation',
        state: 'scene translation text',
        chatStream: chat.id,
        arguments: {
          ...translation,
          changes: [{ oldText: '등불이 흔들렸다', newText: '등불이 고요히 빛났다' }],
        },
        expectFrames: (after) => [
          {
            event: 'message',
            kind: 'job.completed',
            entityId: latestTranslation(after.store, source.id)!.id,
          },
        ],
        verify: () => {
          const saved = latestTranslation(store, source.id);
          if (
            !saved ||
            saved.id === previousTranslationId ||
            !saved.result?.text?.includes('등불이 고요히 빛났다')
          )
            throw new Error('scene.patch did not save a new translation job');
        },
      },
      {
        label: 'co-edit',
        state: 'scene original and translation text',
        chatStream: chat.id,
        arguments: {
          ...original,
          changes: [{ oldText: 'quiet river', newText: 'moonlit river' }],
          translation: {
            ...translation,
            changes: [
              { oldText: '강 위에 등불이 흔들렸다', newText: '달빛 강 위에 등불이 흔들렸다' },
            ],
          },
        },
        expectFrames: (after) => [
          { event: 'message', kind: 'source.edited', entityId: source.id },
          {
            event: 'message',
            kind: 'job.completed',
            entityId: latestTranslation(after.store, source.id)!.id,
          },
        ],
        verify: () => {
          if (!store.source(source.id).text.includes('moonlit river'))
            throw new Error('scene.patch co-edit did not update original');
          const saved = latestTranslation(store, source.id);
          if (
            !saved ||
            saved.id === previousTranslationId ||
            !saved.result?.text?.includes('달빛 강 위에 등불이 흔들렸다')
          )
            throw new Error('scene.patch co-edit did not save a new translation job');
        },
      },
    ];
  },
  'scene.patchMany': ({ store, chat, source, secondSource, sceneTarget }) => {
    const previousTranslationId = latestTranslation(store, source.id)!.id;
    return [
      {
        label: 'batch',
        state: 'multiple scene texts',
        chatStream: chat.id,
        arguments: {
          chatId: chat.id,
          items: [
            {
              ...sceneTarget(source.id, 'translation'),
              changes: [
                { oldText: '부두에 미라가 서 있었다', newText: '부두 끝에 미라가 서 있었다' },
              ],
            },
            {
              ...sceneTarget(secondSource.id, 'original'),
              changes: [{ oldText: 'old harbor', newText: 'quiet harbor' }],
            },
          ],
        },
        expectFrames: (after) => [
          {
            event: 'message',
            kind: 'job.completed',
            entityId: latestTranslation(after.store, source.id)!.id,
          },
          { event: 'message', kind: 'source.edited', entityId: secondSource.id },
        ],
        verify: () => {
          const saved = latestTranslation(store, source.id);
          if (
            !saved ||
            saved.id === previousTranslationId ||
            !saved.result?.text?.includes('부두 끝에 미라가 서 있었다')
          )
            throw new Error('scene.patchMany did not save a new translation job');
          if (!store.source(secondSource.id).text.includes('quiet harbor'))
            throw new Error('scene.patchMany did not update the second scene');
        },
      },
    ];
  },
  'scene.restore': ({ store, chat, source, sceneTarget }) => [
    {
      label: 'original',
      state: 'restored scene original text',
      chatStream: chat.id,
      arguments: {
        ...sceneTarget(source.id, 'original'),
        versionRevision: 0,
      },
      expectFrames: [{ event: 'message', kind: 'source.edited', entityId: source.id }],
      verify: () => {
        if (!store.source(source.id).text.includes('Earlier draft by the harbor.'))
          throw new Error('scene.restore did not restore version 0');
      },
    },
  ],
};

export function mcpWriteSampleProblems(
  operations: Record<string, McpAppOperation>,
  samples: Record<string, McpWriteSampleBuilder>,
  resolved?: Record<string, McpWriteSample[]>,
  liveExceptionOperations: ReadonlySet<string> = new Set()
): string[] {
  const problems: string[] = [];
  const writable = Object.entries(operations).filter(([, operation]) => !operation.readOnly);
  const writableNames = new Set(writable.map(([name]) => name));
  for (const name of liveExceptionOperations)
    if (!writableNames.has(name))
      problems.push(
        `Live exception listed for ${name}, which is not a non-read-only operation in MCP_APP_OPERATIONS`
      );
  for (const name of Object.keys(samples))
    if (!writableNames.has(name))
      problems.push(
        `Sample listed for ${name}, which is not a non-read-only operation in MCP_APP_OPERATIONS`
      );
  for (const [name, operation] of writable) {
    if (!Object.hasOwn(samples, name)) {
      problems.push(`Missing MCP write sample for ${name} in tests/fixtures/mcp-write-samples.ts`);
      continue;
    }
    const entries = resolved?.[name];
    if (!entries) continue;
    if (!entries.length) {
      problems.push(`${name}: provide at least one write sample`);
      continue;
    }
    const isExempt = liveExceptionOperations.has(name);
    for (const sample of entries) {
      const tag = sample.label ? `${name} (${sample.label})` : name;
      if (!sample.state.trim()) problems.push(`${tag}: declare the state this sample changes`);
      const hasFrames =
        typeof sample.expectFrames === 'function' ||
        (Array.isArray(sample.expectFrames) && sample.expectFrames.length > 0);
      if (isExempt && hasFrames)
        problems.push(`${tag}: remove ${name} from LIVE_EXCEPTIONS once it declares expectFrames`);
      else if (!isExempt && !hasFrames)
        problems.push(`${tag}: declare expectFrames naming the frame the screen subscribes to`);
    }
    if (operation.deletes === true) {
      if (entries.some((sample) => sample.deletes !== true))
        problems.push(`${name}: every sample of a deletes:true operation must set deletes: true`);
    } else if (Array.isArray(operation.deletes)) {
      for (const action of operation.deletes)
        if (
          !entries.some((sample) => sample.deletes === true && sample.arguments.action === action)
        )
          problems.push(`${name}: add a deletes:true sample for action ${action}`);
      const nonDeletingActions = (operation.actions ?? []).filter(
        (action) =>
          action !== 'read' &&
          !(Array.isArray(operation.deletes) && operation.deletes.includes(action))
      );
      for (const action of nonDeletingActions)
        if (
          !entries.some((sample) => sample.deletes !== true && sample.arguments.action === action)
        )
          problems.push(`${name}: add a non-deleting sample for action ${action}`);
    } else if (typeof operation.deletes === 'function') {
      const check = operation.deletes;
      const deleting = entries.filter((sample) => sample.deletes === true);
      const nonDeleting = entries.filter((sample) => sample.deletes !== true);
      if (!deleting.length)
        problems.push(`${name}: add at least one deletes:true sample for the deletes predicate`);
      if (!nonDeleting.length)
        problems.push(`${name}: add at least one non-deleting sample for the deletes predicate`);
      for (const sample of deleting)
        if (!check(sample.arguments))
          problems.push(
            `${name}: sample ${sample.label ?? 'deleting'} is marked deletes:true but operation.deletes returned false`
          );
      for (const sample of nonDeleting)
        if (check(sample.arguments))
          problems.push(
            `${name}: sample ${sample.label ?? 'non-deleting'} is not marked deletes:true but operation.deletes returned true`
          );
    } else if (entries.some((sample) => sample.deletes === true)) {
      problems.push(`${name}: sample marked deletes:true on an operation without deletes`);
    }
  }
  return problems;
}
