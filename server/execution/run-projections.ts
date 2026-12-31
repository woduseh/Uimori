import { modelRefSchema } from '#contracts/operations';
import { defaultProfile } from '../../core/product.js';
import { translationPolicy } from '../../core/translation-settings.js';
import { validateCurrentPrompt } from '../library/prompt-workspace.js';
import { validateModelSnapshot } from '../providers/provider-validation.js';
import { executionSnapshot } from './execution-snapshot.js';
import { translationSnapshot } from '../../core/translation-context.js';
import type { Run, RunReceipt, RunSnapshot, Source } from '../../core/types.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { parseInput, prefersMinimal } from '../endpoint.js';
import { HttpError, number, record } from '../request-validation.js';
import type { Store } from '../store.js';

export function readRunStatus(store: Pick<Store, 'db'>, id: string): Run['status'] {
  const row = store.db.prepare('SELECT status FROM runs WHERE id=?').get(id) as
    | { status: Run['status'] }
    | undefined;
  if (!row) throw new HttpError(404, 'Run not found');
  return row.status;
}

export function readRunState(
  store: Pick<Store, 'db'>,
  id: string
): Pick<Run, 'id' | 'chatId' | 'status' | 'request'> {
  const row = store.db
    .prepare('SELECT id,chat_id AS chatId,status,request FROM runs WHERE id=?')
    .get(id) as Pick<Run, 'id' | 'chatId' | 'status' | 'request'> | undefined;
  if (!row) throw new HttpError(404, 'Run not found');
  return row;
}

export function runResponse(prefer: unknown, run: Run): Run | RunReceipt {
  if (!prefersMinimal(prefer)) return run;
  const { snapshot: _snapshot, inputs: _inputs, toolEvents: _toolEvents, ...receipt } = run;
  return receipt;
}

export function readStoredRunSnapshot(store: Pick<Store, 'db'>, id: string): RunSnapshot {
  const row = store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(id) as
    | { snapshot: string }
    | undefined;
  if (!row) throw new HttpError(404, 'Run not found');
  return JSON.parse(row.snapshot) as RunSnapshot;
}

export function buildStandaloneSourceSnapshot(
  store: Store,
  source: Pick<Source, 'id' | 'chatId' | 'parentRevision' | 'requestText' | 'isOpening'>
): RunSnapshot {
  const chat = store.chat(source.chatId);
  const settings = resolveRunSettings(store.db, chat.settings);
  const profile = store.profiles.snapshot(source.chatId, 'inspect', source.parentRevision);
  return {
    settled: true,
    chatId: source.chatId,
    parentRevision: source.parentRevision,
    settingsRevision: chat.settingsRevision,
    settings,
    request: source.requestText ?? '',
    history: source.parentRevision ? store.history(source.parentRevision) : [],
    resources: store.profiles.resources(source.chatId, profile),
    profile,
  };
}

export function readSourceStoredSnapshot(
  store: Store,
  source: Pick<Source, 'id' | 'chatId' | 'runId' | 'parentRevision' | 'requestText' | 'isOpening'>
): RunSnapshot {
  if (source.runId) return readStoredRunSnapshot(store, source.runId);
  return buildStandaloneSourceSnapshot(store, source);
}

export function readRunSnapshot(store: Store, id: string): RunSnapshot {
  return executionSnapshot(store, readStoredRunSnapshot(store, id));
}

export function readSourceRunSnapshot(
  store: Store,
  source: Pick<Source, 'id' | 'chatId' | 'runId' | 'parentRevision' | 'requestText' | 'isOpening'>
): RunSnapshot {
  if (source.runId) return readRunSnapshot(store, source.runId);
  return executionSnapshot(store, buildStandaloneSourceSnapshot(store, source));
}

export function readSourceTranslationSelection(
  store: Store,
  source: Pick<Source, 'id' | 'chatId' | 'runId' | 'parentRevision' | 'requestText' | 'isOpening'>,
  input: unknown
): RunSnapshot {
  const stored = readSourceStoredSnapshot(store, source);
  return resolveTranslationSelectionFromStored(store, stored, input);
}

function resolveTranslationSelectionFromStored(
  store: Store,
  stored: RunSnapshot,
  input: unknown
): RunSnapshot {
  let snapshot = stored;
  if (stored.settled) {
    const hasJudgmentRecovery =
      !!input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.hasOwn(input, 'judgmentRecovery') &&
      (input as { judgmentRecovery?: unknown }).judgmentRecovery !== undefined;
    if (
      hasJudgmentRecovery ||
      (input &&
        typeof input === 'object' &&
        Object.hasOwn(input, 'translationModelSelection') &&
        Object.hasOwn(input, 'translationPrompt'))
    ) {
      const { chatId, revision } = store.profiles.get(stored.chatId);
      snapshot = {
        ...stored,
        profile: { chatId, revision, routes: { main: null, translation: null }, models: {} },
      };
    } else {
      snapshot = {
        ...stored,
        profile: store.profiles.snapshot(stored.chatId, 'inspect', stored.parentRevision),
      };
    }
  }
  return resolveJobPrompt(translationSnapshot(snapshot, 'source-only'), input);
}

export function resolveJobPrompt(snapshot: RunSnapshot, input: unknown): RunSnapshot {
  const resolved = structuredClone(snapshot);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return resolved;
  const data = record(input);
  const isJudgmentRecovery =
    Object.hasOwn(data, 'judgmentRecovery') && data.judgmentRecovery !== undefined;
  if (Object.hasOwn(data, 'translationGuide'))
    resolved.translationGuide = structuredClone(data.translationGuide);

  if (!isJudgmentRecovery) {
    if (Object.hasOwn(data, 'translationModelSelection')) {
      resolved.profile ??= { ...defaultProfile(resolved.chatId), models: {} };
      if (data.translationModelSelection === null) {
        if (data.translationModelSnapshot != null)
          throw new HttpError(400, 'translation model snapshot requires selection');
        delete resolved.profile.models.translation;
        resolved.profile.routes.translation = null;
      } else {
        const reference = parseInput(modelRefSchema, data.translationModelSelection);
        const model = validateModelSnapshot(data.translationModelSnapshot);
        if (model.id !== reference.id)
          throw new HttpError(400, 'translation model snapshot mismatch');
        resolved.profile.models.translation = model;
        resolved.profile.routes.translation = reference;
      }
    } else if (Object.hasOwn(data, 'translationModelSnapshot')) {
      throw new HttpError(400, 'translation model snapshot requires selection');
    }

    if (Object.hasOwn(data, 'translationPrompt')) {
      const current = validateCurrentPrompt(data.translationPrompt, 'translation');
      const revision = number(data.promptWorkspaceRevision, 'prompt workspace revision');
      const preset = {
        ...current,
        id: 'current-translation',
        revision,
        role: 'translation' as const,
      };
      resolved.profile ??= { ...defaultProfile(resolved.chatId), models: {} };
      resolved.profile.prompts = {
        ...resolved.profile.prompts,
        translation: { id: preset.id, revision },
      };
      resolved.profile.promptPresets = { ...resolved.profile.promptPresets, translation: preset };
      resolved.profile.promptControls = {
        ...resolved.profile.promptControls,
        [`${preset.id}@${revision}`]: { values: current.values, combinations: [] },
      };
      if (data.translationPolicy) {
        const policy = translationPolicy(data.translationPolicy);
        resolved.settings.maxCalls = policy.maxCalls;
      }
    }
  }
  return resolved;
}
