import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { risuEndpoints } from '#contracts';
import { risuOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';
import { HttpError, record } from '../request-validation.js';
import { readRunStatus } from '../execution/run-projections.js';
import { AppError } from '../app-errors.js';

export type NativeInteraction = {
  id: string;
  runId: string;
  kind: 'input' | 'select' | 'confirm';
  prompt: string;
  defaultValue?: string;
  choices?: string[];
};
type Pending = NativeInteraction & {
  chatId: string;
  resolve: (value: string | boolean) => void;
  reject: (error: Error) => void;
};
const pending = new WeakMap<Store, Map<string, Pending>>();
const entries = (store: Store) => {
  let map = pending.get(store);
  if (!map) {
    map = new Map();
    pending.set(store, map);
  }
  return map;
};
const visible = ({
  id,
  runId,
  kind,
  prompt,
  defaultValue,
  choices,
}: Pending): NativeInteraction => ({
  id,
  runId,
  kind,
  prompt,
  ...(defaultValue !== undefined ? { defaultValue } : {}),
  ...(choices ? { choices } : {}),
});

export function requestNativeInteraction(
  store: Store,
  runId: string,
  method: string,
  args: unknown,
  signal: AbortSignal
): Promise<string | boolean> {
  const run = store.run(runId),
    payload = record(args),
    value = payload.value;
  if (run.status !== 'running') throw new HttpError(409, 'RISU_NATIVE_ACTION_INACTIVE');
  const kind =
    method === 'alertInput'
      ? 'input'
      : method === 'alertSelect'
        ? 'select'
        : method === 'alertConfirm'
          ? 'confirm'
          : undefined;
  const decoded = value;
  const rawDefault = payload.defaultValue;
  const defaultValue =
    kind === 'input' && rawDefault !== undefined && rawDefault !== null
      ? typeof rawDefault === 'string'
        ? rawDefault
        : typeof rawDefault === 'number' || typeof rawDefault === 'boolean'
          ? String(rawDefault)
          : null
      : undefined;
  if (
    !kind ||
    defaultValue === null ||
    (defaultValue !== undefined && defaultValue.length > 10000) ||
    (kind === 'select'
      ? !Array.isArray(decoded) ||
        decoded.length > 1000 ||
        decoded.some((entry) => typeof entry !== 'string' || entry.length > 10000)
      : typeof decoded !== 'string' || decoded.length > 10000)
  )
    throw new HttpError(400, 'RISU_NATIVE_INTERACTION_INVALID');
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const abort = () => finish(undefined, new Error('RISU_NATIVE_INTERACTION_CANCELLED'));
    const finish = (answer?: string | boolean, error?: Error) => {
      if (!entries(store).delete(id)) return;
      signal.removeEventListener('abort', abort);
      store.event(run.chatId, 'native.interaction.resolved', runId);
      if (error) reject(error);
      else resolve(answer!);
    };
    entries(store).set(id, {
      id,
      runId,
      chatId: run.chatId,
      kind,
      prompt: kind === 'select' ? '항목을 선택해 주세요.' : (decoded as string),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(kind === 'select' ? { choices: decoded as string[] } : {}),
      resolve: (answer) => finish(answer),
      reject: (error) => finish(undefined, error),
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else store.event(run.chatId, 'native.interaction.requested', runId);
  });
}

export function nativeInteractionRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    risuEndpoints.listInteractions,
    risuOperations.listInteractions,
    ({ id }) => {
      store.chat(id);
      return {
        interactions: [...entries(store).values()]
          .filter((entry) => entry.chatId === id)
          .map(visible),
      };
    }
  );
  registerEndpoint(
    app,
    risuEndpoints.answerInteraction,
    risuOperations.answerInteraction,
    ({ id, interactionId, answer }) => {
      const entry = entries(store).get(interactionId);
      if (!entry || entry.chatId !== id) throw new AppError(404, 'RISU_NATIVE_INTERACTION_EXPIRED');
      if (readRunStatus(store, entry.runId) !== 'running')
        throw new AppError(409, 'RISU_NATIVE_INTERACTION_EXPIRED');
      if (
        entry.kind === 'confirm'
          ? typeof answer !== 'boolean'
          : typeof answer !== 'string' || answer.length > 10000
      )
        throw new HttpError(400, 'RISU_NATIVE_INTERACTION_ANSWER');
      if (
        entry.kind === 'select' &&
        answer !== '' &&
        (!/^\d+$/u.test(String(answer)) || Number(answer) >= entry.choices!.length)
      )
        throw new HttpError(400, 'RISU_NATIVE_INTERACTION_ANSWER');
      entry.resolve(answer as string | boolean);
      return { accepted: true as const };
    }
  );
  app.addHook('onClose', async () => {
    for (const entry of entries(store).values())
      entry.reject(new Error('RISU_NATIVE_SERVER_STOPPED'));
    pending.delete(store);
  });
}
