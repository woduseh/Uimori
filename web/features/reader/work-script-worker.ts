import wasmUrl from '@jitl/quickjs-ng-wasmfile-release-sync/wasm?url';
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSSyncVariant,
} from 'quickjs-emscripten-core';
import { expandMustacheTemplate, sanitizeCustomViewHtml } from '../../../core/custom-views.js';
import { sanitizeWorkCss } from '../../../core/package-media.js';
import {
  QuickJsNgWorkScriptEngine,
  type WorkScriptBootstrapEnvelope,
} from '../../../core/quickjs-work-engine.js';
import {
  NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CHARS,
  NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CSS_CHARS,
  NATIVE_WORK_SCRIPT_TIMEOUTS_MS,
  type ReaderWorkScriptBundle,
  type ScriptRenderViewPayload,
} from '../../../core/work-script-types.js';

export type WorkScriptWorkerRenderRequest = {
  id: number;
  kind: 'renderView';
  bundle: ReaderWorkScriptBundle;
  payload: ScriptRenderViewPayload;
  disableBotAssets: boolean;
};

export type WorkScriptWorkerRenderResult =
  | {
      ok: true;
      hasHook: boolean;
      html: string | null;
      css?: string;
      logs: string[];
      elapsedMs: number;
    }
  | {
      ok: false;
      code: string;
      message: string;
      logs: string[];
      elapsedMs: number;
    };

export type WorkScriptWorkerResponse = {
  id: number;
  result: WorkScriptWorkerRenderResult;
};

const workerEngine = new QuickJsNgWorkScriptEngine(async () => {
  const mod = await import('@jitl/quickjs-ng-wasmfile-release-sync');
  const baseVariant = ('default' in mod ? mod.default : mod) as unknown as QuickJSSyncVariant;
  const browserVariant = newVariant(baseVariant, {
    wasmLocation: wasmUrl,
  });
  return newQuickJSWASMModuleFromVariant(browserVariant);
});

async function handleRenderView(
  request: WorkScriptWorkerRenderRequest
): Promise<WorkScriptWorkerRenderResult> {
  const { bundle, payload, disableBotAssets } = request;
  const outcome = await workerEngine.evaluateHook<WorkScriptBootstrapEnvelope>({
    modules: bundle.modules,
    entry: bundle.entry,
    hook: 'renderView',
    payload: payload as unknown as Record<string, unknown>,
    limits: {
      timeoutMs: NATIVE_WORK_SCRIPT_TIMEOUTS_MS.renderView,
    },
    host: {
      renderTemplate: (template, extra) =>
        expandMustacheTemplate(
          template,
          {
            workControls: payload.controls,
            workState: payload.state,
            meta: payload.meta,
            extraVars: extra,
            imageAliases: disableBotAssets ? undefined : payload.imageAliases,
            disableBotAssets,
          },
          {
            props: payload.props,
            slots: payload.slots,
          }
        ),
    },
  });

  if (!outcome.ok) {
    return {
      ok: false,
      code: outcome.code,
      message: outcome.message,
      logs: outcome.logs,
      elapsedMs: outcome.elapsedMs,
    };
  }

  if (!outcome.hasHook || !outcome.result) {
    return {
      ok: true,
      hasHook: false,
      html: null,
      logs: outcome.logs,
      elapsedMs: outcome.elapsedMs,
    };
  }

  const rawReturned = outcome.result.returnValue;
  if (rawReturned === null || rawReturned === undefined) {
    return {
      ok: true,
      hasHook: true,
      html: null,
      logs: outcome.logs,
      elapsedMs: outcome.elapsedMs,
    };
  }

  let rawHtml: string | null = null;
  let rawCss: string | undefined;

  if (typeof rawReturned === 'string') {
    rawHtml = rawReturned;
  } else if (typeof rawReturned === 'object' && !Array.isArray(rawReturned)) {
    const obj = rawReturned as { html?: unknown; css?: unknown };
    if (typeof obj.html === 'string') rawHtml = obj.html;
    if (typeof obj.css === 'string' && obj.css.trim()) rawCss = obj.css;
  }

  const html =
    rawHtml !== null
      ? sanitizeCustomViewHtml(rawHtml.slice(0, NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CHARS), {
          disableAssets: disableBotAssets,
        })
      : null;
  const css =
    rawCss !== undefined
      ? sanitizeWorkCss(rawCss.slice(0, NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CSS_CHARS), undefined, {
          disableAssets: disableBotAssets,
        })
      : undefined;

  return {
    ok: true,
    hasHook: true,
    html,
    ...(css ? { css } : {}),
    logs: outcome.logs,
    elapsedMs: outcome.elapsedMs,
  };
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkScriptWorkerRenderRequest>) => void) | null;
  postMessage: (message: WorkScriptWorkerResponse) => void;
};

workerScope.onmessage = (event) => {
  const req = event.data;
  if (!req || req.kind !== 'renderView') return;
  void handleRenderView(req)
    .then((result) => {
      workerScope.postMessage({ id: req.id, result });
    })
    .catch((error: unknown) => {
      workerScope.postMessage({
        id: req.id,
        result: {
          ok: false,
          code: 'SCRIPT_RUNTIME_ERROR',
          message: error instanceof Error ? error.message : String(error),
          logs: [],
          elapsedMs: 0,
        },
      });
    });
};
