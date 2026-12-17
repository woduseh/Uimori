import { afterEach, expect, test } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { Store } from '../server/store.js';
import { BackupService } from '../server/db/backup-service.js';
import { restoreBackup } from '../server/db/restore-backup.js';
import { hasWorkspaceBackupMarker } from '../server/db/workspace-backup.js';
import { createApp } from '../server/app.js';
import { compileTranslationPrompt, translationInput } from '../core/auxiliary.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import type { BotTranslationGuide } from '../core/translation-guide.js';
import { readTranslationSelection } from '../server/execution/run-projections.js';
import { sourceTimeContext } from '../server/library/product-auxiliary.js';
import { promptWorkspace } from '../server/library/prompt-workspace.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';
import { buildMainProviderRequest, encodeMainPreview } from '../server/execution/main-request.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { retryRun } from '../server/execution/run-retry.js';
import {
  validateModelSnapshot,
  validateProviderSettingVersion,
} from '../server/providers/provider-archive.js';
import { DATABASE_SCHEMA_VERSION } from '../server/db/database-schema.js';
import type { Connection, Content, ModelPreset, PromptPreset } from '../core/product.js';

const firstScene = 'Golden LANTERN 아래 붉은 우산을 든 미라가 부두에서 기다렸다.';
const secondScene = '강물 위로 보라색우산이 천천히 떠내려갔다.';

