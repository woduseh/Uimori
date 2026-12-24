import { isSafeRegex } from '../../core/safe-regex.js';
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
import type { RisuModule } from '../../third_party/risuai/cad8595a/types.js';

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
  modules?: RisuModule[];
  modelName?: string;
  maxContext?: number;
  mainPrompt?: string;
  jailbreak?: string;
  jailbreakToggle?: boolean;
  fmIndex?: number;
  activeGreeting?: string;
  now?: number;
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

export const RISU_NATIVE_TRIGGER_CONDITIONS: readonly string[] = [
  'var',
  'value',
  'chatindex',
  'exists',
];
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
  'v2Comment',
  'v2DeclareLocalVar',
  'v2Calculate',
  'v2Random',
  'v2ExtractRegex',
  'v2ReplaceString',
  'v2ShowAlert',
  'v2GetLastMessage',
  'v2StopTrigger',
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

const LUA_COMPANION_EFFECTS = new Set(['triggerlua', 'v2Header', 'v2Comment']);

export function mixesNativeRisuLua(effects: Record<string, unknown>[]): boolean {
  const lua = effects.filter((effect) => effect.type === 'triggerlua').length;
  if (lua === 0) return false;
  return effects.some((effect) => !LUA_COMPANION_EFFECTS.has(String(effect.type)));
}

function evaluateArithmetic(expression: string): number {
  let cursor = 0;
  const skip = () => {
    while (cursor < expression.length && /\s/u.test(expression[cursor]!)) cursor++;
  };
  const parseExpr = (): number => {
    let value = parseTerm();
    while (true) {
      skip();
      const ch = expression[cursor];
      if (ch !== '+' && ch !== '-') break;
      cursor++;
      const right = parseTerm();
      value = ch === '+' ? value + right : value - right;
    }
    return value;
  };
  const parseTerm = (): number => {
    let value = parseUnary();
    while (true) {
      skip();
      const ch = expression[cursor];
      if (ch !== '*' && ch !== '/' && ch !== '%') break;
      cursor++;
      const right = parseUnary();
      value = ch === '*' ? value * right : ch === '/' ? value / right : value % right;
    }
    return value;
  };
  const parseUnary = (): number => {
    skip();
    const ch = expression[cursor];
    if (ch === '+' || ch === '-') {
      cursor++;
      return ch === '-' ? -parseUnary() : parseUnary();
    }
    if (ch === '(') {
      cursor++;
      const value = parseExpr();
      skip();
      if (expression[cursor] === ')') cursor++;
      return value;
    }
    const match = /^\d+(?:\.\d+)?/u.exec(expression.slice(cursor));
    if (!match) return Number.NaN;
    cursor += match[0].length;
    return Number(match[0]);
  };
  const result = parseExpr();
  skip();
  return cursor === expression.length && Number.isFinite(result) ? result : Number.NaN;
}

