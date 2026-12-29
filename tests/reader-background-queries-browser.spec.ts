import { randomUUID } from 'node:crypto';
import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from '@playwright/test';
import type { ChatOptionState } from '../core/chat-options.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT } from '../core/product.js';
import type { Chat, ReaderDetail } from '../core/types.js';

async function checked<T>(pending: Promise<APIResponse>): Promise<T> {
  const response = await pending;
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

async function nativeChat(request: APIRequestContext, title: string) {
  const work = createEmptyNativeWork();
  work.premiseMd = '첫 항해를 앞둔 두 선원이 서류를 정리한다.';
  work.worldMd = '새벽의 부두';
  const bot = await checked<{ id: string }>(
    request.post('/api/content', {
      data: { kind: 'bot', format: NATIVE_WORK_FORMAT, title, description: work.premiseMd, work },
    })
  );
  return checked<Chat>(request.post('/api/chats', { data: { title, botId: bot.id } }));
}

async function writeScene(page: Page, text: string) {
  const input = page.getByLabel('다음 장면 요청', { exact: true });
  const sources = page.getByTestId('source');
  const count = await sources.count();
  await input.fill(text);
  await input.press('Control+Enter');
  await expect(sources).toHaveCount(count + 1, { timeout: 15_000 });
}

async function stageOptions(request: APIRequestContext, path: string, current: ChatOptionState) {
  // The workspace may have a one-control preset or the built-in multi-control preset.
  const entries = Object.entries(current.globalValues).slice(0, 2);
  expect(entries.length).toBeGreaterThan(0);
  await checked(
    request.post(`${path}/oneoff`, {
      data: {
        operationId: randomUUID(),
        expectedRevision: current.revision,
        binding: current.binding,
        values: Object.fromEntries(entries),
      },
    })
  );
  return `1회 옵션 ${entries.length}개`;
}

test('ordinary native scenes skip ledger and graph reads and still consume externally staged options', async ({
  page,
  request,
}) => {
  const chat = await nativeChat(request, '항해 일지');
  const options = `/api/chats/${chat.id}/options`;
  const reads: string[] = [];
  page.on('request', (req) => {
    const { pathname } = new URL(req.url());
    if (req.method() === 'GET' && /\/(options|narrative-ledger|narrative-graph)$/u.test(pathname))
      reads.push(pathname);
  });
  const firstOptions = page.waitForResponse(`**${options}`);
  await page.goto(`/?chat=${chat.id}`);
  const initial = (await (await firstOptions).json()) as ChatOptionState;
  await writeScene(page, '미라가 항해 지도를 펼친다.');
  await expect(page.getByTestId('scene-ledger-strip')).toHaveCount(0);
  expect(reads).toEqual([options]);

  const name = await stageOptions(request, options, initial);
  const badge = page.getByRole('button', { name, exact: true });
  await expect(badge).toBeVisible();
  await writeScene(page, '바람을 기다린다.');
  await expect(badge).toHaveCount(0);
  expect((await checked<ChatOptionState>(request.get(options))).pending).toEqual([]);
  expect(reads.filter((path) => path !== options)).toEqual([]);
});

test('a delayed reader response preserves a newer option reservation', async ({
  page,
  request,
}) => {
  const chat = await nativeChat(request, '먼저 도착한 예약');
  const path = `/api/chats/${chat.id}`;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let captured!: () => void;
  const ready = new Promise<void>((resolve) => {
    captured = resolve;
  });
  await page.route(
    `**${path}/reader*`,
    async (route) => {
      const response = await route.fetch();
      captured();
      await held;
      await route.fulfill({ response });
    },
    { times: 1 }
  );
  const connected = page.waitForResponse((res) => {
    const url = new URL(res.url());
    return url.pathname === '/api/events' && url.searchParams.get('chat') === chat.id;
  });
  const firstRead = page.waitForResponse(`**${path}/options`);
  let name: string;
  try {
    await page.goto(`/?chat=${chat.id}`);
    await Promise.all([connected, ready]);
    const options = (await (await firstRead).json()) as ChatOptionState;
    const updated = page.waitForResponse(`**${path}/options`);
    name = await stageOptions(request, `${path}/options`, options);
    expect((await (await updated).json()).revision).toBeGreaterThan(options.revision);
  } finally {
    release();
  }
  await expect(page.getByText('첫 장면을 들려주세요.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
});

test('a writeback alone needs no graph and stale ledger data cannot resurrect a cleared head', async ({
  page,
  request,
}) => {
  const chat = await nativeChat(request, '선실의 열쇠');
  const path = `/api/chats/${chat.id}`;
  let applied = true;
  let graphReads = 0;
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.endsWith('/narrative-graph')) graphReads++;
  });
  // The fixture writer does not produce writebacks. Keep the ledger deliberately
  // stale to verify the head hint still removes the chip on an external refresh.
  await page.route(`**${path}/reader*`, async (route) => {
    const detail = (await (await route.fetch()).json()) as ReaderDetail;
    const head = detail.runs.find((run) => run.sourceRevision === detail.chat.headRevision);
    if (head?.sourceRevision) head.hasWriterWriteback = applied;
    await route.fulfill({ json: detail });
  });
  await page.route(
    (url) => url.pathname === `${path}/narrative-ledger`,
    async (route) => {
      const ledger = await (await route.fetch()).json();
      await route.fulfill({
        json: {
          ...ledger,
          headWriteback: {
            sourceId: ledger.headRevision,
            eventCount: 0,
            controlsUpdated: false,
            stateUpdated: true,
            appliedAt: new Date().toISOString(),
            undoneAt: null,
          },
        },
      });
    }
  );
  await page.goto(`/?chat=${chat.id}`);
  await writeScene(page, '선실의 열쇠를 집어 든다.');
  const chip = page.getByTestId('scene-writer-writeback-chip');
  await expect(chip).toBeVisible();
  expect(graphReads).toBe(0);
  applied = false;
  const profile = await checked<{ revision: number }>(request.get(`${path}/profile`));
  await checked(
    request.put(`${path}/profile`, {
      data: { expectedRevision: profile.revision, authorNote: '선실에서 출발한다.' },
    })
  );
  await expect(chip).toHaveCount(0);
});

