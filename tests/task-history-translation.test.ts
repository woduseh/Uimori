import type { ChatJob } from '#contracts';
import { expect, test } from 'vitest';
import { emptyUsage, type ReaderRun } from '../core/types.js';
import { taskHistoryRows } from '../web/features/story/TaskHistory.js';

const run: ReaderRun = {
  id: 'run',
  sourceRevision: 'generated',
  chatId: 'chat',
  parentRevision: null,
  settingsRevision: 1,
  request: 'Continue',
  snapshot: {},
  usage: emptyUsage(),
  createdAt: '',
  updatedAt: '',
  status: 'completed',
  error: null,
};

function translation(sourceRevision: string, status: ChatJob['status']): ChatJob {
  return {
    id: sourceRevision,
    sourceRevision,
    kind: 'translation',
    status,
    attempt: 1,
    error: null,
  };
}

test.each([
  'failed',
  'partial',
  'interrupted',
  'queued',
  'running',
  'cancelled',
  'completed',
] as const)('task history filters and counts a %s translation on its writing row', (status) => {
  const job = translation('generated', status);
  const running = ['queued', 'running'].includes(status);
  const issue = ['failed', 'partial', 'interrupted'].includes(status);
  for (const filter of ['all', 'running', 'issue'] as const) {
    const rows = taskHistoryRows([run], [job], [], filter, null);
    expect(rows.counts).toEqual({ all: 1, running: Number(running), issue: Number(issue) });
    expect(rows.translations).toEqual([]);
    const visible = filter === 'all' || (filter === 'running' ? running : issue);
    expect(rows.runs).toEqual(visible ? [{ run, translation: job }] : []);
  }
});

test('standalone translations stay separate from filtered runs and never leak into run inspection', () => {
  const attached = translation('generated', 'completed');
  const failed = translation('added', 'failed');
  const active = translation('imported', 'queued');
  const jobs = [attached, failed, active];
  const rows = taskHistoryRows([run], jobs, [], 'issue', null);
  expect(rows.counts).toEqual({ all: 3, running: 1, issue: 1 });
  expect(rows.runs).toEqual([]);
  expect(rows.translations).toEqual([failed]);
  expect(taskHistoryRows([], [failed, active], [], 'all', null).translations).toEqual([
    active,
    failed,
  ]);
  const inspected = taskHistoryRows([run], jobs, [], 'issue', run.id);
  expect(inspected.runs).toEqual([{ run, translation: attached }]);
  expect(inspected.translations).toEqual([]);
});
