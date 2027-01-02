import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import {
  risuEndpoints,
  type ApplyRisuOnboardingInput,
  type ApplyRisuOnboardingOutput,
  type RenderRisuOnboardingInput,
  type RenderRisuOnboardingOutput,
} from '#contracts';
import { risuOperations } from '#contracts/operations';
import {
  getActiveRisuOnboarding,
  toReaderRisuOnboarding,
  type ReaderRisuOnboarding,
  type RisuCharacterOnboarding,
} from '../../core/risu-onboarding.js';
import { CHAT_VARIABLE_LIMITS, validateChatVariableValues } from '../../core/chat-variables.js';
import { isLegacyRisuContent, type ChatProfile } from '../../core/product.js';
import type { RunSnapshot } from '../../core/types.js';
import { AppError } from '../app-errors.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { ChatOptionsStore } from '../chat/chat-options.js';
import { chatVariableProfile, chatVariableView } from '../chat/chat-variable-context.js';
import {
  chatVariablesPending,
  readChatVariables,
  writeChatVariablesInTransaction,
} from '../chat/chat-variables.js';
import { readDisplayViewport } from '../display-viewport.js';
import { registerEndpoint } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import type { Chat, Store } from '../store.js';
import { sharedReaderHistory } from './risu-native-actions.js';
import { nativeRisuContext } from './risu-native-context.js';
import { renderNativeRisuOnboardingHtml } from './risu-native-render.js';

/** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
export function resolveChatRisuOnboarding(
  store: Store,
  chatId: string,
  preloaded?: { chat?: Chat; profile?: Pick<ChatProfile, 'packageAttachments'> }
): { onboarding: RisuCharacterOnboarding; reader: ReaderRisuOnboarding } | null {
  const chat = preloaded?.chat ?? store.chat(chatId);
  const profile = preloaded?.profile ?? store.profiles.get(chatId, chat);
  const botAttachment = profile?.packageAttachments?.find((item) => item.role === 'bot');
  if (!botAttachment) return null;
  let bot: ReturnType<Store['product']['stored']>;
  try {
    bot = store.product.stored('content', botAttachment.id, botAttachment.revision);
  } catch {
    return null;
  }
  if (!isLegacyRisuContent(bot) || !bot.package?.nativeRisu) return null;
  const onboarding = getActiveRisuOnboarding(bot.package.nativeRisu.card);
  if (!onboarding) return null;
  const done = chat.settings.risuOnboardingDone === true;
  return { onboarding, reader: toReaderRisuOnboarding(onboarding, done) };
}

function buildOnboardingSnapshot(store: Store, chatId: string): RunSnapshot {
  const chat = store.chat(chatId);
  const profile = chatVariableProfile(store, chatId);
  new ChatOptionsStore(store).freeze(profile, 'preview');
  const { history, logicalHistory } = sharedReaderHistory(store, chatId, chat.headRevision);
  const now = Date.now();
  return {
    chatId,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: resolveRunSettings(store.db, chat.settings),
    profile,
    request: '',
    resources: [],
    history,
    logicalHistory,
    executionClock: { iso: new Date(now).toISOString(), unix: Math.floor(now / 1000) },
  };
}

async function renderOnboardingTemplate(
  store: Store,
  chatId: string,
  template: string,
  viewportQuery: { viewportWidth?: number; viewportHeight?: number },
  signal?: AbortSignal
): Promise<{ html: string; issues: string[] }> {
  if (!template.trim()) return { html: '', issues: [] };
  const snapshot = buildOnboardingSnapshot(store, chatId);
  const context = nativeRisuContext(snapshot);
  if (!context) return { html: '', issues: [] };
  const viewport = readDisplayViewport(viewportQuery);
  const rendered = await renderNativeRisuOnboardingHtml(
    {
      native: context.native,
      text: template,
      context: {
        ...context,
        now: Date.now(),
        viewport,
        displaying: true,
        firstMessage: true,
        messageIndex: -1,
      },
      disableAssets: context.disableAssets,
    },
    signal
  );
  return { html: rendered.html, issues: rendered.issues };
}

/** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
export async function renderChatRisuOnboarding(
  store: Store,
  input: RenderRisuOnboardingInput,
  signal?: AbortSignal
): Promise<RenderRisuOnboardingOutput> {
  const chat = store.chat(input.chatId);
  const resolved = resolveChatRisuOnboarding(store, input.chatId, { chat });
  if (!resolved) throw new HttpError(404, 'RISU_ONBOARDING_NOT_FOUND');
  const template =
    input.target === 'floating-button'
      ? resolved.onboarding.floatingButtonHTML
      : resolved.onboarding.mode === 'html'
        ? resolved.onboarding.html
        : '';
  const rendered = await renderOnboardingTemplate(
    store,
    input.chatId,
    template,
    { viewportWidth: input.viewportWidth, viewportHeight: input.viewportHeight },
    signal
  );
  const varView = chatVariableView(store, input.chatId);
  return {
    html: rendered.html,
    issues: rendered.issues,
    variables: varView.values,
    defaults: varView.defaults,
    resolved: varView.resolved,
    variableRevision: varView.revision,
    done: chat.settings.risuOnboardingDone === true,
  };
}

/** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
export async function applyChatRisuOnboarding(
  store: Store,
  input: ApplyRisuOnboardingInput,
  publish: (chatId: string) => void,
  signal?: AbortSignal
): Promise<ApplyRisuOnboardingOutput> {
  const { chatId, action } = input;
  const setEntries = input.set ? Object.entries(input.set) : [];
  let onboarding: RisuCharacterOnboarding;
  let changedAny = false;

  store.transaction(() => {
    const chat = store.writableChat(chatId);
    const resolved = resolveChatRisuOnboarding(store, chatId, { chat });
    if (!resolved) throw new HttpError(404, 'RISU_ONBOARDING_NOT_FOUND');
    onboarding = resolved.onboarding;

    if (setEntries.length > 0) {
      if (chatVariablesPending(store, chatId)) {
        throw new HttpError(409, 'CHAT_VARIABLE_CHAT_BUSY');
      }
      const current = readChatVariables(store, chatId);
      const next: Record<string, string> = { ...current.values };
      for (const [key, value] of setEntries) next[key] = value;
      let validated: Record<string, string>;
      try {
        validated = validateChatVariableValues(next);
      } catch {
        const error = new AppError(400, 'INVALID_REQUEST');
        error.message = `INVALID_REQUEST: At most ${CHAT_VARIABLE_LIMITS.maxEntries} variables, ${CHAT_VARIABLE_LIMITS.maxValueChars} characters per value and ${CHAT_VARIABLE_LIMITS.maxTotalChars} in total.`;
        throw error;
      }
      if (!isDeepStrictEqual(validated, current.values)) {
        const source = chat.headRevision ? store.source(chat.headRevision) : null;
        writeChatVariablesInTransaction(store, chatId, {
          expectedRevision: current.revision,
          expectedSourceHash: source?.hash ?? null,
          values: validated,
        });
        changedAny = true;
      }
    }

    if ((action === 'done' || action === 'skip') && chat.settings.risuOnboardingDone !== true) {
      store.settings(chatId, chat.settingsRevision, {
        ...chat.settings,
        risuOnboardingDone: true,
      });
      changedAny = true;
    }
  });

  if (changedAny) publish(chatId);

  const varView = chatVariableView(store, chatId);
  const done = store.chat(chatId).settings.risuOnboardingDone === true;
  if (input.renderModal && onboarding!.mode === 'html') {
    const rendered = await renderOnboardingTemplate(
      store,
      chatId,
      onboarding!.html,
      { viewportWidth: input.viewportWidth, viewportHeight: input.viewportHeight },
      signal
    );
    return {
      done,
      variables: varView.values,
      defaults: varView.defaults,
      resolved: varView.resolved,
      variableRevision: varView.revision,
      html: rendered.html,
      issues: rendered.issues,
    };
  }
  return {
    done,
    variables: varView.values,
    defaults: varView.defaults,
    resolved: varView.resolved,
    variableRevision: varView.revision,
  };
}

/** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
export function risuOnboardingRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
): void {
  registerEndpoint(
    app,
    risuEndpoints.renderOnboarding,
    risuOperations.renderOnboarding,
    (input, request) => {
      const controller = new AbortController();
      request.raw.once('close', () => {
        if (!request.raw.complete) controller.abort();
      });
      return renderChatRisuOnboarding(store, input, controller.signal);
    }
  );
  registerEndpoint(
    app,
    risuEndpoints.applyOnboarding,
    risuOperations.applyOnboarding,
    (input, request) => {
      const controller = new AbortController();
      request.raw.once('close', () => {
        if (!request.raw.complete) controller.abort();
      });
      return applyChatRisuOnboarding(store, input, publish, controller.signal);
    }
  );
}
