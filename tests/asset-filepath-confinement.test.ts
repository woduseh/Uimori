import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { createApp, type App } from '../server/app.js';
import { internalMcpRoutes } from '../server/acp/internal-mcp.js';
import { HelperToolError } from '../server/app-errors.js';
import { readSafeLocalAssetFile } from '../server/helper/helper-asset-tools.js';
import { executeAcpMcpTool } from '../server/helper/mcp-tools.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { Store } from '../server/store.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const apps: App[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('readSafeLocalAssetFile root confinement', () => {
  test('fails closed when allowedRoots is missing, empty, or does not exist on disk', () => {
    const dir = makeTempDir('uimori-asset-roots-');
    const file = join(dir, 'canary.png');
    writeFileSync(file, TINY_PNG);

    for (const allowedRoots of [undefined, [], [join(dir, 'nonexistent-root')]]) {
      expect(() =>
        readSafeLocalAssetFile(':memory:', file, {
          assetKind: 'theme-asset',
          maxBytes: 1024 * 1024,
          label: 'theme-asset',
          allowedRoots,
        })
      ).toThrowError(HelperToolError);

      try {
        readSafeLocalAssetFile(':memory:', file, {
          assetKind: 'theme-asset',
          maxBytes: 1024 * 1024,
          label: 'theme-asset',
          allowedRoots,
        });
      } catch (err) {
        expect(err).toBeInstanceOf(HelperToolError);
        expect((err as HelperToolError).statusCode).toBe(403);
        expect((err as HelperToolError).code).toBe('ASSET_FILE_PATH_DENIED');
      }
    }
  });

  test('allows regular files inside allowedRoots and blocks outside paths, traversal, sibling prefixes, and symlinks escaping root', () => {
    const base = makeTempDir('uimori-asset-confinement-');
    const allowedRoot = join(base, 'session-a');
    const siblingRoot = join(base, 'session-a-other');
    const outsideDir = join(base, 'outside');
    mkdirSync(allowedRoot, { recursive: true });
    mkdirSync(siblingRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const insideFile = join(allowedRoot, 'ok.png');
    const siblingFile = join(siblingRoot, 'sibling.png');
    const outsideFile = join(outsideDir, 'canary.png');
    writeFileSync(insideFile, TINY_PNG);
    writeFileSync(siblingFile, TINY_PNG);
    writeFileSync(outsideFile, TINY_PNG);

    // Valid file inside allowedRoot succeeds
    const read = readSafeLocalAssetFile(':memory:', insideFile, {
      assetKind: 'theme-asset',
      maxBytes: 1024 * 1024,
      label: 'theme-asset',
      allowedRoots: [allowedRoot],
    });
    expect(read.bytes.equals(TINY_PNG)).toBe(true);

    // Direct outside path, sibling prefix path, and .. traversal are all denied with 403
    const deniedCandidates = [
      outsideFile,
      siblingFile,
      join(allowedRoot, '..', 'outside', 'canary.png'),
      join(outsideDir, 'does-not-exist.png'),
      join(allowedRoot, '..', 'outside', 'does-not-exist.png'),
    ];
    for (const candidate of deniedCandidates) {
      try {
        readSafeLocalAssetFile(':memory:', candidate, {
          assetKind: 'theme-asset',
          maxBytes: 1024 * 1024,
          label: 'theme-asset',
          allowedRoots: [allowedRoot],
        });
        expect.unreachable(`Expected denial for ${candidate}`);
      } catch (err) {
        expect(err).toBeInstanceOf(HelperToolError);
        expect((err as HelperToolError).statusCode).toBe(403);
        expect((err as HelperToolError).code).toBe('ASSET_FILE_PATH_DENIED');
      }
    }

    // Missing file inside allowedRoot returns 404 ASSET_FILE_NOT_FOUND
    try {
      readSafeLocalAssetFile(':memory:', join(allowedRoot, 'missing.png'), {
        assetKind: 'theme-asset',
        maxBytes: 1024 * 1024,
        label: 'theme-asset',
        allowedRoots: [allowedRoot],
      });
      expect.unreachable('Expected 404 for missing file inside allowed root');
    } catch (err) {
      expect(err).toBeInstanceOf(HelperToolError);
      expect((err as HelperToolError).statusCode).toBe(404);
      expect((err as HelperToolError).code).toBe('ASSET_FILE_NOT_FOUND');
    }

    // Symlink tests (when OS permits unprivileged symlink creation)
    const leafEscapeLink = join(allowedRoot, 'escape-leaf.png');
    const dirEscapeLink = join(allowedRoot, 'escape-dir');
    let symlinksSupported = false;
    try {
      symlinkSync(outsideFile, leafEscapeLink);
      symlinkSync(outsideDir, dirEscapeLink, 'dir');
      symlinksSupported = true;
    } catch {
      symlinksSupported = false;
    }

    if (symlinksSupported) {
      for (const candidate of [leafEscapeLink, join(dirEscapeLink, 'canary.png')]) {
        try {
          readSafeLocalAssetFile(':memory:', candidate, {
            assetKind: 'theme-asset',
            maxBytes: 1024 * 1024,
            label: 'theme-asset',
            allowedRoots: [allowedRoot],
          });
          expect.unreachable(`Expected symlink escape denial for ${candidate}`);
        } catch (err) {
          expect(err).toBeInstanceOf(HelperToolError);
          expect((err as HelperToolError).statusCode).toBe(403);
          expect((err as HelperToolError).code).toBe('ASSET_FILE_PATH_DENIED');
        }
      }
    }
  });
});

describe('HTTP /api/mcp asset filePath denial', () => {
  test('POST /api/mcp rejects filePath for asset_upload and asset_upload_batch without storing blobs, while allowing base64 and uploadId', async () => {
    const dir = makeTempDir('uimori-mcp-filepath-');
    const outsideDir = makeTempDir('uimori-outside-canary-');
    const canaryPath = join(outsideDir, 'canary-outside.png');
    writeFileSync(canaryPath, TINY_PNG);

    const dbPath = join(dir, 'app.sqlite');
    const mcpToken = 'synthetic-mcp-token-for-filepath-confinement-0001';
    const app = await createApp({
      dbPath,
      buildId: 'filepath-confinement-test',
      testMode: true,
      mcpToken,
    });
    apps.push(app);

    const callMcp = async (args: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/mcp',
        headers: {
          host: '127.0.0.1',
          authorization: `Bearer ${mcpToken}`,
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'resource_save', arguments: args },
        },
      });
      expect(res.statusCode, res.body).toBe(200);
      const result = res.json().result;
      return {
        isError: result.isError === true,
        payload: JSON.parse(result.content[0].text),
      };
    };

    // 1. Single asset_upload with filePath must be rejected
    const singleDenied = await callMcp({
      action: 'asset_upload',
      assetKind: 'theme-asset',
      filePath: canaryPath,
    });
    expect(singleDenied.isError).toBe(true);
    expect(singleDenied.payload.code).toBe('ASSET_FILE_PATH_DENIED');

    // Confirm the canary image was NOT stored or served
    const canaryHash = createHash('sha256').update(TINY_PNG).digest('hex');
    const assetProbe = await app.inject({
      method: 'GET',
      url: `/api/theme-assets/${canaryHash}`,
      headers: { host: '127.0.0.1' },
    });
    expect(assetProbe.statusCode).toBe(404);

    // 2. Batch asset_upload_batch with filePath must be rejected
    const batchDenied = await callMcp({
      action: 'asset_upload_batch',
      items: [{ assetKind: 'theme-asset', filePath: canaryPath }],
    });
    expect(batchDenied.isError).toBe(true);
    expect(batchDenied.payload.code).toBe('ASSET_FILE_PATH_DENIED');

    // 3. base64 upload over /api/mcp still works
    const base64Ok = await callMcp({
      action: 'asset_upload',
      assetKind: 'theme-asset',
      base64: TINY_PNG.toString('base64'),
    });
    expect(base64Ok.isError).toBe(false);
    expect(base64Ok.payload.hash).toBeTruthy();

    // 4. uploadId upload over /api/mcp still works
    const uploadId = 'a'.repeat(32);
    const uploadsDir = uploadDirectory(dbPath);
    mkdirSync(uploadsDir, { recursive: true });
    writeFileSync(join(uploadsDir, `${uploadId}.bin`), TINY_PNG);

    const uploadIdOk = await callMcp({
      action: 'asset_upload',
      assetKind: 'theme-asset',
      uploadId,
    });
    expect(uploadIdOk.isError).toBe(false);
    expect(uploadIdOk.payload.hash).toBeTruthy();
  });
});

