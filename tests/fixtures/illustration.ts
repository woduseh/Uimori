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
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Store, type Source } from '../../server/store.js';
import { defaultIllustrationSettings, type IllustrationSettings } from '../../core/illustration.js';
import { createFixtureChat } from './chat.js';
import {
  illustrationJob,
  illustrationSlots,
  reserveIllustrationPlan,
  type ReserveOptions,
} from '../../server/illustration/illustrations.js';
import { illustrationSettings } from '../../server/illustration/illustration-settings.js';
import { HttpError } from '../../server/request-validation.js';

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

export function illustrationDatabases(prefix: string) {
  const owned: { directory: string; store: Store }[] = [];
  const root = realpathSync(tmpdir());
  return {
    create() {
      const directory = mkdtempSync(join(root, prefix));
      const store = new Store(join(directory, 'synthetic.sqlite'));
      owned.push({ directory, store });
      return store;
    },
    cleanup() {
      for (const { directory, store } of owned.splice(0)) {
        try {
          store.close();
        } catch {}
        const path = resolve(directory),
          rel = relative(root, path);
        if (isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith(prefix))
          throw new Error('Unsafe synthetic fixture cleanup');
        rmSync(path, { recursive: true, force: true });
      }
    },
  };
}
export function completedSource(
  store: Store,
  chatId: string,
  text = 'A lantern swung above the quiet river.\n\nMira waited on the pier.'
): Source {
  const chat = store.chat(chatId);
  const profile = store.product.snapshot(chatId);
  const request = `Synthetic scene ${randomUUID()}`;
  const run = store.createRun(
    chatId,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (selected) => ({
      chatId,
      parentRevision: selected.headRevision,
      settingsRevision: selected.settingsRevision,
      settings: selected.settings,
      request,
      history: store.history(selected.headRevision),
      profile,
      resources: store.product.resources(chatId, profile),
    })
  ).run;
  store.startRun(run.id);
  return store.source(
    store.completeRun(run.id, text, {
      modelCalls: 0,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    }).id
  );
}
export function chatWithSource(store: Store, title = 'Synthetic illustration chat') {
  const chat = createFixtureChat(store, title);
  return { chat, source: completedSource(store, chat.id) };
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
