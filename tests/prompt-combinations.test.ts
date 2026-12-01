import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { PromptPreset } from '../core/product.js';
import {
  matchingPromptCombination,
  mergePromptCombinationFixedValues,
} from '../core/prompt-combinations.js';
import {
  movePromptCombination,
  updatePromptCombination,
} from '../server/library/prompt-combinations.js';
import { promptWorkspace } from '../server/library/prompt-workspace.js';
import {
  captureResourceBundle,
  importPreparedResourceBundle,
  prepareBundle,
} from '../server/library/resource-bundle.js';
import { Store } from '../server/store.js';
import { nativePrompt } from './fixtures/native-prompt.js';

const cleanup: { dir: string; store: Store }[] = [];

afterEach(() => {
  for (const item of cleanup.splice(0).reverse()) {
    item.store.close();
    rmSync(item.dir, { recursive: true, force: true });
  }
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-prompt-combos-'));
  const store = new Store(join(dir, 'test.sqlite'));
  cleanup.push({ dir, store });
  return store;
}

function createPresetWithCombinations(store: Store, titles: string[]) {
  const program = nativePrompt('SYNTHETIC_PROMPT', {
    customPromptTemplateToggle: 'tone=Tone=text',
  });
  const preset = store.product.promptPreset({
    title: 'Main Prompt',
    role: 'main',
    program,
    values: { tone: 'neutral' },
  }) as PromptPreset;
  const created = titles.map((title) =>
    store.product.promptCombination({
      title,
      role: 'main',
      values: { tone: title },
      owner: { kind: 'preset', id: preset.id },
      expectedRevision: preset.revision,
    })
  );
  return { preset, created };
}

test('option preset reordering persists across library reads, updates, and appends', () => {
  const store = createStore();
  const { preset, created } = createPresetWithCombinations(store, ['첫째', '둘째', '셋째']);
  const [first, second, third] = created;

  const titlesOf = () =>
    (store.product.library().promptCombinations ?? [])
      .filter((item) => item.owner.kind === 'preset' && item.owner.id === preset.id)
      .map((item) => item.title);

  movePromptCombination(store, { id: third!.id, targetId: first!.id, position: 'before' });
  expect(titlesOf()).toEqual(['셋째', '첫째', '둘째']);

  movePromptCombination(store, { id: first!.id, targetId: second!.id, position: 'after' });
  expect(titlesOf()).toEqual(['셋째', '둘째', '첫째']);

  updatePromptCombination(store, () => promptWorkspace(store), {
    id: second!.id,
    expectedRevision: second!.revision,
    sourceRevision: preset.revision,
    title: '둘째 (수정)',
    values: { tone: 'updated' },
  });
  expect(titlesOf()).toEqual(['셋째', '둘째 (수정)', '첫째']);

  store.product.promptCombination({
    title: '넷째',
    role: 'main',
    values: { tone: 'fourth' },
    owner: { kind: 'preset', id: preset.id },
    expectedRevision: preset.revision,
  });
  expect(titlesOf()).toEqual(['셋째', '둘째 (수정)', '첫째', '넷째']);
});

test('option preset reorder rejects a target owned by another prompt', () => {
  const store = createStore();
  const groupA = createPresetWithCombinations(store, ['A1']);
  const groupB = createPresetWithCombinations(store, ['B1']);

  expect(() =>
    movePromptCombination(store, {
      id: groupA.created[0]!.id,
      targetId: groupB.created[0]!.id,
      position: 'before',
    })
  ).toThrow('Move target outside the list');
});

test('resource bundle export and import preserve reordered option presets', () => {
  const source = createStore();
  const { preset, created } = createPresetWithCombinations(source, ['가', '나', '다']);
  movePromptCombination(source, {
    id: created[2]!.id,
    targetId: created[0]!.id,
    position: 'before',
  });
  movePromptCombination(source, {
    id: created[1]!.id,
    targetId: created[0]!.id,
    position: 'after',
  });

  const captured = captureResourceBundle(
    source,
    [{ kind: 'prompt-preset', id: preset.id }],
    'library'
  );
  const transferFile = { ...captured, images: [] };
  prepareBundle(transferFile);

  const target = createStore();
  importPreparedResourceBundle(target, captured, [], {
    idempotencyKey: 'combo-order-import',
  });

  const importedTitles = (target.product.library().promptCombinations ?? []).map(
    (item) => item.title
  );
  expect(importedTitles).toEqual(['다', '가', '나']);
});

test('matchingPromptCombination finds an exact match across normalized effective values', () => {
  const store = createStore();
  const { preset } = createPresetWithCombinations(store, ['차분함', '긴장감']);
  const combos = (store.product.library().promptCombinations ?? []).filter(
    (item) => item.owner.kind === 'preset' && item.owner.id === preset.id
  );

  expect(matchingPromptCombination(combos, preset.program, { tone: '긴장감' })?.title).toBe(
    '긴장감'
  );
  expect(matchingPromptCombination(combos, preset.program, { tone: '다른 값' })).toBeNull();
});

test('matchingPromptCombination ignores bot or module toggles and tolerates stale definitions', () => {
  const store = createStore();
  const { preset } = createPresetWithCombinations(store, ['차분함', '긴장감']);
  const combos = (store.product.library().promptCombinations ?? []).filter(
    (item) => item.owner.kind === 'preset' && item.owner.id === preset.id
  );

  expect(
    matchingPromptCombination(combos, preset.program, {
      tone: '긴장감',
      mk_stage_ui: '0',
      mk_hud_ui: '1',
      mk_event_deck: '0',
    })?.title
  ).toBe('긴장감');

  const staleCombo = { ...combos[0]!, values: { obsolete_control: '1' } };
  expect(
    matchingPromptCombination([staleCombo, ...combos], preset.program, {
      tone: '차분함',
      mk_stage_ui: '1',
    })?.title
  ).toBe('차분함');

  const selectProgram = nativePrompt('SELECT_PROMPT', {
    customPromptTemplateToggle: 'tone=Tone=select=calm,tense',
  });
  expect(matchingPromptCombination(combos, selectProgram, { tone: 'invalid' })).toBeNull();
});

test('mergePromptCombinationFixedValues replaces prompt controls while preserving bot or module toggles', () => {
  const program = nativePrompt('MERGED_PROMPT', {
    customPromptTemplateToggle: 'tone=Tone=select=calm,tense\nstyle=Style=text',
  });

  expect(
    mergePromptCombinationFixedValues(
      program,
      { tone: '0', style: 'formal', mk_stage_ui: '1', mk_hud_ui: '2' },
      { tone: '1', style: 'casual' }
    )
  ).toEqual({
    mk_stage_ui: '1',
    mk_hud_ui: '2',
    tone: '1',
    style: 'casual',
  });
});