describe('HTTP /api/acp/mcp session airlock confinement', () => {
  test('allows filePath inside active ACP session stagedImagesDir/brainDir and blocks outside paths, other sessions, parent symlinks, and missing sessionId', async () => {
    const dir = makeTempDir('uimori-acp-filepath-');
    const outsideDir = makeTempDir('uimori-acp-outside-');
    const store = new Store(join(dir, 'app.sqlite'));
    const acpPaths = {
      homeDir: join(dir, 'acp-home'),
      geminiDir: join(dir, 'acp-home', '.gemini'),
      brainDir: join(dir, 'acp-home', '.gemini', 'antigravity-cli', 'brain'),
      mcpDir: join(dir, 'acp-home', '.gemini', 'antigravity-cli', 'mcp'),
      workDir: join(dir, 'acp-work'),
      stagedImagesDir: join(dir, 'acp-work', 'staged-images'),
      hookConfigPath: join(dir, 'acp-work', '.agents', 'hooks.json'),
      hookScriptPath: join(dir, 'hook.js'),
    };
    const activeSession = 'session-active-1';
    const otherSession = 'session-other-2';
    const stagedDir = join(acpPaths.stagedImagesDir, activeSession);
    const brainDir = join(acpPaths.brainDir, activeSession);
    const otherStagedDir = join(acpPaths.stagedImagesDir, otherSession);
    mkdirSync(stagedDir, { recursive: true });
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(otherStagedDir, { recursive: true });

    const stagedPng = join(stagedDir, 'staged.png');
    const brainPng = join(brainDir, 'generated.png');
    const otherSessionPng = join(otherStagedDir, 'other.png');
    const outsidePng = join(outsideDir, 'outside.png');
    writeFileSync(stagedPng, TINY_PNG);
    writeFileSync(brainPng, TINY_PNG);
    writeFileSync(otherSessionPng, TINY_PNG);
    writeFileSync(outsidePng, TINY_PNG);

    let currentSessionId: string | undefined = activeSession;
    const token = 'internal-acp-mcp-test-token';
    const fastify = Fastify();
    internalMcpRoutes(fastify, {
      store,
      queue: {
        startRun: () => {},
        pumpJobs: () => {},
        pumpIllustrations: () => {},
        abortRun: () => {},
        abortJob: () => {},
        abortIllustration: () => {},
        onSceneUpdated: () => {},
      } as never,
      token,
      testMode: true,
      connectionTests: {} as never,
      titles: { enroll: () => {} },
      publish: () => {},
      onChatDeleted: () => {},
      requireModel: () => {},
      requireRequestModel: () => {},
      requireJobModel: () => {},
      getTurnContext: () => (currentSessionId ? { sessionId: currentSessionId } : {}),
      acpPaths,
    });

    try {
      const callAcpMcp = async (args: Record<string, unknown>) => {
        const res = await fastify.inject({
          method: 'POST',
          url: '/api/acp/mcp',
          remoteAddress: '127.0.0.1',
          headers: {
            authorization: `Bearer ${token}`,
          },
          payload: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'resource_save', arguments: args },
          },
        });
        expect(res.statusCode, res.body).toBe(200);
        const result = res.json().result;
        return {
          isError: result.isError === true,
          payload: JSON.parse(result.content[0].text),
        };
      };

      // Valid files inside active session airlock and brain dirs succeed
      const fromStaged = await callAcpMcp({
        action: 'asset_upload',
        assetKind: 'theme-asset',
        filePath: stagedPng,
      });
      expect(fromStaged.isError).toBe(false);
      expect(fromStaged.payload.hash).toBeTruthy();

      const fromBrain = await callAcpMcp({
        action: 'asset_upload',
        assetKind: 'theme-asset',
        filePath: brainPng,
      });
      expect(fromBrain.isError).toBe(false);
      expect(fromBrain.payload.hash).toBeTruthy();

      // Outside host file, other session's airlock, and traversal are rejected
      for (const badPath of [
        outsidePng,
        otherSessionPng,
        join(stagedDir, '..', otherSession, 'other.png'),
      ]) {
        const denied = await callAcpMcp({
          action: 'asset_upload',
          assetKind: 'theme-asset',
          filePath: badPath,
        });
        expect(denied.isError).toBe(true);
        expect(denied.payload.code).toBe('ASSET_FILE_PATH_DENIED');
      }

      // Parent directory symlink escaping active session root is rejected
      const parentEscape = join(stagedDir, 'escaped-parent');
      let symlinkCreated = false;
      try {
        symlinkSync(outsideDir, parentEscape, 'dir');
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        const symlinkDenied = await callAcpMcp({
          action: 'asset_upload_batch',
          items: [{ assetKind: 'theme-asset', filePath: join(parentEscape, 'outside.png') }],
        });
        expect(symlinkDenied.isError).toBe(true);
        expect(symlinkDenied.payload.code).toBe('ASSET_FILE_PATH_DENIED');
      }

      // Missing ACP sessionId fails closed with ASSET_FILE_PATH_DENIED
      currentSessionId = undefined;
      const missingSession = await callAcpMcp({
        action: 'asset_upload',
        assetKind: 'theme-asset',
        filePath: stagedPng,
      });
      expect(missingSession.isError).toBe(true);
      expect(missingSession.payload.code).toBe('ASSET_FILE_PATH_DENIED');

      // Direct executeAcpMcpTool with traversal sessionId also fails closed
      const badSessionRes = await executeAcpMcpTool(
        'resource_save',
        {
          action: 'asset_upload',
          assetKind: 'theme-asset',
          filePath: stagedPng,
        },
        {
          store,
          signal: new AbortController().signal,
          chatChanged: () => {},
          chatDeleted: () => {},
          sceneChanged: () => {},
          acpPaths,
          getTurnContext: () => ({ sessionId: '../escape' }),
        }
      );
      expect(badSessionRes.isError).toBe(true);
      expect(
        JSON.parse(
          badSessionRes.content[0]!.type === 'text' ? badSessionRes.content[0]!.text : '{}'
        ).code
      ).toBe('ASSET_FILE_PATH_DENIED');
    } finally {
      await fastify.close();
      store.close();
    }
  });
});
