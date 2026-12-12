import { z } from 'zod/v4';
import type { AcpEditorPayload, AcpSelectionPayload } from '../../core/acp.js';
import type { RequestImage, ResolvedRequestImage } from '../../core/request-images.js';
import type { Job, Run } from '../../core/types.js';
import type { Json, ProviderTool } from '../../core/transport.js';
import { HelperToolError } from '../app-errors.js';
import type { SynchronousResult } from '../db/synchronous-transaction.js';
import type { ConnectionTestRunner } from '../providers/provider-connection-test.js';
import type { Store } from '../store.js';
import type { SaveAcpImageInput, StageUimoriImageInput } from '../acp/acp-image-airlock.js';
import type { HelperReadFit } from './helper-read-fit.js';
import type { HelperStoryEffects } from './helper-story-tools.js';

export type JsonSchema = {
  properties?: Record<string, Json>;
  required?: string[];
  additionalProperties?: boolean | Json;
} & Record<string, Json>;

export type HelperImageRead = {
  result: unknown;
  image: RequestImage;
  resolved: ResolvedRequestImage;
};

export type AcpToolServices = {
  connectionTests?: ConnectionTestRunner;
  testMode?: boolean;
  story?: HelperStoryEffects & {
    started: (work: { run: Run } | { job: Job }) => void;
  };
  illustrationsUpdated?: (chatId: string, queued: boolean) => void;
  retryTask?: (args: Record<string, unknown>) => unknown;
  compactContext?: (
    chatId: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ) => Promise<unknown>;
  imageAirlock?: {
    stage: (input: StageUimoriImageInput) => unknown;
    preview: (input: { path: string; caption?: string }) => Promise<unknown>;
    save: (input: SaveAcpImageInput) => Promise<unknown>;
  };
};

export type McpAccess = 'read' | 'full' | false;

export type ActionEffects<Args = Record<string, unknown>> = {
  readOnly: boolean | ((args: Args) => boolean);
  receipt: boolean | ((args: Args) => boolean);
  confirm?: 'delete' | 'paid' | false | ((args: Args) => 'delete' | 'paid' | false);
  deletes?: boolean | ((args: Args) => boolean);
  paid?: boolean;
  mcp: McpAccess;
  chatScoped?: boolean | ((args: Args) => boolean);
  writingSnapshot?: boolean | ((args: Args) => boolean);
  returnsImage?: boolean | ((args: Args) => boolean);
};

export type ActionEffectsPort = {
  chatChanged: (chatId: string) => void;
  chatDeleted: (chatId: string) => void;
  sceneChanged: (sourceId: string) => void;
  chatCreated?: (chatId: string, autoTitle: boolean) => void;
  storyStarted?: (work: { run: Run } | { job: Job }) => void;
  illustrationsUpdated?: (chatId: string, queued: boolean) => void;
  emitEvent?: (kind: string, data?: unknown) => void;
};

type BaseActionContext = {
  readonly store: Store;
  readonly signal: AbortSignal;
  readonly readFit: HelperReadFit;
  readonly schedulePlacement: boolean;
  readonly effects: ActionEffectsPort;
  readonly cancelTask: (args: Record<string, unknown>) => unknown;
  requireChatId: (args: { chatId?: string }) => string;
  optionalChatId: (args: { chatId?: string }) => string | undefined;
  assertImageInputSupported: () => void;
  deliverImage: (read: HelperImageRead) => unknown;
  runMutation: <T>(
    toolName: string,
    rawArgs: Record<string, unknown>,
    chatId: string | undefined,
    apply: () => SynchronousResult<T>
  ) => SynchronousResult<T>;
  replayResult: <T>(
    toolName: string,
    rawArgs: Record<string, unknown>,
    chatId?: string
  ) => T | undefined;
};

export type McpActionContext = BaseActionContext & {
  readonly mode: 'mcp';
};

export type AcpActionContext = BaseActionContext & {
  readonly mode: 'acp';
  readonly activeChatId?: string;
  readonly editor?: AcpEditorPayload;
  readonly selection?: AcpSelectionPayload;
  readonly testMode: boolean;
  readonly services?: AcpToolServices;
};

export type AgentActionContext = McpActionContext | AcpActionContext;

export type ActionHandler<Args = Record<string, unknown>> = (
  args: Args,
  ctx: AgentActionContext,
  rawArgs: Record<string, unknown>
) => unknown | Promise<unknown>;

export type AgentActionDef<Args = Record<string, unknown>> = {
  effects: ActionEffects<Args>;
  handler: ActionHandler<Args>;
};

