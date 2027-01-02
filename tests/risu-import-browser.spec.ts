import { expect, test } from '@playwright/test';
import { buffer } from 'node:stream/consumers';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import type { RisuImportApply, RisuImportResult } from '../core/risu-import.js';
import { nativeArchiveStream } from '../server/library/native-transfer-archive-codec.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { navigationAction, visibleNavigation } from './ui-navigation.js';

function textChunk(key: string, value: string) {
  const payload = Buffer.concat([Buffer.from(`${key}\0`), Buffer.from(value)]);
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length);
  chunk.write('tEXt', 4);
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

async function personaPng(name: string) {
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#356789' } })
    .png()
    .toBuffer();
  const data = { name, personaPrompt: '도시의 기록을 모으는 여행자', note: '구분용 메모' };
  return {
    name: `${name}_export.png`,
    mimeType: 'image/png',
    buffer: Buffer.concat([
      png.subarray(0, -12),
      textChunk('persona', Buffer.from(JSON.stringify(data)).toString('base64')),
      png.subarray(-12),
    ]),
  };
}

function card(title: string) {
  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: title,
      description: 'Synthetic reusable setting',
      first_mes: 'A synthetic opening.',
      character_book: {
        entries: [{ name: 'World', content: 'The sky is green.', constant: true, enabled: true }],
      },
    },
  };
}

function charx(document: unknown) {
  const name = Buffer.from('card.json');
  const bytes = Buffer.from(JSON.stringify(document));
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(20, 4);
  header.writeUInt32LE(crc32(bytes), 14);
  header.writeUInt32LE(bytes.length, 18);
  header.writeUInt32LE(bytes.length, 22);
  header.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc32(bytes), 16);
  central.writeUInt32LE(bytes.length, 20);
  central.writeUInt32LE(bytes.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(header.length + name.length + bytes.length, 16);
  return Buffer.concat([header, name, bytes, central, name, end]);
}