test('an authorized reveal loads its recipient and reacts to an external ledger confirmation', async ({
  page,
  request,
}) => {
  const chat = await nativeChat(request, '아침의 편지');
  const bot = `/api/content/${chat.botId}`;
  const path = `/api/chats/${chat.id}`;
  const { entity } = await checked<{ entity: { id: string } }>(
    request.post(`${bot}/narrative-entities`, {
      data: { slug: 'mira', kind: 'character', name: '미라', summaryMd: '견습 선원' },
    })
  );
  const { epistemic } = await checked<{ epistemic: { id: string } }>(
    request.post(`${bot}/narrative-epistemics`, {
      data: {
        slug: 'hidden-letter',
        subjectEntityId: entity.id,
        title: '선장의 편지',
        truthMd: '선장이 다른 부두에 편지를 남겼다.',
        revealConditionMd: '편지를 발견하면',
        disclosurePolicy: 'strict',
        defaultRevealed: false,
      },
    })
  );
  const grant = {
    secretId: epistemic.id,
    intendedRecipients: [entity.id],
    scope: 'next-generation',
  };
  await checked(
    request.put(`${path}/narrative-frame`, {
      data: { direction: { revealAuthorizations: [grant] } },
    })
  );
  await page.goto(`/?chat=${chat.id}`);
  await writeScene(page, '미라가 선장의 편지를 발견한다.');
  const chip = page.getByTestId('scene-reveal-confirm-chip');
  await expect(chip).toContainText('미라');
  const { chat: current } = await checked<ReaderDetail>(request.get(`${path}/reader`));
  await checked(
    request.post(`${path}/narrative-ledger/events`, {
      data: {
        sourceId: current.headRevision,
        kind: 'epistemic',
        op: 'assert',
        status: 'confirmed',
        payload: {
          kind: 'epistemic',
          epistemicId: epistemic.id,
          holderEntityId: entity.id,
          state: 'knows',
        },
      },
    })
  );
  await expect(chip).toHaveCount(0);
});
