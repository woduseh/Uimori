import { availableParallelism, totalmem } from 'node:os';
import { defineConfig } from 'vitest/config';

if (process.env.UIMORI_ALLOW_AMBIENT_AUTH !== '1') {
  delete process.env.UIMORI_ACCESS_TOKEN;
  delete process.env.UIMORI_MCP_TOKEN;
  delete process.env.UIMORI_PUBLIC_ORIGIN;
}

const localWorkers = Math.max(
  1,
  Math.min(Math.floor(availableParallelism() / 2), Math.floor(totalmem() / 2 ** 31))
);

const ISOLATED_TESTS = [
  'tests/ai-pipeline-resilience.test.ts',
  'tests/anthropic-batch.test.ts',
  'tests/backup-service.test.ts',
  'tests/chat-fork.test.ts',
  'tests/comfyui-client.test.ts',
  'tests/context-budget.test.ts',
  'tests/context-compaction.test.ts',
  'tests/database-schema.test.ts',
  'tests/google-gemini-transport.test.ts',
  'tests/illustration-runner.test.ts',
  'tests/main-request.test.ts',
  'tests/mcp.test.ts',
  'tests/native-transfer.test.ts',
  'tests/novelai-illustration.test.ts',
  'tests/query-client-bridge.test.ts',
  'tests/resource-editor-session.test.ts',
  'tests/response-stream.test.ts',
  'tests/risu-native-render.test.ts',
  'tests/risu-native-runtime.test.ts',
  'tests/risu-preset-import.test.ts',
  'tests/server-hot-paths.test.ts',
  'tests/server.test.ts',
  'tests/source-editing.test.ts',
  'tests/story-guide-runtime.test.ts',
  'tests/vertex-credentials.test.ts',
];

export default defineConfig({
  test: {
    maxWorkers: process.env.CI !== 'true' ? localWorkers : 2,
    allowOnly: false,
    projects: [
      {
        test: {
          name: 'shared',
          include: ['tests/**/*.test.ts'],
          exclude: ISOLATED_TESTS,
          isolate: false,
          testTimeout: 30000,
          hookTimeout: 15000,
        },
      },
      {
        test: {
          name: 'isolated',
          include: ISOLATED_TESTS,
          isolate: true,
          testTimeout: 30000,
          hookTimeout: 15000,
        },
      },
    ],
  },
});
