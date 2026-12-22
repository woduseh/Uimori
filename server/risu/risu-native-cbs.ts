import { createRisuCbs } from '../../third_party/risuai/cad8595a/cbs-parser.js';
import { registerCBS, type CBSRegisterArg } from '../../third_party/risuai/cad8595a/cbs.js';
import type { CbsFunctionCatalog } from '../../core/cbs-analysis.js';
import { EXECUTION_INPUT_MAX_CHARS } from '../../core/content-limits.js';
import { parseKeyValue, type Database } from '../../third_party/risuai/cad8595a/cbs-support.js';
import type { character, RisuModule } from '../../third_party/risuai/cad8595a/types.js';
import {
  nativeRisuLore,
  nativeRisuSources,
  normalizeRisuContentSource,
  type RisuContentSource,
} from '../../core/risu-native.js';
import { createNativeRisuWorkerSession, runNativeRisuWorker } from './risu-native-worker.js';
import { recordNativeRisuEntropy } from './risu-native-entropy.js';
import { recordNativeRisuViewportDependency } from './risu-native-viewport.js';

export type NativeRisuCbsContext = {
  native: RisuContentSource;
  modules?: RisuModule[];
  variables: Record<string, string>;
  globalVariables?: Record<string, string>;
  messages?: { role: 'user' | 'char'; data: string }[];
  charName?: string;
  userName?: string;
  persona?: string;
  messageIndex?: number;
  triggerId?: string;
  now?: number;
  random?: () => number;
  displaying?: boolean;
  rmVar?: boolean;
  firstMessage?: boolean;
  viewport?: { width: number; height: number };
  modelName?: string;
  maxContext?: number;
  templateDefaultVariables?: string;
  mainPrompt?: string;
  jailbreak?: string;
  jailbreakToggle?: boolean;
  globalNote?: string;
  authorNote?: string;
  assetUrls?: Record<string, string>;
  disableAssets?: boolean;
};
const string = (value: unknown) => (typeof value === 'string' ? value : '');

export const NATIVE_RISU_CBS_HINT_RE = /\{\{|\{#|<(?:user|char|bot)>|[\uE9b8-\uE9bf]/iu;

export function hasNativeRisuCbsHint(text: string): boolean {
  return NATIVE_RISU_CBS_HINT_RE.test(text);
}

export type NativeRisuCbsRebindContext = Pick<
  NativeRisuCbsContext,
  | 'variables'
  | 'globalVariables'
  | 'messages'
  | 'messageIndex'
  | 'authorNote'
  | 'triggerId'
  | 'now'
  | 'random'
  | 'viewport'
  | 'displaying'
  | 'rmVar'
  | 'firstMessage'
>;

export type CreateNativeRisuCbsOptions = {
  normalizedNative?: RisuContentSource;
};

export type NativeRisuCbsEvaluator = ReturnType<typeof createNativeRisuCbs>;

export function createNativeRisuCbs(
  context: NativeRisuCbsContext,
  options?: CreateNativeRisuCbsOptions
) {
  let issues: string[] = [];
  let activeContext = context;
  let evaluator: ReturnType<typeof initializeNativeRisuCbs> | undefined;
  return {
    get issues(): string[] {
      return issues;
    },
    rebind(next: NativeRisuCbsRebindContext): void {
      issues = [];
      activeContext = {
        ...activeContext,
        variables: next.variables,
        globalVariables: next.globalVariables,
        messages: next.messages,
        messageIndex: next.messageIndex,
        authorNote: next.authorNote,
        triggerId: next.triggerId,
        now: next.now,
        random: next.random,
        viewport: next.viewport,
        displaying: next.displaying,
        rmVar: next.rmVar,
        firstMessage: next.firstMessage,
      };
      evaluator?.rebind(activeContext, issues);
    },
    parse(text: string, role?: 'system' | 'user' | 'assistant', messageIndex?: number): string {
      if (text.length > EXECUTION_INPUT_MAX_CHARS) throw new Error('RISU_NATIVE_TEXT_LIMIT');
      if (!hasNativeRisuCbsHint(text)) return text;
      evaluator ??= initializeNativeRisuCbs(activeContext, issues, options?.normalizedNative);
      return evaluator.parse(text, role, messageIndex);
    },
  };
}

function parseLocalLore(raw: unknown): Record<string, unknown>[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is Record<string, unknown> =>
          !!item && typeof item === 'object' && !Array.isArray(item)
      );
    }
  } catch {}
  return [];
}

