import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { PACKAGE_IMAGE_UPLOAD_MAX_BYTES } from '#contracts';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AcpGeneratedImage, AcpTurnContext } from '../../core/acp.js';
import type { RunSnapshot } from '../../core/types.js';
import { HelperToolError } from '../app-errors.js';
import type { ChatTitleService } from '../chat/chat-title.js';
import { registerRawRoute } from '../endpoint.js';
import type { TaskQueuePort } from '../execution/task-runtime.js';
import type { AcpToolServices } from '../helper/agent-action-types.js';
import { cancelHelperTask, retryHelperTask } from '../helper/helper-task-tools.js';
import { helperWritingSnapshot } from '../helper/helper-writing-snapshot.js';
import {
  handleMcpHttpRequest,
  mcpErrorHandler,
  type McpHttpAdapter,
} from '../helper/mcp-routes.js';
import { acpMcpToolDefinitions, executeAcpMcpTool, type AcpMcpPorts } from '../helper/mcp-tools.js';
import { cancelIllustration, retryIllustration } from '../illustration/illustrations.js';
import { ACP_INTERNAL_MCP_ROUTE, isLoopbackAddress } from '../network-policy.js';
import type { ConnectionTestRunner } from '../providers/provider-connection-test.js';
import { number } from '../request-validation.js';
import { prepareNativeRisuReadOnly } from '../risu/risu-native-readonly.js';
import type { Store } from '../store.js';
import type { HarnessTools } from './harness-turn.js';
import type { AcpPaths } from './acp-environment.js';
import {
  previewAcpImage,
  saveAcpImageToUimori,
  stageUimoriImageForAcp,
} from './acp-image-airlock.js';

const INTERNAL_INSTRUCTIONS =
  "Uimori in-app ACP assistant MCP bridge. Manages Uimori's chats, scenes, library resources, open editor draft, illustrations, context, guides, and settings. Paid model actions and deletions are gated by the app's ACP permission layer.";

export type InternalMcpOptions = {
  store: Store;
  queue: TaskQueuePort;
  token: string;
  testMode?: boolean;
  connectionTests: ConnectionTestRunner;
  titles: Pick<ChatTitleService, 'enroll'>;
  publish: (chatId: string) => void;
  onChatDeleted: (chatId: string) => void;
  requireModel: (target: unknown, role: string) => void;
  requireRequestModel: (snapshot: RunSnapshot) => void;
  requireJobModel: (id: string) => void;
  getTurnContext: (bridgeId?: string) => AcpTurnContext;
  acpPaths?: AcpPaths;
  attachGeneratedImage?: (sessionId: string, image: AcpGeneratedImage) => void;
};

