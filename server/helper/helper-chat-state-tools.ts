import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_READ_FIT, type HelperReadFit } from './helper-read-fit.js';
import { REQUEST_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { HelperTask } from '../../core/helper.js';
import type { LogicalMessage } from '../../core/risu-prompt.js';
import { textTokenExcerpt } from '../../core/text-tokens.js';
import { chatVariableView } from '../chat/chat-variable-context.js';
import { updateChatVariables } from '../chat/chat-variables.js';
import { recordHelperTaskResult } from './helper-task-results.js';
import type { HelperTaskResultTarget } from '../../core/helper.js';
import type { Content } from '../../core/product.js';
import type { ContentAttachment } from '../../core/risu-content.js';
import type { Bookmark } from '../../core/reading-state.js';
import {
  addBookmark,
  deleteBookmark,
  listBookmarks,
  updateBookmark,
} from '../chat/reading-state.js';
import {
  chatOperations,
  helperUpdateStoryGuideInput,
  helperWriteVariablesInput,
  personalWorkspaceOperations,
} from '#contracts/operations';
import { parseInput } from '../endpoint.js';
import { readSceneContext, updateSceneContext } from '../chat/scene-context.js';
import type { HelperWorkspace } from './helper-workspace.js';
import { sceneRequestLore } from '../execution/request-lore.js';
import { sceneTitle, setSceneTitle } from '../chat/scene-titles.js';
import { inspectNextRequest } from '../execution/request-preview.js';
import { fields, HttpError, isSha256Hex, number, record, text } from '../request-validation.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { attachableContent } from '../library/product-store.js';
import type { Store } from '../store.js';

const MESSAGE_OPENING_CHARS = 160;
const VALUE_PREVIEW_CHARS = 300;

function boundary(value: string, at: number) {
  return at > 0 &&
    /[\uD800-\uDBFF]/u.test(value[at - 1] ?? '') &&
    /[\uDC00-\uDFFF]/u.test(value[at] ?? '')
    ? at - 1
    : at;
}

function textPage<T extends object>(
  value: string,
  args: Record<string, unknown>,
  wrap: (page: object) => T,
  fits: HelperReadFit
): T {
  const start = boundary(value, number(args.textOffset ?? 0, 'text offset', 0, value.length));
  const limit =
    args.textLimit === undefined
      ? textTokenExcerpt(value.slice(start), 3000).text.length
      : number(args.textLimit, 'text limit', 1, 10000);
  let end = boundary(value, Math.min(value.length, start + limit));
  if (end === start && start < value.length) end = Math.min(value.length, start + 2);
  const page = () =>
    wrap({
      text: value.slice(start, end),
      range: { start, end, unit: 'utf16-code-unit' },
      totalChars: value.length,
      nextOffset: end < value.length ? end : null,
    });
  while (end - start > 2 && !fits(page()))
    end = boundary(value, start + Math.max(2, Math.floor((end - start) / 2)));
  return page();
}

function listPage<T, R extends object>(
  items: readonly T[],
  start: number,
  limit: number,
  wrap: (page: T[], nextOffset: number | null) => R,
  fits: HelperReadFit
): R {
  let count = Math.min(limit, Math.max(0, items.length - start));
  const page = () => {
    const end = start + count;
    return wrap(items.slice(start, end), end < items.length ? end : null);
  };
  while (count > 1 && !fits(page())) count = Math.max(1, Math.floor(count / 2));
  return page();
}

const opening = (value: string, chars: number) =>
  value.length <= chars ? value : `${value.slice(0, boundary(value, chars))}…`;

function messageText(message: LogicalMessage): string {
  return message.content
    .map((part) =>
      part.type === 'text' ? part.text : part.type === 'image' ? '[image]' : '[file]'
    )
    .join('');
}

async function readChatPreview(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  fits: HelperReadFit
) {
  fields(args, [
    'request',
    'contains',
    'message',
    'offset',
    'limit',
    'textOffset',
    'textLimit',
    'expectedPromptHash',
  ]);
  const request =
    args.request === undefined ? '' : text(args.request, 'request', REQUEST_TEXT_MAX_CHARS, true);
  const contains =
    args.contains === undefined ? undefined : text(args.contains, 'contains', 200).toLowerCase();
  if (args.expectedPromptHash !== undefined && !isSha256Hex(args.expectedPromptHash))
    throw new HttpError(400, 'Invalid expectedPromptHash');
  if (args.message !== undefined && (contains !== undefined || args.offset !== undefined))
    throw new HttpError(400, 'message reads one message; omit contains and offset');
  if (args.message === undefined && (args.textOffset !== undefined || args.textLimit !== undefined))
    throw new HttpError(400, 'textOffset and textLimit need message');
  const { preview, compilation, loreContext } = await inspectNextRequest(store, chatId, request);
  const messages = compilation?.messages ?? [];
  const promptHash = compilation
    ? createHash('sha256').update(JSON.stringify(messages)).digest('hex')
    : null;
  if (args.expectedPromptHash !== undefined && args.expectedPromptHash !== promptHash)
    throw new HelperToolError(
      409,
      'PREVIEW_CHANGED',
      'The chat or its settings changed since that page. Start again from the first page.'
    );
  const describe = (item: LogicalMessage, index: number, body: string) => ({
    index,
    role: item.role,
    origin: item.provenance.origin,
    blockId: item.provenance.blockId,
    ...(item.provenance.sourceRevision ? { sourceId: item.provenance.sourceRevision } : {}),
    ...(item.completion === 'prefill' ? { prefill: true } : {}),
    chars: body.length,
  });
  if (args.message !== undefined) {
    if (!compilation) throw new HttpError(409, preview.error ?? 'PREVIEW_UNAVAILABLE');
    const index = number(args.message, 'message index', 0, Math.max(0, messages.length - 1));
    const item = messages[index];
    if (!item) throw new HttpError(400, 'The preview has no messages');
    const body = messageText(item);
    return textPage(
      body,
      args,
      (page) => ({
        promptHash,
        ...describe(item, index, body),
        ...page,
      }),
      fits
    );
  }
  const listed = messages
    .map((item, index) => ({ item, index, body: messageText(item) }))
    .filter(({ body }) => contains === undefined || body.toLowerCase().includes(contains));
  const start = number(args.offset ?? 0, 'offset', 0);
  const limit = number(args.limit ?? 20, 'limit', 1, 50);
  return listPage(
    listed,
    start,
    limit,
    (page, nextOffset) => ({
      preview: {
        scope: preview.scope,
        stale: preview.snapshot.stale,
        selected: preview.selected,
        tokens: {
          estimatedInputTokens: preview.tokens.estimatedInputTokens,
          inputTokenLimit: preview.tokens.inputTokenLimit,
          utilization: preview.tokens.utilization,
          status: preview.tokens.status,
        },
        summary: preview.summary,
        error: preview.error,
        caveats: preview.caveats,
      },
      promptHash,
      ...(start === 0
        ? {
            lore: {
              enabled: preview.lore.enabled,
              pinnedEntries: preview.lore.pinnedEntries,
              selectionPending: preview.lore.selectionPending,
              retained: (loreContext?.entries ?? [])
                .slice(0, 50)
                .map((entry) => ({ id: entry.id, title: entry.title, chars: entry.text.length })),
              retainedTotal: loreContext?.entries.length ?? 0,
            },
            excludedBlocks: (compilation?.trace ?? [])
              .filter((block) => !block.included)
              .slice(0, 50)
              .map((block) => ({ blockId: block.blockId, reason: block.reason ?? null })),
            warnings: (compilation?.warnings ?? []).slice(0, 20).map((item) => opening(item, 300)),
          }
        : {}),
      messages: page.map(({ item, index, body }) => {
        const at = contains === undefined ? -1 : body.toLowerCase().indexOf(contains);
        return {
          ...describe(item, index, body),
          opening: opening(body, MESSAGE_OPENING_CHARS),
          ...(at >= 0 ? { matchOffset: at } : {}),
        };
      }),
      total: listed.length,
      totalMessages: messages.length,
      nextOffset,
    }),
    fits
  );
}

function readSceneLore(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  fits: HelperReadFit
) {
  fields(args, ['sourceId', 'offset', 'limit']);
  const chat = store.chat(chatId);
  const sourceId =
    args.sourceId === undefined ? chat.headRevision : text(args.sourceId, 'source ID', 100);
  if (!sourceId) return { sourceId: null, attemptId: null, lore: null };
  if (!store.history(chat.headRevision).some((item) => item.revision === sourceId))
    throw new HelperToolError(404, 'SCENE_NOT_IN_CHAT', 'Find the scene id with chat.read.');
  const { attemptId, lore } = sceneRequestLore(store, sourceId);
  if (!lore) return { sourceId, attemptId, lore: null };
  const start = number(args.offset ?? 0, 'offset', 0);
  const limit = number(args.limit ?? 50, 'limit', 1, 200);
  return listPage(
    lore.entries,
    start,
    limit,
    (entries, nextOffset) => ({
      sourceId,
      attemptId,
      status: lore.status,
      ...(lore.selection ? { selection: lore.selection } : {}),
      entries,
      total: lore.entries.length,
      nextOffset,
    }),
    fits
  );
}

function readHelperChatVariables(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  fits: HelperReadFit
) {
  fields(args, ['query', 'name', 'offset', 'limit', 'textOffset', 'textLimit']);
  const view = chatVariableView(store, chatId);
  const guards = {
    revision: view.revision,
    sourceHash: view.sourceHash,
    pending: view.pending,
    ...(view.variableDefaultsError ? { variableDefaultsError: view.variableDefaultsError } : {}),
  };
  const defaults = view.defaults as Record<string, string>;
  const resolved = view.resolved as Record<string, string>;
  const value = (name: string) => resolved[name] ?? view.values[name] ?? defaults[name] ?? '';
  if (args.name !== undefined) {
    if (args.query !== undefined || args.offset !== undefined || args.limit !== undefined)
      throw new HttpError(400, 'name reads one variable; omit query, offset and limit');
    const name = text(args.name, 'variable name', 1000);
    if (!(name in resolved || name in view.values || name in defaults))
      throw new HelperToolError(
        404,
        'CHAT_VARIABLE_NOT_FOUND',
        'List the names with chat.variables.read.'
      );
    return textPage(
      value(name),
      args,
      (page) => ({
        ...guards,
        name,
        overridden: Object.hasOwn(view.values, name),
        ...(Object.hasOwn(defaults, name) ? { defaultLength: defaults[name]!.length } : {}),
        ...page,
      }),
      fits
    );
  }
  if (args.textOffset !== undefined || args.textLimit !== undefined)
    throw new HttpError(400, 'textOffset and textLimit need name');
  const query = args.query === undefined ? undefined : text(args.query, 'query', 200).toLowerCase();
  const names = [
    ...new Set([...Object.keys(resolved), ...Object.keys(view.values), ...Object.keys(defaults)]),
  ]
    .filter((name) => query === undefined || name.toLowerCase().includes(query))
    .sort();
  const start = number(args.offset ?? 0, 'offset', 0);
  const limit = number(args.limit ?? 50, 'limit', 1, 200);
  return listPage(
    names,
    start,
    limit,
    (page, nextOffset) => ({
      ...guards,
      variables: page.map((name) => {
        const current = value(name);
        const fallback = defaults[name];
        return {
          name,
          value: opening(current, VALUE_PREVIEW_CHARS),
          ...(current.length > VALUE_PREVIEW_CHARS ? { valueLength: current.length } : {}),
          overridden: Object.hasOwn(view.values, name),
          ...(fallback === undefined
            ? {}
            : fallback === current
              ? { default: 'same' }
              : { default: opening(fallback, VALUE_PREVIEW_CHARS) }),
        };
      }),
      total: names.length,
      nextOffset,
    }),
    fits
  );
}

export async function readHelperChatState(
  store: Store,
  chatId: string,
  name: string,
  value: unknown,
  fits: HelperReadFit = DEFAULT_READ_FIT
): Promise<unknown> {
  const args = record(value);
  if (name === 'chat.preview') return readChatPreview(store, chatId, args, fits);
  if (name === 'scene.lore') return readSceneLore(store, chatId, args, fits);
  if (name === 'chat.variables.read') return readHelperChatVariables(store, chatId, args, fits);
  if (name === 'chat.profile.read') {
    fields(args, []);
    return readChatProfile(store, chatId);
  }
  if (name === 'chat.bookmark' && args.action === 'read') {
    fields(args, ['action']);
    return { chatId, bookmarks: listBookmarks(store, chatId).map(bookmarkView) };
  }
  throw new HelperToolError(400, 'UNKNOWN_CHAT_STATE_TOOL');
}

type ResultTask = Pick<HelperTask, 'id' | 'conversationId'>;

export function applyHelperChatState(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  chatId: string,
  name: string,
  value: unknown
): { changed: boolean } & Record<string, unknown> {
  const args = record(value);
  if (name === 'chat.variables.update')
    return updateHelperChatVariables(store, workspace, task, receiptId, chatId, args);
  if (name === 'chat.guide.update')
    return updateHelperStoryGuide(store, workspace, task, receiptId, chatId, args);
  if (name === 'scene.title') return nameScene(store, workspace, task, receiptId, chatId, args);
  if (name === 'chat.profile.update')
    return updateChatProfile(store, workspace, task, receiptId, chatId, args);
  if (name === 'scene.context.update')
    return updateHelperSceneContext(store, workspace, task, receiptId, chatId, args);
  if (name === 'chat.bookmark')
    return changeBookmark(store, workspace, task, receiptId, chatId, args);
  throw new HelperToolError(400, 'UNKNOWN_CHAT_STATE_TOOL');
}

function updateHelperChatVariables(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  chatId: string,
  args: Record<string, unknown>
) {
  const parsed = parseInput(helperWriteVariablesInput, args);
  const idempotencyKey = `helper:${createHash('sha256').update(receiptId).digest('hex')}`;
  return store.transaction(() => {
    const { view, changed, replayed } = updateChatVariables(
      store,
      { chatId, idempotencyKey, ...parsed },
      (id, saved) => chatVariableView(store, id, saved)
    );
    const set = !replayed && parsed.set ? Object.keys(parsed.set) : [];
    const unset = !replayed && parsed.unset ? parsed.unset : [];
    const chatTitle = store.chat(chatId).title;
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: 'chat.variables.update',
      requestedTargets: 1,
      targets: changed
        ? [
            {
              kind: 'settings',
              id: chatId,
              title: chatTitle,
              revision: view.revision,
              setting: 'chat.variables',
            },
          ]
        : [],
    });
    return {
      changed,
      revision: view.revision,
      sourceHash: view.sourceHash,
      set,
      unset,
    };
  });
}

