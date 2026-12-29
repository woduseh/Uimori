import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { ChatOptionState, OptionValues } from '../core/chat-options.js';
import type { PromptControl } from '../core/risu-prompt.js';
import type { Chat } from '../core/types.js';
import { DESKTOP_WIDTH } from './fixtures/browser-viewports.js';
import { postFixtureChat } from './fixtures/chat.js';

const draft = '문이 닫히면\n낡은 시계 소리만 남는다.';
const note: PromptControl = {
  id: 'note',
  label: '장면 메모',
  type: 'text',
  default: '',
  group: '연출',
};
const tone: PromptControl = {
  id: 'tone',
  label: '말투',
  type: 'text',
  default: '',
  group: '연출',
};

async function openOptions(page: Page) {
  await page.getByLabel('입력창 더보기', { exact: true }).click();
  await page.getByRole('button', { name: '창작 옵션', exact: true }).click();
}

async function conflict(page: Page, request: APIRequestContext, retainTone: boolean) {
  const chat = await postFixtureChat(request, { data: { title: '창작 옵션 충돌' } });
  const { id } = (await chat.json()) as Chat;
  const path = `/api/chats/${id}/options`;
  const baseline = (await (await request.get(path)).json()) as ChatOptionState;
  let saved: ChatOptionState = {
    ...baseline,
    controls: retainTone ? [note, tone] : [note],
    fixedValues: {},
    globalValues: {},
  };
  const writes: OptionValues[] = [];
  await page.route(`**${path}`, (route) => route.fulfill({ json: saved }));
  await page.route(`**${path}/fixed`, (route) => {
    const { values } = route.request().postDataJSON() as { values: OptionValues };
    writes.push(values);
    saved = { ...saved, revision: saved.revision + 1, controls: retainTone ? [tone] : [] };
    if (writes.length === 1)
      return route.fulfill({ status: 409, json: { code: 'CHAT_OPTIONS_CHANGED' } });
    saved.fixedValues = values;
    return route.fulfill({ json: saved });
  });
  await page.setViewportSize({ width: DESKTOP_WIDTH, height: 900 });
  await page.goto(`/?chat=${id}`);
  await openOptions(page);
  const options = page.getByRole('region', { name: '창작 옵션 값' });
  await options.getByText('연출', { exact: true }).click();
  await options.getByRole('button', { name: '장면 메모 개별 지정' }).click();
  await options.getByRole('textbox', { name: '장면 메모' }).fill(draft);
  if (retainTone) {
    await options.getByRole('button', { name: '말투 개별 지정' }).click();
    await options.getByRole('textbox', { name: '말투' }).fill('존댓말');
  }
  const save = page.getByRole('button', { name: '채팅 고정 옵션 저장' });
  await save.click();
  const previous = page.getByRole('textbox', { name: '장면 메모 이전 입력' });
  await expect(previous).toHaveValue(draft);
  await expect(previous).not.toBeEditable();
  await expect(page.getByText('이 옵션이 없어졌어요.', { exact: false })).toBeVisible();
  expect(writes).toHaveLength(1);
  return { writes, previous, save };
}

test('when the last option disappears, the previous input remains accessible until dismissed', async ({
  page,
  request,
}) => {
  const { previous, save, writes } = await conflict(page, request, false);
  await expect(save).toBeDisabled();
  await expect(page.getByText(/다시 저장해 주세요/)).toBeHidden();
  await page.getByRole('button', { name: '창작 옵션 닫기' }).click();
  await openOptions(page);
  await expect(previous).toHaveValue(draft);
  await page.getByRole('button', { name: '이전 입력 지우기' }).click();
  await expect(previous).toBeHidden();
  expect(writes).toEqual([{ note: draft }]);
});

test('only compatible values are resubmitted after an explicit second save', async ({
  page,
  request,
}) => {
  const { previous, save, writes } = await conflict(page, request, true);
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeDisabled();
  await expect(previous).toHaveValue(draft);
  expect(writes).toEqual([{ note: draft, tone: '존댓말' }, { tone: '존댓말' }]);
});