for (const withPresetControl of [false, true]) {
  test(`RISUOPTIONS package toggles can be fixed and staged ${withPresetControl ? 'alongside' : 'without'} preset controls`, async ({
    page,
    request,
  }) => {
    const title = `무대 연출 ${crypto.randomUUID()}`;
    const bot = fixtureBotInput(title, '공연장에서 만나는 이야기');
    bot.package.nativeRisu.module = {
      name: 'Stage',
      customModuleToggle: [
        '=화면=group',
        'stage=무대 합성 스틸=select=켜기,접기',
        ...(withPresetControl ? ['tone=중복 토글'] : []),
        '==groupEnd',
      ].join('\n'),
    };
    const created = await request.post('/api/content', { data: bot });
    expect(created.ok(), await created.text()).toBe(true);
    const preset = await request.post('/api/prompt-presets', {
      data: {
        title,
        role: 'main',
        program: nativePrompt('무대 연출', {
          customPromptTemplateToggle: withPresetControl
            ? '=연출=group\n=분위기 선택 안내=caption\ntone=분위기=select=평온,긴장\n==groupEnd'
            : '',
        }),
        values: {},
      },
    });
    expect(preset.ok(), await preset.text()).toBe(true);
    const chat = await request.post('/api/chats', {
      data: { title, botId: (await created.json()).id },
    });
    expect(chat.ok(), await chat.text()).toBe(true);
    const { id } = await chat.json();
    const path = `/api/chats/${id}`;
    const profile = await (await request.get(`${path}/profile`)).json();
    const pinned = await request.put(`${path}/profile`, {
      data: {
        expectedRevision: profile.revision,
        pinned: { mainPromptPresetId: (await preset.json()).id },
      },
    });
    expect(pinned.ok(), await pinned.text()).toBe(true);

    await page.goto(`/?chat=${id}`);
    await page.getByLabel('입력창 더보기', { exact: true }).click();
    await page.getByRole('button', { name: '창작 옵션', exact: true }).click();
    const options = page.getByRole('region', { name: '창작 옵션 값' });
    await expect(options.locator('.chat-option-group-name')).toHaveText(
      withPresetControl ? ['연출', '화면'] : ['화면']
    );
    if (withPresetControl) {
      await options.getByText('연출', { exact: true }).click();
      await expect(options.getByText('분위기 선택 안내')).toBeVisible();
      await expect(options.getByText('분위기', { exact: true })).toBeVisible();
      await expect(options.getByText('중복 토글')).toHaveCount(0);
    }
    await options.getByText('화면', { exact: true }).click();
    await options.getByRole('button', { name: '무대 합성 스틸 개별 지정' }).click();
    const stage = options.getByRole('combobox', { name: '무대 합성 스틸' });
    await stage.selectOption({ label: '접기' });
    if (withPresetControl) {
      const original = await (await request.get(`${path}/options`)).json();
      const remote = await request.post(`${path}/options/fixed`, {
        data: { binding: original.binding, values: { tone: '1' } },
      });
      expect(remote.ok(), await remote.text()).toBe(true);
      const conflict = page.waitForResponse(`**${path}/options/fixed`);
      await page.getByRole('button', { name: '채팅 고정 옵션 저장' }).click();
      const rejected = await conflict;
      expect(rejected.request().postDataJSON().expectedRevision).toBe(original.revision);
      expect(rejected.status()).toBe(409);
      await expect(
        page.getByText('최신 옵션을 불러왔어요. 값을 확인하고 다시 저장해 주세요.')
      ).toBeVisible();
      await expect(stage.locator('option:checked')).toHaveText('접기');
      expect((await (await request.get(`${path}/options`)).json()).fixedValues).toEqual({
        tone: '1',
      });
    }
    const fixed = page.waitForResponse(`**${path}/options/fixed`);
    await page.getByRole('button', { name: '채팅 고정 옵션 저장' }).click();
    expect((await (await fixed).json()).fixedValues).toEqual({
      stage: '1',
      ...(withPresetControl && { tone: '1' }),
    });

    await expect(page.getByRole('radio', { name: '다음 1회만' })).toHaveCount(0);
    const currentOptions = await (await request.get(`${path}/options`)).json();
    const staged = await request.post(`${path}/options/oneoff`, {
      data: {
        operationId: crypto.randomUUID(),
        expectedRevision: currentOptions.revision,
        binding: currentOptions.binding,
        values: { stage: '0' },
      },
    });
    expect(staged.ok(), await staged.text()).toBe(true);
    await page.reload();
    await page.getByLabel('입력창 더보기', { exact: true }).click();
    await page.getByRole('button', { name: '창작 옵션', exact: true }).click();
    const pending = page.getByRole('region', { name: '1회 옵션 예약' });
    await expect(pending).toBeVisible();
    await expect(pending.locator('dt')).toHaveText('무대 합성 스틸');
    await expect(pending.locator('dd')).toHaveText('켜기');
    await pending.getByRole('button', { name: '예약 취소' }).click();
    await expect(pending).toHaveCount(0);
    if (withPresetControl) {
      await page.getByRole('button', { name: '고정 옵션 모두 해제' }).click();
      const confirm = page.getByRole('alertdialog', { name: '고정 옵션을 모두 해제할까요?' });
      await expect(confirm).toBeVisible();
      const refreshed = page.waitForResponse(`**${path}/options`);
      const other = await request.post(`${path}/options/fixed`, {
        data: { binding: currentOptions.binding, values: { tone: '0' } },
      });
      expect(other.ok()).toBe(true);
      const saved = await other.json();
      expect((await (await refreshed).json()).revision).toBe(saved.revision);
      const clear = page.waitForResponse(`**${path}/options/fixed`);
      await confirm.getByRole('button', { name: '고정 옵션 모두 해제' }).click();
      expect((await clear).status()).toBe(409);
      expect((await (await request.get(`${path}/options`)).json()).fixedValues).toEqual({
        tone: '0',
      });
    }
  });
}