function updateHelperStoryGuide(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  chatId: string,
  args: Record<string, unknown>
) {
  const parsed = parseInput(helperUpdateStoryGuideInput, args);
  return store.transaction(() => {
    const { detail, changed } = store.storyGuide.applyUpdate({ chatId, ...parsed });
    const chatTitle = store.chat(chatId).title;
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: 'chat.guide.update',
      requestedTargets: 1,
      targets: changed
        ? [
            {
              kind: 'settings',
              id: chatId,
              title: chatTitle,
              revision: detail.revision,
              setting: 'chat.storyGuide',
            },
          ]
        : [],
    });
    return {
      changed,
      revision: detail.revision,
      config: detail.config,
    };
  });
}

function nameScene(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  chatId: string,
  args: Record<string, unknown>
) {
  fields(args, ['sourceId', 'title', 'expectedTitle']);
  const sourceId = text(args.sourceId, 'source ID', 100);
  const chat = store.chat(chatId);
  if (!store.history(chat.headRevision).some((item) => item.revision === sourceId))
    throw new HelperToolError(404, 'SCENE_NOT_IN_CHAT', 'Find the scene id with chat.read.');
  const before = sceneTitle(store, sourceId);
  const saved = setSceneTitle(store, sourceId, {
    title: args.title,
    expectedTitle: args.expectedTitle,
  });
  const changed = saved.title !== before;
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: 'scene.title',
    requestedTargets: 1,
    targets: changed
      ? [{ kind: 'scene', id: sourceId, chatId, title: saved.title || chat.title, revision: 1 }]
      : [],
  });
  return { changed, sourceId, title: saved.title };
}

