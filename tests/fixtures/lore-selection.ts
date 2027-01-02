import { expect, vi } from 'vitest';
import type { WireRecord } from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';
import { persistedContextSnapshot } from '../../server/story/context-planning.js';
import {
  loreSelectionAttemptInputHashes,
  prepareLoreSelection,
} from '../../server/story/lore-selection.js';

type Question = {
  instructions: {
    task: string;
    entry: {
      id?: string;
      title?: string;
      description?: string;
      text?: string;
      role?: 'cg' | 'background';
      entityName?: string;
      tags?: string[];
      currentlyInTurnFrame?: boolean;
    };
  };
};

export function loreHooks() {
  return {
    signal: new AbortController().signal,
    authorize: vi.fn(),
    onInput: vi.fn(),
    onToolEvent: vi.fn(),
    onAttemptStart: vi.fn((_wire: WireRecord) => 'attempt-1'),
    onAttemptFinish: vi.fn(),
  };
}

export async function selectWithMockJev(
  snapshot: RunSnapshot,
  score: (title: string, entry: Question['instructions']['entry']) => number = () => 0.9
) {
  const events = loreHooks();
  const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
    return Response.json({
      model: 'jev-latest',
      answers: Object.fromEntries(
        Object.entries(questions).map(([key, q]) => [
          key,
          { type: 'noul', noul: score(q.instructions.entry.title ?? '', q.instructions.entry) },
        ])
      ),
      usage: { input_tokens: 100, output_tokens: 5 },
    });
  });
  const result = await prepareLoreSelection(snapshot, events, {
    reserveCalls: 1,
    judgment: { credential: () => 'mock', fetch: send },
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(result.usage.modelCalls).toBe(1);
  expect(result.snapshot.loreSelection!.entries[0]!.judgment?.attemptId).toBe('attempt-1');
  const wire = events.onAttemptStart.mock.calls[0]![0];
  const body = String(send.mock.calls[0]![1]?.body);
  const questions: Record<string, Question> = JSON.parse(body).questions;
  const stored = JSON.parse(JSON.stringify(persistedContextSnapshot(snapshot, result.snapshot)));
  expect(loreSelectionAttemptInputHashes(stored)).toContain(wire.judgment!.inputHash);
  return {
    body,
    prepared: result.snapshot,
    receipts: result.snapshot.loreSelection!.entries,
    questions: Object.values(questions).map((q) => q.instructions),
  };
}
