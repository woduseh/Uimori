import { expect, test } from '@playwright/test';

test('discarding the active prompt leaves a separate role recovery intact', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByRole('tab', { name: '프롬프트', exact: true }).click();
  const create = page
    .getByTestId('prompt-library')
    .getByRole('button', { name: '새 프롬프트', exact: true })
    .first();
  await create.click();
  const editor = page.getByTestId('prompt-editor');
  const role = editor.getByLabel('프롬프트 역할', { exact: true });
  const title = editor.getByLabel('프롬프트 이름', { exact: true });
  await title.fill('남겨 둔 창작 초안');
  await role.selectOption('translation');
  await title.fill('이번에 버릴 번역');
  await editor.getByRole('button', { name: '프롬프트 목록', exact: true }).click();
  const leave = page.getByRole('alertdialog', { name: '미저장 프롬프트 확인' });
  await expect(leave).toContainText('남겨 둔 창작 초안');
  await leave.getByRole('button', { name: '초안 버리고 이동' }).click();
  await expect(editor).toBeHidden();
  await create.click();
  await expect(title).toHaveValue('남겨 둔 창작 초안');
  await role.selectOption('translation');
  await expect(title).toHaveValue('');
});

for (const firstRole of ['main', 'translation'] as const) {
  test(`another ${firstRole} prompt draft remains reachable after the other role is saved`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.getByRole('tab', { name: '프롬프트', exact: true }).click();
    const library = page.getByTestId('prompt-library');
    const create = library.getByRole('button', { name: '새 프롬프트', exact: true }).first();
    await create.click();
    const editor = page.getByTestId('prompt-editor');
    const role = editor.getByLabel('프롬프트 역할', { exact: true });
    const title = editor.getByLabel('프롬프트 이름', { exact: true });
    const save = editor.getByRole('button', { name: '프롬프트 저장', exact: true });
    const back = editor.getByRole('button', { name: '프롬프트 목록', exact: true });
    const suffix = Date.now();
    const first = `이어서 쓸 초안 ${suffix}`;
    const second = `저장한 프롬프트 ${suffix}`;
    const otherRole = firstRole === 'main' ? 'translation' : 'main';
    const firstName = firstRole === 'main' ? '창작' : '번역';

    await role.selectOption(firstRole);
    await title.fill(first);
    await role.selectOption(otherRole);
    await title.fill(second);
    if (firstRole === 'translation') await page.setViewportSize({ width: 390, height: 844 });
    await save.click();
    await expect(role).toBeDisabled();
    await expect(editor.locator('.prompt-management-menu')).toBeVisible();
    await expect(editor.getByText(first, { exact: false })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    ).toBeLessThanOrEqual(0);
    await back.click();
    const leave = page.getByRole('alertdialog', { name: '미저장 프롬프트 확인' });
    await expect(leave).toContainText(first);
    await leave.getByRole('button', { name: '계속 편집' }).click();
    await editor.getByRole('button', { name: `${firstName} 초안 열기` }).click();
    await expect(title).toHaveValue(first);
    await expect(role).toHaveValue(firstRole);
    await back.click();
    if (firstRole === 'main') {
      await leave.getByRole('button', { name: '저장하고 이동' }).click();
      await expect(library.locator('.library-list-item', { hasText: first })).toBeVisible();
    } else {
      await leave.getByRole('button', { name: '초안 버리고 이동' }).click();
      await expect(editor).toBeHidden();
      await page.setViewportSize({ width: 1440, height: 900 });
      await create.click();
      await role.selectOption(firstRole);
      await expect(title).toHaveValue('');
      await back.click();
    }
    await expect(library.locator('.library-list-item', { hasText: second })).toBeVisible();
  });
}