function attachmentView(store: Store, ref: ContentAttachment) {
  let title: string | null = null;
  try {
    title = store.product.stored<Content>('content', ref.id).title;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
  }
  return { id: ref.id, title, revision: ref.revision };
}

function readChatProfile(store: Store, chatId: string) {
  const profile = store.product.profile(chatId);
  const attached = profile.packageAttachments ?? [];
  const persona = attached.find((ref) => ref.role === 'persona');
  const bot = attached.find((ref) => ref.role === 'bot');
  return {
    chatId,
    profileRevision: profile.revision,
    bot: bot ? attachmentView(store, bot) : null,
    persona: persona ? attachmentView(store, persona) : null,
    modules: attached
      .filter((ref) => ref.role === 'module')
      .map((ref) => attachmentView(store, ref)),
    loreContext: profile.loreContext ?? null,
    authorNote: profile.authorNote ?? '',
  };
}

function attachable(
  store: Store,
  value: unknown,
  role: 'persona' | 'module',
  held: readonly ContentAttachment[]
): ContentAttachment {
  const id = text(value, `${role} ID`, 100);
  let content: Content;
  try {
    content = attachableContent(store.product, { id, role }, held);
  } catch (error) {
    if (error instanceof AppError && error.code === 'LIBRARY_ITEM_DELETED')
      throw new HelperToolError(404, 'LIBRARY_ITEM_DELETED', `${role} ${id} no longer exists.`);
    throw error;
  }
  if (content.kind !== role)
    throw new HttpError(400, `NOT_A_${role.toUpperCase()}: ${id} is a ${content.kind}.`);
  return { id: content.id, revision: content.revision, role };
}

