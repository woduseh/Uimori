import { expect, test } from '@playwright/test';
import type { ModelWorkspace, PromptWorkspace, PromptPreset } from '../../core/product.js';
export function preservePromptWorkspace() {
  let original: PromptWorkspace | undefined;
  let originalModels: ModelWorkspace | undefined;
  test.beforeEach(async ({ request }) => {
    original = undefined;
    originalModels = undefined;
    const response = await request.get('/api/prompt-workspace');
    expect(response.ok()).toBe(true);
    let baseline = (await response.json()) as PromptWorkspace;
    for (const role of ['main', 'translation'] as const) {
      if (baseline[role].presetId) continue;
      const saved = baseline[role];
      const created = await request.post('/api/prompt-presets', {
        data: {
          title: `검증 기준 프롬프트 · ${role}`,
          role,
          program: saved.program,
          values: saved.values,
        },
      });
      expect(created.ok(), await created.text()).toBe(true);
      const preset = (await created.json()) as PromptPreset;
      const applied = await request.post('/api/prompt-workspace/apply', {
        data: { expectedRevision: baseline.revision, role, presetId: preset.id },
      });
      expect(applied.ok(), await applied.text()).toBe(true);
      baseline = (await applied.json()) as PromptWorkspace;
      const restored = await request.post('/api/resources/save', {
        data: {
          kind: 'prompt-workspace',
          id: 'current',
          expectedRevision: baseline.revision,
          model: { [role]: { ...saved, presetId: preset.id } },
        },
      });
      expect(restored.ok(), await restored.text()).toBe(true);
      baseline = ((await restored.json()) as { saved: PromptWorkspace }).saved;
    }
    original = baseline;
    originalModels = await (await request.get('/api/model-workspace')).json();
  });
  test.afterEach(async ({ request, page }, testInfo) => {
    test.setTimeout(testInfo.timeout + 30_000);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    if (!original || !originalModels) return;
    const failures: string[] = [];
    try {
      let current = (await (await request.get('/api/prompt-workspace')).json()) as PromptWorkspace;
      for (const role of ['main', 'translation'] as const) {
        const id = original[role].presetId!;
        const latest = (await (
          await request.get(`/api/prompt-presets/${id}`)
        ).json()) as PromptPreset;
        if (
          JSON.stringify(latest.program) !== JSON.stringify(original[role].program) ||
          latest.title !== original[role].title ||
          JSON.stringify(latest.values) !== JSON.stringify(original[role].defaultValues)
        ) {
          const source = await request.post('/api/resources/save', {
            data: {
              kind: 'prompt-preset',
              id,
              expectedRevision: latest.revision,
              model: {
                role,
                title: original[role].title,
                program: original[role].program,
                values: original[role].defaultValues,
              },
            },
          });
          expect(source.ok(), await source.text()).toBe(true);
          current = (await (await request.get('/api/prompt-workspace')).json()) as PromptWorkspace;
        }
        if (current[role].presetId === original[role].presetId) continue;
        const applied = await request.post('/api/prompt-workspace/apply', {
          data: { expectedRevision: current.revision, role, presetId: original[role].presetId },
        });
        expect(applied.ok(), await applied.text()).toBe(true);
        current = (await applied.json()) as PromptWorkspace;
      }
      const restored = await request.post('/api/resources/save', {
        data: {
          kind: 'prompt-workspace',
          id: 'current',
          expectedRevision: current.revision,
          model: {
            main: {
              ...current.main,
              values: original.main.values,
              optionValues: original.main.optionValues ?? {},
            },
            translation: {
              ...current.translation,
              values: original.translation.values,
              optionValues: original.translation.optionValues ?? {},
            },
            translationPolicy: original.translationPolicy,
          },
        },
      });
      expect(restored.ok(), await restored.text()).toBe(true);
    } catch (error) {
      failures.push(`prompt workspace: ${(error as Error).message}`);
    }
    try {
      const modelCurrent = await (await request.get('/api/model-workspace')).json();
      const { revision: _revision, ...settings } = originalModels;
      const modelRestored = await request.put('/api/model-workspace', {
        data: {
          ...settings,
          expectedRevision: modelCurrent.revision,
        },
      });
      expect(modelRestored.ok(), await modelRestored.text()).toBe(true);
      const observed = await request.get('/api/model-workspace');
      expect(observed.ok(), await observed.text()).toBe(true);
      expect(await observed.json(), 'model settings must be restored before the next case').toEqual(
        {
          ...originalModels,
          revision: expect.any(Number),
        }
      );
    } catch (error) {
      failures.push(`model workspace: ${(error as Error).message}`);
    }
    expect(failures, 'global settings were left changed for later specs').toEqual([]);
  });
}
