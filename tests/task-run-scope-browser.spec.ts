import { expect, test } from '@playwright/test';
import { postFixtureChat } from './fixtures/chat.js';

for (const legacy of [false, true]) {
  test(`a focused task stays separate from chat totals and all tasks on a ${legacy ? 'legacy' : 'current'} server`, async ({
    page,
  }) => {
    const response = await postFixtureChat(page.request, { data: { title: '장면별 호출' } });
    const chat = await response.json();
    await page.goto('/?chat=' + chat.id);
    for (const [index, input] of [
      'SYNTHETIC_FIRST: A lantern.',
      'SYNTHETIC_SECOND: A letter.',
    ].entries()) {
      await page.getByLabel('다음 장면 요청').fill(input);
      await page.getByRole('button', { name: '원문 생성', exact: true }).click();
      await expect(page.getByTestId('source')).toHaveCount(index + 1);
    }
    const scene = page.getByTestId('source').last();
    const activity = scene.getByTestId('turn-activity');
    const runId = await activity.getAttribute('data-run-id');
    expect(runId).toBeTruthy();
    const trigger = activity.locator('.turn-activity-trigger');
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();

    const scoped = new Set<string>();
    const full: string[] = [];
    await page.route(/\/api\/chats\/[^/]+\/(reader-runs|jobs|attempts)(\?.*)?$/, (route) => {
      const url = new URL(route.request().url());
      const resource = url.pathname.split('/').at(-1)!;
      const scope = url.searchParams.get('runId');
      if (!scope) full.push(resource);
      else {
        expect(scope).toBe(runId);
        scoped.add(resource);
        if (legacy)
          return route.fulfill({
            status: 400,
            json: { code: 'INVALID_REQUEST', error: 'INVALID_REQUEST' },
          });
      }
      return route.continue();
    });
    await scene.getByRole('button', { name: '작업 현황에서 보기' }).click();
    const panel = page.getByRole('dialog', { name: '작업 현황', exact: true });
    await expect(panel.getByTestId('run')).toHaveCount(1);
    await expect(panel.getByTestId('run')).toHaveAttribute('data-run-id', runId!);
    const resources = ['attempts', 'jobs', 'reader-runs'];
    await expect.poll(() => [...scoped].sort()).toEqual(resources);
    await expect.poll(() => [...new Set(full)].sort()).toEqual(legacy ? resources : []);
    const totals = panel.getByTestId('usage-inspector');
    const callsBefore = full.filter((name) => name === 'attempts').length;
    await totals.locator('summary').click();
    await expect
      .poll(() => full.filter((name) => name === 'attempts').length)
      .toBeGreaterThan(callsBefore);
    await panel.getByRole('button', { name: '전체 작업 보기' }).click();
    await expect(panel.getByTestId('run')).toHaveCount(2);
    expect([...new Set(full)].sort()).toEqual(resources);
  });
}
