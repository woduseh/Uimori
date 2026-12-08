import { randomUUID } from 'node:crypto';
import {
  ProviderBodyLimitError,
  providerFetch,
  readProviderBody,
  transportFailureCode,
} from '../../core/provider-fetch.js';
import { isBlockedCloudMetadataHostname } from '../../core/outbound-policy.js';
import {
  detectImageMime,
  isValidIllustrationImage,
  ILLUSTRATION_MAX_IMAGE_BYTES,
  IllustrationError,
  validateComfyAuthorizationEnv,
  type ComfyWorkflow,
  type IllustrationDiagnostic,
  type IllustrationImageMime,
} from '../../core/illustration.js';

export type ComfyUIConnection = { baseUrl: string; authorizationEnv: string };
export type ComfyUIRequestOptions = {
  signal: AbortSignal;
  resolveCredential?: (
    envReference: string,
    connection?: undefined,
    signal?: AbortSignal
  ) => string | undefined | Promise<string | undefined>;
};
export type ComfyUIGenerateOptions = ComfyUIRequestOptions & {
  timeoutMs: number;
  pollIntervalMs: number;
  maxImages?: number;
  onSubmitted?: (promptId: string) => void | Promise<void>;
  onSubmitting?: () => void | Promise<void>;
  cancelRemoteOnAbort?: () => boolean;
};
export type ComfyUIImage = { mime: IllustrationImageMime; bytes: Buffer; filename: string };
type ComfyDiagnostic = NonNullable<IllustrationDiagnostic['comfyui']>;

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const bounded = (value: unknown, max = 300): string | undefined =>
  typeof value === 'string' && value.trim()
    ? Array.from(value.trim()).slice(0, max).join('')
    : undefined;

export function validateComfyBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new IllustrationError('COMFYUI_BASE_URL_INVALID');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.hostname ||
    isBlockedCloudMetadataHostname(url.hostname) ||
    value.length > 2000
  )
    throw new IllustrationError('COMFYUI_BASE_URL_INVALID');
  return url.href.replace(/\/+$/u, '');
}
export function comfyUIUrl(baseUrl: string, path: string, query?: Record<string, string>): string {
  const url = new URL(`${validateComfyBaseUrl(baseUrl)}/${path.replace(/^\/+/u, '')}`);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  return url.href;
}
async function headers(
  connection: ComfyUIConnection,
  options: ComfyUIRequestOptions,
  json: boolean
): Promise<Record<string, string>> {
  options.signal.throwIfAborted();
  const result: Record<string, string> = json ? { 'content-type': 'application/json' } : {};
  if (connection.authorizationEnv) {
    const envName = validateComfyAuthorizationEnv(connection.authorizationEnv);
    const secret = await (options.resolveCredential ?? ((name: string) => process.env[name]))(
      envName,
      undefined,
      options.signal
    );
    if (!secret) throw new IllustrationError('COMFYUI_CREDENTIAL_UNAVAILABLE');
    options.signal.throwIfAborted();
    result.authorization = secret;
  }
  return result;
}
async function send(
  connection: ComfyUIConnection,
  options: ComfyUIRequestOptions,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    query?: Record<string, string>;
    beforeSend?: () => void | Promise<void>;
  } = {}
): Promise<Response> {
  const url = comfyUIUrl(connection.baseUrl, path, init.query);
  const requestHeaders = await headers(connection, options, init.body !== undefined);
  options.signal.throwIfAborted();
  await init.beforeSend?.();
  try {
    return await providerFetch(url, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: requestHeaders,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: options.signal,
      redirect: 'error',
    });
  } catch (error) {
    if (options.signal.aborted) throw new IllustrationError('ILLUSTRATION_CANCELLED');
    const cause =
      error instanceof Error ? (error.cause as { message?: unknown } | undefined) : undefined;
    if (/redirect/iu.test(String(cause?.message ?? (error instanceof Error ? error.message : ''))))
      throw new IllustrationError('COMFYUI_REDIRECT_REFUSED');
    const preconnect = [
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'UND_ERR_CONNECT_TIMEOUT',
    ].includes(String((cause as { code?: unknown } | undefined)?.code ?? ''));
    throw new IllustrationError('COMFYUI_UNREACHABLE', preconnect, {
      comfyui: {
        statusMessages: [transportFailureCode(error)],
        ...(preconnect ? { submission: 'not-sent' as const } : {}),
      },
    });
  }
}
async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  let text: string;
  try {
    text = (await readProviderBody(response, signal, 8_000_000)).toString('utf8');
  } catch (error) {
    if (error instanceof ProviderBodyLimitError)
      throw new IllustrationError('COMFYUI_RESPONSE_INVALID');
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new IllustrationError('COMFYUI_RESPONSE_INVALID', false, {
      comfyui: { httpStatus: response.status },
    });
  }
}
function nodeErrors(value: unknown): ComfyDiagnostic['nodeErrors'] {
  if (!object(value)) return undefined;
  const result: NonNullable<ComfyDiagnostic['nodeErrors']> = [];
  for (const [nodeId, entry] of Object.entries(value).slice(0, 20)) {
    if (!object(entry)) continue;
    const messages = Array.isArray(entry.errors)
      ? entry.errors
          .slice(0, 5)
          .map((item) =>
            object(item)
              ? [bounded(item.message), bounded(item.details, 200)].filter(Boolean).join(': ')
              : ''
          )
          .filter(Boolean)
      : [];
    result.push({
      nodeId: String(nodeId).slice(0, 80),
      classType: bounded(entry.class_type, 120) ?? 'unknown',
      messages,
    });
  }
  return result;
}
function statusMessages(status: unknown): string[] {
  if (!object(status) || !Array.isArray(status.messages)) return [];
  const result: string[] = [];
  for (const entry of status.messages.slice(0, 30)) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [kind, detail] = entry;
    if (kind !== 'execution_error' && kind !== 'execution_interrupted') continue;
    const message = object(detail)
      ? [
          bounded(detail.node_type, 120),
          bounded(detail.exception_type, 120),
          bounded(detail.exception_message, 400),
        ]
          .filter(Boolean)
          .join(': ')
      : '';
    result.push(message || String(kind));
  }
  return result.slice(0, 10);
}
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new IllustrationError('ILLUSTRATION_CANCELLED'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(new IllustrationError('ILLUSTRATION_CANCELLED'));
    };
    signal.addEventListener('abort', abort, { once: true });
  });

