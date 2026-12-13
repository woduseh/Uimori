import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  parsePendingCommand,
  planStorySubmission,
  type PlanStorySubmissionInput,
} from '../core/story-submission-machine.js';
import { isAllowedAcpImageFilePath } from '../server/acp/pretool-allowlist-hook.js';
import {
  decodeCssEscapes,
  isUnsafeStoryUiCssValue,
} from '../web/features/reader/story-ui-theme.js';
import { pbtOptions } from './fixtures/pbt.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('PBT: story-submission-machine round-trip & draft preservation invariants', () => {
  test('every successful planStorySubmission round-trips cleanly through parsePendingCommand without bricking submission', () => {
    const inputArb = fc.record({
      composerText: fc.constantFrom('', '   ', 'Continue the story', '장문 원고 초안'),
      draftRevision: fc.integer({ min: 0, max: 50 }),
      draftImageCount: fc.integer({ min: 0, max: 3 }),
      loreResetDraft: fc.boolean(),
      hasRetryRun: fc.boolean(),
      retryMode: fc.constantFrom(undefined, 'replace' as const, 'copy' as const),
      judgmentRecovery: fc.boolean(),
      hasEditedRequest: fc.boolean(),
      editedRequestText: fc.constantFrom('', 'Edited prompt'),
      hasQueued: fc.boolean(),
      headRevision: fc.constantFrom(null, 'src-1'),
      settingsRevision: fc.integer({ min: 1, max: 5 }),
      profileRevision: fc.integer({ min: 1, max: 5 }),
    });

    fc.assert(
      fc.property(inputArb, (cfg) => {
        const input: PlanStorySubmissionInput = {
          chatReady: true,
          submitLocked: false,
          hasActiveRun: false,
          reuseBlocked: false,
          decodingImages: false,
          chatId: 'chat-1',
          headRevision: cfg.headRevision,
          settingsRevision: cfg.settingsRevision,
          profileRevision: cfg.profileRevision,
          composerText: cfg.composerText,
          draftRevision: cfg.draftRevision,
          draftImageCount: cfg.draftImageCount,
          loreResetDraft: cfg.loreResetDraft,
          previous: null,
          ...(cfg.hasRetryRun
            ? {
                retryRunId: 'run-prev',
                retryRun: {
                  id: 'run-prev',
                  status: cfg.judgmentRecovery ? 'refused' : 'completed',
                  request: 'Original prompt',
                  snapshot: { requestImages: [], loreContextReset: false },
                },
                retryMode: cfg.retryMode,
                judgmentRecovery: cfg.judgmentRecovery,
                ...(cfg.hasEditedRequest && !cfg.judgmentRecovery
                  ? { editedRequest: cfg.editedRequestText }
                  : {}),
              }
            : cfg.hasQueued && cfg.headRevision !== null
              ? {
                  queued: {
                    text: 'Queued prompt',
                    loreContextReset: cfg.loreResetDraft,
                    predecessorSource: cfg.headRevision,
                    revisions: {
                      settingsRevision: cfg.settingsRevision,
                      profileRevision: cfg.profileRevision,
                      optionsRevision: 1,
                      workspaceRevision: 2,
                    },
                  },
                }
              : {}),
        };

        const plan = planStorySubmission(input);
        if (!plan.ok) return;

        // Simulate image upload enrichment when plan.needsImageUpload is true (as useStory does before persisting command)
        const persistedPayload = plan.needsImageUpload
          ? {
              ...plan.payload,
              requestImages: Array.from({ length: cfg.draftImageCount }, (_, i) => ({
                uploadId: `up-${i}`,
                sha256: `${i}`.repeat(64).slice(0, 64),
                name: `img-${i}.webp`,
              })),
            }
          : plan.payload;

        // Every planned command record MUST survive JSON serialization + parsePendingCommand
        const rawRecord = JSON.stringify({
          id: 'idem-1',
          startedAt: Date.now(),
          payload: JSON.stringify(persistedPayload),
          ...(plan.preserveDraft ? { preserveDraft: true } : {}),
        });
        const parsed = parsePendingCommand(rawRecord);
        expect(parsed, `unparseable plan for flow=${plan.flow}: ${rawRecord}`).not.toBeNull();
        expect(parsed!.payload).toEqual(persistedPayload);

        // Composer vs non-composer draft preservation contract
        if (plan.flow === 'composer') {
          expect(plan.preserveDraft).toBe(false);
          expect(plan.sentDraftRevision).toBe(cfg.draftRevision);
        } else {
          expect(plan.preserveDraft).toBe(true);
          expect(plan.sentDraftRevision).toBeNull();
        }
      }),
      pbtOptions(200)
    );
  });
});