const owned: { directory: string; store: Store }[] = [];
afterEach(() => {
  for (const { directory, store } of owned.splice(0)) {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function database(bytes?: Buffer) {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-horizon-'));
  const path = join(directory, 'app.sqlite');
  if (bytes) writeFileSync(path, bytes);
  const store = new Store(path);
  owned.push({ directory, store });
  return store;
}

test('a backup snapshot gains restore protection on download and offline recovery without changing the archive', async () => {
  const host = database();
  const bot = host.product.content(
    fixtureBotInput('Mira of the Pier', 'Lantern keeper')
  ) as Content;
  const chat = host.createChat('Lantern river', { botId: bot.id });
  completedSource(host, chat.id, firstScene);
  completedSource(host, chat.id, secondScene);

  const service = new BackupService(host, 'test', join(dirname(host.path), 'backups'));
  try {
    service.update({ enabled: false, hour: 3, minute: 0, retain: 1 });
    service.start();
    await service.settle();
    const status = await service.status();
    expect(status.error).toBeNull();
    const snap = status.backups[0]!;
    const folder = join(service.directory, snap.id);
    const file = join(folder, 'uimori.sqlite');
    const archiveBefore = readFileSync(file);

    const downloaded = database(await buffer(await service.download(snap.id)));
    const copy = await restoreBackup(folder, join(dirname(host.path), 'restored'));
    expect(copy.schema).toBe(DATABASE_SCHEMA_VERSION);
    const offline = new Store(copy.file);
    try {
      for (const store of [downloaded, offline]) {
        expect(hasWorkspaceBackupMarker(store.db)).toBe(true);
        store.recover();
        expect(hasWorkspaceBackupMarker(store.db)).toBe(false);
        expect(store.history(store.chats()[0]!.headRevision).map((entry) => entry.text)).toEqual([
          firstScene,
          secondScene,
        ]);
      }
    } finally {
      offline.close();
    }
    expect(readFileSync(file)).toEqual(archiveBefore);
  } finally {
    await service.close();
  }
});

test('stored presets, provider archives and model snapshots carrying legacy evaluationTools load without error, drop the field and keep writing requests identical', async () => {
  const store = database();
  const bot = store.product.content(
    fixtureBotInput('Mira of the Pier', 'Lantern keeper')
  ) as Content;
  const chat = store.createChat('Lantern river', { botId: bot.id });
  completedSource(store, chat.id, firstScene);

  const connection: Connection = {
    id: 'conn-horizon',
    revision: 1,
    title: 'Horizon OpenAI',
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.openai.com/v1',
    credentialRef: 'HORIZON_KEY',
    enabled: true,
    catalog: [],
    catalogError: null,
  };
  const baseModel = {
    revision: 1,
    connectionId: connection.id,
    modelId: 'gpt-6.2-astra',
    maxOutputTokens: 8192,
    temperature: null,
    capabilityProtocol: connection.protocol,
    enabled: true,
  };
  const legacyModelBody = {
    ...baseModel,
    id: 'model-legacy-eval',
    title: 'Horizon model with legacy evaluationTools',
    evaluationTools: {
      contextMode: 'preloaded',
      approvalReasoningMode: 'economized',
      metadataProfile: 'anthropic',
    },
  };
  const obsoleteModelBody = {
    ...baseModel,
    id: 'model-obsolete-eval',
    title: 'Horizon model with obsolete evaluationTools',
    evaluationTools: { contextMode: 'source-bound' },
  };
  const plainModelBody = {
    ...baseModel,
    id: 'model-plain',
    title: 'Horizon plain model',
  };
  const insert = store.db.prepare('INSERT INTO provider_settings VALUES(?,?,?,?)');
  insert.run('connection', connection.id, connection.revision, JSON.stringify(connection));
  for (const model of [legacyModelBody, obsoleteModelBody, plainModelBody])
    insert.run('model', model.id, model.revision, JSON.stringify(model));

  const listed = store.product.all('model') as ModelPreset[];
  expect(listed.map((item) => item.id)).toEqual([
    'model-legacy-eval',
    'model-obsolete-eval',
    'model-plain',
  ]);
  for (const item of listed) expect(item).not.toHaveProperty('evaluationTools');
  expect(store.product.stored('model', 'model-legacy-eval')).not.toHaveProperty('evaluationTools');
  expect(store.product.stored('model', 'model-obsolete-eval')).not.toHaveProperty(
    'evaluationTools'
  );

  for (const legacy of [legacyModelBody, obsoleteModelBody]) {
    expect(() =>
      validateProviderSettingVersion({
        kind: 'model',
        id: legacy.id,
        revision: legacy.revision,
        body: JSON.stringify(legacy),
      })
    ).not.toThrow();
    const validatedSnapshot = validateModelSnapshot({ ...legacy, connection });
    expect(validatedSnapshot).not.toHaveProperty('evaluationTools');
  }

  const legacySnapshot = store.product.modelSnapshot('model-legacy-eval', undefined, false);
  const plainSnapshot = store.product.modelSnapshot('model-plain', undefined, false);
  expect(legacySnapshot).not.toHaveProperty('evaluationTools');

  const latestChat = store.chat(chat.id);
  const baseProfile = store.product.snapshot(latestChat.id, 'inspect');
  const baseRunSnapshot = {
    chatId: latestChat.id,
    parentRevision: latestChat.headRevision,
    settingsRevision: latestChat.settingsRevision,
    settings: latestChat.settings,
    request: 'Continue from the pier.',
    history: store.history(latestChat.headRevision),
    resources: [],
    profile: {
      ...baseProfile,
      models: { ...baseProfile.models, main: plainSnapshot },
    },
  };
  const preparedPlain = await prepareNativeRisuRun(baseRunSnapshot, { preview: true });
  const preparedLegacy = await prepareNativeRisuRun(
    {
      ...baseRunSnapshot,
      profile: {
        ...baseRunSnapshot.profile,
        models: { ...baseRunSnapshot.profile.models, main: legacySnapshot },
      },
    },
    { preview: true }
  );
  const plainBuilt = buildMainProviderRequest(preparedPlain);
  const legacyBuilt = buildMainProviderRequest(preparedLegacy);
  expect(legacyBuilt.request.stable.tools.some((tool) => tool.name.startsWith('eval_'))).toBe(
    false
  );
  expect(JSON.stringify(encodeMainPreview(legacyBuilt.request, legacySnapshot).body)).toBe(
    JSON.stringify(encodeMainPreview(plainBuilt.request, plainSnapshot).body)
  );

  const candidateText = 'Candidate prose from legacy run.';
  const legacyRunId = 'run-legacy-rejudge';
  const legacyRunSnapshot = {
    ...baseRunSnapshot,
    profile: {
      ...baseRunSnapshot.profile,
      models: {
        ...baseRunSnapshot.profile.models,
        main: { ...legacySnapshot, evaluationTools: legacyModelBody.evaluationTools },
      },
    },
    mainJudgmentEnabled: true,
    mainJudgment: {
      response: candidateText,
      kind: 'refusal',
      sourceHash: 'legacy-source-hash',
    },
  };
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,partial_text,error,created_at,updated_at)
       VALUES(?,?,?,'failed',?,?,?,?,?,?,?,?)`
    )
    .run(
      legacyRunId,
      latestChat.id,
      latestChat.headRevision,
      'Continue from the pier.',
      JSON.stringify(legacyRunSnapshot),
      'legacy-request-key',
      '{}',
      candidateText,
      'JEV_UNAVAILABLE',
      now,
      now
    );
  const rejudged = retryRun(store, legacyRunId, 'horizon-rejudge', { judgmentOnly: true });
  expect(rejudged.created).toBe(true);
  const rawRecoveredRun = store.db
    .prepare('SELECT snapshot FROM runs WHERE id=?')
    .get(rejudged.run.id) as { snapshot: string };
  const recoveredSnapshot = JSON.parse(rawRecoveredRun.snapshot);
  expect(recoveredSnapshot.judgmentRecovery).toBe(true);
  expect(recoveredSnapshot.mainJudgment.response).toBe(candidateText);
  expect(recoveredSnapshot.profile.models.main).not.toHaveProperty('evaluationTools');

  const readRawModel = (id: string) =>
    JSON.parse(
      (
        store.db
          .prepare("SELECT body FROM provider_settings WHERE kind='model' AND id=?")
          .get(id) as { body: string }
      ).body
    );
  expect(readRawModel('model-legacy-eval')).toHaveProperty('evaluationTools');
  expect(readRawModel('model-obsolete-eval')).toHaveProperty('evaluationTools');
  expect(
    store.product.moveModel('model-legacy-eval', {
      targetId: 'model-obsolete-eval',
      position: 'after',
      expectedOrder: ['model-legacy-eval', 'model-obsolete-eval', 'model-plain'],
    })
  ).toEqual({ moved: true });
  expect(readRawModel('model-legacy-eval')).toMatchObject({ displayOrder: 1 });
  expect(readRawModel('model-legacy-eval')).not.toHaveProperty('evaluationTools');
  expect(readRawModel('model-obsolete-eval')).toMatchObject({ displayOrder: 0 });
  expect(readRawModel('model-obsolete-eval')).not.toHaveProperty('evaluationTools');

  const resaved = store.product.model(
    {
      title: 'Horizon model resaved',
      connectionId: connection.id,
      modelId: baseModel.modelId,
      maxOutputTokens: baseModel.maxOutputTokens,
      temperature: baseModel.temperature,
      enabled: true,
      expectedRevision: 1,
    },
    'model-legacy-eval'
  ) as ModelPreset;
  expect(resaved.revision).toBe(2);
  expect(resaved).not.toHaveProperty('evaluationTools');
  expect(readRawModel('model-legacy-eval')).not.toHaveProperty('evaluationTools');
});

test('reopening preserves legacy working prompt programs as preset references, options and library edits', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-horizon-prompts-'));
  const dbPath = join(directory, 'app.sqlite');
  const open = () => createApp({ dbPath, buildId: 'test', testMode: true });
  try {
    const first = await open();
    let prior: ReturnType<typeof promptWorkspace>;
    let initialPresetCount: number;
    let preset: PromptPreset;
    let legacyOoc: PromptPreset;
    try {
      prior = promptWorkspace(first.store);
      initialPresetCount = first.store.product.all('prompt-preset').length;
      const savedProgram = createDefaultRisuPrompt('MY SAVED INSTRUCTIONS');
      savedProgram.nativeRisuPreset.preset.customPromptTemplateToggle = 'tone=보존 문체=text';
      prior.main = {
        title: 'My saved writing prompt',
        program: savedProgram,
        values: { tone: 'KEEP_OPTION' },
      };
      prior.translation = {
        title: 'My saved translation',
        program: createDefaultRisuPrompt('MY TRANSLATION', 'translation'),
        values: {},
      };
      prior.revision = 17;
      first.store.db
        .prepare('UPDATE prompt_workspace SET body=? WHERE id=1')
        .run(JSON.stringify(prior));
      preset = first.store.product.promptPreset({
        title: 'Phēmē',
        role: 'main',
        program: createDefaultRisuPrompt('USER MODIFIED COPY'),
      });
      const legacyOocProgram = createDefaultRisuPrompt('USER SAVED LEGACY OOC INSTRUCTIONS');
      legacyOocProgram.nativeRisuPreset.preset.customPromptTemplateToggle =
        'pheme_session_mode=Session Mode=select=Roleplay,Novel,OOC';
      legacyOoc = first.store.product.promptPreset({
        title: 'Phēmē · OOC 검토',
        role: 'main',
        program: legacyOocProgram,
        values: { pheme_session_mode: '2' },
      });
    } finally {
      await first.close();
    }

    const reopened = await open();
    let migrated: ReturnType<typeof promptWorkspace>;
    try {
      migrated = promptWorkspace(reopened.store);
      expect(migrated).toMatchObject(prior);
      for (const role of ['main', 'translation'] as const) {
        expect(
          reopened.store.product.stored('prompt-preset', migrated[role].presetId!)
        ).toMatchObject({
          title: prior[role].title,
          role,
          program: prior[role].program,
          values: prior[role].values,
        });
      }
      expect(reopened.store.product.stored('prompt-preset', preset.id)).toEqual(preset);
      expect(reopened.store.product.stored('prompt-preset', legacyOoc.id)).toEqual(legacyOoc);
      expect(reopened.store.product.all('prompt-preset')).toHaveLength(initialPresetCount + 4);
    } finally {
      await reopened.close();
    }

    const again = await open();
    try {
      expect(promptWorkspace(again.store)).toEqual(migrated);
      expect(again.store.product.all('prompt-preset')).toHaveLength(initialPresetCount + 4);
    } finally {
      await again.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy BotTranslationGuide snapshots without sources remain compatible during translation prompt compilation', () => {
  const store = database();
  const bot = store.product.content(fixtureBotInput('구형 봇', '구형 봇 설명')) as Content;
  const chat = store.createChat('하위 호환 채팅', { botId: bot.id });
  const source = completedSource(store, chat.id, 'Legacy source line.');
  const legacyGuide: BotTranslationGuide = {
    botId: bot.id,
    botTitle: bot.title,
    botRevision: bot.revision,
    instructions: '기존 저장 지침',
    terms: [{ source: 'Mira', target: '미라' }],
  };
  const resolved = store.product.resolveJobPrompt(
    readTranslationSelection(store, source.runId!, {}),
    { translationGuide: legacyGuide }
  );
  const input = translationInput(
    source,
    sourceTimeContext(resolved, 'translation'),
    resolved,
    'source-only'
  );
  expect(input.context.translationGuide).toEqual(legacyGuide);
  const compiled = compileTranslationPrompt(input, resolved, 'Translate.')!;
  expect(
    compiled.messages
      .flatMap((message) => message.content)
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
  ).toContain('기존 저장 지침');
});
