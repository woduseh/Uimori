import {
  NATIVE_LUA_LIMITS,
  runNativeRisuLua,
  disposeNativeRisuSession,
} from './risu-native-lua-session.js';
export {
  disposeNativeRisuSession,
  disposeAllNativeRisuSessions,
} from './risu-native-lua-session.js';
import {
  nativeRisuLore,
  nativeRisuTriggers,
  type RisuContentSource,
} from '../../core/risu-native.js';
import { createHash } from 'node:crypto';
import { countTextTokens } from '../../core/text-tokens.js';
import type { TokenizerProfileId } from '../../core/tokenizer-profiles.js';
import { nativeRisuReadableLore } from './risu-native-lore.js';

import {
  RISU_NATIVE_LUA_DISPATCH,
  RISU_NATIVE_LUA_MODEL_FUNCTIONS,
  RISU_NATIVE_LUA_PRELUDE,
} from './risu-native-lua.js';
import { createNativeRisuCbsSession, type NativeRisuCbsContext } from './risu-native-cbs.js';
import { nativeRisuEntropyMarker } from './risu-native-entropy.js';

export interface NativeRisuMessage {
  id?: string;
  role: 'user' | 'char';
  data: string;
  time?: number;
}
export interface NativeRisuRequestMessage {
  id?: string;
  role: string;
  content: string;
}
export interface NativeRisuExecutionInput {
  effectiveTriggers?: Record<string, unknown>[];
  native: RisuContentSource;
  variables: Record<string, string>;
  messages: NativeRisuMessage[];
  charName: string;
  userName: string;
  event:
    | 'manual'
    | 'button'
    | 'form'
    | 'input'
    | 'output'
    | 'display'
    | 'request'
    | 'start'
    | 'editInput'
    | 'editOutput'
    | 'editDisplay'
    | 'editRequest';
  argument?: string;
  triggerId?: string;
  text?: string;
  request?: NativeRisuRequestMessage[];
  meta?: Record<string, unknown>;
  globalVariables?: Record<string, string>;
  authorNote?: string;
  chatAuthorNote?: string;
  persona?: string;
  tokenizerProfile?: TokenizerProfileId;
  loreSources?: { start: number; count: number; module: boolean }[];
  assetUrls?: Record<string, string>;
  viewport?: NativeRisuCbsContext['viewport'];
}
export interface NativeRisuExecutionResult {
  variables: Record<string, string>;
  messages: NativeRisuMessage[];
  text?: string;
  request?: NativeRisuRequestMessage[];
  effects: {
    reloadDisplay: boolean;
    stopChat: boolean;
    notifications?: { kind: 'normal' | 'error'; text: string }[];
  };
  warnings: string[];
}
export interface NativeRisuExecutionOptions {
  sessionKey?: string;
  sessionOwner?: object;
  signal?: AbortSignal;
  host?: (method: string, args: unknown, signal: AbortSignal) => Promise<unknown>;
}

export class NativeRisuRuntimeError extends Error {
  readonly statusCode = 400;
  readonly code: string;
  readonly detail?: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
    this.name = 'NativeRisuRuntimeError';
  }
}
const fail = (code: string, detail?: string): never => {
  throw new NativeRisuRuntimeError(code, detail);
};
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === 'string' ? value : String(value ?? ''));
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const limits = NATIVE_LUA_LIMITS;
const luaSourceLiteral = (source: string) => {
  let marker = '=';
  while (source.includes(`]${marker}]`)) marker += '=';
  return `[${marker}[${source}]${marker}]`;
};

function variables(value: unknown): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('RISU_NATIVE_VARIABLES');
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (forbidden.has(key) || typeof item !== 'string') fail('RISU_NATIVE_VARIABLES');
    result[key] = item as string;
  }
  return result;
}
function messages(value: unknown): NativeRisuMessage[] {
  if (!Array.isArray(value) || value.length > limits.valueEntries) fail('RISU_NATIVE_MESSAGES');
  return (value as unknown[]).map((item) => {
    const message = record(item);
    if ((message.role !== 'char' && message.role !== 'user') || typeof message.data !== 'string')
      fail('RISU_NATIVE_MESSAGES');
    return {
      role: message.role as 'user' | 'char',
      data: message.data as string,
      ...(typeof message.id === 'string' ? { id: message.id } : {}),
      ...(typeof message.time === 'number' ? { time: message.time } : {}),
    };
  });
}
function requestMessages(value: unknown): NativeRisuRequestMessage[] {
  if (!Array.isArray(value) || value.length > limits.valueEntries) fail('RISU_NATIVE_REQUEST');
  return (value as unknown[]).map((item) => {
    const message = record(item);
    if (typeof message.role !== 'string' || typeof message.content !== 'string')
      fail('RISU_NATIVE_REQUEST');
    return {
      role: message.role as string,
      content: message.content as string,
      ...(typeof message.id === 'string' ? { id: message.id } : {}),
    };
  });
}