export async function comfyUISystemStats(
  connection: ComfyUIConnection,
  options: ComfyUIRequestOptions
): Promise<{
  system: { os: string | null; comfyuiVersion: string | null; pythonVersion: string | null };
  devices: { name: string; type: string | null; vramTotal: number | null }[];
}> {
  const response = await send(connection, options, 'system_stats');
  if (!response.ok)
    throw new IllustrationError(
      response.status >= 500 ? 'COMFYUI_HTTP_5XX' : 'COMFYUI_HTTP_ERROR',
      response.status >= 500,
      { comfyui: { httpStatus: response.status } }
    );
  const body = await readJson(response, options.signal);
  if (!object(body) || !object(body.system))
    throw new IllustrationError('COMFYUI_RESPONSE_INVALID', false, {
      comfyui: { httpStatus: response.status },
    });
  const system = body.system;
  return {
    system: {
      os: bounded(system.os, 80) ?? null,
      comfyuiVersion: bounded(system.comfyui_version, 80) ?? null,
      pythonVersion: bounded(system.python_version, 80) ?? null,
    },
    devices: (Array.isArray(body.devices) ? body.devices.slice(0, 8) : [])
      .filter(object)
      .map((device) => ({
        name: bounded(device.name, 120) ?? 'device',
        type: bounded(device.type, 40) ?? null,
        vramTotal: Number.isSafeInteger(device.vram_total) ? Number(device.vram_total) : null,
      })),
  };
}

// https://github.com/comfyanonymous/ComfyUI/blob/v0.46.0/server.py#L1036-L1079 (2026-11-20):
// POST /api/jobs/{job_id}/cancel interrupts the job only while it is still the running one,
// dequeues it when pending, and answers {"cancelled": bool}.
export async function cancelComfyUIPrompt(
  connection: ComfyUIConnection,
  promptId: string,
  options: ComfyUIRequestOptions = { signal: AbortSignal.timeout(3000) }
): Promise<{ removed: boolean; interrupted: boolean; targeted: boolean }> {
  const result = { removed: false, interrupted: false, targeted: false };
  try {
    const stop = await send(
      connection,
      options,
      `api/jobs/${encodeURIComponent(promptId)}/cancel`,
      { body: {} }
    );
    if (stop.ok) {
      const body = await readJson(stop, options.signal);
      result.targeted = object(body) && body.cancelled === true;
      return result;
    }
    void stop.body?.cancel().catch(() => undefined);
    if (![404, 405].includes(stop.status)) return result;
  } catch {
    return result;
  }
  try {
    const removed = await send(connection, options, 'queue', { body: { delete: [promptId] } });
    result.removed = removed.ok;
    void removed.body?.cancel().catch(() => undefined);
  } catch {}
  return result;
}
export type ComfyUIResult =
  | { state: 'pending' }
  | { state: 'error'; statusMessages: string[] }
  | { state: 'completed'; images: ComfyUIImage[] };