export function nativeRisuVariableDefaults(
  defaultVariables: string,
  templateDefaultVariables?: string
) {
  return Object.fromEntries([
    ...parseKeyValue(templateDefaultVariables),
    ...parseKeyValue(defaultVariables),
  ]);
}

function initializeNativeRisuCbs(
  initialContext: NativeRisuCbsContext,
  initialIssues: string[],
  preNormalizedNative?: RisuContentSource
) {
  let context = initialContext;
  let issues = initialIssues;
  let variables = context.variables;
  const native = preNormalizedNative ?? normalizeRisuContentSource(context.native);
  const card = native.card;
  const defaultVariables = nativeRisuSources(native).defaultVariables.text;
  const defaults = nativeRisuVariableDefaults(defaultVariables, context.templateDefaultVariables);
  let messages = context.messages ?? [];
  let localLoreRaw: unknown = variables.__uimori_local_lore;
  const rawModules =
    context.modules ?? (native.module ? [native.module as unknown as RisuModule] : []);
  const cachedModules = context.disableAssets
    ? rawModules.map((mod) => ({ ...mod, assets: [] }))
    : rawModules;
  const cachedModuleAssets = context.disableAssets
    ? []
    : native.assets.map((asset) => [asset.name, asset.uri]);
  const chat = {
    message: messages,
    note: context.authorNote ?? '',
    name: 'main',
    localLore: parseLocalLore(localLoreRaw),
    fmIndex: -1,
    id: native.sourceHash,
    scriptstate: variables,
  };
  const chara = {
    type: 'character',
    name: context.charName ?? string(card.name),
    nickname: string(card.nickname),
    desc: string(card.description),
    personality: string(card.personality),
    scenario: string(card.scenario),
    exampleMessage: string(card.mes_example),
    firstMessage: string(card.first_mes),
    alternateGreetings: Array.isArray(card.alternate_greetings) ? card.alternate_greetings : [],
    chats: [chat],
    chatPage: 0,
    chaId: native.sourceHash,
    globalLore: nativeRisuLore(native),
    emotionImages: [],
    additionalAssets: context.disableAssets
      ? []
      : native.assets.map((asset) => [asset.name, asset.uri, asset.uri.split('.').pop() ?? 'png']),
    prebuiltAssetCommand: false,
    prebuiltAssetExclude: [],
    defaultVariables,
  } as unknown as character;
  const database: Database = {
    characters: [chara],
    mainPrompt: context.mainPrompt ?? '',
    jailbreak: context.jailbreak ?? '',
    globalNote: context.globalNote ?? '',
    jailbreakToggle: context.jailbreakToggle ?? false,
    maxContext: context.maxContext ?? 0,
    aiModel: context.modelName ?? 'uimori',
    subModel: context.modelName ?? 'uimori',
    language: 'ko',
    globalChatVariables: context.globalVariables ?? {},
    templateDefaultVariables: context.templateDefaultVariables ?? '',
  };
  let deadline = 0;
  const cbs = createRisuCbs({
    getDatabase: () => database,
    getUserName: () => context.userName ?? 'User',
    getPersonaPrompt: () => context.persona ?? '',
    getChatVar: (key) =>
      Object.hasOwn(variables, key)
        ? variables[key]!
        : Object.hasOwn(defaults, key)
          ? defaults[key]!
          : 'null',
    setChatVar: (key, value) => {
      Object.defineProperty(variables, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
    getGlobalChatVar: (key) =>
      Object.hasOwn(context.globalVariables ?? {}, key) ? context.globalVariables![key]! : 'null',
    getModules: () => cachedModules,
    getModuleLorebooks: () => [],
    getModuleAssets: () => cachedModuleAssets,
    getSelectedCharID: () => 0,
    getModelInfo: (id) => ({ id, name: id, provider: 0, format: 0, tokenizer: 0 }),
    callInternalFunction: () => '',
    getTriggerId: () => context.triggerId ?? 'null',
    now: () => {
      recordNativeRisuEntropy();
      return context.now ?? 0;
    },
    random: () => {
      recordNativeRisuEntropy();
      return (context.random ?? Math.random)();
    },
    getViewport: () => {
      recordNativeRisuViewportDependency('exact');
      return context.viewport;
    },
    findCharacterbyId: (id) => (id === native.sourceHash ? chara : null),
    unsupportedNames: new Set(),
    maxOutputChars: EXECUTION_INPUT_MAX_CHARS,
    checkBudget: () => {
      if (Date.now() > deadline) throw new Error('RISU_NATIVE_CBS_TIMEOUT');
    },
    isTauri: false,
    isNodeServer: true,
    isMobile: () => {
      recordNativeRisuViewportDependency('mobile');
      return Boolean(context.viewport && context.viewport.width <= 760);
    },
    appVer: 'uimori',
  });
  return {
    rebind(nextContext: NativeRisuCbsContext, nextIssues: string[]) {
      context = nextContext;
      issues = nextIssues;
      variables = nextContext.variables;
      messages = nextContext.messages ?? [];
      localLoreRaw = variables.__uimori_local_lore;
      chat.message = messages;
      chat.note = nextContext.authorNote ?? '';
      chat.localLore = parseLocalLore(localLoreRaw);
      chat.fmIndex = -1;
      chat.scriptstate = variables;
      database.globalChatVariables = nextContext.globalVariables ?? {};
    },
    parse(text: string, role?: 'system' | 'user' | 'assistant', messageIndex?: number): string {
      if (variables.__uimori_local_lore !== localLoreRaw) {
        localLoreRaw = variables.__uimori_local_lore;
        chat.localLore = parseLocalLore(localLoreRaw);
      }
      const chatID = messageIndex ?? context.messageIndex ?? messages.length - 1;
      deadline = Date.now() + 3_000;
      const result = cbs.parse(stripRisuComments(text), {
        chatID,
        chara,
        db: database,
        runVar: true,
        rmVar: context.rmVar ?? false,
        visualize: context.displaying ?? false,
        var: {},
        cbsConditions: {
          firstmsg: context.firstMessage ?? (chatID === -1 || !messages.length),
          chatRole: role
            ? role === 'assistant'
              ? 'char'
              : role
            : (messages[chatID]?.role ?? 'char'),
        },
      });
      if (result.error) throw new Error(result.error);
      for (const name of result.unsupported) if (!issues.includes(name)) issues.push(name);
      return result.text;
    },
  };
}

export function evaluateNativeRisuCbsInWorker(input: {
  text: string;
  role?: 'system' | 'user' | 'assistant';
  context: NativeRisuCbsContext;
}) {
  const context = { ...input.context, variables: { ...input.context.variables } };
  const cbs = createNativeRisuCbs(context);
  return { text: cbs.parse(input.text, input.role), variables: context.variables };
}

export function evaluateNativeRisuCbs(
  input: {
    text: string;
    role?: 'system' | 'user' | 'assistant';
    context: NativeRisuCbsContext;
    timeoutMs?: number;
  },
  signal?: AbortSignal
): Promise<ReturnType<typeof evaluateNativeRisuCbsInWorker>> {
  if (!hasNativeRisuCbsHint(input.text)) {
    return Promise.resolve({
      text: input.text,
      variables: { ...input.context.variables },
    });
  }
  return runNativeRisuWorker<ReturnType<typeof evaluateNativeRisuCbsInWorker>>(
    new URL('./risu-native-cbs.js', import.meta.url),
    'evaluateNativeRisuCbsInWorker',
    { text: input.text, role: input.role, context: input.context },
    input.timeoutMs,
    signal
  );
}

export function evaluateNativeRisuFieldsWithCbs(
  cbs: NativeRisuCbsEvaluator,
  fields: Record<string, string>,
  fieldRoles?: Record<string, 'system' | 'user' | 'assistant'>,
  messageIndex?: number
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, text] of Object.entries(fields))
    Object.defineProperty(result, key, {
      value: cbs.parse(text, fieldRoles?.[key], messageIndex),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return result;
}

export function evaluateNativeRisuFieldsInWorker(input: {
  native: RisuContentSource;
  fields: Record<string, string>;
  fieldRoles?: Record<string, 'system' | 'user' | 'assistant'>;
  context: Omit<NativeRisuCbsContext, 'native'>;
}) {
  const context = { ...input.context, native: input.native };
  const cbs = createNativeRisuCbs(context);
  const fields = evaluateNativeRisuFieldsWithCbs(cbs, input.fields, input.fieldRoles);
  return { fields, variables: context.variables, issues: cbs.issues };
}

export function evaluateNativeRisuFields(input: {
  native: RisuContentSource;
  fields: Record<string, string>;
  fieldRoles?: Record<string, 'system' | 'user' | 'assistant'>;
  context: Omit<NativeRisuCbsContext, 'native'>;
  timeoutMs?: number;
}) {
  return runNativeRisuWorker<{
    fields: Record<string, string>;
    variables: Record<string, string>;
    issues: string[];
  }>(
    new URL('./risu-native-cbs.js', import.meta.url),
    'evaluateNativeRisuFieldsInWorker',
    input,
    input.timeoutMs
  );
}

export function createNativeRisuCbsSession(signal?: AbortSignal) {
  const createWorker = () =>
    createNativeRisuWorkerSession<
      Parameters<typeof evaluateNativeRisuCbsInWorker>[0],
      ReturnType<typeof evaluateNativeRisuCbsInWorker>
    >(
      new URL('./risu-native-cbs.js', import.meta.url),
      'evaluateNativeRisuCbsInWorker',
      undefined,
      signal
    );
  let worker: ReturnType<typeof createWorker> | undefined;
  let evaluating = false,
    closed = false;
  let closing: Promise<void> | undefined;
  return {
    async evaluate(text: string, context: NativeRisuCbsContext): Promise<string> {
      if (closed) throw new Error('RISU_NATIVE_WORKER_CLOSED');
      if (signal?.aborted) throw new Error('CANCELLED');
      if (evaluating) throw new Error('RISU_NATIVE_WORKER_BUSY');
      const current = (worker ??= createWorker());
      evaluating = true;
      try {
        const result = await current.run({ text, context });
        for (const [key, value] of Object.entries(result.variables))
          Object.defineProperty(context.variables, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        return result.text;
      } catch (error) {
        try {
          await current.close();
        } finally {
          worker = undefined;
        }
        throw error;
      } finally {
        evaluating = false;
      }
    },
    close() {
      closed = true;
      return (closing ??= worker?.close() ?? Promise.resolve());
    },
  };
}

let functionCatalog: CbsFunctionCatalog | undefined;

export function nativeRisuCbsFunctionCatalog(): CbsFunctionCatalog {
  if (functionCatalog) return functionCatalog;
  const functions = new Map<string, CbsFunctionCatalog['functions'][number]>();
  const registerFunction: CBSRegisterArg['registerFunction'] = (entry) => {
    functions.delete(entry.name);
    functions.set(entry.name, {
      name: entry.name,
      aliases: entry.alias.filter((alias) => alias !== entry.name),
      description: entry.description,
      ...(entry.deprecated
        ? {
            deprecated: {
              message: entry.deprecated.message,
              ...(entry.deprecated.replacement
                ? { replacement: entry.deprecated.replacement }
                : {}),
            },
          }
        : {}),
      ...(entry.internalOnly ? { internal: true } : {}),
      ...(entry.callback === 'doc_only' ? { documentationOnly: true } : {}),
    });
  };
  registerCBS({ registerFunction } as CBSRegisterArg);
  functionCatalog = { functions: [...functions.values()] };
  return functionCatalog;
}

function stripRisuComments(text: string): string {
  let result = '',
    cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('{{//', cursor);
    if (start < 0) return result + text.slice(cursor);
    result += text.slice(cursor, start);
    let depth = 1,
      end = start + 2;
    for (; end < text.length - 1 && depth; end++) {
      const pair = text.slice(end, end + 2);
      if (pair === '{{') {
        depth++;
        end++;
      } else if (pair === '}}') {
        depth--;
        end++;
      }
    }
    if (depth) return result + text.slice(start);
    cursor = end;
  }
  return result;
}
