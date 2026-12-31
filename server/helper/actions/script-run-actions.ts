import { z } from 'zod/v4';
import { HelperToolError } from '../../app-errors.js';
import { requireInAppContext, type SingleToolDef } from '../agent-action-types.js';

const scriptRunSchema = z.strictObject({
  code: z
    .string()
    .min(1)
    .max(200_000)
    .describe(
      'JavaScript or erasable TypeScript code to run in an isolated Node.js permission sandbox. Env vars SESSION_BRAIN_DIR, SESSION_STEPS_DIR, SESSION_SCRATCH_DIR, SESSION_STAGED_IMAGES_DIR, and optional UIMORI_INPUT_FILE are provided; cwd is SESSION_SCRATCH_DIR.'
    ),
  language: z
    .enum(['ts', 'js', 'cjs'])
    .optional()
    .describe(
      'Script mode: "ts" (default, ESM + erasable TypeScript + top-level await), "js" (ESM), or "cjs" (CommonJS with require()).'
    ),
  timeoutMs: z
    .int()
    .min(500)
    .max(60_000)
    .optional()
    .describe('Timeout in ms (default 15000, max 60000).'),
  input: z
    .unknown()
    .optional()
    .describe('Optional JSON-serializable input written to process.env.UIMORI_INPUT_FILE.'),
});

export const scriptRunTool: SingleToolDef<typeof scriptRunSchema> = {
  kind: 'single',
  name: 'script_run',
  description:
    'Run an isolated JavaScript/TypeScript script inside Node.js permission sandbox for fast JSON/text parsing, manuscript diffing, regex checks, statistics, and organizing scratch files. Read-only access to the current session brain (.system_generated/steps/*/output.txt), staged-images, and Uimori MCP schemas; read-write access only to brain/<sessionId>/scratch. Network, child processes, worker threads, host files, and secrets are blocked.',
  schema: scriptRunSchema,
  mcpExposed: false,
  acpExposed: true,
  effects: {
    readOnly: true,
    receipt: false,
    mcp: false,
  },
  handler: (args, ctx) => {
    const acp = requireInAppContext(ctx, 'script_run');
    if (!acp.services?.scriptRunner) {
      throw new HelperToolError(
        503,
        'ACP_SCRIPT_RUNNER_UNAVAILABLE',
        'Isolated script runner is unavailable.'
      );
    }
    return acp.services.scriptRunner.run(
      {
        code: args.code,
        ...(args.language !== undefined ? { language: args.language } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(args.input !== undefined ? { input: args.input } : {}),
      },
      ctx.signal
    );
  },
};