function updateChatProfile(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  chatId: string,
  args: Record<string, unknown>
) {
  fields(args, ['expectedRevision', 'persona', 'modules', 'loreContext', 'authorNote']);
  const expectedRevision = number(args.expectedRevision, 'profile revision', 0);
  const requested = ['persona', 'modules', 'loreContext', 'authorNote'].filter(
    (key) => args[key] !== undefined
  );
  if (!requested.length) throw new HttpError(400, 'Pass at least one change');
  const prior = store.product.profile(chatId);
  if (prior.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
  const current = prior.packageAttachments ?? [];
  let packageAttachments: ContentAttachment[] | undefined;
  if (args.persona !== undefined || args.modules !== undefined) {
    if (args.modules !== undefined && !Array.isArray(args.modules))
      throw new HttpError(400, 'modules must be a list of module ids');
    packageAttachments = [
      ...current.filter((ref) => ref.role === 'bot'),
      ...(args.persona === undefined
        ? current.filter((ref) => ref.role === 'persona')
        : args.persona === null
          ? []
          : [attachable(store, args.persona, 'persona', current)]),
      ...(args.modules === undefined
        ? current.filter((ref) => ref.role === 'module')
        : (args.modules as unknown[]).map((id) => attachable(store, id, 'module', current))),
    ];
  }
  const keys = (refs: ContentAttachment[] | undefined) =>
    (refs ?? []).map((ref) => `${ref.role}:${ref.id}`);
  const unchanged =
    (packageAttachments === undefined ||
      isDeepStrictEqual(keys(packageAttachments), keys(prior.packageAttachments))) &&
    (args.loreContext === undefined ||
      isDeepStrictEqual(args.loreContext, prior.loreContext ?? null)) &&
    (args.authorNote === undefined || args.authorNote === (prior.authorNote ?? ''));
  if (unchanged) {
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: 'chat.profile.update',
      requestedTargets: requested.length,
      targets: [],
    });
    return { changed: false, ...readChatProfile(store, chatId) };
  }
  const { chatId: _chatId, ...change } = parseInput(chatOperations.updateProfile.input, {
    chatId,
    expectedRevision,
    image: prior.image,
    ...(packageAttachments ? { packageAttachments } : {}),
    ...(args.loreContext !== undefined ? { loreContext: args.loreContext } : {}),
    ...(args.authorNote !== undefined ? { authorNote: args.authorNote } : {}),
  });
  const saved = store.product.updateProfile(chatId, change);
  const chat = store.chat(chatId);
  const attachmentsChanged = !isDeepStrictEqual(
    keys(prior.packageAttachments),
    keys(saved.packageAttachments)
  );
  const loreChanged = !isDeepStrictEqual(prior.loreContext ?? null, saved.loreContext ?? null);
  const noteBefore = prior.authorNote ?? '';
  const noteAfter = saved.authorNote ?? '';
  const targets: HelperTaskResultTarget[] = [
    ...(attachmentsChanged ? ['chat.attachments'] : []),
    ...(loreChanged ? ['chat.loreContext'] : []),
  ].map((setting) => ({
    kind: 'settings' as const,
    id: chatId,
    title: chat.title,
    revision: saved.revision,
    setting,
  }));
  if (noteBefore !== noteAfter)
    targets.push({
      kind: 'settings',
      id: chatId,
      title: chat.title,
      revision: saved.revision,
      setting: 'chat.authorNote',
    });
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: 'chat.profile.update',
    requestedTargets: requested.length,
    targets,
  });
  return { changed: targets.length > 0, ...readChatProfile(store, chatId) };
}