export async function fetchComfyUIResult(
  connection: ComfyUIConnection,
  promptId: string,
  options: ComfyUIRequestOptions & { maxImages?: number }
): Promise<ComfyUIResult> {
  const response = await send(connection, options, `history/${encodeURIComponent(promptId)}`);
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new IllustrationError(
      response.status >= 500 ? 'COMFYUI_HTTP_5XX' : 'COMFYUI_HTTP_ERROR',
      response.status >= 500,
      { comfyui: { promptId, httpStatus: response.status } }
    );
  }
  const body = await readJson(response, options.signal);
  if (!object(body) || !object(body[promptId])) return { state: 'pending' };
  const history = body[promptId] as Record<string, unknown>;
  const status = history.status;
  if (object(status) && status.status_str === 'error')
    return { state: 'error', statusMessages: statusMessages(status) };
  const outputs = object(history.outputs) ? Object.values(history.outputs) : [];
  const files: { filename: string; subfolder: string; type: string }[] = [];
  for (const output of outputs)
    if (object(output) && Array.isArray(output.images))
      for (const image of output.images)
        if (object(image) && typeof image.filename === 'string' && image.filename.trim())
          files.push({
            filename: image.filename,
            subfolder: typeof image.subfolder === 'string' ? image.subfolder : '',
            type: typeof image.type === 'string' ? image.type : 'output',
          });
  const finalOutputs = files.filter((file) => file.type === 'output');
  const selected = (finalOutputs.length ? finalOutputs : files).slice(0, options.maxImages ?? 4);
  if (!selected.length)
    throw new IllustrationError('COMFYUI_NO_IMAGE', false, {
      comfyui: { promptId, statusMessages: statusMessages(status) },
    });
  const images: ComfyUIImage[] = [];
  for (const file of selected) {
    const view = await send(connection, options, 'view', {
      query: { filename: file.filename, subfolder: file.subfolder, type: file.type },
    });
    if (!view.ok)
      throw new IllustrationError('COMFYUI_IMAGE_INVALID', false, {
        comfyui: { promptId, httpStatus: view.status },
      });
    let bytes: Buffer;
    try {
      bytes = await readProviderBody(view, options.signal, ILLUSTRATION_MAX_IMAGE_BYTES);
    } catch (error) {
      if (error instanceof IllustrationError || error instanceof ProviderBodyLimitError)
        throw new IllustrationError('COMFYUI_IMAGE_INVALID', false, { comfyui: { promptId } });
      throw error;
    }
    const mime = detectImageMime(bytes);
    if (!isValidIllustrationImage(bytes, mime))
      throw new IllustrationError('COMFYUI_IMAGE_INVALID', false, { comfyui: { promptId } });
    images.push({ mime, bytes, filename: file.filename });
  }
  return { state: 'completed', images };
}

