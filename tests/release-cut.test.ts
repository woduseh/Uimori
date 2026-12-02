import { describe, expect, it } from 'vitest';
import { detectCommittedRelease, waitForMainQuality } from '../scripts/release-cut.mjs';

const SHA = '5ec2b36bad45b9ca2d8b3ac596e4de296bfe1ec7';

describe('waitForMainQuality', () => {
  it('returns immediately when the newest eligible run already succeeded', () => {
    const calls: string[] = [];
    const run = (command: string, args: string[]) => {
      calls.push(`${command} ${args.join(' ')}`);
      return JSON.stringify([
        {
          databaseId: 100,
          status: 'completed',
          conclusion: 'failure',
          event: 'push',
          createdAt: '2026-12-02T16:00:00Z',
        },
        {
          databaseId: 101,
          status: 'completed',
          conclusion: 'success',
          event: 'workflow_dispatch',
          createdAt: '2026-12-02T16:05:00Z',
        },
      ]);
    };

    const result = waitForMainQuality(SHA, {
      run,
      sleep: () => {},
      log: () => {},
    });

    expect(result.databaseId).toBe(101);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('gh run list');
  });

  it('dispatches quality.yml once after empty polls and watches the resulting run', () => {
    const calls: string[] = [];
    let listCalls = 0;
    const run = (command: string, args: string[]) => {
      calls.push(`${command} ${args.join(' ')}`);
      if (args[0] === 'run' && args[1] === 'list') {
        listCalls++;
        if (listCalls <= 6) return '[]';
        if (listCalls === 7) {
          return JSON.stringify([
            {
              databaseId: 202,
              status: 'in_progress',
              conclusion: '',
              event: 'workflow_dispatch',
              createdAt: '2026-12-02T16:10:00Z',
            },
          ]);
        }
        return JSON.stringify([
          {
            databaseId: 202,
            status: 'completed',
            conclusion: 'success',
            event: 'workflow_dispatch',
            createdAt: '2026-12-02T16:10:00Z',
          },
        ]);
      }
      return '';
    };

    const result = waitForMainQuality(SHA, {
      run,
      sleep: () => {},
      log: () => {},
      dispatchAfterPolls: 6,
      maxPolls: 10,
    });

    expect(result.databaseId).toBe(202);
    expect(calls.filter((c) => c === 'gh workflow run quality.yml --ref main')).toHaveLength(1);
    expect(calls).toContain('gh run watch 202 --exit-status --interval 5');
  });

  it('keeps watching if a newer run registers while the first run finishes', () => {
    const watched: string[] = [];
    let listCalls = 0;
    const run = (_command: string, args: string[]) => {
      if (args[0] === 'run' && args[1] === 'watch') {
        watched.push(args[2]);
        return '';
      }
      listCalls++;
      if (listCalls === 1) {
        return JSON.stringify([
          {
            databaseId: 301,
            status: 'in_progress',
            conclusion: '',
            event: 'push',
            createdAt: '2026-12-02T16:10:00Z',
          },
        ]);
      }
      if (listCalls === 2) {
        return JSON.stringify([
          {
            databaseId: 301,
            status: 'completed',
            conclusion: 'success',
            event: 'push',
            createdAt: '2026-12-02T16:10:00Z',
          },
          {
            databaseId: 302,
            status: 'in_progress',
            conclusion: '',
            event: 'workflow_dispatch',
            createdAt: '2026-12-02T16:12:00Z',
          },
        ]);
      }
      return JSON.stringify([
        {
          databaseId: 301,
          status: 'completed',
          conclusion: 'success',
          event: 'push',
          createdAt: '2026-12-02T16:10:00Z',
        },
        {
          databaseId: 302,
          status: 'completed',
          conclusion: 'success',
          event: 'workflow_dispatch',
          createdAt: '2026-12-02T16:12:00Z',
        },
      ]);
    };

    const result = waitForMainQuality(SHA, {
      run,
      sleep: () => {},
      log: () => {},
    });

    expect(watched).toEqual(['301', '302']);
    expect(result.databaseId).toBe(302);
  });

  it('throws when the newest completed run did not succeed', () => {
    const run = () =>
      JSON.stringify([
        {
          databaseId: 404,
          status: 'completed',
          conclusion: 'failure',
          event: 'push',
          createdAt: '2026-12-02T16:20:00Z',
        },
      ]);

    expect(() =>
      waitForMainQuality(SHA, {
        run,
        sleep: () => {},
        log: () => {},
      })
    ).toThrow(/#404.*failure/u);
  });
});

describe('detectCommittedRelease', () => {
  const base = {
    prevVersion: '0.38.0',
    nextVersion: '0.38.0',
    nextTag: 'v0.38.0',
    dirtyPaths: [] as string[],
    headSha: SHA,
    originSha: SHA,
    headSubject: 'chore(release): v0.38.0',
    releaseDocExists: true,
  };

  it('detects an already-pushed release commit for idempotent resume', () => {
    expect(detectCommittedRelease(base)).toBe(true);
  });

  it('returns false for a fresh release bump or mismatched commit state', () => {
    expect(detectCommittedRelease({ ...base, prevVersion: '0.37.0' })).toBe(false);
    expect(detectCommittedRelease({ ...base, dirtyPaths: ['README.md'] })).toBe(false);
    expect(detectCommittedRelease({ ...base, headSubject: 'feat: other' })).toBe(false);
    expect(detectCommittedRelease({ ...base, releaseDocExists: false })).toBe(false);
    expect(detectCommittedRelease({ ...base, originSha: 'deadbeef' })).toBe(false);
  });
});