function updateHelperSceneContext(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  chatId: string,
  args: Record<string, unknown>
) {
  fields(args, ['sourceId', 'expectedRevision', 'sceneEnabled', 'requestEnabled', 'requestText']);
  const sourceId = text(args.sourceId, 'source ID', 100);
  const chat = store.chat(chatId);
  if (!store.history(chat.headRevision).some((item) => item.revision === sourceId))
    throw new HelperToolError(404, 'SCENE_NOT_IN_CHAT', 'Find the scene id with chat.read.');
  const before = readSceneContext(store.db, sourceId);
  const { sourceId: _sourceId, ...change } = args;
  const after = updateSceneContext(store, sourceId, change);
  const changed = after.revision !== before.revision;
  const title = sceneTitle(store, sourceId) || chat.title;
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: 'scene.context.update',
    requestedTargets: 1,
    targets: changed
      ? [
          {
            kind: 'scene',
            id: sourceId,
            chatId,
            title,
            revision: after.revision,
            setting: 'scene.context',
          },
        ]
      : [],
  });
  return {
    changed,
    sourceId,
    contextRevision: after.revision,
    sceneEnabled: after.sceneEnabled,
    requestEnabled: after.requestEnabled,
    requestEdited: after.requestText !== null,
  };
}

function bookmarkView(bookmark: Bookmark) {
  return {
    id: bookmark.id,
    revision: bookmark.revision,
    title: bookmark.title,
    note: bookmark.note,
    sourceId: bookmark.target.sourceId,
    representation: bookmark.target.representation,
    createdAt: bookmark.createdAt,
  };
}

