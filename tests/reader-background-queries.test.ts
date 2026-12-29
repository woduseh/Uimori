import { expect, test } from 'vitest';
import { readerDetail, readerRuns } from '../server/chat/reader.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { chatWithSource, completedSource, createTestStore } from './fixtures/story.js';

test('reader batches head writeback status into the normal run query', () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const head = completedSource(store, chat.id);
  const sample = (ids: string[]) => {
    const usage = { statements: 0, elapsedMs: 0 };
    const runs = measureSql(usage, () => readerRuns(store, chat.id, ids));
    return { runs, statements: usage.statements };
  };
  // Warm the settings and profile caches before comparing pages of different sizes.
  const detail = readerDetail(store, chat.id, {});
  expect(detail.runs.find((run) => run.id === head.runId)?.hasWriterWriteback).toBe(false);
  const older = sample([source.runId]);
  const both = sample([source.runId, head.runId]);
  expect(both.statements).toBe(older.statements);
  expect(older.runs[0]).not.toHaveProperty('hasWriterWriteback');
  expect(both.runs.find((run) => run.id === source.runId)).not.toHaveProperty('hasWriterWriteback');
  expect(both.runs.find((run) => run.id === head.runId)?.hasWriterWriteback).toBe(false);
});
