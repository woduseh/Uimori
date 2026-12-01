import type { HelperEditor, HelperTaskSnapshot } from '../../core/helper.js';
import type { Json } from '../../core/transport.js';
import { tokenFit } from './helper-read-fit.js';
import { readHelperEditor, readHelperResource } from './helper-resource-editing.js';
import { helperSceneEditTarget, sceneTranslationState } from './helper-scene-tools.js';
import { sceneMemos } from '../chat/scene-memos.js';
import type { Store } from '../store.js';

const LATEST_SCENE_EXCERPT_CHARS = 1_200;
const EDITOR_FOCUS_EXCERPT_CHARS = 2_000;
const EDITOR_PRELOAD_DRAFT_FOCUS_CHARS = 8_000;
const EDITOR_PRELOAD_SAVED_FOCUS_CHARS = 10_000;

function excerptText(text: string, maxChars: number) {
  if (text.length <= maxChars) return { text, totalChars: text.length, truncated: false };
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  return {
    text: `${text.slice(0, head)}\n…(${text.length - maxChars} chars omitted)…\n${text.slice(text.length - tail)}`,
    totalChars: text.length,
    truncated: true,
  };
}

function latestChatFailure(store: Store, chatId: string): Record<string, Json> | null {
  const run = store.db
    .prepare(
      "SELECT id, error, created_at FROM runs WHERE chat_id=? AND status='failed' ORDER BY rowid DESC LIMIT 1"
    )
    .get(chatId) as { id?: string; error?: string | null; created_at?: string } | undefined;
  const job = store.db
    .prepare(
      "SELECT id, kind, error, created_at FROM jobs WHERE chat_id=? AND status='failed' ORDER BY rowid DESC LIMIT 1"
    )
    .get(chatId) as
    | { id?: string; kind?: string; error?: string | null; created_at?: string }
    | undefined;
  const ill = store.db
    .prepare(
      "SELECT id, error, created_at FROM illustration_jobs WHERE chat_id=? AND status='failed' ORDER BY rowid DESC LIMIT 1"
    )
    .get(chatId) as { id?: string; error?: string | null; created_at?: string } | undefined;

  const candidates: Record<string, Json>[] = [];
  if (run?.id) {
    candidates.push({
      kind: 'run',
      id: run.id,
      error: run.error ?? 'FAILED',
      createdAt: run.created_at ?? '',
    });
  }
  if (job?.id) {
    candidates.push({
      kind: 'job',
      jobKind: job.kind ?? 'job',
      id: job.id,
      error: job.error ?? 'FAILED',
      createdAt: job.created_at ?? '',
    });
  }
  if (ill?.id) {
    candidates.push({
      kind: 'illustration',
      id: ill.id,
      error: ill.error ?? 'FAILED',
      createdAt: ill.created_at ?? '',
    });
  }
  candidates.sort((a, b) =>
    String(a.createdAt) < String(b.createdAt)
      ? 1
      : String(a.createdAt) > String(b.createdAt)
        ? -1
        : 0
  );

  return candidates[0] ?? null;
}

