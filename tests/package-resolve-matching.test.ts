import Fastify from 'fastify';
import { describe, expect, onTestFinished, test } from 'vitest';
import { libraryOperations } from '#contracts/operations';
import { NATIVE_MODULE_FORMAT } from '../core/content-model.js';
import { packageFeatureRoutes } from '../server/library/package-features.js';
import { createTestStore } from './fixtures/story.js';
import { nativeContent } from './fixtures/native-content.js';
import type { AttachmentPackage, ContentAttachment } from '../core/risu-content.js';
import { findAttachmentPackage, packageResolveKey } from '../web/features/story/package-resolve.js';

describe('package attachment lookup', () => {
  test('chat summaries keep dependencies, lore labels and guide previews without sending card or document bodies', async () => {
    const store = createTestStore();
    const app = Fastify();
    onTestFinished(() => app.close());
    packageFeatureRoutes(app, store);
    const instructions = '달'.repeat(199) + '🌙' + '뒷부분';
    const mod = store.product.content({
      kind: 'module',
      format: NATIVE_MODULE_FORMAT,
      title: '등대',
      module: {
        version: 1,
        images: [],
        documents: [{ id: 'lamp', title: '항해 일지', mode: 'always', textMd: 'private document' }],
        translationGuide: { instructions, terms: [{ source: 'Mira', target: '미라' }] },
      },
    });
    const bot = store.product.content({
      kind: 'bot',
      title: '항구',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent(
        { name: '항구', description: 'private card text' },
        {
          modules: [{ id: mod.id, revision: mod.revision }],
        }
      ),
    });
    const attachments = [{ id: bot.id, revision: bot.revision, role: 'bot' }];
    const resolve = async (view?: 'summary') => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/packages/resolve',
        payload: { attachments, view },
      });
      expect(response.statusCode).toBe(200);
      return libraryOperations.resolvePackages.output.parse(response.json());
    };
    const full = await resolve();
    expect(full.packages[0]).toMatchObject({
      body: 'private card text',
      nativeRisu: expect.any(Object),
    });
    expect(full.packages[1]).toMatchObject({
      lore: [expect.objectContaining({ text: 'private document' })],
    });
    const summary = await resolve('summary');
    expect(summary.attachments).toEqual(full.attachments);
    expect(summary.required).toEqual([{ id: mod.id, revision: mod.revision, role: 'module' }]);
    expect(summary.packages[1]).toMatchObject({
      guide: { instructions: '달'.repeat(199) + '🌙…', termCount: 1 },
      lore: [{ id: 'lamp', title: '항해 일지', loading: 'pinned' }],
    });
    expect(JSON.stringify(summary)).not.toMatch(
      /nativeRisu|private card text|private document|뒷부분|Mira/
    );
  });

  test('matches packages by id/revision without index shift when a native work precedes modules', () => {
    const attachments: ContentAttachment[] = [
      { id: 'native-work-1', revision: 3, role: 'bot' },
      { id: 'required-mod-1', revision: 2, role: 'module' },
      { id: 'extra-mod-2', revision: 1, role: 'module' },
    ];
    // Server omits native work from packages[], so packages[] is shorter than attachments[].
    const packages: AttachmentPackage[] = [
      {
        version: 2,
        id: 'required-mod-1',
        revision: 2,
        title: '필수 모듈',
        description: '자동 포함',
        lore: [],
        images: [],
      },
      {
        version: 2,
        id: 'extra-mod-2',
        revision: 1,
        title: '추가 모듈',
        description: '채팅 전용',
        lore: [],
        images: [],
      },
    ];

    expect(findAttachmentPackage(packages, attachments[0]!)).toBeUndefined();
    expect(findAttachmentPackage(packages, attachments[1]!)?.title).toBe('필수 모듈');
    expect(findAttachmentPackage(packages, attachments[2]!)?.title).toBe('추가 모듈');
    expect(packageResolveKey('chat-1', attachments)).toBe(`chat-1/${JSON.stringify(attachments)}`);
  });
});
