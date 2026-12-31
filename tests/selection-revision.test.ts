import { expect, test } from 'vitest';
import {
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
  validatePromptWorkspace,
} from '../server/library/prompt-workspace.js';
import { appErrorMessages } from '../web/lib/api-errors.js';
import { createTestStore, reopenTestStore } from './fixtures/story.js';

test('a legacy workspace keeps its selection across restart and writes only the canonical key', () => {
  let store = createTestStore();
  const ref = { id: 'legacy-model' };
  store.db
    .prepare(`UPDATE prompt_workspace
    SET body=json_set(json_remove(body,'$.selectionRevisionModel'),'$.helperModel',json(?))
    WHERE id=1`)
    .run(JSON.stringify(ref));
  store = reopenTestStore(store);
  const current = promptWorkspace(store);
  expect(current.selectionRevisionModel).toEqual(ref);
  expect(current).not.toHaveProperty('helperModel');
  expect(modelWorkspace(store).selectionRevisionModel).toEqual(ref);
  const { selectionRevisionModel, ...rest } = current;
  const legacy = { ...rest, helperModel: selectionRevisionModel };
  expect(validatePromptWorkspace(legacy).selectionRevisionModel).toEqual(ref);
  expect(
    validatePromptWorkspace({ ...legacy, selectionRevisionModel: null }).selectionRevisionModel
  ).toBeNull();
  updateModelWorkspace(store, { mainJudgmentEnabled: true });
  const row = store.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get();
  const saved = JSON.parse(String(row?.body));
  expect(saved.selectionRevisionModel).toEqual(ref);
  expect(saved).not.toHaveProperty('helperModel');
});

test('revision and input suggestion errors point to role model settings', () => {
  for (const role of ['selectionRevision', 'helper', 'inputSuggestion']) {
    for (const message of [appErrorMessages.MODEL_REQUIRED, appErrorMessages.MODEL_UNAVAILABLE]) {
      expect(message({ role })).toContain('설정 → 역할별 모델');
      expect(message({ role })).toContain(
        role === 'inputSuggestion' ? '제안 모델' : '선택 문장 수정 모델'
      );
    }
  }
  expect(appErrorMessages.INPUT_SUGGESTION_FAILED).toContain('설정 → 역할별 모델');
});
