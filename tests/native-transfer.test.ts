import { legacyResourceBundleFixture } from './fixtures/legacy-backup.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import type { Store } from '../server/store.js';
import { saveImportReceipt } from '../server/library/import-operations.js';
import {
  importResourceBundle as applyNativeTransfer,
  inspectBundle,
} from '../server/library/resource-bundle.js';
const prepareNativeTransfer = (input: { file: unknown }) => inspectBundle(input.file);
import { transferRoutes } from '../server/library/transfer-routes.js';
import { validateNativeTransfer } from '../core/native-transfer-validation.js';
import { type NativeTransferFile } from '../core/native-transfer.js';
import type {
  Content,
  ModelPreset,
  PromptPreset,
  SavedPromptCombination,
} from '../core/product.js';
import type { RisuContent } from '../core/risu-content.js';
import { promptWorkspace } from '../server/library/prompt-workspace.js';
import { resolvePackageModules } from '../server/library/package-features.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { readImage } from '../server/illustration/image-storage.js';
import { isNativeWorkContent, NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { asLegacyContent, nativeContent } from './fixtures/native-content.js';
import { createTestStore, reopenTestStore } from './fixtures/story.js';

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('No external calls in native transfer tests')
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});
function database() {
  const store = createTestStore();
  const app = Fastify();
  transferRoutes(app, store, () => {});
  onTestFinished(() => app.close());
  return { store, app };
}
function save(
  store: Store,
  kind: Content['kind'],
  title: string,
  part: Partial<RisuContent> = {},
  previous?: Content
): import('../core/product.js').LegacyRisuContent {
  const pkg = nativeContent(
    {
      ...part.nativeRisu?.card,
      name: title,
      creator_notes: '',
      description: part.body ?? `SYNTHETIC_BODY_${kind}: opaque original IDs stay unchanged`,
    },
    { images: part.images, portraitImageId: part.portraitImageId, modules: part.modules ?? [] },
    kind
  );
  return store.product.content(
    {
      kind,
      title,
      description: '',
      text: pkg.body,
      loading: 'pinned',
      relatedIds: [],
      package: pkg,
      ...(previous ? { expectedRevision: previous.revision } : {}),
    },
    previous?.id
  ) as import('../core/product.js').LegacyRisuContent;
}
function model(store: Store): ModelPreset {
  const connection = store.product.connection({
    title: 'Synthetic private connection',
    protocol: 'fixture-sse-v1',
    endpoint: 'http://127.0.0.1:49999/turn',
    credentialRef: 'NATIVE_TRANSFER_PRIVATE_CREDENTIAL',
    enabled: true,
  });
  return store.product.model({
    title: 'Synthetic private model',
    connectionId: connection.id,
    modelId: 'synthetic-model',
    maxOutputTokens: 1024,
    temperature: null,
  }) as ModelPreset;
}
function sourceFixture() {
  const { store, app } = database();
  const image = putImageBlob(store.product, {
    mime: 'image/png',
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  });
  const shared = save(store, 'module', 'Same name', {
    images: [
      {
        id: 'synthetic',
        title: 'Synthetic pixel',
        description: '',
        blobHash: image.hash,
        mime: image.mime,
        allowedUse: 'both',
      },
    ],
    portraitImageId: 'synthetic',
  });
  const middle = save(store, 'module', 'Same name', { modules: [{ id: shared.id, revision: 1 }] });
  const bot = save(store, 'bot', 'Same name', {
    modules: [
      { id: middle.id, revision: 1 },
      { id: shared.id, revision: 1 },
    ],
  });
  const persona = save(store, 'persona', 'Same name', {
    modules: [{ id: shared.id, revision: 1 }],
  });
  const newer = save(
    store,
    'module',
    'Same name',
    { ...shared.package, body: 'SYNTHETIC_LATEST_SHARED_BODY' },
    shared
  );
  model(store);
  const program = nativePrompt('SYNTHETIC_PROMPT_BODY', {
    customPromptTemplateToggle: 'tone=Tone=text',
  });
  const prompt = store.product.promptPreset({
    title: 'Same name',
    role: 'main',
    program,
    values: { tone: 'warm' },
  }) as PromptPreset;
  store.product.promptCombination({
    title: 'Current options',
    role: 'main',
    values: { tone: 'bold' },
    owner: { kind: 'preset', id: prompt.id },
    expectedRevision: 1,
  });
  store.product.save('prompt-combination', {
    title: 'Previous options',
    role: 'main',
    values: { old: 'old' },
    owner: { kind: 'preset', id: prompt.id },
    controls: [{ id: 'old', label: 'Old', type: 'text', default: null }],
  });
  const file = legacyResourceBundleFixture(store, [
    { kind: 'content', id: bot.id },
    { kind: 'content', id: persona.id },
    { kind: 'prompt-preset', id: prompt.id },
  ]);
  return { store, app, file, bot, persona, middle, shared: newer, prompt };
}
function request(file: NativeTransferFile, key = 'synthetic-import') {
  const prepared = prepareNativeTransfer({ file });
  return {
    file,
    digest: prepared.digest,
    idempotencyKey: key,
  };
}
function snapshot(store: Store) {
  return Object.fromEntries(
    ['versions', 'profiles', 'chats', 'image_blobs', 'library_hidden', 'import_operations'].map(
      (table) => [table, store.db.prepare(`SELECT * FROM ${table}`).all()]
    )
  );
}