test('RISUKINDUI02 failed kind changes preserve review and uncertain saves keep the exact request across tabs', async ({
  page,
  request,
}) => {
  const title = `RISUKINDUI02 ${Date.now()}`;
  let rejectKind = false;
  const kindChanges: object[] = [];
  await page.route('**/api/risu-imports/prepare', async (route) => {
    const payload = route.request().postDataJSON();
    if (payload.kind) kindChanges.push(payload);
    if (rejectKind)
      await route.fulfill({ status: 400, json: { error: 'Synthetic conversion failure' } });
    else await route.continue();
  });
  const submissions: RisuImportApply[] = [];
  let saved: RisuImportResult | undefined;
  await page.route('**/api/risu-imports/apply', async (route) => {
    submissions.push(route.request().postDataJSON() as RisuImportApply);
    const response = await route.fetch();
    expect(response.ok(), await response.text()).toBe(true);
    saved = (await response.json()) as RisuImportResult;
    if (submissions.length === 1)
      await route.fulfill({ status: 503, json: { error: 'Synthetic lost response' } });
    else await route.fulfill({ response });
  });
  await page.goto('/');
  await navigationAction(page, '서재');
  const trigger = page.getByRole('button', { name: '자료 가져오기', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '자료 가져오기', exact: true });
  const initialKind = dialog.getByRole('combobox', { name: '가져올 자료 종류', exact: true });
  await expect(initialKind).toHaveValue('');
  await dialog.getByLabel('Risu 파일 선택', { exact: true }).setInputFiles({
    name: 'synthetic.charx',
    mimeType: 'application/zip',
    buffer: charx(card(title)),
  });
  await expect(dialog.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await dialog.getByText('로어 미리보기 (1개)', { exact: true }).click();
  await dialog.locator('.risu-import-lore-entry > summary').click();
  await expect(dialog.getByText('The sky is green.', { exact: true })).toBeVisible();
  await expect(
    dialog.getByRole('checkbox', { name: '가져온 뒤 새 채팅도 만들기' })
  ).not.toBeChecked();
  const revealKind = async () => dialog.getByRole('combobox', { name: '자료 종류', exact: true });
  rejectKind = true;
  await (await revealKind()).selectOption('module');
  await expect(dialog.getByRole('alert')).toContainText('자료 종류는 유지했어요');
  await expect(await revealKind()).toHaveValue('');
  await expect(dialog.getByText('The sky is green.', { exact: true })).toBeVisible();
  rejectKind = false;
  await (await revealKind()).selectOption('module');
  await expect(await revealKind()).toHaveValue('module');
  await expect(dialog.locator('.risu-import-memory')).toHaveCount(0);
  await (await revealKind()).selectOption('bot');
  await expect(await revealKind()).toHaveValue('bot');
  await dialog.getByText('로어 미리보기 (1개)', { exact: true }).click();
  await dialog.locator('.risu-import-lore-entry > summary').click();
  await expect(dialog.getByText('The sky is green.', { exact: true })).toBeVisible();
  await dialog.getByRole('checkbox', { name: '가져온 뒤 새 채팅도 만들기' }).check();
  await dialog.getByRole('button', { name: '가져오고 새 채팅 열기', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '같은 요청으로 다시 확인' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '가져오지 않고 닫기' })).toBeDisabled();
  await expect(await revealKind()).toBeDisabled();
  await expect(dialog.getByLabel('Risu 파일 선택', { exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: '자료 가져오기 닫기', exact: true }).click();
  await page.getByTestId('library-panel').getByRole('tab', { name: '모듈', exact: true }).click();
  await trigger.click();
  await expect(await revealKind()).toHaveValue('bot');
  await expect(await revealKind()).toBeDisabled();
  await dialog.getByRole('button', { name: '같은 요청으로 다시 확인' }).click();
  await expect(dialog).not.toBeVisible();
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toEqual(submissions[0]);
  expect(submissions[0]).toMatchObject({ kind: 'bot' });
  expect(submissions[0].preparedId).toBeTruthy();
  expect(submissions[0]).not.toHaveProperty('source');
  expect(kindChanges).toEqual(
    ['module', 'module', 'bot'].map((kind) => ({
      kind,
      preparedId: submissions[0].preparedId,
    }))
  );
  expect(submissions[0]).not.toHaveProperty('memoryIds');
  expect(saved?.chat).toBeTruthy();
  const chats = (await (await request.get('/api/chats')).json()) as { id: string }[];
  expect(chats.filter((chat) => chat.id === saved?.chat?.id)).toHaveLength(1);
});
test('RISUKINDUI03 a changed draft answered after an uncertain save lets the file be chosen again', async ({
  page,
}) => {
  const title = `RISUKINDUI03 ${Date.now()}`;
  const submissions: RisuImportApply[] = [];
  await page.route('**/api/risu-imports/apply', async (route) => {
    submissions.push(route.request().postDataJSON() as RisuImportApply);
    if (submissions.length === 1)
      await route.fulfill({ status: 503, json: { error: 'Synthetic lost response' } });
    else await route.fulfill({ status: 409, json: { code: 'RISU_IMPORT_DRAFT_CHANGED' } });
  });
  await page.goto('/');
  await navigationAction(page, '서재');
  await page.getByRole('button', { name: '자료 가져오기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '자료 가져오기', exact: true });
  const file = dialog.getByLabel('Risu 파일 선택', { exact: true });
  await file.setInputFiles({
    name: 'synthetic.charx',
    mimeType: 'application/zip',
    buffer: charx(card(title)),
  });
  await expect(dialog.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '봇 가져오기', exact: true }).click();
  const recheck = dialog.getByRole('button', { name: '같은 요청으로 다시 확인' });
  await expect(recheck).toBeVisible();
  await expect(file).toBeDisabled();
  await recheck.click();
  await expect(dialog.getByRole('alert')).toContainText(
    '확인한 파일이 달라졌어요. 파일을 다시 선택해 주세요.'
  );
  await expect(recheck).toHaveCount(0);
  await expect(file).toBeEnabled();
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toEqual(submissions[0]);
});

test('RISUFORMATUI01 imports a v3 png with a reviewed preparation', async ({ page, request }) => {
  const title = `v3 png ${crypto.randomUUID()}`;
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#356789' } })
    .png()
    .toBuffer();
  const document = {
    ...card(title),
    data: {
      ...card(title).data,
      assets: [{ name: 'main', type: 'icon', ext: 'png', uri: 'ccdefault:' }],
    },
  };
  await page.goto('/');
  await navigationAction(page, '서재');
  await page.getByRole('button', { name: '자료 가져오기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '자료 가져오기', exact: true });
  const preparation = page.waitForResponse((response) =>
    response.url().endsWith('/api/risu-imports/prepare')
  );
  await dialog.getByLabel('Risu 파일 선택', { exact: true }).setInputFiles({
    name: 'fixture.png',
    mimeType: 'image/png',
    buffer: Buffer.concat([
      png.subarray(0, -12),
      textChunk('ccv3', Buffer.from(JSON.stringify(document)).toString('base64')),
      png.subarray(-12),
    ]),
  });
  const preview = await (await preparation).json();
  expect(preview.summary.images).toBe(1);
  await expect(dialog.getByRole('heading', { name: title, exact: true })).toBeVisible();
  const registered = page.waitForResponse((response) =>
    response.url().endsWith('/api/risu-imports/apply')
  );
  await dialog.getByRole('button', { name: '봇 가져오기', exact: true }).click();
  const response = await registered;
  expect(response.ok(), await response.text()).toBe(true);
  expect(response.request().postDataJSON().preparedId).toBe(preview.preparedId);
  const result = await response.json();
  const content = await (
    await request.get(
      `/api/content/${result.receipt.items.find((item: { root: boolean }) => item.root).id}`
    )
  ).json();
  expect(content.package.images).toHaveLength(1);
  expect(content.package.nativeRisu.card.assets[0]).toMatchObject({ name: 'main', type: 'icon' });
  expect(
    (await request.get(`/api/package-image-blobs/${content.package.images[0].blobHash}`)).ok()
  ).toBe(true);
});

test('Risu persona PNG has a fixed role and stores a private note, profile and portrait', async ({
  page,
  request,
}) => {
  const title = `기록가 ${crypto.randomUUID()}`;
  await page.goto('/');
  await navigationAction(page, '서재');
  await page.getByRole('button', { name: '자료 가져오기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '자료 가져오기', exact: true });
  const file = dialog.getByLabel('Risu 파일 선택', { exact: true });
  await file.setInputFiles(await personaPng(title));
  await expect(dialog.getByRole('heading', { name: title, exact: true })).toBeVisible();
  const kind = dialog.getByRole('combobox', { name: '자료 종류', exact: true });
  await expect(kind).toHaveValue('persona');
  await expect(kind).toBeDisabled();
  await expect(dialog).toContainText('구분 메모는 집필 모델에 보내지 않아요');
  await expect(dialog.getByRole('checkbox', { name: '가져온 뒤 새 채팅도 만들기' })).toHaveCount(0);
  const registered = page.waitForResponse('**/api/risu-imports/apply');
  await dialog.getByRole('button', { name: '페르소나 가져오기', exact: true }).click();
  const result = (await (await registered).json()) as RisuImportResult;
  expect(result.chat).toBeNull();
  const content = await (await request.get(`/api/content/${result.receipt.items[0]!.id}`)).json();
  expect(content).toMatchObject({
    title,
    description: '',
    kind: 'persona',
    format: 'native-persona-v1',
    persona: { note: '구분용 메모', profileMd: '도시의 기록을 모으는 여행자' },
  });
  expect(content.persona.images).toHaveLength(1);
  expect(content.persona.portraitImageId).toBe(content.persona.images[0].id);
});

test('Failed mixed review discards staged Risu files and preserves the previous choice', async ({
  page,
}) => {
  await page.goto('/');
  await navigationAction(page, '서재');
  await page.getByRole('button', { name: '자료 가져오기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '자료 가져오기', exact: true });
  const file = dialog.getByLabel('Risu 파일 선택', { exact: true });
  const prior = `단순 카드 ${crypto.randomUUID()}`;
  await file.setInputFiles({
    name: 'card.uimori.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ name: prior, description: '평면 카드' })),
  });
  await expect(dialog.getByRole('heading', { name: prior, exact: true })).toBeVisible();
  await dialog.getByRole('combobox', { name: '자료 종류', exact: true }).selectOption('persona');
  await expect(dialog).toContainText('원본 카드를 보관하세요');
  const prepared = page.waitForResponse('**/api/risu-imports/prepare');
  const discarded = page.waitForRequest('**/api/risu-imports/discard');
  await file.setInputFiles([
    await personaPng('임시 페르소나'),
    { name: 'bad.uimori.json', mimeType: 'application/json', buffer: Buffer.from('{') },
  ]);
  await expect(dialog.getByRole('alert')).toContainText('앞서 확인한 파일은 유지했어요.');
  const { preparedId } = await (await prepared).json();
  expect(preparedId).toBeTruthy();
  expect((await discarded).postDataJSON()).toEqual({ preparedId });
  await expect(dialog.getByRole('heading', { name: prior, exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '가져오지 않고 닫기', exact: true }).click();
});

test('RISUBUNDLEUI01 imports a multi-file Risu bot+module+preset set into a wired chat and imports risuChat JSON history', async ({
  page,
  request,
}) => {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const botTitle = `세트봇 ${stamp}`;
  const moduleTitle = `세트모듈 ${stamp}`;
  const presetTitle = `세트프리셋 ${stamp}`;
  const personaTitle = `세트페르소나 ${stamp}`;
  const backupPreset = (title: string) => ({
    format: 'uimori-native-transfer',
    version: 1,
    roots: [{ kind: 'prompt-preset', key: 'preset' }],
    contents: [],
    prompts: [
      {
        key: 'preset',
        combinations: [],
        source: {
          id: 'preset',
          revision: 1,
          role: 'main',
          title,
          values: {},
          program: nativePrompt(),
        },
      },
    ],
    images: [],
  });
  const archive = await buffer(
    nativeArchiveStream([
      {
        name: 'manifest.json',
        read: () =>
          Buffer.from(
            JSON.stringify({
              format: 'uimori-archive',
              version: 1,
              kind: 'resources',
              images: [],
              resources: backupPreset(`복원 ${stamp}`),
            })
          ),
      },
    ])
  );

  await page.goto('/');
  await navigationAction(page, '서재');
  await page.getByRole('button', { name: '자료 가져오기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '자료 가져오기', exact: true });

  await dialog.getByLabel('Risu 파일 선택', { exact: true }).setInputFiles([
    {
      name: 'bundle-bot.charx',
      mimeType: 'application/zip',
      buffer: charx(card(botTitle)),
    },
    {
      name: 'extra-bot.charx',
      mimeType: 'application/zip',
      buffer: charx(card(`후보봇 ${stamp}`)),
    },
    await personaPng(personaTitle),
    await personaPng(`후보페르소나 ${stamp}`),
    {
      name: 'extra-preset.uimori.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          name: `후보프리셋 ${stamp}`,
          promptTemplate: [{ type: 'plain', role: 'system', text: 'A second choice.' }],
        })
      ),
    },
    {
      name: 'bundle-module.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          type: 'risuModule',
          module: {
            name: moduleTitle,
            description: '상태창 보조 모듈',
            lorebook: [{ comment: '모듈로어', content: '모듈 규칙', alwaysActive: true }],
          },
        })
      ),
    },
    {
      name: 'bundle-preset.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          name: presetTitle,
          promptTemplate: [{ type: 'plain', role: 'system', text: 'Keep tone consistent.' }],
        })
      ),
    },
    { name: 'restored.uimori', mimeType: 'application/zip', buffer: archive },
  ]);

  const batchList = dialog.getByRole('list', { name: '가져올 자료 목록', exact: true });
  await expect(batchList).toContainText(botTitle);
  await expect(batchList).toContainText(moduleTitle);
  await expect(batchList).toContainText(presetTitle);
  const createChat = dialog.getByRole('checkbox', {
    name: /가져온 구성으로 새 채팅도 바로 만들기/,
  });
  await expect(createChat).toBeChecked();
  const row = (name: string) =>
    batchList.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
  for (const name of [botTitle, personaTitle, moduleTitle, presetTitle]) {
    await expect(row(name)).toContainText('새 채팅에 연결');
  }
  for (const name of [
    `후보봇 ${stamp}`,
    `후보페르소나 ${stamp}`,
    `후보프리셋 ${stamp}`,
    'restored.uimori',
  ]) {
    await expect(row(name)).toContainText('서재에만 등록');
  }
  await expect(row(personaTitle).getByRole('combobox')).toHaveCount(0);
  await createChat.uncheck();
  await expect(batchList).not.toContainText('새 채팅에 연결');
  await createChat.check();

  const registrations: RisuImportApply[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/risu-imports/apply'))
      registrations.push(request.postDataJSON());
  });
  await dialog.getByRole('button', { name: '세트 가져오고 새 채팅 열기', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect(registrations).toHaveLength(5);
  for (const payload of registrations) {
    expect(payload.preparedId).toBeTruthy();
    expect(payload).not.toHaveProperty('source');
  }
  await expect(page.getByText('A synthetic opening.')).toBeVisible();

  const lib = (await (await request.get('/api/library')).json()) as {
    contents: { id: string; title: string; kind: string }[];
    promptPresets: { id: string; title: string }[];
  };
  const importedBot = lib.contents.find((item) => item.title === botTitle)!;
  const importedPersona = lib.contents.find((item) => item.title === personaTitle)!;
  const importedModule = lib.contents.find((item) => item.title === moduleTitle)!;
  const importedPreset = lib.promptPresets.find((item) => item.title === presetTitle)!;
  expect(importedBot).toBeTruthy();
  expect(importedModule).toBeTruthy();
  expect(importedPreset).toBeTruthy();
  expect(lib.contents.some((item) => item.title === `후보페르소나 ${stamp}`)).toBe(true);
  for (const title of [`후보프리셋 ${stamp}`, `복원 ${stamp}`]) {
    expect(lib.promptPresets.some((item) => item.title === title)).toBe(true);
  }

  const chats = (await (await request.get('/api/chats')).json()) as {
    id: string;
    title: string;
  }[];
  const wiredChat = chats.find((item) => item.title === botTitle)!;
  expect(wiredChat).toBeTruthy();
  expect(chats.some((item) => item.title === `후보봇 ${stamp}`)).toBe(false);
  const profile = (await (await request.get(`/api/chats/${wiredChat.id}/profile`)).json()) as {
    packageAttachments: { id: string; role: string }[];
    pinned?: { mainPromptPresetId?: string };
  };
  expect(profile.packageAttachments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: importedBot.id, role: 'bot' }),
      expect.objectContaining({ id: importedPersona.id, role: 'persona' }),
      expect.objectContaining({ id: importedModule.id, role: 'module' }),
    ])
  );
  expect(profile.pinned?.mainPromptPresetId).toBe(importedPreset.id);

  // Import a RisuAI risuChat v2 JSON export onto the imported bot
  const nav = await visibleNavigation(page);
  await nav.getByLabel(`${botTitle} 관리`, { exact: true }).click();
  await nav.getByRole('button', { name: 'RisuAI 채팅 가져오기', exact: true }).click();
  const chatImportDialog = page.getByRole('dialog', {
    name: 'RisuAI 채팅 가져오기',
    exact: true,
  });
  await chatImportDialog.locator('input[type="file"]').setInputFiles({
    name: 'academy_chat.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        type: 'risuChat',
        ver: 2,
        data: {
          name: `Risu세이브 ${stamp}`,
          note: '세이브 작가 노트',
          scriptstate: { $hp: 77 },
          localLore: [
            {
              comment: '세이브로어',
              key: '세이브',
              content: '보존된 로컬 로어',
              alwaysActive: true,
            },
          ],
          message: [
            { role: 'char', data: '세이브 첫 대사' },
            { role: 'user', data: '세이브 첫 행동' },
            { role: 'char', data: '세이브 첫 응답' },
          ],
        },
      })
    ),
  });
  await expect(chatImportDialog).toContainText(`Risu세이브 ${stamp}`);
  await expect(chatImportDialog).toContainText('채팅 변수 1개');
  await expect(chatImportDialog).toContainText('로컬 로어 1개');
  await chatImportDialog.getByRole('button', { name: '새 채팅으로 가져오기', exact: true }).click();
  await expect(chatImportDialog).toContainText(
    `‘Risu세이브 ${stamp}’ 채팅을 만들고 대화를 가져왔어요.`
  );

  const updatedChats = (await (await request.get('/api/chats')).json()) as {
    id: string;
    title: string;
  }[];
  const migratedChat = updatedChats.find((item) => item.title === `Risu세이브 ${stamp}`)!;
  expect(migratedChat).toBeTruthy();
  const migratedProfile = (await (
    await request.get(`/api/chats/${migratedChat.id}/profile`)
  ).json()) as { authorNote?: string };
  expect(migratedProfile.authorNote).toBe('세이브 작가 노트');
  const migratedVars = (await (
    await request.get(`/api/chats/${migratedChat.id}/variables`)
  ).json()) as { values: Record<string, string> };
  expect(migratedVars.values.hp).toBe('77');

  // Verify Library bot item menu also exposes 'RisuAI 채팅 가져오기' directly
  await navigationAction(page, '서재');
  const libraryPanel = page.getByTestId('library-panel');
  await libraryPanel.getByRole('tab', { name: '봇', exact: true }).click();
  await libraryPanel.getByLabel('서재 검색', { exact: true }).fill(botTitle);
  await libraryPanel.getByLabel(`${botTitle} 메뉴`, { exact: true }).click();
  await libraryPanel.getByRole('button', { name: 'RisuAI 채팅 가져오기', exact: true }).click();
  const fromLibraryDialog = page.getByRole('dialog', {
    name: 'RisuAI 채팅 가져오기',
    exact: true,
  });
  await expect(fromLibraryDialog).toBeVisible();
  await fromLibraryDialog.getByRole('button', { name: '닫기', exact: true }).click();
});