export type SingleToolDef<S extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>> = {
  kind: 'single';
  name: string;
  description: string;
  schema: S;
  mcpExposed: boolean;
  acpExposed?: boolean;
  mcpSchemaOverride?: (schema: JsonSchema) => JsonSchema;
  effects: ActionEffects<z.output<S>>;
  handler: ActionHandler<z.output<S>>;
};

export type MultiActionToolDef<
  S extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>,
  A extends string = string,
> = {
  kind: 'multi';
  name: string;
  description: string;
  schema: S;
  actionNames: readonly A[];
  mcpExposed: boolean;
  acpExposed?: boolean;
  mcpSchemaOverride?: (schema: JsonSchema) => JsonSchema;
  actions: Record<A, AgentActionDef<z.output<S>>>;
};

export type AnyAgentToolDef = SingleToolDef<any> | MultiActionToolDef<any, any>;

export type AgentToolSpec = {
  name: string;
  definition: ProviderTool;
  mcpExposed: boolean;
  readOnly: boolean | ((args: Record<string, unknown>) => boolean);
  actions?: readonly string[];
  deletes?: true | readonly string[] | ((args: Record<string, unknown>) => boolean);
  paidActions?: readonly string[];
  mcpBlockedActions?: readonly string[];
  chatScoped?: boolean | ((args: Record<string, unknown>) => boolean);
  returnsImage?: (args: Record<string, unknown>) => boolean;
};

const STRIPPED_SCHEMA_KEYS = new Set([
  '$schema',
  'minLength',
  'maxLength',
  'minimum',
  'minItems',
  'pattern',
]);

function stripRedundantSchemaKeys(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return value.map((item) => stripRedundantSchemaKeys(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const input = value as Record<string, unknown>;
  if (Array.isArray(input.anyOf) && input.anyOf.length === 2) {
    const [first, second] = input.anyOf as [unknown, unknown];
    if (
      first &&
      typeof first === 'object' &&
      !Array.isArray(first) &&
      second &&
      typeof second === 'object' &&
      !Array.isArray(second) &&
      Object.keys(first).length === 1 &&
      typeof (first as Record<string, unknown>).type === 'string' &&
      Object.keys(second).length === 1 &&
      (second as Record<string, unknown>).type === 'null'
    ) {
      const { anyOf: _anyOf, ...rest } = input;
      return stripRedundantSchemaKeys(
        { ...rest, type: [(first as Record<string, unknown>).type, 'null'] },
        depth
      );
    }
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(input)) {
    if (STRIPPED_SCHEMA_KEYS.has(key)) continue;
    if (key === 'maximum' && typeof item === 'number' && item >= 1_000_000) continue;
    if (key === 'additionalProperties') {
      if (depth > 0 && item === false) continue;
      if (
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        Object.keys(item).length === 0
      )
        continue;
    }
    if (
      key === 'propertyNames' &&
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      Object.keys(item).length === 1 &&
      (item as Record<string, unknown>).type === 'string'
    )
      continue;
    if (
      (key === 'properties' || key === '$defs' || key === 'definitions') &&
      item &&
      typeof item === 'object' &&
      !Array.isArray(item)
    ) {
      const mapped: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(item as Record<string, unknown>)) {
        mapped[propName] = stripRedundantSchemaKeys(propSchema, depth + 1);
      }
      out[key] = mapped;
      continue;
    }
    out[key] = stripRedundantSchemaKeys(item, depth + 1);
  }
  return out;
}

export function zodToToolSchema(target: z.ZodType): JsonSchema {
  const raw = z.toJSONSchema(target, { io: 'output' }) as Record<string, unknown>;
  return stripRedundantSchemaKeys(raw) as JsonSchema;
}

export function parseToolArgs<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const value = raw === undefined ? {} : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'arguments must be an object');
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const detail = parsed.error.issues
    .map((issue) => {
      const path = issue.path.length ? `/${issue.path.join('/')}` : '';
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
  throw new HelperToolError(400, 'INVALID_ARGUMENTS', detail || 'invalid arguments');
}

export function evalFlag<Args>(
  flag: boolean | ((args: Args) => boolean) | undefined,
  args: Args
): boolean {
  return typeof flag === 'function' ? flag(args) : flag === true;
}

export function requireInAppContext(ctx: AgentActionContext, toolName: string): AcpActionContext {
  if (ctx.mode !== 'acp') {
    throw new HelperToolError(
      403,
      'MCP_OPERATION_UNAVAILABLE',
      `${toolName} is only available inside the Uimori app.`
    );
  }
  return ctx;
}