function receiptUuid(receiptId: string) {
  const hex = createHash('sha256').update(`bookmark:${receiptId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function changeBookmark(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  chatId: string,
  args: Record<string, unknown>
) {
  const chat = store.chat(chatId);
  const report = (target: HelperTaskResultTarget) =>
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: 'chat.bookmark',
      requestedTargets: 1,
      targets: [{ ...target, setting: 'chat.bookmark' }],
    });
  if (args.action === 'add') {
    fields(args, ['action', 'sourceId', 'representation', 'title', 'note']);
    const sourceId = text(args.sourceId, 'source ID', 100);
    const saved = addBookmark(
      store,
      chatId,
      parseInput(personalWorkspaceOperations.addBookmark.input, {
        chatId,
        id: receiptUuid(receiptId),
        target: { sourceId, representation: args.representation ?? 'original' },
        title: args.title,
        note: args.note ?? '',
      })
    );
    report({ kind: 'scene', id: sourceId, chatId, title: saved.title, revision: saved.revision });
    return { changed: true, bookmark: bookmarkView(saved) };
  }
  if (args.action !== 'update' && args.action !== 'delete')
    throw new HelperToolError(400, 'INVALID_BOOKMARK_ACTION');
  fields(args, args.action === 'update' ? ['action', 'id', 'title', 'note'] : ['action', 'id']);
  const id = text(args.id, 'bookmark ID', 100);
  const current = listBookmarks(store, chatId).find((bookmark) => bookmark.id === id);
  if (!current)
    throw new HelperToolError(
      404,
      'BOOKMARK_NOT_FOUND',
      'List the bookmarks of this chat with action=read.'
    );
  if (args.action === 'delete') {
    deleteBookmark(store, parseInput(personalWorkspaceOperations.deleteBookmark.input, { id }));
    report({ kind: 'chat', id: chatId, title: chat.title, revision: current.revision });
    return { changed: true, deleted: id };
  }
  const saved = updateBookmark(
    store,
    parseInput(personalWorkspaceOperations.updateBookmark.input, {
      id,
      title: args.title ?? current.title,
      note: args.note ?? current.note,
    })
  );
  report({
    kind: 'scene',
    id: current.target.sourceId,
    chatId,
    title: saved.title,
    revision: saved.revision,
  });
  return { changed: true, bookmark: bookmarkView(saved) };
}