export const RISU_NATIVE_TRIGGER_CONDITIONS: readonly string[] = ['var', 'value', 'chatindex'];
export const RISU_NATIVE_TRIGGER_OPERATORS: readonly string[] = [
  '=',
  '!=',
  '>',
  '<',
  '>=',
  '<=',
  'true',
  'null',
];
export const RISU_NATIVE_TRIGGER_EFFECTS: readonly string[] = [
  'triggerlua',
  'v2Header',
  'v2If',
  'v2IfAdvanced',
  'v2Else',
  'v2EndIndent',
  'v2SetVar',
  'setvar',
  'v2Impersonate',
  'impersonate',
  'v2ModifyChat',
  'v2StopPromptSending',
  'v2StopPrompt',
  'stop',
];
export const RISU_NATIVE_TRIGGER_MAX_INDENT = 64;
export const RISU_NATIVE_SETVAR_OPERATORS: readonly string[] = ['=', '+=', '-=', '*=', '/=', '%='];

export function mixesNativeRisuLua(effects: Record<string, unknown>[]): boolean {
  const lua = effects.filter((effect) => effect.type === 'triggerlua').length;
  return lua > 0 && lua !== effects.length;
}

function compare(left: string, right: string, operator: string, numericEquality: boolean): boolean {
  if (!RISU_NATIVE_TRIGGER_OPERATORS.includes(operator))
    fail('RISU_NATIVE_CONDITION_UNSUPPORTED', operator);
  const numeric = numericEquality && !Number.isNaN(Number(left)) && !Number.isNaN(Number(right));
  switch (operator) {
    case '=':
      return numeric ? Number(left) === Number(right) : left === right;
    case '!=':
      return numeric ? Number(left) !== Number(right) : left !== right;
    case '>':
      return Number(left) > Number(right);
    case '<':
      return Number(left) < Number(right);
    case '>=':
      return Number(left) >= Number(right);
    case '<=':
      return Number(left) <= Number(right);
    case 'true':
      return left === '1' || left === 'true';
    case 'null':
      return left === 'null';
    default:
      return fail('RISU_NATIVE_CONDITION_UNSUPPORTED', operator);
  }
}

