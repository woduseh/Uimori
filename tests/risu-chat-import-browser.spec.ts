import { expect, test } from '@playwright/test';
import { fixtureBotInput } from './fixtures/chat.js';
import { navigationAction } from './ui-navigation.js';

test('RISUCHATUI01 previews exclusions and imports only the selected complete Risu chat', async ({
  page,
  request,
}) => {
  const id = crypto.randomUUID();
  const bot = `가져오기 ${id}`;
  const created = await request.post('/api/content', { data: fixtureBotInput(bot) });
  expect(created.ok(), await created.text()).toBe(true);
  await page.goto('/');
  await navigationAction(page, '봇');
  const library = page.getByTestId('library-panel');
  await library.getByLabel('서재 검색', { exact: true }).fill(bot);
  await library.getByLabel(`${bot} 메뉴`, { exact: true }).click();
  await library.getByRole('button', { name: 'RisuAI 채팅 가져오기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'RisuAI 채팅 가져오기', exact: true });
  const load = (data: unknown[]) =>
    dialog.locator('input[type=file]').setInputFiles({
      name: 'test.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ type: 'risuAllChats', ver: 2, data })),
    });
  const over = { name: '긴 노트', note: 'a'.repeat(32_001), message: [] };
  await load([over]);
  await expect(dialog.getByRole('alert')).toContainText('작가 노트 길이가 32,000자를 넘어요.');
  const submit = dialog.getByRole('button', { name: '새 채팅으로 가져오기', exact: true });
  await expect(submit).toHaveCount(0);

  // Standalone uimori-chat-transcript JSON is rejected in the RisuAI chat import UI
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'standalone-transcript.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        format: 'uimori-chat-transcript',
        version: 2,
        exportedAt: new Date().toISOString(),
        title: 'Standalone',
        packageAttachments: [],
        notes: [],
        entries: [],
      })
    ),
  });
  await expect(dialog.getByRole('alert')).toContainText(
    'RisuAI 채팅 내보내기(.json) 파일을 선택해 주세요.'
  );

  const valid = { name: `검토한 대화 ${id}`, message: [{ role: 'char', data: '오프닝' }] };
  await load([
    over,
    {
      ...valid,
      localLore: [null, { key: '긴 키', content: 'x'.repeat(20_001) }],
      scriptstate: { $hp: 1, hp: 2 },
    },
    { ...valid, name: '일반 대화' },
  ]);
  await expect(dialog).toContainText('저장 한도를 넘은 대화 1개는 제외했어요.');
  const changes = dialog.getByLabel('가져올 때 달라지는 내용', { exact: true });
  await expect(changes).toContainText('채팅 변수 1개는 제외');
  await expect(changes).toContainText('로컬 로어 1개는 제외');
  await expect(changes).toContainText('본문을 줄여서 저장해요.');
  const picker = dialog.getByRole('combobox');
  await picker.selectOption('1');
  await expect(changes).toHaveCount(0);
  await picker.selectOption('0');
  await expect(changes).toBeVisible();
  await submit.click();
  await expect(dialog).toContainText(`‘${valid.name}’ 채팅을 만들고 대화를 가져왔어요.`);
});