describe('PBT: ACP pretool image airlock strict session isolation', () => {
  test('isAllowedAcpImageFilePath fails closed whenever rootConversationId is missing, invalid, or targets another session', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-pbt-airlock-'));
    tempDirs.push(dir);
    const stagedDir = join(dir, 'staged-images');
    const brainDir = join(dir, 'brain');
    mkdirSync(join(stagedDir, 'sess-A'), { recursive: true });
    mkdirSync(join(stagedDir, 'sess-B'), { recursive: true });
    mkdirSync(join(brainDir, 'sess-A'), { recursive: true });
    const imgA = join(stagedDir, 'sess-A', 'ref.png');
    const imgB = join(stagedDir, 'sess-B', 'secret.png');
    const brainA = join(brainDir, 'sess-A', 'gen.webp');
    const txtA = join(stagedDir, 'sess-A', 'notes.txt');
    writeFileSync(imgA, 'png');
    writeFileSync(imgB, 'png');
    writeFileSync(brainA, 'webp');
    writeFileSync(txtA, 'txt');
    const roots = { stagedImagesDir: stagedDir, brainDir };

    // Valid own-session images are allowed
    expect(isAllowedAcpImageFilePath(imgA, roots, 'sess-A')).toBe(true);
    expect(isAllowedAcpImageFilePath(brainA, roots, 'sess-A')).toBe(true);
    expect(isAllowedAcpImageFilePath(txtA, roots, 'sess-A')).toBe(false);

    // Cross-session, missing, empty, or traversal session IDs must ALWAYS fail closed
    const hostileSessionIdArb = fc.constantFrom(
      undefined,
      '',
      '   ',
      'sess-B',
      '../sess-A',
      'sess-A/..',
      'sess-A/sub',
      '..',
      '.'
    );
    const targetPathArb = fc.constantFrom(
      imgA,
      imgB,
      join(stagedDir, 'sess-A', '..', 'sess-B', 'secret.png'),
      join(dir, 'outside.png')
    );

    fc.assert(
      fc.property(hostileSessionIdArb, targetPathArb, (sessionId, targetPath) => {
        if (sessionId === 'sess-B' && targetPath === imgB) return; // valid own-session pair
        expect(isAllowedAcpImageFilePath(targetPath, roots, sessionId)).toBe(false);
      }),
      pbtOptions(60)
    );
  });
});

describe('PBT: Story UI CSS value sanitizer & escape decoder invariants', () => {
  test('isUnsafeStoryUiCssValue blocks external URLs, fetching functions, and CSS escape obfuscations', () => {
    const obfuscatedUrlArb = fc.constantFrom(
      'url(https://evil.test/a.png)',
      'url("http://evil.test/a.png")',
      'url(//evil.test/a.png)',
      'url(data:image/svg+xml,<svg/>)',
      '\\75 rl(https://evil.test/x)',
      'u\\72 l(https://evil.test/x)',
      'ur/*comment*/l(https://evil.test/x)',
      'image-set(url(/api/assets/abc) 1x)',
      '-webkit-image-set(url(/api/assets/abc) 1x)',
      'cross-fade(url(/api/assets/abc), url(/api/assets/def))',
      'url(/api/assets/abc) url(https://evil.test/leak)'
    );

    fc.assert(
      fc.property(obfuscatedUrlArb, (val) => {
        expect(isUnsafeStoryUiCssValue(val)).toBe(true);
        expect(isUnsafeStoryUiCssValue(val, { customProperty: true })).toBe(true);
      }),
      pbtOptions(30)
    );

    // Valid stored image path stays allowed on normal properties, blocked on custom properties
    expect(isUnsafeStoryUiCssValue('url("/api/assets/abc_123")')).toBe(false);
    expect(isUnsafeStoryUiCssValue('url("/api/assets/abc_123")', { customProperty: true })).toBe(
      true
    );

    // Arbitrary escape strings never throw in decodeCssEscapes
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (s) => {
        expect(typeof decodeCssEscapes(s)).toBe('string');
      }),
      pbtOptions(100)
    );
  });
});