export async function uploadComfyUIImage(
  connection: ComfyUIConnection,
  image: { bytes: Buffer; filename: string; mime: string },
  options: ComfyUIRequestOptions
): Promise<{ name: string; subfolder: string; type: string; workflowPath: string }> {
  const url = comfyUIUrl(connection.baseUrl, 'upload/image');
  const requestHeaders = await headers(connection, options, false);
  options.signal.throwIfAborted();
  const boundary = `----uimori-comfy-${randomUUID().replace(/-/gu, '')}`;
  const safeName = image.filename.replace(/["\r\n\\/]+/gu, '_') || 'reference.png';
  const chunks = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${safeName}"\r\nContent-Type: ${image.mime}\r\n\r\n`,
      'utf8'
    ),
    image.bytes,
    Buffer.from(
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\ninput\r\n--${boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n--${boundary}--\r\n`,
      'utf8'
    ),
  ];
  let response: Response;
  try {
    response = await providerFetch(url, {
      method: 'POST',
      headers: {
        ...requestHeaders,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: new Uint8Array(Buffer.concat(chunks)),
      signal: options.signal,
      redirect: 'error',
    });
  } catch (error) {
    if (options.signal.aborted) throw new IllustrationError('ILLUSTRATION_CANCELLED');
    const cause =
      error instanceof Error ? (error.cause as { message?: unknown } | undefined) : undefined;
    if (/redirect/iu.test(String(cause?.message ?? (error instanceof Error ? error.message : ''))))
      throw new IllustrationError('COMFYUI_REDIRECT_REFUSED');
    throw new IllustrationError('COMFYUI_UNREACHABLE', true, {
      comfyui: { statusMessages: [transportFailureCode(error)], submission: 'not-sent' },
    });
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new IllustrationError(
      response.status >= 500 ? 'COMFYUI_HTTP_5XX' : 'COMFYUI_HTTP_ERROR',
      response.status >= 500,
      { comfyui: { httpStatus: response.status, submission: 'not-sent' } }
    );
  }
  const body = await readJson(response, options.signal);
  if (!object(body) || typeof body.name !== 'string' || !body.name.trim()) {
    throw new IllustrationError('COMFYUI_RESPONSE_INVALID', false, {
      comfyui: { httpStatus: response.status, submission: 'not-sent' },
    });
  }
  const name = body.name.trim();
  const subfolder = typeof body.subfolder === 'string' ? body.subfolder.trim() : '';
  const type = typeof body.type === 'string' && body.type.trim() ? body.type.trim() : 'input';
  return {
    name,
    subfolder,
    type,
    workflowPath: subfolder ? `${subfolder}/${name}` : name,
  };
}

export async function generateWithComfyUI(
  connection: ComfyUIConnection,
  workflow: ComfyWorkflow,
  options: ComfyUIGenerateOptions
): Promise<{ promptId: string; images: ComfyUIImage[]; elapsedMs: number }> {
  const started = Date.now();
  const clientId = randomUUID();
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const execution = { ...options, signal: AbortSignal.any([options.signal, deadline]) };
  let promptId: string | undefined;
  let dispatched = false;
  try {
    const submitted = await send(connection, execution, 'prompt', {
      body: { prompt: workflow, client_id: clientId },
      beforeSend: async () => {
        await options.onSubmitting?.();
        dispatched = true;
      },
    });
    if (!submitted.ok) {
      const body = await readJson(submitted, execution.signal).catch(() => undefined);
      const diagnostic: ComfyDiagnostic = {
        httpStatus: submitted.status,
        submission: submitted.status >= 500 ? 'uncertain' : 'rejected',
        nodeErrors: object(body) ? nodeErrors(body.node_errors) : undefined,
        statusMessages:
          object(body) && object(body.error)
            ? [bounded(body.error.message, 400), bounded(body.error.details, 400)].filter(
                (item): item is string => !!item
              )
            : [],
      };
      throw new IllustrationError(
        submitted.status >= 500 ? 'COMFYUI_SUBMISSION_UNCERTAIN' : 'COMFYUI_PROMPT_REJECTED',
        false,
        { comfyui: diagnostic }
      );
    }
    const accepted = await readJson(submitted, execution.signal);
    if (
      !object(accepted) ||
      typeof accepted.prompt_id !== 'string' ||
      !accepted.prompt_id.trim() ||
      accepted.prompt_id.length > 200
    )
      throw new IllustrationError('COMFYUI_SUBMISSION_UNCERTAIN');
    promptId = accepted.prompt_id;
    await options.onSubmitted?.(promptId);
    for (;;) {
      execution.signal.throwIfAborted();
      const result = await fetchComfyUIResult(connection, promptId, execution);
      if (result.state === 'error')
        throw new IllustrationError('COMFYUI_EXECUTION_FAILED', true, {
          comfyui: { promptId, submission: 'finished', statusMessages: result.statusMessages },
        });
      if (result.state === 'completed')
        return { promptId, images: result.images, elapsedMs: Date.now() - started };
      await sleep(options.pollIntervalMs, execution.signal);
    }
  } catch (error) {
    const detail = error instanceof IllustrationError ? error.diagnostic.comfyui : undefined;
    const diagnostic: ComfyDiagnostic = {
      submission: promptId ? 'accepted' : dispatched ? 'uncertain' : 'not-sent',
      ...detail,
      ...(promptId ? { promptId } : {}),
    };
    if (options.signal.aborted) {
      if (promptId && (options.cancelRemoteOnAbort?.() ?? true))
        await cancelComfyUIPrompt(connection, promptId, {
          signal: AbortSignal.timeout(3000),
          resolveCredential: options.resolveCredential,
        });
      throw new IllustrationError('ILLUSTRATION_CANCELLED', false, { comfyui: diagnostic });
    }
    if (deadline.aborted)
      throw new IllustrationError('COMFYUI_TIMEOUT', false, { comfyui: diagnostic });
    if (
      error instanceof IllustrationError &&
      (!dispatched ||
        ['rejected', 'finished', 'not-sent'].includes(diagnostic.submission!) ||
        ['COMFYUI_NO_IMAGE', 'COMFYUI_IMAGE_INVALID'].includes(error.code))
    )
      throw new IllustrationError(error.code, error.retryable, {
        ...error.diagnostic,
        comfyui: diagnostic,
      });
    throw new IllustrationError(
      promptId ? 'COMFYUI_RESULT_UNAVAILABLE' : 'COMFYUI_SUBMISSION_UNCERTAIN',
      false,
      { comfyui: diagnostic }
    );
  }
}
