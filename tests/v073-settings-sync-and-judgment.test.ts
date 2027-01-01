import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { validJudgmentTarget } from '../core/judgment.js';
import { createApp } from '../server/app.js';
import { createTestDirectory } from './fixtures/test-directory.js';

async function setup() {
  const { directory, remove } = createTestDirectory('v073-settings-sync-');
  onTestFinished(remove);
  const app = await createApp({
    dbPath: join(directory, 'story.sqlite'),
    instanceId: randomUUID(),
    buildId: 'v073-test',
    testMode: true,
  });
  onTestFinished(() => app.close());
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url };
}

async function jsonRequest<T>(
  url: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  path: string,
  body?: unknown
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

describe('v0.73 judgment free-text models, unified generation policy, and user preferences sync', () => {
  it('allows arbitrary trimmed model IDs for Gemini and OpenAI Decisions while enforcing endpoints', () => {
    expect(
      validJudgmentTarget({
        provider: 'gemini',
        connectionId: 'conn-g',
        modelId: 'gemini-decision-2-flash',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
      })
    ).toBe(true);
    expect(
      validJudgmentTarget({
        provider: 'openai',
        connectionId: 'conn-o',
        modelId: 'gpt-6-luna-2026-12',
        endpoint: 'https://api.openai.com/v1/decisions',
      })
    ).toBe(true);
    expect(
      validJudgmentTarget({
        provider: 'gemini',
        connectionId: 'conn-g',
        modelId: ' gemini-decision-2-flash ',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
      })
    ).toBe(false);
    expect(
      validJudgmentTarget({
        provider: 'gemini',
        connectionId: 'conn-g',
        modelId: 'gemini-decision-2-flash',
        endpoint: 'https://evil.example/decisions',
      })
    ).toBe(false);
    expect(
      validJudgmentTarget({
        provider: 'typesafe',
        connectionId: 'typesafe-judgment',
        modelId: 'custom-jev',
        endpoint: 'https://api.typesafe.ai/v1/systemone',
      })
    ).toBe(false);
  });

  it('saves custom Gemini/OpenAI decision model IDs and per-model pricing in /api/model-workspace', async () => {
    const { url } = await setup();

    const geminiConn = await jsonRequest<{ id: string }>(url, 'POST', '/api/connections', {
      title: 'Google Gemini Official',
      protocol: 'google-gemini-v1',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta',
      enabled: true,
    });
    expect(geminiConn.status).toBe(200);

    const openaiConn = await jsonRequest<{ id: string }>(url, 'POST', '/api/connections', {
      title: 'OpenAI Official',
      protocol: 'openai-responses-v1',
      endpoint: 'https://api.openai.com/v1',
      enabled: true,
    });
    expect(openaiConn.status).toBe(200);

    const current = await jsonRequest<{
      revision: number;
      routes: { main: null; translation: null };
      translationPolicy: unknown;
    }>(url, 'GET', '/api/model-workspace');
    expect(current.status).toBe(200);

    // Save custom Gemini decision model ID without passing expectedRevision or translationPolicy
    const savedGemini = await jsonRequest<{
      revision: number;
      judgment: { provider: string; connectionId: string; modelId: string; images: boolean };
      judgmentPricing: Array<{ provider: string; modelId: string }>;
      translationPolicy: unknown;
    }>(url, 'PUT', '/api/model-workspace', {
      routes: current.body.routes,
      judgment: {
        provider: 'gemini',
        connectionId: geminiConn.body.id,
        modelId: 'gemini-decision-2-flash',
        images: true,
      },
      judgmentPricing: [
        {
          provider: 'gemini',
          modelId: 'gemini-decision-2-flash',
          pricing: {
            mode: 'manual',
            rates: { input: 0.15, cacheRead: null, cacheWrite: null, output: 0.6 },
          },
        },
      ],
    });
    expect(savedGemini.status).toBe(200);
    expect(savedGemini.body.judgment).toEqual({
      provider: 'gemini',
      connectionId: geminiConn.body.id,
      modelId: 'gemini-decision-2-flash',
      images: true,
    });
    expect(savedGemini.body.judgmentPricing).toHaveLength(1);
    expect(savedGemini.body.judgmentPricing[0]?.modelId).toBe('gemini-decision-2-flash');
    expect(savedGemini.body.translationPolicy).toEqual(current.body.translationPolicy);

    // Save custom OpenAI decision model ID and verify stale expectedRevision still returns 409
    const stale = await jsonRequest<{ code?: string }>(url, 'PUT', '/api/model-workspace', {
      expectedRevision: 0,
      routes: current.body.routes,
      judgment: {
        provider: 'openai',
        connectionId: openaiConn.body.id,
        modelId: 'gpt-6-luna-next',
        images: false,
      },
    });
    expect(stale.status).toBe(409);

    const savedOpenAi = await jsonRequest<{
      judgment: { provider: string; connectionId: string; modelId: string };
    }>(url, 'PUT', '/api/model-workspace', {
      expectedRevision: savedGemini.body.revision,
      routes: current.body.routes,
      judgment: {
        provider: 'openai',
        connectionId: openaiConn.body.id,
        modelId: 'gpt-6-luna-next',
        images: false,
      },
    });
    expect(savedOpenAi.status).toBe(200);
    expect(savedOpenAi.body.judgment.modelId).toBe('gpt-6-luna-next');
  });

  it('atomically updates chat, translation, and workspace policies via /api/generation-policy and preserves optional expectedRevision semantics', async () => {
    const { url } = await setup();

    const initial = await jsonRequest<{
      chat: { revision: number; maxCalls: number; titleLanguage: string };
      translation: { revision: number; autoTranslate: boolean; translationLanguage: string | null };
      workspaceRevision: number;
      translationPolicy: {
        contextMode: string;
        maxCalls: number;
        maxRetries: number;
        judgment: { enabled: boolean; threshold: number };
      };
      mainJudgmentEnabled: boolean;
      mainJudgmentThreshold: number;
    }>(url, 'GET', '/api/generation-policy');
    expect(initial.status).toBe(200);

    const updated = await jsonRequest<{
      chat: { revision: number; maxCalls: number; titleLanguage: string; storyUi: boolean };
      translation: { revision: number; autoTranslate: boolean; translationLanguage: string | null };
      workspaceRevision: number;
      translationPolicy: {
        contextMode: string;
        maxCalls: number;
        maxRetries: number;
        judgment: { enabled: boolean; threshold: number };
      };
      mainJudgmentEnabled: boolean;
      mainJudgmentThreshold: number;
    }>(url, 'PUT', '/api/generation-policy', {
      chat: { maxCalls: 10, titleLanguage: 'story', storyUi: true },
      translation: { autoTranslate: true, translationLanguage: 'en' },
      translationPolicy: {
        ...initial.body.translationPolicy,
        maxCalls: 8,
        maxRetries: 3,
      },
      mainJudgmentEnabled: true,
      mainJudgmentThreshold: 0.85,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.chat.maxCalls).toBe(10);
    expect(updated.body.chat.titleLanguage).toBe('story');
    expect(updated.body.translation.autoTranslate).toBe(true);
    expect(updated.body.translation.translationLanguage).toBe('en');
    expect(updated.body.translationPolicy.maxCalls).toBe(8);
    expect(updated.body.mainJudgmentEnabled).toBe(true);
    expect(updated.body.mainJudgmentThreshold).toBe(0.85);

    // Roll back entire transaction when workspace policy fails validation
    const invalidBatch = await jsonRequest(url, 'PUT', '/api/generation-policy', {
      chat: { maxCalls: 3 },
      mainJudgmentThreshold: 0.2,
    });
    expect(invalidBatch.status).toBe(400);

    const afterFailed = await jsonRequest<{ chat: { maxCalls: number } }>(
      url,
      'GET',
      '/api/generation-policy'
    );
    expect(afterFailed.body.chat.maxCalls).toBe(10);

    // Unified generation-policy works without expectedRevisions and enforces 409 on stale revision
    const policyDirect = await jsonRequest<{
      chat: { revision: number; maxCalls: number };
      translation: { autoTranslate: boolean };
    }>(url, 'PUT', '/api/generation-policy', {
      chat: { maxCalls: 7 },
      translation: { autoTranslate: false },
    });
    expect(policyDirect.status).toBe(200);
    expect(policyDirect.body.chat.maxCalls).toBe(7);
    expect(policyDirect.body.translation.autoTranslate).toBe(false);

    const policyConflict = await jsonRequest(url, 'PUT', '/api/generation-policy', {
      expectedRevisions: { chat: 0 },
      chat: { maxCalls: 5 },
    });
    expect(policyConflict.status).toBe(409);

    const loreDirect = await jsonRequest<{ enabled: boolean }>(
      url,
      'PUT',
      '/api/lore-context-defaults',
      {
        enabled: true,
        tokenEstimator: 'o200k_base-text-v1',
        maxRetainedTokens: 20000,
        maxRetainedEntries: 40,
        maxPinnedTokens: 8000,
        judgment: { threshold: 0.65, maxSelectedTokens: 24000, maxInputTokens: 262000 },
      }
    );
    expect(loreDirect.status).toBe(200);
    expect(loreDirect.body.enabled).toBe(true);

    const removedJevEndpoint = await jsonRequest(
      url,
      'PUT',
      '/api/provider-management/jev/settings',
      { images: true, longContext: true }
    );
    expect(removedJevEndpoint.status).toBe(404);

    const typesafeConn = await jsonRequest<{ id: string }>(url, 'POST', '/api/connections', {
      title: 'TypeSafe AI',
      protocol: 'typesafe-systemone-v1',
      endpoint: 'https://api.typesafe.ai/v1',
      apiKey: 'ts-v073-key',
      enabled: true,
    });
    expect(typesafeConn.status).toBe(200);

    const typesafeModel = await jsonRequest<{ id: string; longContext?: boolean }>(
      url,
      'POST',
      '/api/model-presets',
      {
        title: 'JEV',
        connectionId: typesafeConn.body.id,
        modelId: 'jev-latest',
        maxOutputTokens: 256,
        temperature: null,
        longContext: false,
        enabled: true,
      }
    );
    expect(typesafeModel.status).toBe(200);

    const savedTypesafe = await jsonRequest<{
      judgment: {
        provider: string;
        connectionId: string;
        modelId: string;
        images: boolean;
        longContext?: boolean;
      };
    }>(url, 'PUT', '/api/model-workspace', {
      judgment: {
        provider: 'typesafe-compatible',
        connectionId: typesafeConn.body.id,
        modelId: 'jev-latest',
        images: true,
        longContext: true,
      },
    });
    expect(savedTypesafe.status).toBe(200);
    expect(savedTypesafe.body.judgment).toEqual({
      provider: 'typesafe-compatible',
      connectionId: typesafeConn.body.id,
      modelId: 'jev-latest',
      images: true,
      longContext: true,
    });
  });

  it('merges and persists cross-device workspace preferences via /api/user-preferences without altering DB schema', async () => {
    const { url } = await setup();

    const empty = await jsonRequest<{ revision: number }>(url, 'GET', '/api/user-preferences');
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ revision: 0 });

    const first = await jsonRequest<{
      revision: number;
      readingLanguage?: string;
      favoriteThemes?: string[];
      botTreeSort?: string;
    }>(url, 'PUT', '/api/user-preferences', {
      readingLanguage: 'original',
      favoriteThemes: ['builtin:classic-frame', 'builtin:letter'],
      botTreeSort: 'manual',
    });
    expect(first.status).toBe(200);
    expect(first.body.revision).toBe(1);
    expect(first.body.readingLanguage).toBe('original');
    expect(first.body.favoriteThemes).toEqual(['builtin:classic-frame', 'builtin:letter']);
    expect(first.body.botTreeSort).toBe('manual');

    // Second partial patch merges cleanly and keeps prior fields intact
    const second = await jsonRequest<{
      revision: number;
      readingLanguage?: string;
      favoriteThemes?: string[];
      botTreeSort?: string;
      botTreeOrder?: string[];
      responseDisplay?: string;
    }>(url, 'PUT', '/api/user-preferences', {
      responseDisplay: 'complete',
      botTreeOrder: ['bot:a', 'bot:b'],
    });
    expect(second.status).toBe(200);
    expect(second.body.revision).toBe(2);
    expect(second.body.readingLanguage).toBe('original');
    expect(second.body.favoriteThemes).toEqual(['builtin:classic-frame', 'builtin:letter']);
    expect(second.body.botTreeSort).toBe('manual');
    expect(second.body.botTreeOrder).toEqual(['bot:a', 'bot:b']);
    expect(second.body.responseDisplay).toBe('complete');

    // Explicit stale expectedRevision still triggers 409
    const conflict = await jsonRequest(url, 'PUT', '/api/user-preferences', {
      expectedRevision: 0,
      readingLanguage: 'translation',
    });
    expect(conflict.status).toBe(409);
  });
});