export function authorizeInternalMcpBearer(
  authorization: string | undefined,
  expectedToken: string
): boolean {
  if (!authorization || !authorization.startsWith('Bearer ')) return false;
  const given = Buffer.from(authorization.slice(7), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function createAcpToolServices(
  options: InternalMcpOptions,
  resolveTurnContext: () => AcpTurnContext = () => options.getTurnContext()
): AcpToolServices {
  const {
    store,
    queue,
    connectionTests,
    publish,
    requireModel,
    requireRequestModel,
    requireJobModel,
    testMode,
  } = options;

  return {
    connectionTests,
    testMode: testMode === true,
    story: {
      requireRunModel: requireRequestModel,
      requireTranslationModel: requireJobModel,
      started: (work) => {
        if ('run' in work) {
          publish(work.run.chatId);
          queue.startRun(work.run.id);
        } else {
          publish(work.job.chatId);
          queue.pumpJobs();
        }
      },
    },
    illustrationsUpdated: (chatId, queued) => {
      publish(chatId);
      if (queued) queue.pumpIllustrations();
    },
    retryTask: (args) => {
      const afterCommit: (() => void)[] = [];
      const operationId = randomUUID();
      const result = store.transaction(() =>
        retryHelperTask(store, args, operationId, {
          retryRun: (id, key) => {
            const retried = store.retryRun(id, key, (snapshot) =>
              requireModel(snapshot.profile?.models.main, 'main')
            );
            if (retried.created) {
              afterCommit.push(() => {
                publish(retried.run.chatId);
                queue.startRun(retried.run.id);
              });
            }
            return { id: retried.run.id };
          },
          retryJob: (id) => {
            const job = store.retryJob(id, requireJobModel);
            afterCommit.push(() => {
              publish(job.chatId);
              queue.pumpJobs();
            });
            return { id: job.id };
          },
          retryIllustration: (id) => {
            const job = retryIllustration(store, id);
            afterCommit.push(() => {
              publish(job.chatId);
              queue.pumpIllustrations();
            });
          },
        })
      );
      for (const effect of afterCommit) effect();
      return result;
    },
    compactContext: async (chatId, args, signal) => {
      const chat = store.chat(chatId);
      const snapshot = await prepareNativeRisuReadOnly(
        helperWritingSnapshot(store, chatId),
        'context'
      );
      signal.throwIfAborted();
      const job = store.context.schedule(
        chatId,
        {
          expectedHeadRevision: chat.headRevision,
          idempotencyKey: `acp:${randomUUID()}`,
          expectedRevision: number(args.expectedRevision, 'context revision', 0),
        },
        snapshot
      );
      if (job.status === 'queued') {
        queue.startContextJob(job.id);
        publish(chatId);
      }
      const { snapshot: _snapshot, ...publicJob } = job;
      return publicJob;
    },
    ...(options.acpPaths
      ? {
          imageAirlock: {
            stage: (input) => {
              const sessionId = resolveTurnContext().sessionId;
              if (!sessionId) {
                throw new HelperToolError(
                  409,
                  'ACP_SESSION_NOT_FOUND',
                  'No active ACP session for image staging.'
                );
              }
              return stageUimoriImageForAcp(store, options.acpPaths!, sessionId, input);
            },
            preview: (input) => {
              const sessionId = resolveTurnContext().sessionId;
              if (!sessionId) {
                throw new HelperToolError(
                  409,
                  'ACP_SESSION_NOT_FOUND',
                  'No active ACP session for image preview.'
                );
              }
              return previewAcpImage(options.acpPaths!, sessionId, input, (image) => {
                options.attachGeneratedImage?.(sessionId, image);
              });
            },
            save: (input) => {
              const sessionId = resolveTurnContext().sessionId;
              if (!sessionId) {
                throw new HelperToolError(
                  409,
                  'ACP_SESSION_NOT_FOUND',
                  'No active ACP session for image saving.'
                );
              }
              return saveAcpImageToUimori(
                store,
                options.acpPaths!,
                sessionId,
                input,
                {
                  chatChanged: publish,
                  illustrationsUpdated: (chatId, queued) => {
                    publish(chatId);
                    if (queued) queue.pumpIllustrations();
                  },
                },
                (image) => {
                  options.attachGeneratedImage?.(sessionId, image);
                }
              );
            },
          },
        }
      : {}),
  };
}

export function internalMcpRoutes(app: FastifyInstance, options: InternalMcpOptions) {
  const { store, queue, token, titles, publish, onChatDeleted, getTurnContext, testMode } = options;
  const cancelTask = (args: Record<string, unknown>) => {
    const afterCommit: (() => void)[] = [];
    const result = store.transaction(() =>
      cancelHelperTask(store, args, {
        cancelRun: (id) => {
          queue.abortRun(id, 'Run cancelled');
          const run = store.finishRun(id, 'cancelled', 'Run cancelled');
          afterCommit.push(() => publish(run.chatId));
        },
        cancelJob: (id) => {
          const job = store.cancelJob(id);
          afterCommit.push(() => {
            queue.abortJob(id, 'Job cancelled');
            publish(job.chatId);
          });
        },
        cancelIllustration: (id) => {
          const job = cancelIllustration(store, id);
          afterCommit.push(() => {
            queue.abortIllustration(id, 'Illustration cancelled');
            publish(job.chatId);
          });
        },
      })
    );
    for (const effect of afterCommit) effect();
    return result;
  };

  const createAdapter = (resolveTurnContext: () => AcpTurnContext) => {
    const requestServices = createAcpToolServices(options, resolveTurnContext);
    return {
      instructions: INTERNAL_INSTRUCTIONS,
      listTools: () => acpMcpToolDefinitions(),
      callTool: (name: string, args: unknown, signal: AbortSignal) => {
        const ports: AcpMcpPorts = {
          store,
          signal,
          chatChanged: publish,
          chatDeleted: onChatDeleted,
          sceneChanged: (sourceId) => queue.onSceneUpdated(sourceId),
          chatCreated: (chatId, autoTitle) => {
            if (autoTitle) titles.enroll(chatId);
            publish(chatId);
          },
          cancelTask,
          services: requestServices,
          getTurnContext: resolveTurnContext,
          testMode: testMode === true,
        };
        return executeAcpMcpTool(name, args, ports);
      },
    };
  };

  registerInternalMcp(app, token, (bridgeId) => createAdapter(() => getTurnContext(bridgeId)));
  return (resolve: () => AcpTurnContext) => createAdapter(resolve).callTool;
}

export async function withClaudeMcp(
  tools: HarnessTools,
  run: (mcp: { url: string; token: string }) => Promise<void>
): Promise<void> {
  const bridge = Fastify({ logger: false, forceCloseConnections: true });
  const token = randomBytes(32).toString('hex');
  registerInternalMcp(bridge, token, () => ({
    instructions: INTERNAL_INSTRUCTIONS,
    listTools: () => tools.definitions,
    callTool: tools.call,
  }));
  try {
    const address = await bridge.listen({ host: '127.0.0.1', port: 0 });
    await run({ url: address + ACP_INTERNAL_MCP_ROUTE, token });
  } finally {
    await bridge.close();
  }
}

function registerInternalMcp(
  app: FastifyInstance,
  token: string,
  adapterFor: (bridgeId?: string) => McpHttpAdapter
): void {
  const guardInternalMcpRequest = (
    request: Parameters<typeof handleMcpHttpRequest>[0],
    reply: Parameters<typeof handleMcpHttpRequest>[1]
  ) => {
    const remote = request.socket.remoteAddress;
    if (remote !== undefined && !isLoopbackAddress(remote)) {
      reply.code(403).send({ error: 'Internal MCP loopback required' });
      return false;
    }
    if (!authorizeInternalMcpBearer(request.headers.authorization, token)) {
      reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer')
        .send({ error: 'Internal MCP authentication required' });
      return false;
    }
    const rawBridge = request.headers['x-uimori-acp-bridge'];
    const bridgeId =
      typeof rawBridge === 'string' && rawBridge.trim() ? rawBridge.trim() : undefined;
    return adapterFor(bridgeId);
  };

  registerRawRoute(
    app,
    {
      method: 'POST',
      url: ACP_INTERNAL_MCP_ROUTE,
      cache: 'no-store',
      bodyLimit: PACKAGE_IMAGE_UPLOAD_MAX_BYTES,
      errorHandler: mcpErrorHandler,
    },
    (_input, request, reply) => {
      const adapter = guardInternalMcpRequest(request, reply);
      if (!adapter) return reply;
      return handleMcpHttpRequest(request, reply, adapter);
    }
  );
  registerRawRoute(
    app,
    { method: ['GET', 'DELETE'], url: ACP_INTERNAL_MCP_ROUTE, cache: 'no-store' },
    (_input, request, reply) => {
      if (!guardInternalMcpRequest(request, reply)) return reply;
      return reply.code(405).header('Allow', 'POST').send();
    }
  );
}
