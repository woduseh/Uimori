import { describe, expect, test } from 'vitest';
import type { AttachmentPackage, ContentAttachment } from '../core/risu-content.js';
import { findAttachmentPackage, packageResolveKey } from '../web/features/story/package-resolve.js';

describe('package attachment lookup', () => {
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
