import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import type { Chat } from '../../core/types.js';
import { nativeContent } from './native-content.js';

export async function control(
  request: APIRequestContext,
  action: string,
  extra: Record<string, string> = {}
) {
  const response = await request.post('/api/test/control', { data: { action, ...extra } });
  expect(response.ok()).toBeTruthy();
}

export async function resetControls({ request }: { request: APIRequestContext }) {
  await control(request, 'fixture', {});
  for (const barrier of ['run', 'translation']) await control(request, 'release', { barrier });
}

export async function startNativeBot(
  page: Page,
  title: string,
  options: {
    backgroundHTML: string;
    firstMes: string;
    lua?: string;
    description: string;
    triggerComment: string;
    packageId: string;
    startPrefix: string;
  }
): Promise<Chat> {
  const botRes = await page.request.post('/api/content', {
    data: {
      kind: 'bot',
      title,
      description: options.description,
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent(
        {
          name: title,
          first_mes: options.firstMes,
          extensions: {
            risuai: {
              backgroundHTML: options.backgroundHTML,
              ...(options.lua
                ? {
                    triggerscript: [
                      {
                        comment: options.triggerComment,
                        type: 'start',
                        conditions: [],
                        effect: [{ type: 'triggerlua', code: options.lua }],
                      },
                    ],
                  }
                : {}),
            },
          },
        },
        { id: options.packageId }
      ),
    },
  });
  expect(botRes.ok(), await botRes.text()).toBeTruthy();
  const createdBot = (await botRes.json()) as {
    id: string;
    revision: number;
    package?: { starts?: { id: string }[] };
  };
  const startId = createdBot.package?.starts?.[0]?.id;
  expect(startId).toBeTruthy();

  const chatRes = await page.request.post('/api/chats', {
    data: { title, botId: createdBot.id },
  });
  expect(chatRes.ok(), await chatRes.text()).toBeTruthy();
  const chat = (await chatRes.json()) as Chat;
  const profile = (await (await page.request.get(`/api/chats/${chat.id}/profile`)).json()) as {
    revision: number;
  };
  const started = await page.request.post(`/api/chats/${chat.id}/package-start`, {
    data: {
      packageId: createdBot.id,
      packageRevision: createdBot.revision,
      startId,
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: `${options.startPrefix}-${randomUUID()}`,
    },
  });
  expect(started.ok(), await started.text()).toBeTruthy();
  await page.goto(`/?chat=${chat.id}`);
  return chat;
}
