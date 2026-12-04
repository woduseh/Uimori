import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  activityStageLabel,
  activityStatusBadgeLabel,
  activityTaskTitle,
  formatActivityDiagnosticCopy,
  resolveActivityDiagnostic,
} from '../web/features/workspace/activity-diagnostics.js';
import { illustrationErrorMessage } from '../web/features/illustration/illustration-labels.js';
import { readerActivities } from '../server/chat/reader.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestDirectory } from './fixtures/test-directory.js';

describe('activity-diagnostics', () => {
  it('resolves illustration errors with generator-specific guidance and provider detail instead of generic auxiliary text', () => {
    const novelai = resolveActivityDiagnostic({
      kind: 'illustration',
      status: 'failed',
      error: 'NOVELAI_ANLAS_INSUFFICIENT',
      illustrationDiagnostic: {
        stage: 'generate',
        attempts: [],
        retries: [],
        novelai: { httpStatus: 402, message: 'Insufficient Anlas balance' },
      },
    });
    expect(novelai?.summary).toContain('Anlas');
    expect(novelai?.summary).not.toContain('보조 작업');
    expect(novelai?.action).toContain('삽화 설정');
    expect(novelai?.code).toBe('NOVELAI_ANLAS_INSUFFICIENT');
    expect(novelai?.providerDetail).toBe('HTTP 402: Insufficient Anlas balance');
    expect(novelai?.settingsTarget).toEqual({
      scope: 'app',
      tab: 'illustrations',
      label: '삽화 설정',
    });

    const comfy = resolveActivityDiagnostic({
      kind: 'illustration',
      status: 'failed',
      error: 'COMFYUI_PROMPT_REJECTED',
      illustrationDiagnostic: {
        stage: 'generate',
        attempts: [],
        retries: [],
        comfyui: {
          httpStatus: 400,
          submission: 'rejected',
          nodeErrors: [{ nodeId: '3', classType: 'KSampler', messages: ['invalid sampler'] }],
        },
      },
    });
    expect(comfy?.summary).toContain('ComfyUI');
    expect(comfy?.nodeErrors).toEqual([
      { nodeId: '3', classType: 'KSampler', messages: ['invalid sampler'] },
    ]);
    expect(comfy?.providerDetail).toBeNull();

    const unknownIllustration = resolveActivityDiagnostic({
      kind: 'illustration',
      status: 'failed',
      error: 'Unexpected renderer crash',
    });
    expect(unknownIllustration?.summary).not.toContain('보조 작업');
    expect(unknownIllustration?.providerDetail).toBe('Unexpected renderer crash');
  });

  it('resolves main run diagnostics across context, judgment, HTTP rejection, and raw errors', () => {
    const contextErr = resolveActivityDiagnostic({
      kind: 'main',
      status: 'failed',
      error: 'CONTEXT_WINDOW_EXCEEDED',
    });
    expect(contextErr?.summary).toContain('컨텍스트 창');
    expect(contextErr?.settingsTarget).toEqual({
      scope: 'chat',
      section: 'story',
      label: '기억과 메모',
    });

    const modelReq = resolveActivityDiagnostic({
      kind: 'main',
      status: 'failed',
      error: 'MODEL_REQUIRED:main',
    });
    expect(modelReq?.summary).toContain('본문');
    expect(modelReq?.settingsTarget).toEqual({
      scope: 'app',
      tab: 'models',
      label: '역할별 모델',
    });

    const rejectionErr = resolveActivityDiagnostic({
      kind: 'main',
      status: 'failed',
      error: 'HTTP_400',
      rejection: {
        httpStatus: 400,
        options: ['temperature'],
        message: 'temperature must be <= 1.0',
      },
    });
    expect(rejectionErr?.summary).toContain('Temperature');
    expect(rejectionErr?.providerDetail).toBe('temperature must be <= 1.0');

    const rawErr = resolveActivityDiagnostic({
      kind: 'main',
      status: 'failed',
      error: 'Custom transport failure detail',
    });
    expect(rawErr?.providerDetail).toBe('Custom transport failure detail');
  });

  it('resolves auxiliary translation/image diagnostics and preserves unknown raw errors', () => {
    const rateLimited = resolveActivityDiagnostic({
      kind: 'translation',
      status: 'failed',
      error: 'AUXILIARY_PROVIDER_HTTP_429',
    });
    expect(rateLimited?.code).toBe('AUXILIARY_PROVIDER_HTTP_429');
    expect(rateLimited?.settingsTarget).toEqual({
      scope: 'app',
      tab: 'connections',
      label: '프로바이더 설정',
    });

    const unknownAux = resolveActivityDiagnostic({
      kind: 'translation',
      status: 'failed',
      error: 'Unexpected proxy reset',
    });
    expect(unknownAux?.summary).toContain('번역');
    expect(unknownAux?.providerDetail).toBe('Unexpected proxy reset');

    const stale = resolveActivityDiagnostic({
      kind: 'image',
      status: 'stale',
      error: null,
    });
    expect(stale?.summary).toContain('원문이 바뀌어');
  });

  it('formats task titles, stages, badge labels, and clipboard diagnostics', () => {
    expect(activityTaskTitle('illustration', { illustrationTask: 'render' })).toBe(
      '삽화 그림 생성'
    );
    expect(activityTaskTitle('illustration', { illustrationTask: 'plan' })).toBe('삽화 장면 선택');
    expect(activityTaskTitle('image', { imageMode: 'translation' })).toBe('번역 이미지 배치');
    expect(activityStageLabel('illustration', 'generate')).toBe('이미지 생성 단계');
    expect(activityStatusBadgeLabel('failed')).toBe('실패');

    const diagnostic = resolveActivityDiagnostic({
      kind: 'illustration',
      status: 'failed',
      error: 'NOVELAI_ANLAS_INSUFFICIENT',
      summaryErrorDetail: 'HTTP 402: Insufficient Anlas',
    });
    const text = formatActivityDiagnosticCopy({
      title: '삽화 그림 생성',
      statusLabel: '실패',
      sceneLabel: '장면 3',
      startedAt: '2026. 12. 1. 오전 9:19:29',
      duration: '14초',
      modelOrGenerator: 'NovelAI',
      presetTitle: 'NAI V5 기본',
      stageLabel: '이미지 생성 단계',
      attempt: 2,
      diagnostic,
      runId: 'ill-1',
    });
    expect(text).toContain('작업: 삽화 그림 생성');
    expect(text).toContain('대상 장면: 장면 3');
    expect(text).toContain('오류 코드: NOVELAI_ANLAS_INSUFFICIENT');
    expect(text).toContain('HTTP 402: Insufficient Anlas');
    expect(text).toContain('작업 ID: ill-1');

    const refusedDiag = resolveActivityDiagnostic({
      kind: 'illustration',
      status: 'failed',
      error: 'ILLUSTRATION_PROMPT_REFUSED',
      illustrationDiagnostic: {
        stage: 'planning',
        code: 'ILLUSTRATION_PROMPT_REFUSED',
        refusalReason: 'SAFETY',
        attempts: [],
        retries: [],
      },
    });
    expect(refusedDiag?.providerDetail).toBe('거절 사유: SAFETY');
    expect(
      illustrationErrorMessage('ILLUSTRATION_PROMPT_REFUSED', { refusalReason: 'SAFETY' })
    ).toBe('프롬프트 모델이 장면 설명 작성을 거절했어요. (SAFETY)');
  });
});

