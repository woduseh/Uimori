import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

export type RegexMatchSpan = {
  contentIndex: number;
  patternIndex: number;
  start: number;
  end: number;
};

type WorkerPayload = {
  contents: string[];
  patterns: string[];
  maxMatches: number;
};

const MAX_REGEX_MATCHES = 50_000;
const DEFAULT_REGEX_TIMEOUT_MS = 3_000;

function runInWorker({ contents, patterns, maxMatches }: WorkerPayload): RegexMatchSpan[] {
  const expressions = patterns.map((pattern) => new RegExp(pattern, 'gu'));
  const spans: RegexMatchSpan[] = [];
  for (let contentIndex = 0; contentIndex < contents.length; contentIndex++) {
    const content = contents[contentIndex]!;
    for (let patternIndex = 0; patternIndex < expressions.length; patternIndex++) {
      const expression = expressions[patternIndex]!;
      expression.lastIndex = 0;
      while (true) {
        const match = expression.exec(content);
        if (!match) break;
        if (!match[0].length) {
          expression.lastIndex =
            match.index + ((content.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1);
          continue;
        }
        spans.push({
          contentIndex,
          patternIndex,
          start: match.index,
          end: match.index + match[0].length,
        });
        if (spans.length >= maxMatches) return spans;
      }
    }
  }
  return spans;
}

if (!isMainThread && workerData && Array.isArray((workerData as WorkerPayload).patterns)) {
  try {
    const spans = runInWorker(workerData as WorkerPayload);
    parentPort!.postMessage({ ok: true, spans });
  } catch (error) {
    parentPort!.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function runSceneRegexSearchWorker(
  contents: string[],
  patterns: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal; maxMatches?: number } = {}
): Promise<RegexMatchSpan[]> {
  if (options.signal?.aborted) {
    return Promise.reject(options.signal.reason ?? new Error('ABORTED'));
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_REGEX_TIMEOUT_MS;
  const maxMatches = options.maxMatches ?? MAX_REGEX_MATCHES;
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(`./scene-regex-worker.${extension}`, import.meta.url), {
      workerData: { contents, patterns: [...patterns], maxMatches } satisfies WorkerPayload,
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      finish(() => {
        void worker.terminate().finally(() => {
          reject(options.signal?.reason ?? new Error('ABORTED'));
        });
      });
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      finish(() => {
        void worker.terminate().finally(() => {
          reject(new Error('SCENE_REGEX_TIMEOUT'));
        });
      });
    }, timeoutMs);
    timer.unref();
    worker.once(
      'message',
      (message: { ok?: boolean; spans?: RegexMatchSpan[]; error?: string }) => {
        finish(() => {
          if (message?.ok && Array.isArray(message.spans)) resolve(message.spans);
          else reject(new Error(message?.error ?? 'SCENE_REGEX_FAILED'));
        });
      }
    );
    worker.once('error', (error) => {
      finish(() => reject(error));
    });
    worker.once('exit', (code) => {
      finish(() =>
        reject(new Error(code ? `SCENE_REGEX_WORKER_EXIT:${code}` : 'SCENE_REGEX_INCOMPLETE'))
      );
    });
  });
}