test('RISUWELCOMEUI01 empty workspace welcome board opens Risu import dialog in one click', async ({
  page,
}) => {
  // Browser specs share a server. Hiding chats alone still leaves earlier bots and folders.
  await page.route(/\/api\/library(?:\/organization)?(?:\?.*)?$/u, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    const organization = { ...(data.organization ?? data), folders: [], items: [] };
    const json = 'contents' in data ? { ...data, contents: [], organization } : organization;
    await route.fulfill({ response, json });
  });
  await page.route('**/api/chats', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 200, json: [] });
      return;
    }
    await route.continue();
  });

  await page.goto('/');
  const board = page.getByTestId('onboarding-board');
  await expect(board).toBeVisible();
  await board.getByRole('button', { name: 'Risu 파일 가져오기', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '자료 가져오기', exact: true })).toBeVisible();
});

test('PromptLibrary opens the unified RisuImport dialog and lets the user edit the imported preset', async ({
  page,
}) => {
  const presetTitle = `통합프리셋 ${Date.now()}`;
  await page.goto('/');
  await navigationAction(page, '프롬프트');
  const promptLibrary = page.getByTestId('prompt-library');
  await expect(promptLibrary).toBeVisible();
  await promptLibrary.getByLabel('프롬프트 메뉴', { exact: true }).click();
  await promptLibrary.getByRole('button', { name: '프롬프트 가져오기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '자료 가져오기', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('combobox', { name: '가져올 자료 종류', exact: true })).toHaveValue(
    'preset'
  );
  await dialog.getByLabel('Risu 파일 선택', { exact: true }).setInputFiles({
    name: 'preset.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        name: presetTitle,
        description: '설명 필드가 있는 프롬프트 프리셋도 봇으로 오분류되지 않아야 해요.',
        promptTemplate: [{ type: 'plain', role: 'system', text: 'Write carefully.' }],
      })
    ),
  });
  await expect(dialog.getByRole('heading', { name: presetTitle, exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '창작 프롬프트로 저장', exact: true }).click();
  await dialog.getByRole('button', { name: '가져온 프롬프트 편집', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  const editor = page.getByTestId('prompt-editor');
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('프롬프트 이름', { exact: true })).toHaveValue(presetTitle);
});