test('NATIVE01 captures nested shared modules at their effective revision and preserves authored source refs', () => {
  const f = sourceFixture();
  const prepared = prepareNativeTransfer({ file: f.file });
  expect(prepared.summary).toMatchObject({ contents: 4, prompts: 1, combinations: 2, images: 1 });
  expect(prepared.modelRequirements).toEqual([]);
  expect(prepared.warnings).toMatchObject([{ code: 'COMBINATION_INACTIVE' }]);
  const bot = f.file.contents.find((entry) => entry.source.id === f.bot.id)!;
  const shared = f.file.contents.find((entry) => entry.source.id === f.shared.id)!;
  expect(asLegacyContent(bot.source).package!.modules![1].revision).toBe(2);
  expect(shared.source.revision).toBe(2);
  expect(bot.modules[1]).toBe(shared.key);
  expect(
    asLegacyContent(f.store.product.stored('content', f.bot.id)).package!.modules![1].revision
  ).toBe(1);
  expect(JSON.stringify(f.file)).not.toContain('NATIVE_TRANSFER_PRIVATE_CREDENTIAL');
  expect(JSON.stringify(f.file)).not.toContain('http://127.0.0.1:49999');
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

test('NATIVE02 prepare writes nothing; apply creates one identity graph without changing global selections', async () => {
  const source = sourceFixture(),
    target = database();
  const before = snapshot(target.store),
    workspace = promptWorkspace(target.store);
  const prepared = await target.app.inject({
    method: 'POST',
    url: '/api/native-transfers/prepare',
    payload: { file: source.file },
  });
  expect(prepared.statusCode).toBe(200);
  expect(snapshot(target.store)).toEqual(before);
  const response = await target.app.inject({
    method: 'POST',
    url: '/api/native-transfers/apply',
    payload: request(source.file),
  });
  expect(response.statusCode, response.body).toBe(200);
  const receipt = response.json();
  expect(receipt.items).toHaveLength(5);
  expect(new Set(receipt.items.map((item: any) => item.id)).size).toBe(5);
  expect(receipt.items.every((item: any) => item.revision === 1)).toBe(true);
  expect(promptWorkspace(target.store)).toEqual(workspace);
  expect(target.store.chats()).toEqual([]);
  expect(target.store.db.prepare('SELECT count(*) n FROM attempts').get()).toEqual({ n: 0 });
  const importedBot = receipt.items.find((item: any) => item.category === 'bot');
  const importedPersona = receipt.items.find((item: any) => item.category === 'persona');
  const graph = resolvePackageModules(target.store.product, [
    { id: importedBot.id, revision: 1, role: 'bot' },
    { id: importedPersona.id, revision: 1, role: 'persona' },
  ]);
  expect(graph.attachments.map((ref) => ref.role)).toEqual(['bot', 'module', 'module', 'persona']);
  const imageRef = graph.packages.flatMap((pkg) => pkg.images ?? [])[0];
  const image = readImage(target.store.db, imageRef.blobHash);
  expect(imageRef).toMatchObject({ id: 'synthetic', mime: 'image/webp' });
  expect(image.hash).not.toBe(source.file.images[0].hash);
  expect(image.hash).toBe(createHash('sha256').update(image.bytes).digest('hex'));
  expect(image.mime).toBe('image/webp');
  expect(receipt.summary).toMatchObject({ images: 1, imageBytes: image.bytes.length });
  expect(receipt.digest).not.toBe(prepared.json().digest);
  const bot = asLegacyContent(target.store.product.stored('content', importedBot.id));
  expect(bot.package!.modules![1].id).toBe(graph.attachments[2].id);
  const importedPrompt = receipt.items.find((item: any) => item.kind === 'prompt-preset');
  const prompt = target.store.product.stored('prompt-preset', importedPrompt.id);
  expect(prompt.program).not.toHaveProperty('collaboration');
  expect(prompt.values).toEqual({ tone: 'warm' });
  const combinations = target.store.product.all('prompt-combination') as SavedPromptCombination[];
  expect(combinations).toHaveLength(2);
  expect(
    combinations.every(
      (item) => item.owner?.kind === 'preset' && item.owner.id === importedPrompt.id
    )
  ).toBe(true);
  expect(combinations.find((item) => item.title === 'Previous options')!.controls).toEqual(
    source.file.prompts[0].combinations.find((item) => item.title === 'Previous options')!.controls
  );

  const original = String(
    target.store.db.prepare('SELECT result FROM import_operations').get()!.result
  );
  expect(original).not.toContain('SYNTHETIC_BODY');
  expect(original).not.toContain('SYNTHETIC_PROMPT_BODY');
  expect(original).not.toContain(source.file.images[0].base64);
  expect(target.store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const applied = snapshot(target.store);
  const retry = await target.app.inject({
    method: 'POST',
    url: '/api/native-transfers/apply',
    payload: request(source.file),
  });
  expect(retry.statusCode, retry.body).toBe(200);
  expect(retry.json()).toEqual({ ...receipt, created: false });
  expect(snapshot(target.store)).toEqual(applied);
  for (let index = 0; index < 260; index++)
    saveImportReceipt(target.store, `unrelated-${index}`, 'digest', { index });
  const late = await target.app.inject({
    method: 'POST',
    url: '/api/native-transfers/apply',
    payload: { ...request(source.file), digest: 'digest-reviewed-before-an-upgrade' },
  });
  expect(late.json()).toEqual({ ...receipt, created: false });
  expect(snapshot(target.store).versions).toEqual(applied.versions);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

test('a transfer retry succeeds only for the same file', async () => {
  const source = sourceFixture(),
    target = database();
  const command = request(source.file, 'same-file-only');
  const apply = (payload: Record<string, unknown>) =>
    target.app.inject({ method: 'POST', url: '/api/native-transfers/apply', payload });
  const first = await apply(command);
  expect(first.statusCode, first.body).toBe(200);
  const applied = snapshot(target.store).versions;
  const otherFile = structuredClone(source.file);
  otherFile.contents[0].source.title += ' edited';
  for (const payload of [
    { ...command, file: otherFile },
    { ...command, file: undefined },
  ])
    expect((await apply(payload)).statusCode).toBe(409);
  expect(snapshot(target.store).versions).toEqual(applied);
});

test('pre-existing UI file transfer receipt recovers with created false and rejects changed content', async () => {
  const source = sourceFixture(),
    target = database();
  const command = request(source.file, 'legacy-ui-file');
  const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const storedReceipt = {
    created: true,
    digest: command.digest,
    summary: { contents: 4, prompts: 1, combinations: 2, images: 1, imageBytes: 0 },
    items: [],
  };
  saveImportReceipt(
    target.store,
    `transfer:${command.idempotencyKey}`,
    sha({ file: sha(source.file), bindings: [] }),
    storedReceipt
  );
  const replay = await target.app.inject({
    method: 'POST',
    url: '/api/native-transfers/apply',
    payload: command,
  });
  expect(replay.statusCode, replay.body).toBe(200);
  expect(replay.json()).toEqual({ ...storedReceipt, created: false });
  expect(target.store.product.all('content')).toEqual([]);

  const otherFile = structuredClone(source.file);
  otherFile.contents[0].source.title += ' changed';
  const conflict = await target.app.inject({
    method: 'POST',
    url: '/api/native-transfers/apply',
    payload: { ...command, file: otherFile },
  });
  expect(conflict.statusCode).toBe(409);
});

test('NATIVE03 same installation IDs and duplicate names are copied; durable keys prevent duplicates across reopen', () => {
  const f = sourceFixture(),
    before = snapshot(f.store);
  const first = applyNativeTransfer(f.store, request(f.file));
  expect(
    first.items.some((item) => f.file.contents.some((source) => source.source.id === item.id))
  ).toBe(false);
  expect(f.store.db.prepare('SELECT * FROM versions WHERE id=?').all(f.bot.id)).toEqual(
    (before.versions as any[]).filter((row) => row.id === f.bot.id)
  );
  const applied = snapshot(f.store);
  const reopened = reopenTestStore(f.store);
  expect(applyNativeTransfer(reopened, request(f.file))).toEqual({ ...first, created: false });
  expect(snapshot(reopened)).toEqual(applied);
  const second = applyNativeTransfer(reopened, request(f.file, 'another-import'));
  expect(second.items.every((item) => !first.items.some((prior) => prior.id === item.id))).toBe(
    true
  );
  expect((snapshot(reopened).versions as any[]).length).toBeGreaterThan(
    (before.versions as any[]).length
  );
});

test('NATIVE04 legacy collaboration metadata is stripped on import, and stale digests write nothing', () => {
  const source = sourceFixture(),
    { store } = database();
  const legacyFile = structuredClone(source.file);
  (legacyFile.prompts[0].source.program as Record<string, unknown>).collaboration = {
    enabled: true,
    maxCalls: 8,
    sharedInstructions: 'Legacy advisor instructions',
    sharedControls: [],
    agents: [{ id: 'reviewer', title: 'Reviewer', model: { id: 'old-model' } }],
  };
  const body = request(legacyFile);
  const imported = applyNativeTransfer(store, body);
  const prompt = imported.items.find((item) => item.kind === 'prompt-preset')!;
  expect(store.product.stored('prompt-preset', prompt.id).program).not.toHaveProperty(
    'collaboration'
  );
  const after = snapshot(store);
  expect(() =>
    applyNativeTransfer(store, { ...body, digest: '0'.repeat(64), idempotencyKey: 'new-key' })
  ).toThrow('NATIVE_TRANSFER_DRAFT_CHANGED');
  expect(snapshot(store)).toEqual(after);
});

test('NATIVE05 a failure after creating dependencies rolls the whole apply back including images and organization', () => {
  const source = sourceFixture(),
    { store } = database(),
    before = snapshot(store);
  vi.spyOn(store.product, 'promptPreset').mockImplementation(() => {
    throw Object.assign(new Error('Synthetic disk failure'), { code: 'SQLITE_FULL' });
  });
  expect(() => applyNativeTransfer(store, request(source.file))).toThrow('Synthetic disk failure');
  expect(snapshot(store)).toEqual(before);
});

test.each([
  'cycle',
  'missing-module',
  'extra-entry',
  'foreign-combination',
  'unknown-field',
  'image-hash',
] as const)('NATIVE06 invalid graphs and metadata reject before any write: %s', async (variant) => {
  const source = sourceFixture(),
    { store, app } = database(),
    file = structuredClone(source.file),
    before = snapshot(store);
  const root = file.contents.find((item) => item.source.kind === 'bot')!;
  const rootSource = asLegacyContent(root.source);
  if (variant === 'cycle') {
    rootSource.package!.modules = [{ id: rootSource.id, revision: 1 }];
    root.modules = [root.key];
  } else if (variant === 'missing-module') root.modules[0] = 'missing';
  else if (variant === 'extra-entry')
    file.contents.push({
      ...structuredClone(root),
      key: 'extra',
      source: {
        ...rootSource,
        id: 'another-id',
        package: { ...rootSource.package!, id: 'another-id' },
      },
    });
  else if (variant === 'foreign-combination')
    file.prompts[0].combinations[0].owner = { kind: 'preset', id: 'foreign' };
  else if (variant === 'unknown-field')
    Object.assign(root.source, { credential: 'not-a-native-field' });
  else file.images[0].base64 = Buffer.from('not an image').toString('base64');
  expect(() => prepareNativeTransfer({ file })).toThrow();
  const body = {
    file,
    digest: createHash('sha256').update(JSON.stringify(file)).digest('hex'),
    idempotencyKey: 'invalid-file',
  };
  expect(() => applyNativeTransfer(store, body)).toThrow();
  const response = await app.inject({
    method: 'POST',
    url: '/api/native-transfers/apply',
    payload: body,
  });
  expect(response.statusCode, response.body).toBe(400);
  expect(snapshot(store)).toEqual(before);
});

test('NATIVE07 external related IDs are reported and preserved as origin while bundled links and opaque text are kept', () => {
  const f = sourceFixture(),
    { store } = database(),
    file = structuredClone(f.file);
  const root = file.contents.find((entry) => entry.source.kind === 'bot')!;
  const rootSource = asLegacyContent(root.source);
  rootSource.relatedIds = [f.persona.id, 'external-reference'];
  rootSource.text += ` ${f.persona.id} external-reference`;
  rootSource.package!.body = rootSource.text;
  rootSource.package!.nativeRisu.card.description = rootSource.text;
  const prepared = prepareNativeTransfer({ file });
  expect(prepared.warnings).toContainEqual(
    expect.objectContaining({ code: 'EXTERNAL_RELATED_IDS', key: root.key })
  );
  const receipt = applyNativeTransfer(store, request(file));
  const imported = asLegacyContent(
    store.product.stored('content', receipt.items.find((item) => item.key === root.key)!.id)
  );
  expect(imported.text).toBe(rootSource.text);
  expect(imported.relatedIds).toEqual([
    receipt.items.find((item) => item.category === 'persona')!.id,
  ]);
});

test('NATIVE10 prepare and core validation detach their output without editing the original file', () => {
  const source = sourceFixture(),
    before = structuredClone(source.file);
  const checked = validateNativeTransfer(source.file);
  checked.file.contents[0].source.title = 'Changed detached output';
  expect(source.file).toEqual(before);
  expect(prepareNativeTransfer({ file: source.file })).not.toHaveProperty('file');
});

test('NATIVE12 the native file uses the existing module depth limit before persistence', () => {
  const file: NativeTransferFile = {
    format: 'uimori-native-transfer',
    version: 1,
    roots: [{ kind: 'content', key: 'node-0' }],
    prompts: [],
    images: [],
    contents: Array.from({ length: 22 }, (_, index) => {
      const key = `node-${index}`,
        modules = index < 21 ? [`node-${index + 1}`] : [];
      return {
        key,
        modules,
        source: {
          id: key,
          revision: 1,
          kind: 'module',
          title: key,
          description: '',
          text: 'Synthetic depth',
          loading: 'pinned',
          relatedIds: [],
          package: nativeContent(
            { name: key, description: 'Synthetic depth' },
            {
              id: key,
              modules: modules.map((id) => ({ id, revision: 1 })),
            },
            'module'
          ),
        },
      };
    }),
  };
  expect(() => prepareNativeTransfer({ file })).toThrow('Package module dependency limit');
});

test('NATIVE13 legacy content with zero entities exports v1 byte-identically, while NativeWork and hybrid graphs export v2 and duplicate import remaps every UUID cleanly', () => {
  // 1. Legacy content with 0 entities exports strictly v1 without format or narrativeGraph keys
  const legacy = sourceFixture();
  expect(legacy.file.version).toBe(1);
  for (const entry of legacy.file.contents) {
    expect(Object.hasOwn(entry, 'narrativeGraph')).toBe(false);
    expect(Object.hasOwn(entry.source, 'format')).toBe(false);
  }

  // 2. NativeWork with 0 entities exports v2 cleanly and round-trips
  const { store: src } = database();
  const zeroEntityWork = src.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: 'Zero Entity Novel',
    description: 'Pure premise without entities',
    work: { ...createEmptyNativeWork('novel'), premiseMd: 'An empty shoreline.' },
  });
  const zeroBundle = legacyResourceBundleFixture(src, [{ kind: 'content', id: zeroEntityWork.id }]);
  expect(zeroBundle.version).toBe(2);
  expect(Object.hasOwn(zeroBundle.contents[0]!, 'narrativeGraph')).toBe(false);
  const { store: zeroDst } = database();
  const zeroReceipt = applyNativeTransfer(zeroDst, request(zeroBundle, 'zero-work-1'));
  const zeroImported = zeroDst.product.stored('content', zeroReceipt.items[0]!.id);
  expect(isNativeWorkContent(zeroImported)).toBe(true);
  if (isNativeWorkContent(zeroImported)) {
    expect(zeroImported.work.premiseMd).toBe('An empty shoreline.');
  }

  // 3. NativeWork WITH full narrative graph + images AND hybrid LegacyRisuContent + graph
  const imgBlob = putImageBlob(src.product, {
    mime: 'image/png',
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  });
  const richWork = src.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: 'Rich Native Work',
    description: 'With full graph',
    work: {
      ...createEmptyNativeWork('novel'),
      premiseMd: `Intro ![img](/api/package-image-blobs/${imgBlob.hash})`,
      worldMd: 'Harbor city',
      images: [
        {
          id: 'hero-img',
          title: 'Hero portrait',
          description: '',
          blobHash: imgBlob.hash,
          mime: imgBlob.mime,
          allowedUse: 'both',
        },
      ],
      portraitImageId: 'hero-img',
    },
  });
  const e1 = createEntity(src, richWork.id, {
    slug: 'hero',
    kind: 'character',
    name: '세린',
    summaryMd: `Keeper ![ref](/api/package-image-blobs/${imgBlob.hash})`,
    projection: {
      illustration: { referenceImageId: 'hero-img' },
      storyUi: { assetAliases: [{ alias: 'serin', imageId: 'hero-img' }] },
    },
  }).entity;
  const e2 = createEntity(src, richWork.id, {
    slug: 'harbor',
    kind: 'location',
    name: '등대항',
  }).entity;
  const e3 = createEntity(src, richWork.id, {
    slug: 'rival',
    kind: 'character',
    name: '도한',
  }).entity;
  const ep = createEpistemic(src, richWork.id, {
    slug: 'oath',
    subjectEntityId: e1.id,
    title: '비밀 맹세',
    truthMd: '등대의 열쇠를 숨겼다.',
  }).epistemic;
  upsertEpistemicHolder(src, richWork.id, ep.id, e1.id, {
    state: 'knows',
    perceivedMd: '직접 숨겼다.',
  });
  upsertEpistemicHolder(src, richWork.id, ep.id, e3.id, {
    state: 'suspects',
    perceivedMd: '수상하다고 느낀다.',
  });
  const rel = createRelation(src, richWork.id, {
    fromEntityId: e1.id,
    toEntityId: e3.id,
    relationKind: 'secret-rival',
    visibility: 'known-by',
    epistemicId: ep.id,
  }).relation;
  const seed = createVoiceSeed(src, richWork.id, {
    entityId: e1.id,
    partnerIds: [e3.id],
    visibility: { kind: 'requires-secret', secretId: ep.id },
    textMd: '"열쇠 얘기는 꺼내지 마."',
  }).voiceSeed;
  const latestWork = src.product.stored('content', richWork.id);
  expect(isNativeWorkContent(latestWork)).toBe(true);
  if (!isNativeWorkContent(latestWork)) throw new Error('expected native work');
  src.product.content(
    {
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: latestWork.title,
      description: latestWork.description,
      expectedRevision: latestWork.revision,
      work: {
        ...latestWork.work,
        defaultCastIds: [e1.id, e3.id],
        defaultLocationId: e2.id,
        protagonistIds: [e1.id],
        defaultPolicy: {
          ...latestWork.work.defaultPolicy,
          perspective: {
            ...latestWork.work.defaultPolicy.perspective,
            focalEntityId: e1.id,
          },
        },
        openings: [
          {
            id: 'open-1',
            title: '첫 장면',
            textMd: '안개가 밀려왔다.',
            staging: {
              focalEntityId: e1.id,
              presentIds: [e1.id, e3.id],
              locationId: e2.id,
              situationTags: ['fog'],
            },
          },
        ],
      },
    },
    richWork.id
  );

  // Hybrid legacy bot with entities
  const hybridBot = save(src, 'bot', 'Hybrid Risu Bot');
  createEntity(src, hybridBot.id, {
    slug: 'hybrid-ent',
    kind: 'character',
    name: '하이브리드 인물',
  });

  const bundle = legacyResourceBundleFixture(src, [
    { kind: 'content', id: richWork.id },
    { kind: 'content', id: hybridBot.id },
  ]);
  expect(bundle.version).toBe(2);

  // 4. Import the EXACT SAME bundle TWICE into one destination DB (duplicate import UUID remap!)
  const { store: dst } = database();
  const first = applyNativeTransfer(dst, request(bundle, 'dup-import-1'));
  const second = applyNativeTransfer(dst, request(bundle, 'dup-import-2'));
  expect(first.created).toBe(true);
  expect(second.created).toBe(true);

  const firstRichId = first.items.find((i) => i.title === 'Rich Native Work')!.id;
  const secondRichId = second.items.find((i) => i.title === 'Rich Native Work')!.id;
  expect(firstRichId).not.toBe(secondRichId);
  expect(firstRichId).not.toBe(richWork.id);

  for (const importedId of [firstRichId, secondRichId]) {
    const importedWork = dst.product.stored('content', importedId);
    expect(isNativeWorkContent(importedWork)).toBe(true);
    if (!isNativeWorkContent(importedWork)) continue;
    const g = readNarrativeGraph(dst.db, importedId);
    expect(g.entities).toHaveLength(3);
    expect(g.relations).toHaveLength(1);
    expect(g.voiceSeeds).toHaveLength(1);
    expect(g.epistemics).toHaveLength(1);
    expect(g.epistemics[0]!.holders).toHaveLength(2);

    const gHero = g.entities.find((x) => x.slug === 'hero')!;
    const gHarbor = g.entities.find((x) => x.slug === 'harbor')!;
    const gRival = g.entities.find((x) => x.slug === 'rival')!;
    const gEp = g.epistemics[0]!;
    const gRel = g.relations[0]!;
    const gSeed = g.voiceSeeds[0]!;

    // Fresh UUIDs disjoint from source IDs
    expect(gHero.id).not.toBe(e1.id);
    expect(gHarbor.id).not.toBe(e2.id);
    expect(gRival.id).not.toBe(e3.id);
    expect(gEp.id).not.toBe(ep.id);
    expect(gRel.id).not.toBe(rel.id);
    expect(gSeed.id).not.toBe(seed.id);

    // Every internal graph reference AND every NativeWork entity ref remapped consistently!
    expect(gEp.subjectEntityId).toBe(gHero.id);
    expect(gEp.holders.map((h) => h.holderEntityId).sort()).toEqual([gHero.id, gRival.id].sort());
    expect(gRel.fromEntityId).toBe(gHero.id);
    expect(gRel.toEntityId).toBe(gRival.id);
    expect(gRel.epistemicId).toBe(gEp.id);
    expect(gSeed.entityId).toBe(gHero.id);
    expect(gSeed.partnerIds).toEqual([gRival.id]);
    expect(gSeed.visibility).toEqual({ kind: 'requires-secret', secretId: gEp.id });

    expect(importedWork.work.defaultCastIds).toEqual([gHero.id, gRival.id]);
    expect(importedWork.work.defaultLocationId).toBe(gHarbor.id);
    expect(importedWork.work.protagonistIds).toEqual([gHero.id]);
    expect(importedWork.work.defaultPolicy.perspective.focalEntityId).toBe(gHero.id);
    expect(importedWork.work.openings[0]!.staging).toEqual({
      focalEntityId: gHero.id,
      presentIds: [gHero.id, gRival.id],
      locationId: gHarbor.id,
      situationTags: ['fog'],
    });
    expect(readImage(dst.db, importedWork.work.images[0]!.blobHash).bytes.length).toBeGreaterThan(
      0
    );
  }

  // Verify the two duplicate imports also got completely disjoint graph UUIDs from EACH OTHER
  const g1 = readNarrativeGraph(dst.db, firstRichId);
  const g2 = readNarrativeGraph(dst.db, secondRichId);
  const ids1 = new Set([
    ...g1.entities.map((x) => x.id),
    ...g1.relations.map((x) => x.id),
    ...g1.voiceSeeds.map((x) => x.id),
    ...g1.epistemics.map((x) => x.id),
  ]);
  for (const id of [
    ...g2.entities.map((x) => x.id),
    ...g2.relations.map((x) => x.id),
    ...g2.voiceSeeds.map((x) => x.id),
    ...g2.epistemics.map((x) => x.id),
  ]) {
    expect(ids1.has(id)).toBe(false);
  }

  // Hybrid Risu bot also retained its entity across both imports
  const hybrid1 = readNarrativeGraph(
    dst.db,
    first.items.find((i) => i.title === 'Hybrid Risu Bot')!.id
  );
  const hybrid2 = readNarrativeGraph(
    dst.db,
    second.items.find((i) => i.title === 'Hybrid Risu Bot')!.id
  );
  expect(hybrid1.entities).toHaveLength(1);
  expect(hybrid2.entities).toHaveLength(1);
  expect(hybrid1.entities[0]!.id).not.toBe(hybrid2.entities[0]!.id);
});