describe('readerActivities summary hydration', () => {
  it('hydrates error and summary metadata for runs, jobs, and illustration jobs', () => {
    const dir = createTestDirectory('uimori-activity-summary-');
    const store = new Store(join(dir.directory, 'app.sqlite'));
    try {
      const chat = createFixtureChat(store, '알림 요약 테스트');
      const now = '2026-12-01T09:19:29.000Z';
      store.db
        .prepare(
          `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,source_revision,error,usage,created_at,updated_at,partial_text)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          'run-1',
          chat.id,
          null,
          'completed',
          '창가에 기대어 노을을 바라보는 장면을 써 줘',
          JSON.stringify({ displayModelTitle: 'Claude Test', settingsRevision: 1 }),
          'rk-1',
          JSON.stringify({}),
          'src-1',
          null,
          null,
          now,
          now,
          ''
        );
      store.db
        .prepare(
          `INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at)
           VALUES(?,?,?,?,?,?,?)`
        )
        .run('src-1', chat.id, 'run-1', null, 'Sunset by the window.', 'hash-1', now);
      store.db
        .prepare(
          `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,input,error,created_at,updated_at,revision)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          'job-1',
          chat.id,
          'src-1',
          'hash-1',
          'translation',
          'failed',
          2,
          JSON.stringify({ translationModelSnapshot: { title: 'Gemini Flash' } }),
          'AUXILIARY_PROVIDER_HTTP_429',
          now,
          '2026-12-01T09:19:40.000Z',
          1
        );
      store.db
        .prepare(
          `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,attempt,input,diagnostic,error,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          'ill-1',
          chat.id,
          'src-1',
          'hash-1',
          'manual',
          'failed',
          1,
          2,
          JSON.stringify({
            task: 'render',
            generator: 'novelai',
            target: { focus: '노을빛이 스미는 교실 창가' },
            preset: { title: '수채화 프리셋' },
            novelai: { promptModel: { title: 'Prompt Helper' } },
          }),
          JSON.stringify({
            stage: 'generate',
            attempts: [],
            retries: [],
            novelai: { httpStatus: 402, message: 'Insufficient Anlas' },
          }),
          'NOVELAI_ANLAS_INSUFFICIENT',
          now,
          '2026-12-01T09:19:50.000Z'
        );

      const page = readerActivities(store, chat.id, {});
      const byId = new Map(page.items.map((item) => [item.id, item]));

      expect(byId.get('run-1')?.summary).toEqual({
        subject: '창가에 기대어 노을을 바라보는 장면을 써 줘',
        modelTitle: 'Claude Test',
      });
      expect(byId.get('job-1')?.error).toBe('AUXILIARY_PROVIDER_HTTP_429');
      expect(byId.get('job-1')?.summary).toEqual({
        modelTitle: 'Gemini Flash',
        attempt: 2,
      });
      expect(byId.get('ill-1')?.error).toBe('NOVELAI_ANLAS_INSUFFICIENT');
      expect(byId.get('ill-1')?.summary).toEqual({
        subject: '노을빛이 스미는 교실 창가',
        modelTitle: 'Prompt Helper',
        illustrationTask: 'render',
        generator: 'novelai',
        presetTitle: '수채화 프리셋',
        attempt: 2,
        stage: 'generate',
        errorDetail: 'HTTP 402: Insufficient Anlas',
      });
    } finally {
      store.close();
      dir.remove();
    }
  });
});