describe('PBT: draft-recovery multi-tab & aborted-tx slot garbage collection', () => {
  test('discarding a draft after multi-tab crash recovery or aborted writes never resurrects older IDB slots on reload', async () => {
    const originalIndexedDb = globalThis.indexedDB;
    const originalKeyRange = globalThis.IDBKeyRange;
    const originalLocal = globalThis.localStorage;
    const originalSession = globalThis.sessionStorage;

    const makeMemoryStorage = (): Storage => {
      const m = new Map<string, string>();
      return {
        get length() {
          return m.size;
        },
        clear: () => m.clear(),
        getItem: (k: string) => m.get(k) ?? null,
        key: (i: number) => [...m.keys()][i] ?? null,
        removeItem: (k: string) => {
          m.delete(k);
        },
        setItem: (k: string, v: string) => {
          m.set(k, v);
        },
      };
    };

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.string({ minLength: 1, maxLength: 16 }), { minLength: 2, maxLength: 5 }),
          fc.boolean(),
          async (crashedTabDrafts, editBeforeDiscard) => {
            const rows = new Map<
              string,
              { owner: string; key: string; token: string; value: string; savedAt: number }
            >();
            const keyStr = (k: unknown) => JSON.stringify(k);
            const draftKey = 'draft:chat-pbt-1';
            const pointerKey = 'draft-ptr:chat-pbt-1';

            crashedTabDrafts.forEach((value, idx) => {
              const token = `crashed-tok-${idx}`;
              rows.set(keyStr(['draft', draftKey, token]), {
                owner: '',
                key: draftKey,
                token,
                value,
                savedAt: 1_000 + idx * 100,
              });
            });

            const fakeDb = {
              transaction() {
                const tx = {
                  onabort: null as null | (() => void),
                  oncomplete: null as null | (() => void),
                  objectStore() {
                    return {
                      getAll() {
                        const req = {
                          result: [...rows.values()],
                          onsuccess: null as null | (() => void),
                          onerror: null as null | (() => void),
                        };
                        queueMicrotask(() => req.onsuccess?.());
                        return req;
                      },
                      put(
                        value: {
                          owner: string;
                          key: string;
                          token: string;
                          value: string;
                          savedAt: number;
                        },
                        key: unknown
                      ) {
                        rows.set(keyStr(key), value);
                      },
                      delete(keyOrRange: unknown) {
                        if (Array.isArray(keyOrRange)) {
                          rows.delete(keyStr(keyOrRange));
                        } else {
                          for (const [k, row] of rows) {
                            if (row.key === draftKey) rows.delete(k);
                          }
                        }
                      },
                    };
                  },
                };
                queueMicrotask(() => tx.oncomplete?.());
                return tx;
              },
            };

            Object.defineProperty(globalThis, 'localStorage', {
              value: makeMemoryStorage(),
              configurable: true,
            });
            Object.defineProperty(globalThis, 'sessionStorage', {
              value: makeMemoryStorage(),
              configurable: true,
            });
            Object.defineProperty(globalThis, 'IDBKeyRange', {
              value: { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) },
              configurable: true,
            });
            Object.defineProperty(globalThis, 'indexedDB', {
              value: {
                open() {
                  const req = {
                    result: fakeDb,
                    onsuccess: null as null | (() => void),
                    onerror: null as null | (() => void),
                    onblocked: null as null | (() => void),
                    onupgradeneeded: null as null | (() => void),
                  };
                  queueMicrotask(() => req.onsuccess?.());
                  return req;
                },
              },
              configurable: true,
            });

            vi.resetModules();
            const recovery = await import('../web/lib/draft-recovery.js');
            await recovery.loadDrafts(() => pointerKey);
            expect(recovery.draftValue(draftKey)).toBe(crashedTabDrafts.at(-1));

            if (editBeforeDiscard) {
              recovery.saveDraft(draftKey, 'fresh-edit', pointerKey);
              await new Promise((resolve) => setTimeout(resolve, 0));
            }
            // Discard without all=true (normal submit/clear path)
            recovery.discardDraft(draftKey, pointerKey, false);
            await new Promise((resolve) => setTimeout(resolve, 0));

            // Reload in a brand-new tab -> ZERO zombie drafts may resurrect!
            vi.resetModules();
            const reloaded = await import('../web/lib/draft-recovery.js');
            await reloaded.loadDrafts(() => pointerKey);
            expect(reloaded.draftValue(draftKey)).toBeNull();
            expect(rows.size).toBe(0);
          }
        ),
        pbtOptions(20)
      );
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: originalIndexedDb,
        configurable: true,
      });
      Object.defineProperty(globalThis, 'IDBKeyRange', {
        value: originalKeyRange,
        configurable: true,
      });
      Object.defineProperty(globalThis, 'localStorage', {
        value: originalLocal,
        configurable: true,
      });
      Object.defineProperty(globalThis, 'sessionStorage', {
        value: originalSession,
        configurable: true,
      });
      vi.resetModules();
    }
  });
});
