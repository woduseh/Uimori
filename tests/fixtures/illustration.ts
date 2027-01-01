import {
  emptyIllustrationPreset,
  type IllustrationPreset,
  type IllustrationPresetDefinition,
} from '../../core/illustration-presets.js';
import { saveResource } from '../../server/library/resource-service.js';
import {
  selectIllustrationPreset,
  illustrationPresetPreferences,
} from '../../server/illustration/illustration-presets.js';
import type { Store, Source } from '../../server/store.js';
import { defaultIllustrationSettings, type IllustrationSettings } from '../../core/illustration.js';
import {
  illustrationJob,
  illustrationSlots,
  reserveIllustrationPlan,
  type ReserveOptions,
} from '../../server/illustration/illustrations.js';
import { illustrationSettings } from '../../server/illustration/illustration-settings.js';
import { modelWorkspace, updateModelWorkspace } from '../../server/library/prompt-workspace.js';
import { HttpError } from '../../server/request-validation.js';
import { onTestFinished } from 'vitest';
import { loopbackProvider, writeSse } from './loopback-provider.js';

export async function promptModel(
  store: Store,
  reply: ((body: string) => string) | { refusal: string },
  options: { modelId?: string; inputTokenLimit?: number } = {}
) {
  const provider = await loopbackProvider(async (request, response) => {
    if (typeof reply === 'function') {
      await writeSse(response, [
        { type: 'text_delta', delta: reply(request.body) },
        { type: 'done', reason: 'stop' },
      ]);
    } else {
      await writeSse(response, [
        { type: 'refusal', message: reply.refusal },
        { type: 'done', reason: 'refusal' },
      ]);
    }
  });
  onTestFinished(provider.close);
  const connection = store.product.connection({
    title: 'Loopback prompt model',
    protocol: 'fixture-sse-v1',
    endpoint: provider.endpoint,
    enabled: true,
  });
  const model = store.product.model({
    title: 'Prompt writer',
    connectionId: connection.id,
    modelId: 'fixture-prompt-writer',
    maxOutputTokens: 512,
    temperature: null,
    ...options,
  });
  return { provider, model };
}

export function setIllustrationPromptModel(store: Store, modelId: string | null) {
  const workspace = modelWorkspace(store);
  return updateModelWorkspace(store, {
    expectedRevision: workspace.revision,
    routes: workspace.routes,
    translationPolicy: workspace.translationPolicy,
    illustrationPromptModel: modelId ? { id: modelId } : null,
  });
}

export function referenceAsset(store: Store, chatId: string, title: string) {
  return store.assets.create(chatId, {
    title,
    mime: 'image/png',
    base64: PNG_BASE64,
    description: '',
    actor: title,
    outfit: '',
    location: '',
    allowedUse: 'both',
  }).id;
}

export function reserveIllustration(
  store: Store,
  source: Source,
  origin: 'automatic' | 'manual',
  options: ReserveOptions = {}
) {
  const settings = options.settings ?? illustrationSettings(store);
  const slots = illustrationSlots(store, source.id);
  if (slots.active > 0) throw new HttpError(409, 'ILLUSTRATION_ACTIVE');
  if (slots.total >= settings.maxPerSource) throw new HttpError(409, 'ILLUSTRATION_LIMIT_REACHED');
  const job = reserveIllustrationPlan(store, source, origin, {
    ...options,
    settings,
    maxTargets: 1,
  });
  const { plan: _plan, research: _research, ...input } = job.input;
  store.db
    .prepare('UPDATE illustration_jobs SET input=? WHERE id=?')
    .run(JSON.stringify({ ...input, task: 'render' }), job.id);
  return illustrationJob(store, job.id);
}

export function fixtureSettings(
  overrides: Partial<Omit<IllustrationSettings, 'codex' | 'comfyui'>> & {
    codex?: Partial<IllustrationSettings['codex']>;
    comfyui?: Partial<IllustrationSettings['comfyui']>;
  } = {}
): IllustrationSettings {
  const base = defaultIllustrationSettings();
  return {
    ...base,
    generator: 'fixture',
    ...overrides,
    codex: { ...base.codex, ...(overrides.codex ?? {}) },
    comfyui: { ...base.comfyui, ...(overrides.comfyui ?? {}) },
  };
}
export const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==';

export function fixtureIllustrationPreset(
  store: Store,
  overrides: Partial<Omit<IllustrationPresetDefinition, 'comfyui' | 'novelai'>> & {
    comfyui?: Partial<IllustrationPresetDefinition['comfyui']>;
    novelai?: Partial<IllustrationPresetDefinition['novelai']>;
  } = {}
) {
  const base = emptyIllustrationPreset('Synthetic illustration preset');
  const preset = saveResource(store, {
    kind: 'illustration-preset',
    id: null,
    model: {
      ...base,
      generator: overrides.comfyui?.workflow?.trim() ? 'comfyui' : 'codex',
      ...overrides,
      comfyui: { ...base.comfyui, ...overrides.comfyui },
      novelai: { ...base.novelai, ...overrides.novelai },
    },
  }).saved as IllustrationPreset;
  selectIllustrationPreset(store, {
    scope: 'global',
    presetId: preset.id,
    expectedRevision: illustrationPresetPreferences(store).revision,
  });
  return preset;
}