export function helperChatOrientation(
  store: Store,
  chatId: string,
  writing: NonNullable<HelperTaskSnapshot['writing']>
): Record<string, Json> {
  const chat = store.chat(chatId);
  const context = store.context.current(chatId);
  const guide = store.storyGuide.get(chatId);
  const organization = store.organization.metadata(chatId);
  const profile = writing.profile;
  const mainModel = profile?.models?.main;
  const mainPrompt = profile?.promptPresets?.main;
  const visible = writing.history.filter((item) => item.sceneContext?.sceneEnabled !== false);
  const latest = writing.history.at(-1);
  const latestSource = latest ? store.source(latest.revision) : undefined;
  const failure = latestChatFailure(store, chatId);
  const memos = sceneMemos(store, chatId);
  const recentMemos = writing.history
    .flatMap((item, idx) => {
      const memo = memos.get(item.revision);
      return memo ? [{ sourceId: item.revision, sceneIndex: idx + 1, memo }] : [];
    })
    .slice(-20);

  return {
    title: chat.title,
    titleRevision: chat.titleRevision ?? 0,
    settingsRevision: writing.settingsRevision,
    settings: {
      maxCalls: writing.settings.maxCalls,
      storyUi: writing.settings.storyUi ?? false,
      storyUiStyle: writing.settings.storyUiStyle ?? 'auto',
    },
    ...(profile ? { profileRevision: profile.revision } : {}),
    effective: {
      mainModel: mainModel ? { id: mainModel.id, title: mainModel.title } : null,
      mainPromptPreset: mainPrompt ? { id: mainPrompt.id, title: mainPrompt.title } : null,
    },
    notesRevision: context.notesRevision,
    activeContextRevision: context.activeRevision,
    storyGuide: {
      revision: guide.revision,
      enabled: guide.config.enabled,
      work: guide.config.work || null,
    },
    ...(organization
      ? {
          botId: organization.botId,
          folderId: organization.folderId,
          organizationRevision: organization.organizationRevision,
        }
      : {}),
    latestScene:
      latest && latestSource
        ? {
            ...helperSceneEditTarget(store, chatId, latest.revision),
            sceneNumber:
              latest.sceneContext?.sceneEnabled === false ? null : visible.length || null,
            translation: sceneTranslationState(store, latestSource),
            excerpt: excerptText(latest.text, LATEST_SCENE_EXCERPT_CHARS),
          }
        : null,
    ...(recentMemos.length ? { sceneMemos: recentMemos } : {}),
    ...(failure ? { latestFailure: failure } : {}),
  };
}

export function helperEditorOrientation(
  editor: HelperEditor | undefined,
  options: { store?: Store; preloadTokens?: number } = {}
): Record<string, Json> | null {
  if (!editor) return null;
  const preloadTokens = Math.max(0, Math.floor(options.preloadTokens ?? 0));
  const preload = preloadTokens > 0;
  const base: Record<string, Json> = {
    kind: editor.kind,
    targetId: editor.targetId,
    revision: editor.revision,
    title: editor.title,
    hasUnsavedInput: editor.source !== 'saved' && editor.model !== undefined,
    ...(editor.location ? { location: editor.location } : {}),
    ...(editor.focus ? { focus: editor.focus as unknown as Json } : {}),
  };
  const focusPath = editor.location?.path;
  if (!editor.model) {
    if (!preload || !options.store || !editor.targetId) return base;
    try {
      const overview = readHelperResource(
        options.store,
        editor.kind,
        editor.targetId,
        { limit: 15, textLimit: 400 },
        tokenFit(Math.min(4_000, preloadTokens))
      ) as Record<string, unknown>;
      if (overview && typeof overview === 'object') {
        base.overview = JSON.parse(JSON.stringify(overview)) as Json;
      }
      if (focusPath && focusPath.startsWith('/')) {
        const focused = readHelperResource(
          options.store,
          editor.kind,
          editor.targetId,
          { path: focusPath, limit: 10, textLimit: EDITOR_PRELOAD_SAVED_FOCUS_CHARS },
          tokenFit(Math.min(8_000, preloadTokens))
        );
        base.focusedValue = JSON.parse(JSON.stringify(focused)) as Json;
      }
    } catch {}
    return base;
  }
  try {
    const overview = readHelperEditor(
      editor,
      { limit: 15, textLimit: 400 },
      preload ? tokenFit(Math.min(4_000, preloadTokens)) : undefined
    ) as Record<string, unknown>;
    if (overview && typeof overview === 'object') {
      base.overview = JSON.parse(JSON.stringify(overview)) as Json;
    }
    if (focusPath && focusPath.startsWith('/')) {
      const focused = readHelperEditor(
        editor,
        {
          path: focusPath,
          limit: 10,
          textLimit: preload
            ? editor.source === 'saved'
              ? EDITOR_PRELOAD_SAVED_FOCUS_CHARS
              : EDITOR_PRELOAD_DRAFT_FOCUS_CHARS
            : EDITOR_FOCUS_EXCERPT_CHARS,
        },
        preload ? tokenFit(Math.min(8_000, preloadTokens)) : undefined
      );
      base.focusedValue = JSON.parse(JSON.stringify(focused)) as Json;
    }
  } catch {}
  return base;
}
