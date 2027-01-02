import { describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import {
  loreSelectionKey,
  nativeWorkJevCandidates,
  nativeWorkSelectedLoreResources,
} from '../core/lore-selection.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { RunSnapshot } from '../core/types.js';
import { buildMainInput } from '../core/writer-input.js';
import { requestLore } from '../server/execution/request-lore.js';
import { createEntity, createEpistemic } from '../server/library/narrative-graph-store.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { loreSelectionTargets, selectedLoreReceiptTokens } from '../server/story/lore-selection.js';
import { resolveNarrativeContext } from '../server/story/narrative-context.js';
import {
  editorHelperSubject,
  editorHelperSuggestions,
} from '../web/features/helper/editor-helper.js';
import { changeTarget, reviewSections } from '../web/features/library/change-review.js';
import {
  changedValuePaths,
  editorChangeView,
  editorFieldChanges,
} from '../web/features/library/editor-values.js';
import {
  nativeWorkChanges,
  nativeWorkChangeSection,
  nativeWorkSections,
} from '../web/features/library/studio-sections.js';
import { createTestStore } from './fixtures/story.js';

describe('Bundle D — Native Work change review, AI helper, and 1-A + JEV on-demand document selection', () => {
  test('editor-values, change-review, and editor-helper support Native Work openings, scripts, views, controls, and CodeField languages', () => {
    const baseWork = {
      format: NATIVE_WORK_FORMAT,
      kind: 'bot' as const,
      title: '작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        openings: [{ id: 'op-1', title: '도입', textMd: '비 오는 밤.' }],
        scripts: {
          entry: 'main.ts',
          modules: [{ id: 'main.ts', language: 'ts' as const, source: 'export const x = 1;\n' }],
        },
        controls: [{ id: 'tone', label: '문체', type: 'text' as const, default: '담백' }],
        views: [
          { tag: 'status-card', title: '상태 카드', placement: 'block' as const, css: '.a {}' },
        ],
        extraTranslationTerms: [{ source: 'Tower', target: '탑' }],
      },
    };
    const nextWork = structuredClone(baseWork);
    nextWork.work.openings.push({ id: 'op-2', title: '새 장면', textMd: '안개가 깔렸다.' });
    nextWork.work.scripts.modules[0]!.source = 'export const x = 2;\n';
    nextWork.work.controls[0]!.label = '서술 문체';
    nextWork.work.views[0]!.css = '.a { color: red; }';
    nextWork.work.extraTranslationTerms.push({ source: 'Bell', target: '종' });

    const changes = editorFieldChanges(baseWork, nextWork);
    const openingAdd = changes.find((c) => c.item?.kind === 'greetings' && c.kind === 'added');
    expect(openingAdd).toBeDefined();
    const openingView = editorChangeView(openingAdd!);
    expect(openingView.type).toBe('text');
    if (openingView.type === 'text') {
      expect(openingView.after).toBe('안개가 깔렸다.');
    }

    const scriptChange = changes.find((c) => c.item?.kind === 'scripts');
    expect(scriptChange).toBeDefined();
    const scriptView = editorChangeView(scriptChange!);
    expect(scriptView.type).toBe('text');

    expect(changes.some((c) => c.item?.kind === 'controls')).toBe(true);
    expect(changes.some((c) => c.item?.kind === 'views')).toBe(true);
    expect(changes.some((c) => c.item?.kind === 'terms')).toBe(true);

    const shown = nativeWorkSections(nextWork.work, 'basic', { savedId: 'w-1' });
    const paths = changedValuePaths(baseWork, nextWork);
    const reviewed = reviewSections(
      nativeWorkChanges(shown, paths),
      changes,
      nativeWorkChangeSection(shown)
    );
    const openingCard = reviewed
      .find((s) => s.id === 'openings')
      ?.cards.find((c) => c.change.item?.kind === 'greetings');
    expect(openingCard).toBeDefined();
    // Native Work openings use 0-based index (index 1 for second opening), NOT legacy Risu index + 1
    expect(changeTarget(openingCard!)).toMatchObject({
      section: 'openings',
      item: 1,
      field: 'textMd',
    });

    const scriptCard = reviewed
      .find((s) => s.id === 'views')
      ?.cards.find((c) => c.change.item?.kind === 'scripts');
    expect(scriptCard?.name).toContain('main.ts');
    expect(changeTarget(scriptCard!)).toMatchObject({
      section: 'views',
      item: 0,
      field: 'source',
    });

    // AI helper suggestions recognize Native Work code/prose sections
    const tsFocus = {
      section: 'views',
      item: { index: 0, label: 'main.ts' },
      field: {
        section: 'views',
        item: 0,
        field: 'source',
        label: 'main.ts 소스 코드',
        language: 'ts' as const,
        length: 20,
      },
    };
    expect(editorHelperSubject(tsFocus)).toBe('이 TypeScript 코드');
    expect(editorHelperSuggestions(tsFocus)).toContain('이 TypeScript 코드 설명해 줘');

    const docFocus = {
      section: 'documents',
      item: { index: 0, label: '항구 규약' },
      field: {
        section: 'documents',
        item: 0,
        field: 'textMd',
        label: '본문 (Markdown)',
        language: 'markdown' as const,
        length: 80,
      },
    };
    expect(editorHelperSubject(docFocus)).toBe('이 참고 문서');
    expect(editorHelperSuggestions(docFocus)).toContain('이 참고 문서 다듬어 줘');
  });

  test('Stage 1 auto-preloads visible on-demand docs by entityIds/tags in Zone 5, and Stage 2 feeds remaining visible docs to JEV without touching Zones 1-4', () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '안개 항구 연대기',
      description: '항구 도시의 기록',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '안개 낀 항구에서 벌어지는 이야기.',
        worldMd: '조수 간만의 차가 큰 섬.',
        documents: [],
      },
    }) as NativeWorkContent;

    const seoha = createEntity(store, work.id, {
      kind: 'character',
      slug: 'seoha',
      name: '서하',
      summaryMd: '항구 등대지기.',
      sceneBriefMd: '늘 등불을 들고 있다.',
    }).entity;
    const secret = createEpistemic(store, work.id, {
      slug: 'tower-key',
      subjectEntityId: seoha.id,
      title: '종탑 지하 열쇠',
      truthMd: '종탑 지하에 금고가 있다.',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    }).epistemic;

    const updatedWork = store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: work.title,
        description: work.description,
        work: {
          ...work.work,
          defaultCastIds: [seoha.id],
          documents: [
            {
              id: 'doc-entity-match',
              title: '등대지기 수칙',
              summary: '서하가 따르는 등대 근무 수칙',
              mode: 'on-demand',
              entityIds: [seoha.id],
              textMd: '등불은 자정마다 기름을 갈아야 한다.',
            },
            {
              id: 'doc-tag-match',
              title: '조수 시간표',
              summary: '만조와 간조 시각',
              mode: 'on-demand',
              tags: ['만조', '조수'],
              textMd: '보름달 밤에는 만조 수위가 4미터까지 오른다.',
            },
            {
              id: 'doc-jev-candidate',
              title: '항구 조합 세법',
              summary: '선박 입항세와 밀수 처벌 규정',
              mode: 'on-demand',
              tags: ['세금'],
              textMd: '무허가 정박 선박은 화물의 절반을 압수한다.',
            },
            {
              id: 'doc-hidden-secret',
              title: '종탑 금고 도면',
              summary: '비밀 도면',
              mode: 'on-demand',
              entityIds: [seoha.id],
              tags: ['만조'],
              visibility: { kind: 'requires-secret', secretId: secret.id },
              textMd: '비밀 금고 비밀번호는 7741이다.',
            },
            {
              id: 'doc-author-only',
              title: '작가 메모',
              mode: 'on-demand',
              entityIds: [seoha.id],
              visibility: { kind: 'author-only' },
              textMd: '결말 복선 메모.',
            },
          ],
        },
      },
      work.id
    ) as NativeWorkContent;

    const chat = store.createChat('항구 테스트', { botId: updatedWork.id });
    const baseSnapshot: RunSnapshot = {
      chatId: chat.id,
      parentRevision: null,
      settingsRevision: chat.settingsRevision,
      settings: chat.settings,
      request: '오늘 만조 시각에 서하와 항구로 나간다.',
      history: [],
      resources: [],
      profile: {
        chatId: chat.id,
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        nativeWork: updatedWork,
      },
    };

    const { narrative } = resolveNarrativeContext(store, baseSnapshot, {
      consumeDirection: false,
    })!;
    // Stage 1: entityIds match + tag match auto-preloaded into turnFrameMd & loadedResourceIds
    expect(narrative.turnFrameMd).toContain('등대지기 수칙');
    expect(narrative.turnFrameMd).toContain('등불은 자정마다 기름을 갈아야 한다.');
    expect(narrative.turnFrameMd).toContain('조수 시간표');
    expect(narrative.turnFrameMd).toContain('만조 수위가 4미터까지 오른다.');
    expect(narrative.loadedResourceIds).toContain(`doc:${updatedWork.id}:doc-entity-match`);
    expect(narrative.loadedResourceIds).toContain(`doc:${updatedWork.id}:doc-tag-match`);

    // Unmatched doc is NOT preloaded in Stage 1, and secret/author-only docs NEVER leak!
    expect(narrative.turnFrameMd).not.toContain('항구 조합 세법');
    expect(narrative.turnFrameMd).not.toContain('비밀 금고 비밀번호');
    expect(narrative.turnFrameMd).not.toContain('결말 복선 메모');

    const snapWithNarrative: RunSnapshot = {
      ...baseSnapshot,
      narrative,
      resources: [...narrative.visibleResources],
    };

    // Stage 2: loreSelectionTargets sees ONLY remaining visible on-demand doc (doc-jev-candidate)
    const jevCandidates = nativeWorkJevCandidates(snapWithNarrative);
    expect(jevCandidates.map((r) => r.id)).toEqual([`doc:${updatedWork.id}:doc-jev-candidate`]);
    const targets = loreSelectionTargets(snapWithNarrative);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.package.loreActivation).toEqual({ mode: 'model' });
    expect(targets[0]!.package.lore.map((l) => l.id)).toEqual([
      `doc:${updatedWork.id}:doc-jev-candidate`,
    ]);

    // Simulate JEV selecting `doc-jev-candidate`
    const botKey = loreSelectionKey({
      id: updatedWork.id,
      revision: updatedWork.revision,
      role: 'bot',
    });
    const snapWithJev: RunSnapshot = {
      ...snapWithNarrative,
      loreSelection: {
        version: 1,
        entries: [
          {
            key: botKey,
            inputHash: 'hash-1',
            budget: 48_000,
            selected: [`doc:${updatedWork.id}:doc-jev-candidate`],
            omitted: [],
            coverage: { total: 1, evaluated: 1 },
          },
        ],
      },
    };
    expect(nativeWorkSelectedLoreResources(snapWithJev).map((r) => r.id)).toEqual([
      `doc:${updatedWork.id}:doc-jev-candidate`,
    ]);
    expect(selectedLoreReceiptTokens(snapWithJev, botKey)).toBeGreaterThan(0);

    // Compile semantic prompt before & after JEV selection — Zones 1–4 MUST remain byte-identical!
    const compiledBefore = compileSnapshotPrompt(snapWithNarrative);
    const compiledAfter = compileSnapshotPrompt(snapWithJev);

    const stableMessages = (snap: RunSnapshot) =>
      (snap.promptCompilation?.messages ?? []).filter(
        (m) =>
          !m.id.startsWith('semantic.turn.') &&
          !m.id.startsWith('semantic.current-input') &&
          !m.id.startsWith('native.turn.')
      );
    expect(stableMessages(compiledAfter).length).toBeGreaterThan(0);
    expect(JSON.stringify(stableMessages(compiledAfter))).toBe(
      JSON.stringify(stableMessages(compiledBefore))
    );

    // JEV-selected doc appears inside Zone 5 <turn_lore>
    const turnLoreMsg = compiledAfter.promptCompilation?.messages.find(
      (m) => m.provenance.blockId === 'semantic.turn.dynamic-lore'
    );
    expect(turnLoreMsg).toBeDefined();
    const turnLoreText =
      turnLoreMsg?.content
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n') ?? '';
    expect(turnLoreText).toContain('무허가 정박 선박은 화물의 절반을 압수한다.');

    // Dynamic catalog excludes JEV-selected doc (delivered via writerDeliveredReferences)
    const mainInputAfter = buildMainInput(compiledAfter, [], undefined, { delivery: 'writer' });
    expect(
      mainInputAfter.catalog.some((c) => c.id === `doc:${updatedWork.id}:doc-jev-candidate`)
    ).toBe(false);

    // requestLore tracks the JEV-selected Native Work doc as `selected` / `full`
    const loreDiag = requestLore(
      compiledAfter,
      {
        role: 'main',
        modelId: 'claude-sonnet-4-5',
        stable: { contract: '', tools: [] },
        generation: { maxOutputTokens: 1024, temperature: 0.7 },
        input: { task: baseSnapshot.request, controls: {} },
      },
      {
        connectionId: 'conn-1',
        protocol: 'anthropic-messages-v1',
        role: 'main',
        modelId: 'claude-sonnet-4-5',
        url: 'https://example.invalid',
        method: 'POST',
        headers: {},
        body: turnLoreText,
        createdAt: new Date().toISOString(),
      } as never,
      { pinned: [] }
    );
    expect(
      loreDiag.entries.some(
        (e) =>
          e.id === `doc:${updatedWork.id}:doc-jev-candidate` &&
          e.via === 'selected' &&
          e.delivery === 'full'
      )
    ).toBe(true);
  });
});