function parseLocalLoreEntries(raw: string | undefined): Record<string, unknown>[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item)
        )
      : [];
  } catch {
    return [];
  }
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
  const effectiveNow = input.now ?? Date.now();
  const state: NativeRisuExecutionInput = {
    ...input,
    now: effectiveNow,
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
  const markEntropy = nativeRisuEntropyMarker();
  const parse = async (value: unknown) => {
    const source = text(value);
    if (!source.includes('{{')) return source;
    return evaluate(source, state);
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
        if (condition.type === 'exists') {
          const needle = await parse(condition.value);
          const depth = Math.max(1, Number(condition.depth) || 1);
          const slice = state.messages.slice(-depth);
          const mode = text(condition.type2) || 'loose';
          let matched = false;
          if (mode === 'regex') {
            try {
              if (isSafeRegex(needle, { maxLength: 1024 })) {
                const rx = new RegExp(needle, 'u');
                matched = slice.some((entry) => rx.test(entry.data));
              } else {
                matched = false;
              }
            } catch {
              matched = false;
            }
          } else if (mode === 'strict') {
            matched = slice.some((entry) => entry.data.includes(needle));
          } else {
            const lower = needle.toLocaleLowerCase();
            matched = slice.some((entry) => entry.data.toLocaleLowerCase().includes(lower));
          }
          if (!matched) {
            pass = false;
            break;
          }
          continue;
        }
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
    const locals: Record<string, string> = Object.create(null);
    const readValue = async (value: unknown, type: unknown) => {
      const parsed = await parse(value);
      if (type !== 'var') return parsed;
      return Object.hasOwn(locals, parsed) ? locals[parsed]! : (state.variables[parsed] ?? 'null');
    };
    const writeVar = (key: string, nextValue: string) => {
      if (forbidden.has(key)) fail('RISU_NATIVE_VARIABLES');
      if (Object.hasOwn(locals, key)) {
        locals[key] = nextValue;
      } else {
        state.variables[key] = nextValue;
        output.effects.reloadDisplay = true;
      }
    };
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
      let stopTrigger = false;
      switch (effect.type) {
        case 'v2Header':
        case 'v2Comment':
          break;
        case 'v2DeclareLocalVar': {
          const key = await parse(effect.var);
          if (forbidden.has(key)) fail('RISU_NATIVE_VARIABLES');
          locals[key] = await readValue(effect.value, effect.valueType);
          break;
        }
        case 'v2Calculate': {
          const key = await parse(effect.outputVar ?? effect.var);
          const expr = await readValue(effect.expression ?? effect.value, effect.expressionType);
          const evaluated = evaluateArithmetic(expr);
          writeVar(key, Number.isNaN(evaluated) ? '0' : String(evaluated));
          break;
        }
        case 'v2Random': {
          markEntropy();
          const key = await parse(effect.outputVar ?? effect.var);
          const min = Math.floor(Number(await readValue(effect.min, effect.minType)) || 0);
          const max = Math.floor(Number(await readValue(effect.max, effect.maxType)) || min);
          const lo = Math.min(min, max);
          const hi = Math.max(min, max);
          writeVar(key, String(lo + Math.floor(Math.random() * (hi - lo + 1))));
          break;
        }
        case 'v2ExtractRegex': {
          const key = await parse(effect.outputVar ?? effect.var);
          const sourceText = await readValue(effect.value, effect.valueType);
          const pattern = await readValue(effect.regex, effect.regexType);
          const flags = await readValue(effect.flags ?? '', effect.flagsType);
          const format =
            effect.result !== undefined ? await readValue(effect.result, effect.resultType) : '$&';
          let extracted = '';
          try {
            if (isSafeRegex(pattern, { maxLength: 1024 })) {
              const safeFlags = flags.replace(/[^gimsuy]/gu, '');
              const rx = new RegExp(pattern, safeFlags);
              const match = rx.exec(sourceText);
              if (match) {
                extracted = format.replace(/\$(\d+|&)/gu, (_token, group: string) =>
                  group === '&' ? (match[0] ?? '') : (match[Number(group)] ?? '')
                );
              }
            }
          } catch {
            extracted = '';
          }
          writeVar(key, extracted);
          break;
        }
        case 'v2ReplaceString': {
          const key = await parse(effect.outputVar ?? effect.var);
          const sourceText = await readValue(
            effect.source ?? effect.value,
            effect.sourceType ?? effect.valueType
          );
          const pattern = await readValue(effect.regex, effect.regexType);
          const replacement = await readValue(effect.replacement, effect.replacementType);
          const flags = await readValue(effect.flags ?? '', effect.flagsType);
          let replaced = sourceText;
          try {
            if (effect.mode === 'regex' || flags) {
              if (isSafeRegex(pattern, { maxLength: 1024 })) {
                const safeFlags = flags.replace(/[^gimsuy]/gu, '') || 'g';
                replaced = sourceText.replace(new RegExp(pattern, safeFlags), replacement);
              }
            } else {
              replaced = sourceText.replaceAll(pattern, replacement);
            }
          } catch {
            replaced = sourceText;
          }
          writeVar(key, replaced);
          break;
        }
        case 'v2ShowAlert': {
          const message = await readValue(effect.value, effect.valueType);
          const kind = effect.alertType === 'error' ? 'error' : 'normal';
          output.effects.notifications = [
            ...(output.effects.notifications ?? []),
            { kind, text: message },
          ];
          break;
        }
        case 'v2GetLastMessage': {
          const key = await parse(effect.outputVar ?? effect.var);
          const last = state.messages[state.messages.length - 1];
          writeVar(key, last?.data ?? '');
          break;
        }
        case 'v2StopTrigger':
          stopTrigger = true;
          break;
        case 'v2SetVar':
        case 'setvar': {
          const key = await parse(effect.var);
          if (forbidden.has(key)) fail('RISU_NATIVE_VARIABLES');
          const value = await readValue(effect.value, effect.valueType);
          const existing = Object.hasOwn(locals, key) ? locals[key] : state.variables[key];
          const before = Number(existing) || 0;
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
          writeVar(key, next);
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
      if (stopTrigger) break;
    }
  }
  if (!sources.length) {
    if (input.event === 'manual' && !manualHandled) fail('RISU_NATIVE_TRIGGER_NOT_FOUND');
    return output;
  }
  const card = record(input.native.card.data ?? input.native.card);
  const risu = record(record(card.extensions).risuai);
  const firstMessage = text(card.first_mes);
  const alternateGreetings = Array.isArray(card.alternate_greetings)
    ? card.alternate_greetings.map(text)
    : [];
  const fmIndex =
    typeof input.fmIndex === 'number' && Number.isFinite(input.fmIndex)
      ? Math.trunc(input.fmIndex)
      : -1;
  const activeGreeting =
    input.activeGreeting !== undefined
      ? input.activeGreeting
      : fmIndex >= 0
        ? (alternateGreetings[fmIndex] ?? '')
        : firstMessage;
  let readableLore: Record<string, unknown>[] | undefined;
  const allReadableLore = () => {
    const base = (readableLore ??= input.loreSources
      ? input.loreSources.flatMap(({ start, count, module }) =>
          nativeRisuReadableLore(
            input.native,
            nativeRisuLore(input.native).slice(start, start + count),
            module
          )
        )
      : nativeRisuReadableLore(input.native));
    const localEntries = parseLocalLoreEntries(state.variables.__uimori_local_lore);
    if (!localEntries.length) return base;
    const merged = [...base];
    for (const entry of localEntries) {
      const idx = merged.findIndex((item) => item.comment === entry.comment);
      if (idx >= 0) merged[idx] = entry;
      else merged.push(entry);
    }
    return merged;
  };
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
        firstMessage,
        alternateGreetings,
        activeGreeting,
        backgroundHTML: text(risu.backgroundHTML),
        characterImage: input.native.assets[0]?.name ?? '',
        personaImage: '',
        manualHandled,
        globalVariables: input.globalVariables ?? {},
        randomSeed: Math.floor(Math.random() * 2 ** 53),
        now: effectiveNow,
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
            const books = allReadableLore();
            const found = [];
            for (const book of books) {
              if (book.comment !== payload.search) continue;
              found.push({ ...book, content: await evaluate(text(book.content), state) });
            }
            return { books: found, variables: state.variables };
          }
          if (payload.operation === 'loadLoreBooks') {
            const books = allReadableLore();
            const loaded = [];
            for (const book of books.slice(0, 512)) {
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
            state.variables.__uimori_local_lore = JSON.stringify(entriesList.slice(-256));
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
  if (effects.entropyUsed === true) markEntropy();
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
    if (options.sessionKey && !['display', 'editDisplay'].includes(input.event))
      disposeNativeRisuSession(options.sessionKey, owned.sessionOwner);
    throw error;
  } finally {
    await cbs.close();
  }
}
