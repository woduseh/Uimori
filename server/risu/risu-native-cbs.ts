/// <reference lib="es2024.string" />

import { existsSync, readFileSync } from 'node:fs';
import {
  initPanpkaRcbs,
  rcbsChatParser,
  type RCBSHost,
  type RCBSArgs,
} from '../../third_party/rapidcbs/index.js';
import functionCatalog from '../../third_party/risuai/cad8595a/cbs-catalog.json' with {
  type: 'json',
};
import type { CbsFunctionCatalog } from '../../core/cbs-analysis.js';
import { EXECUTION_INPUT_MAX_CHARS } from '../../core/content-limits.js';
import { parseKeyValue } from '../../third_party/risuai/cad8595a/cbs-support.js';
import type { RisuModule } from '../../third_party/risuai/cad8595a/types.js';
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

export type NativeRisuCbsEvaluator = ReturnType<typeof createNativeRisuCbs>;

export function createNativeRisuCbs(context: NativeRisuCbsContext) {
  const issues: string[] = [];
  let evaluator: ReturnType<typeof initializeNativeRisuCbs> | undefined;
  return {
    issues,
    parse(text: string, role?: 'system' | 'user' | 'assistant', messageIndex?: number): string {
      if (text.length > EXECUTION_INPUT_MAX_CHARS) throw new Error('RISU_NATIVE_TEXT_LIMIT');
      if (!hasNativeRisuCbsHint(text)) return text;
      evaluator ??= initializeNativeRisuCbs(context, issues);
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
  // Risu uses the first matching declaration, looking in the card before the preset.
  const defaults: Record<string, string> = Object.create(null);
  for (const source of [defaultVariables, templateDefaultVariables])
    for (const [key, value] of parseKeyValue(source)) defaults[key] ??= value;
  return defaults;
}

type RenderArgs = RCBSArgs & {
  context: NativeRisuCbsContext;
  index: number;
  role: string;
  values: ReturnType<typeof hostValues>;
  localLore: Record<string, unknown>[];
  writes: Map<string, string | undefined>;
  unsupported: (name: string) => string;
};

function hostValues(context: NativeRisuCbsContext) {
  const native = normalizeRisuContentSource(context.native);
  const { card } = native;
  const model = context.modelName ?? 'uimori';
  const defaults = nativeRisuVariableDefaults(
    nativeRisuSources(native).defaultVariables.text,
    context.templateDefaultVariables
  );
  const modules =
    context.modules ?? (native.module ? [native.module as unknown as RisuModule] : []);
  return {
    defaults,
    modules,
    assets: context.disableAssets ? [] : native.assets,
    // Uimori has already joined the attached modules' lore in card order.
    lore: nativeRisuLore(native),
    messages: context.messages ?? [],
    text: {
      userName: context.userName ?? 'User',
      persona: context.persona ?? '',
      charName: string(card.nickname) || (context.charName ?? string(card.name)),
      charId: native.sourceHash,
      personality: string(card.personality),
      description: string(card.description),
      scenario: string(card.scenario),
      exampleMsg: string(card.mes_example),
      chatId: native.sourceHash,
      authorNote: context.authorNote ?? '',
      greeting: string(card.first_mes),
      greetingIndex: '-1',
      mainPrompt: context.mainPrompt ?? '',
      jailbreak: context.jailbreak ?? '',
      globalNote: context.globalNote ?? '',
      triggerId: context.triggerId ?? 'null',
      version: 'uimori',
      platform: 'node',
      hostLanguage: 'ko',
      maxContext: String(context.maxContext ?? 0),
      modelFullName: model,
      modelShortName: model,
      modelInternalId: model,
      mainModel: model,
      auxModel: model,
      modelFormat: '0',
      modelProvider: '0',
      modelTokenizer: '0',
    },
  };
}

const host: RCBSHost<RenderArgs> = {
  getText(key, { context, role, values, unsupported }) {
    switch (key) {
      case 'currentRole':
      case 'defaultRole':
        return role;
      case 'browserLanguage':
        return unsupported('browserlanguage');
      case 'screenWidth':
      case 'screenHeight':
        recordNativeRisuViewportDependency('exact');
        if (!context.viewport) return unsupported(key.toLowerCase());
        return String(key === 'screenWidth' ? context.viewport.width : context.viewport.height);
      default:
        return values.text[key];
    }
  },
  getBool(key, { context, values, index }) {
    switch (key) {
      case 'isGreeting':
        return context.firstMessage ?? (index === -1 || !values.messages.length);
      case 'jailbreakOn':
        return context.jailbreakToggle ?? false;
      case 'canPrefill':
        return values.text.mainModel.startsWith('claude');
      case 'isMobile':
        recordNativeRisuViewportDependency('mobile');
        return Boolean(context.viewport && context.viewport.width <= 760);
      case 'isGroup':
      case 'isCharGroup':
        return false;
    }
  },
  getListLen(key, { values, localLore }) {
    switch (key) {
      case 'messages':
      case 'messageTexts':
      case 'messageRoles':
        return values.messages.length;
      case 'assets':
        return values.assets.length;
      case 'charLorebooks':
        return values.lore.length;
      case 'chatLorebooks':
        return localLore.length;
      case 'moduleLorebooks':
      case 'emotions':
      case 'displays':
        return 0;
    }
  },
  getListItem(key, at, { values, localLore }) {
    switch (key) {
      case 'messages':
        return JSON.stringify(values.messages[at]);
      case 'messageTexts':
        return values.messages[at]?.data;
      case 'messageRoles':
        return values.messages[at]?.role;
      case 'assets':
        return values.assets[at]?.name;
      case 'charLorebooks':
        return JSON.stringify(values.lore[at]);
      case 'chatLorebooks':
        return JSON.stringify(localLore[at]);
      default:
        return undefined;
    }
  },
  getChatVar(key, { context: { variables }, values, writes }) {
    if (writes.has(key)) return writes.get(key) ?? values.defaults[key] ?? 'null';
    return Object.hasOwn(variables, key) ? variables[key] : (values.defaults[key] ?? 'null');
  },
  setChatVar(key, value, { writes }) {
    writes.set(key, value);
  },
  getGlobalVar(key, { context: { globalVariables } }) {
    return globalVariables && Object.hasOwn(globalVariables, key) ? globalVariables[key] : 'null';
  },
  getCurrIndex: ({ index }) => (index < 0 ? undefined : index),
  getLastMsg(role, end, { values }) {
    for (let i = Math.min(end, values.messages.length) - 1; i >= 0; i--)
      if (values.messages[i].role === role) return i;
    return undefined;
  },
  getMsgTime(at, { values }) {
    return values.messages[at] ? null : undefined;
  },
  isModuleEnabled(name, { values }) {
    return values.modules.some((mod) => mod.namespace === name);
  },
  getModuleAssetLen(name, { context, values }) {
    return context.disableAssets
      ? 0
      : values.modules.find((mod) => mod.namespace === name)?.assets?.length;
  },
  getModuleAsset(name, at, { context, values }) {
    if (context.disableAssets) return undefined;
    return values.modules.find((mod) => mod.namespace === name)?.assets?.[at]?.[0];
  },
  now({ context }) {
    recordNativeRisuEntropy();
    return context.now ?? 0;
  },
  random({ context }) {
    recordNativeRisuEntropy();
    return (context.random ?? Math.random)();
  },
};

// The pooled worker owns one SDK instance. Only the call arguments carry chat state.
const sourceWasm = new URL('../../third_party/rapidcbs/rcbs.wasm', import.meta.url);
const wasm = existsSync(sourceWasm)
  ? sourceWasm
  : new URL('../../../third_party/rapidcbs/rcbs.wasm', import.meta.url);
await initPanpkaRcbs(readFileSync(wasm), host);

function initializeNativeRisuCbs(context: NativeRisuCbsContext, issues: string[]) {
  const values = hostValues(context);
  const { variables } = context;
  let localLoreRaw = variables.__uimori_local_lore;
  let localLore = parseLocalLore(localLoreRaw);
  const unsupported = (name: string) => {
    if (!issues.includes(name)) issues.push(name);
    return '';
  };
  return {
    parse(text: string, role?: 'system' | 'user' | 'assistant', messageIndex?: number): string {
      if (variables.__uimori_local_lore !== localLoreRaw) {
        localLoreRaw = variables.__uimori_local_lore;
        localLore = parseLocalLore(localLoreRaw);
      }
      const index = messageIndex ?? context.messageIndex ?? values.messages.length - 1;
      // The SDK may flush writes even on failure. Only commit after checking the final output.
      const writes = new Map<string, string | undefined>();
      let result: string;
      try {
        result = rcbsChatParser<RenderArgs>(stripRisuComments(text), {
          context,
          values,
          index,
          localLore,
          writes,
          unsupported,
          role: role === 'assistant' ? 'char' : (role ?? values.messages[index]?.role ?? 'char'),
          // Legacy #when executes writes in both branches, even when only one is visible.
          compat: 'compat',
          runVar: true,
          rmVar: context.rmVar,
          visualize: context.displaying,
        });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('RCBS: alloc budget'))
          throw new Error('RISU_CBS_OUTPUT_LIMIT', { cause: error });
        if (error instanceof Error && error.message.startsWith('RCBS: depth budget'))
          throw new Error('RISU_CBS_DEPTH_LIMIT', { cause: error });
        throw error;
      }
      if (result.length > EXECUTION_INPUT_MAX_CHARS) throw new Error('RISU_CBS_OUTPUT_LIMIT');
      for (const [key, value] of writes) {
        if (value === undefined) delete variables[key];
        else
          Object.defineProperty(variables, key, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
      }
      return result;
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
        // The worker returns the full state. Apply removals only after a successful evaluation.
        for (const key of Object.keys(context.variables))
          if (!Object.hasOwn(result.variables, key)) delete context.variables[key];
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

export function nativeRisuCbsFunctionCatalog(): CbsFunctionCatalog {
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