async function executeNativeRisuInvocation(
  input: NativeRisuExecutionInput,
  options: NativeRisuExecutionOptions & { sessionOwner: object },
  evaluate: (text: string, context: NativeRisuExecutionInput) => Promise<string>
): Promise<NativeRisuExecutionResult> {
  const state: NativeRisuExecutionInput = {
    ...input,
    variables: variables(input.variables),
    messages: messages(input.messages),
  };
  const output: NativeRisuExecutionResult = {
    variables: state.variables,
    messages: state.messages,
    ...(input.text === undefined ? {} : { text: input.text }),
    ...(input.request === undefined ? {} : { request: requestMessages(input.request) }),
    effects: { reloadDisplay: false, stopChat: false },
    warnings: [],
  };
  const parse = async (value: unknown) => {
    const source = text(value);
    if (!source.includes('{{')) return source;
    return evaluate(source, state);
  };
  const readValue = async (value: unknown, type: unknown) => {
    const parsed = await parse(value);
    return type === 'var' ? (state.variables[parsed] ?? 'null') : parsed;
  };
  const sources: { code: string; lowLevelAccess: boolean }[] = [];
  let manualHandled = false;
  for (const trigger of input.effectiveTriggers ?? nativeRisuTriggers(input.native)) {
    const effects = Array.isArray(trigger.effect) ? trigger.effect.map(record) : [];
    const lua = effects.filter((effect) => effect.type === 'triggerlua');
    if (mixesNativeRisuLua(effects)) fail('RISU_NATIVE_MIXED_TRIGGER_UNSUPPORTED');
    if (
      !lua.length &&
      (input.event === 'manual' ? trigger.comment !== input.argument : trigger.type !== input.event)
    )
      continue;
    let pass = true;
    // https://github.com/kwaroran/RisuAI/blob/cad8595aa39620df4246f56918f0962c2aa0263a/src/ts/process/scriptings.ts#L1409-L1472 (2026-11-20):
    // runLuaEditTrigger (the edit modes) and runLuaButtonTrigger (risu-btn) run every
    // `triggerlua` effect without reading the trigger's conditions.
    if (
      ![
        'display',
        'request',
        'editInput',
        'editOutput',
        'editDisplay',
        'editRequest',
        'button',
        'form',
      ].includes(input.event)
    ) {
      for (const raw of Array.isArray(trigger.conditions) ? trigger.conditions : []) {
        const condition = record(raw);
        if (!RISU_NATIVE_TRIGGER_CONDITIONS.includes(text(condition.type)))
          fail('RISU_NATIVE_CONDITION_UNSUPPORTED', text(condition.type));
        let left = String(state.messages.length);
        if (condition.type === 'var') left = state.variables[text(condition.var)] ?? 'null';
        else if (condition.type === 'value') left = text(condition.var);
        if (
          !compare(await parse(left), await parse(condition.value), text(condition.operator), false)
        ) {
          pass = false;
          break;
        }
      }
    }
    if (!pass) continue;
    if (lua.length) {
      for (const effect of lua) {
        if (typeof effect.code !== 'string') fail('RISU_NATIVE_LUA_SOURCE');
        sources.push({
          code: effect.code as string,
          lowLevelAccess: trigger.lowLevelAccess === true,
        });
      }
      continue;
    }
    if (input.event === 'manual') manualHandled = true;
    const blocks: { indent: number; pass: boolean; parent: boolean }[] = [];
    for (const effect of effects) {
      const indent = Number(effect.indent ?? 0);
      if (!Number.isSafeInteger(indent) || indent < 0 || indent > RISU_NATIVE_TRIGGER_MAX_INDENT)
        fail('RISU_NATIVE_TRIGGER_INDENT');
      while (blocks.length && blocks[blocks.length - 1].indent > indent) blocks.pop();
      if (effect.type === 'v2EndIndent') {
        while (blocks.length && blocks[blocks.length - 1].indent >= indent) blocks.pop();
        continue;
      }
      if (effect.type === 'v2Else') {
        const block = blocks[blocks.length - 1];
        if (!block || block.indent !== indent) fail('RISU_NATIVE_TRIGGER_INDENT');
        block.pass = !block.pass;
        continue;
      }
      const enabled = blocks.every((block) => block.parent && block.pass);
      if (effect.type === 'v2If' || effect.type === 'v2IfAdvanced') {
        const source = await readValue(
          effect.source,
          effect.type === 'v2If' ? 'var' : effect.sourceType
        );
        const target = await readValue(effect.target, effect.targetType);
        blocks.push({
          indent,
          parent: enabled,
          pass: enabled && compare(source, target, text(effect.condition), true),
        });
        continue;
      }
      if (!enabled) continue;
      if (!RISU_NATIVE_TRIGGER_EFFECTS.includes(text(effect.type)))
        fail('RISU_NATIVE_EFFECT_UNSUPPORTED', text(effect.type));
      switch (effect.type) {
        case 'v2Header':
          break;
        case 'v2SetVar':
        case 'setvar': {
          const key = await parse(effect.var);
          if (forbidden.has(key)) fail('RISU_NATIVE_VARIABLES');
          const value = await readValue(effect.value, effect.valueType);
          const before = Number(state.variables[key]) || 0;
          if (!RISU_NATIVE_SETVAR_OPERATORS.includes(text(effect.operator)))
            fail('RISU_NATIVE_OPERATOR_UNSUPPORTED', text(effect.operator));
          let next = value;
          switch (effect.operator) {
            case '=':
              break;
            case '+=':
              next = String(before + Number(value));
              break;
            case '-=':
              next = String(before - Number(value));
              break;
            case '*=':
              next = String(before * Number(value));
              break;
            case '/=':
              next = String(before / Number(value));
              break;
            case '%=':
              next = String(before % Number(value));
              break;
            default:
              fail('RISU_NATIVE_OPERATOR_UNSUPPORTED', text(effect.operator));
          }
          state.variables[key] = next;
          output.effects.reloadDisplay = true;
          break;
        }
        case 'v2Impersonate':
        case 'impersonate': {
          if (effect.role !== 'user' && effect.role !== 'char') fail('RISU_NATIVE_MESSAGES');
          state.messages.push({
            role: effect.role as 'user' | 'char',
            data: await readValue(effect.value, effect.valueType),
          });
          output.effects.reloadDisplay = true;
          break;
        }
        case 'v2ModifyChat': {
          const index = Number(await readValue(effect.index, effect.indexType));
          if (state.messages[index])
            state.messages[index].data = await readValue(effect.value, effect.valueType);
          break;
        }
        case 'v2StopPromptSending':
        case 'v2StopPrompt':
        case 'stop':
          output.effects.stopChat = true;
          break;
        default:
          fail('RISU_NATIVE_EFFECT_UNSUPPORTED', text(effect.type));
      }
    }
  }
  if (!sources.length) {
    if (input.event === 'manual' && !manualHandled) fail('RISU_NATIVE_TRIGGER_NOT_FOUND');
    return output;
  }
  const card = record(input.native.card.data ?? input.native.card);
  const risu = record(record(card.extensions).risuai);
  let readableLore: Record<string, unknown>[] | undefined;
  const markEntropy = nativeRisuEntropyMarker();
  const source = `${RISU_NATIVE_LUA_PRELUDE}\nlocal function __initialize()\n${sources.map(({ code, lowLevelAccess }, index) => `__runScript(${luaSourceLiteral(code)}, ${index + 1}, ${lowLevelAccess})`).join('\n')}\nend\n${RISU_NATIVE_LUA_DISPATCH}`;
  const value = record(
    await runNativeRisuLua(
      source,
      {
        variables: state.variables,
        event: input.event,
        argument: input.argument ?? '',
        text: input.text ?? null,
        request: input.request ?? null,
        meta: input.meta ?? {},
        metaJson: JSON.stringify(input.meta ?? {}),
        charName: input.charName,
        userName: input.userName,
        persona: input.persona ?? '',
        chatAuthorNote: input.chatAuthorNote ?? '',
        description: text(card.description),
        firstMessage: text(card.first_mes),
        backgroundHTML: text(risu.backgroundHTML),
        characterImage: input.native.assets[0]?.name ?? '',
        personaImage: '',
        manualHandled,
        globalVariables: input.globalVariables ?? {},
      },
      state.messages,
      options,
      async (method, args, signal) => {
        if (method === 'hash') {
          const value = record(args).value;
          return createHash('sha256').update(String(value), 'utf8').digest('hex');
        }
        if (method === 'getTokens') {
          const value = record(args).value;
          if (typeof value !== 'string') fail('RISU_NATIVE_TOKEN_ARGUMENT');
          return countTextTokens(value as string, input.tokenizerProfile);
        }
        if (method === 'random') {
          markEntropy();
          const payload = record(args);
          if (payload.first === null) return Math.random();
          const first = payload.last === null ? 1 : Number(payload.first);
          const last = payload.last === null ? Number(payload.first) : Number(payload.last);
          if (
            !Number.isSafeInteger(first) ||
            !Number.isSafeInteger(last) ||
            last < first ||
            last - first > 2 ** 48
          )
            fail('RISU_NATIVE_RANDOM_ARGUMENT');
          return first + Math.floor(Math.random() * (last - first + 1));
        }
        if (method === 'cbs') {
          const payload = record(args);
          state.variables = variables(payload.variables);
          if (Object.hasOwn(payload, 'messages')) state.messages = messages(payload.messages);
          if (payload.operation === 'getLoreBooks') {
            const entries = nativeRisuLore(input.native);
            const books = (readableLore ??= input.loreSources
              ? input.loreSources.flatMap(({ start, count, module }) =>
                  nativeRisuReadableLore(input.native, entries.slice(start, start + count), module)
                )
              : nativeRisuReadableLore(input.native));
            const found = [];
            for (const book of books) {
              if (book.comment !== payload.search) continue;
              found.push({ ...book, content: await evaluate(text(book.content), state) });
            }
            return { books: found, variables: state.variables };
          }
          if (payload.operation === 'loadLoreBooks') {
            const entries = nativeRisuLore(input.native);
            const books = (readableLore ??= input.loreSources
              ? input.loreSources.flatMap(({ start, count, module }) =>
                  nativeRisuReadableLore(input.native, entries.slice(start, start + count), module)
                )
              : nativeRisuReadableLore(input.native));
            const loaded = [];
            for (const book of books.slice(0, 128)) {
              loaded.push({ ...book, content: await evaluate(text(book.content), state) });
            }
            return { books: loaded, variables: state.variables };
          }
          if (payload.operation === 'upsertLocalLoreBook') {
            if (['display', 'editDisplay'].includes(input.event)) {
              fail('RISU_NATIVE_DISPLAY_INTERACTION_DENIED');
            }
            const name = text(payload.name).trim().slice(0, 200);
            const content = text(payload.content).slice(0, 20_000);
            if (!name) return { ok: false, variables: state.variables };
            const opts = record(payload.options);
            const rawLocal = state.variables.__uimori_local_lore;
            let entriesList: {
              comment: string;
              key: string;
              content: string;
              alwaysActive?: boolean;
            }[] = [];
            try {
              const parsed = rawLocal ? JSON.parse(rawLocal) : [];
              if (Array.isArray(parsed)) entriesList = parsed;
            } catch {}
            const nextEntry = {
              comment: name,
              key: Array.isArray(opts.keys)
                ? opts.keys.map(String).join(', ')
                : text(opts.key ?? name),
              content,
              alwaysActive: opts.alwaysActive === true || opts.constant === true,
            };
            const existingIdx = entriesList.findIndex((item) => item.comment === name);
            if (existingIdx >= 0) entriesList[existingIdx] = nextEntry;
            else entriesList.push(nextEntry);
            state.variables.__uimori_local_lore = JSON.stringify(entriesList.slice(-64));
            if (readableLore) {
              const idx = readableLore.findIndex((b) => b.comment === name);
              if (idx >= 0) readableLore[idx] = nextEntry;
              else readableLore.push(nextEntry);
            }
            return { ok: true, variables: state.variables };
          }
          return { text: await evaluate(text(payload.text), state), variables: state.variables };
        }
        if (['alertInput', 'alertSelect', 'alertConfirm'].includes(method)) {
          if (['display', 'editDisplay'].includes(input.event))
            fail('RISU_NATIVE_DISPLAY_INTERACTION_DENIED');
          if (!options.host) fail('RISU_NATIVE_HOST_UNAVAILABLE', method);
          return options.host!(method, args, signal);
        }
        if (!RISU_NATIVE_LUA_MODEL_FUNCTIONS.includes(method))
          fail('RISU_NATIVE_HOST_UNSUPPORTED', method);
        const payload = record(args),
          scriptIndex = Number(payload.__nativeScript);
        if (
          !Number.isSafeInteger(scriptIndex) ||
          !sources[scriptIndex - 1]?.lowLevelAccess ||
          ['display', 'editDisplay'].includes(input.event)
        )
          fail('RISU_NATIVE_MODEL_DENIED');
        if (!options.host) fail('RISU_NATIVE_HOST_UNAVAILABLE', method);
        const { __nativeScript: _owner, ...authored } = payload;
        return options.host!(method, authored, signal);
      }
    )
  );
  output.variables = variables(value.variables);
  output.messages = Object.hasOwn(value, 'messages') ? messages(value.messages) : state.messages;
  if (Object.hasOwn(value, 'text')) {
    if (typeof value.text !== 'string') fail('RISU_NATIVE_EDIT_RESULT');
    output.text = value.text as string;
  }
  if (Object.hasOwn(value, 'request')) output.request = requestMessages(value.request);
  const effects = record(value.effects);
  if (typeof effects.reloadDisplay !== 'boolean' || typeof effects.stopChat !== 'boolean')
    fail('RISU_NATIVE_EFFECTS');
  output.effects.reloadDisplay ||= effects.reloadDisplay as boolean;
  output.effects.stopChat ||= effects.stopChat as boolean;
  if (Array.isArray(effects.notifications) && effects.notifications.length) {
    output.effects.notifications = effects.notifications.map((item) => {
      const notification = record(item);
      if (
        !['normal', 'error'].includes(text(notification.kind)) ||
        typeof notification.text !== 'string'
      )
        fail('RISU_NATIVE_EFFECTS');
      return {
        kind: notification.kind as 'normal' | 'error',
        text: notification.text as string,
      };
    });
  }
  return output;
}

export async function executeRisuNative(
  input: NativeRisuExecutionInput,
  options: NativeRisuExecutionOptions = {}
): Promise<NativeRisuExecutionResult> {
  const owned = { ...options, sessionOwner: options.sessionOwner ?? {} };
  const cbs = createNativeRisuCbsSession(options.signal);
  try {
    return await executeNativeRisuInvocation(input, owned, cbs.evaluate);
  } catch (error) {
    if (options.sessionKey) disposeNativeRisuSession(options.sessionKey, owned.sessionOwner);
    throw error;
  } finally {
    await cbs.close();
  }
}
