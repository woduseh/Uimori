import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from './build-runner.mjs';
import {
  assertBuild,
  browserPath,
  json,
  killOwned,
  localVerificationEnv,
  newId,
  root,
  startServer,
} from './lib.mjs';
import { startProviderFixture } from './provider-management-fixture.mjs';
import { isMain } from './release-common.mjs';

const VIEWPORT_JSON = JSON.parse(
  readFileSync(path.join(root, 'fixtures', 'browser-viewports.json'), 'utf8')
);

export const VIEWPORT_PRESETS = {
  desktop: { name: 'desktop', width: 1280, height: 800 },
  mobile: { name: 'mobile', width: 390, height: 844 },
  wide: { name: 'wide', width: VIEWPORT_JSON.desktop, height: VIEWPORT_JSON.desktopHeight },
  'mobile-wide': {
    name: 'mobile-wide',
    width: VIEWPORT_JSON.mobile,
    height: VIEWPORT_JSON.mobileHeight,
  },
};

const VALID_SEEDS = new Set(['empty', 'basic', 'chat', 'providers', 'risu']);
const DEFAULT_SNAP_RETENTION = 10;

export const USAGE = [
  'Usage: npm run ui:snap -- [options]',
  '  --seed <empty|basic|chat|providers|risu>  Seed synthetic data via HTTP API (default: basic)',
  '  --path <url-path>                         Initial URL path (default: seeded chat or /)',
  '  --settings <section>                      Open Settings modal and select a section before capture',
  '  --viewports <list>                        Comma-separated presets or WxH (default: desktop,mobile)',
  '                                            Presets: desktop(1280x800), mobile(390x844), wide(2560x1440), mobile-wide(412x915)',
  '  --out <dir>                               Screenshot & report directory (default: output/ui-snap/<runId>)',
  '  --scenario <file.mjs>                     Custom ESM scenario exporting default async fn(ctx)',
  '  --wait-for <selector>                     Wait for CSS selector before capturing in default mode',
  '  --click-text <text>                       Click visible text before capture (repeatable)',
  '  --full-page                               Capture full scrollable page',
  '  --prod-ui                                 Mask /api/health testMode=false to inspect production UI',
  '  --fixture                                 Start local provider-management HTTP fixture',
  '  --no-build                                Fail instead of auto-building when dist/ is missing or stale',
  '  --no-fail-on-error                        Exit 0 even when browser pageerror events are captured',
  '  --keep-runtime                            Keep temporary SQLite DB and server logs after exit',
  '  --help                                    Show this help',
].join('\n');

export function parseViewportSpec(spec) {
  const trimmed = String(spec ?? '').trim();
  if (!trimmed) throw new Error('Empty viewport specification');
  if (Object.hasOwn(VIEWPORT_PRESETS, trimmed)) {
    return { ...VIEWPORT_PRESETS[trimmed] };
  }
  const match = /^(\d{3,4})x(\d{3,4})$/iu.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid viewport "${trimmed}". Use a preset (${Object.keys(VIEWPORT_PRESETS).join(', ')}) or WxH (e.g. 1440x900).`
    );
  }
  return {
    name: `${match[1]}x${match[2]}`,
    width: Number(match[1]),
    height: Number(match[2]),
  };
}

export function parseSnapArgs(argv) {
  const options = {
    seed: 'basic',
    path: null,
    settingsSection: null,
    viewports: ['desktop', 'mobile'].map(parseViewportSpec),
    outDir: null,
    scenario: null,
    waitFor: null,
    clickTexts: [],
    fullPage: false,
    prodUi: false,
    fixture: false,
    autoBuild: true,
    failOnError: true,
    keepRuntime: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--seed') {
      const value = argv[++i];
      if (!VALID_SEEDS.has(value)) {
        throw new Error(
          `Invalid --seed "${value ?? ''}". Choose one of: ${[...VALID_SEEDS].join(', ')}`
        );
      }
      options.seed = value;
    } else if (arg === '--path') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --path');
      options.path = value.startsWith('/') ? value : `/${value}`;
    } else if (arg === '--settings') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --settings');
      options.settingsSection = value;
    } else if (arg === '--viewports') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --viewports');
      options.viewports = value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map(parseViewportSpec);
      if (!options.viewports.length) throw new Error('At least one viewport is required');
    } else if (arg === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --out');
      options.outDir = path.resolve(value);
    } else if (arg === '--scenario') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --scenario');
      options.scenario = path.resolve(value);
    } else if (arg === '--wait-for') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --wait-for');
      options.waitFor = value;
    } else if (arg === '--click-text') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --click-text');
      options.clickTexts.push(value);
    } else if (arg === '--full-page') {
      options.fullPage = true;
    } else if (arg === '--prod-ui') {
      options.prodUi = true;
    } else if (arg === '--fixture') {
      options.fixture = true;
    } else if (arg === '--no-build') {
      options.autoBuild = false;
    } else if (arg === '--no-fail-on-error') {
      options.failOnError = false;
    } else if (arg === '--keep-runtime') {
      options.keepRuntime = true;
    } else {
      throw new Error(`Unknown option: ${arg}\n\n${USAGE}`);
    }
  }
  return options;
}

function createApiClient(baseUrl) {
  return async function api(endpointPath, body, method = body === undefined ? 'GET' : 'POST') {
    const normalized = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const response = await fetch(`${baseUrl}${normalized}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    if (!response.ok) {
      throw new Error(
        `API ${method} ${normalized} failed (${response.status}): ${text.slice(0, 400)}`
      );
    }
    return parsed;
  };
}

function syntheticBotPayload(title = '합성 UI 점검 봇', { risu = false } = {}) {
  const card = risu
    ? {
        name: title,
        description: 'Synthetic Risu overlay UI verification bot',
        creator_notes: 'Synthetic Risu UI verification bot',
        first_mes:
          '<div class="risu-snap-banner"><strong>Risu 합성 카드</strong><span>배경 스타일과 메시지 표면을 함께 점검합니다.</span></div>\n\n항구 안개 너머로 종소리가 들립니다.',
        extensions: {
          risuai: {
            backgroundHTML:
              '<style>.risu-snap-banner{padding:10px 14px;border:1px solid rgba(120,120,120,.35);border-radius:10px;display:flex;gap:8px;align-items:center;margin-bottom:8px;}.risu-snap-fixed{position:fixed;top:12px;right:12px;padding:4px 10px;border-radius:999px;background:rgba(30,41,59,.85);color:#fff;font-size:12px;}</style><div class="risu-snap-fixed">HUD</div>',
            customScripts: [],
            triggerscript: [],
          },
        },
      }
    : {
        name: title,
        description: 'Synthetic UI verification bot',
        creator_notes: 'Synthetic UI verification bot',
        first_mes: '밤안개 속 항구 등대가 부드럽게 켜집니다.',
      };
  return {
    kind: 'bot',
    title,
    description: card.creator_notes,
    text: '',
    loading: 'pinned',
    relatedIds: [],
    package: {
      version: 2,
      id: risu ? 'ui-snap-risu-bot' : 'ui-snap-bot',
      revision: 1,
      title,
      description: card.creator_notes,
      lore: [],
      nativeRisu: {
        version: 1,
        card,
        assets: [],
        sourceHash: createHash('sha256').update(JSON.stringify(card)).digest('hex'),
      },
    },
  };
}

async function waitForRunCompletion(api, runId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await api(`/api/runs/${runId}`);
    if (!['queued', 'running'].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Seeded run ${runId} did not finish within ${timeoutMs}ms`);
}

async function seedData(api, seed, fixtureUrl) {
  const seeded = { bot: null, chat: null, run: null, connections: [], models: [] };
  if (seed === 'empty') return seeded;

  if (seed === 'providers') {
    const endpointBase = fixtureUrl ? `${fixtureUrl}/v1` : 'http://127.0.0.1:9/v1';
    const openaiConn = await api('/api/connections', {
      title: '합성 OpenAI 연결',
      protocol: 'openai-responses-v1',
      endpoint: endpointBase,
      apiKey: 'SYNTHETIC_UI_SNAP_KEY',
      enabled: true,
    });
    const geminiConn = await api('/api/connections', {
      title: '합성 Gemini 연결',
      protocol: 'google-gemini-v1',
      endpoint: endpointBase,
      apiKey: 'SYNTHETIC_UI_SNAP_GEMINI_KEY',
      enabled: true,
    });
    const model = await api('/api/model-presets', {
      title: '합성 메인 모델',
      connectionId: openaiConn.id,
      modelId: 'gpt-5.4',
      maxOutputTokens: 8192,
      temperature: null,
      enabled: true,
    });
    const workspace = await api('/api/model-workspace');
    await api(
      '/api/model-workspace',
      {
        expectedRevision: workspace.revision,
        routes: { main: { id: model.id }, translation: null },
        translationPolicy: workspace.translationPolicy,
      },
      'PUT'
    );
    seeded.connections.push(openaiConn, geminiConn);
    seeded.models.push(model);
  }

  seeded.bot = await api(
    '/api/content',
    syntheticBotPayload(seed === 'risu' ? '합성 Risu 점검 봇' : '합성 UI 점검 봇', {
      risu: seed === 'risu',
    })
  );
  seeded.chat = await api('/api/chats', {
    title: seed === 'risu' ? '합성 Risu UI 장면' : '합성 UI 점검 장면',
    botId: seeded.bot.id,
  });

  if (seed === 'risu') {
    const startId = seeded.bot?.package?.starts?.[0]?.id;
    if (startId) {
      const profile = await api(`/api/chats/${seeded.chat.id}/profile`);
      await api(`/api/chats/${seeded.chat.id}/package-start`, {
        packageId: seeded.bot.id,
        packageRevision: seeded.bot.revision,
        startId,
        expectedSettingsRevision: seeded.chat.settingsRevision,
        expectedProfileRevision: profile.revision,
        idempotencyKey: `ui-snap-risu-start-${randomUUID()}`,
      });
    }
  } else if (seed === 'chat') {
    const run = await api(`/api/chats/${seeded.chat.id}/runs`, {
      request: '작은 항구에서 장면을 이어줘.',
      expectedRevision: seeded.chat.headRevision,
      expectedSettingsRevision: seeded.chat.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    seeded.run = await waitForRunCompletion(api, run.id);
  }
  return seeded;
}

async function inspectPageLayout(page) {
  return page.evaluate(() => {
    const doc = globalThis.document;
    const win = globalThis.window;
    const rootEl = doc.documentElement;
    const innerWidth = win.innerWidth;
    const scrollWidth = Math.max(rootEl.scrollWidth, doc.body?.scrollWidth ?? 0);
    const horizontalOverflow = scrollWidth > innerWidth + 1;
    const offenders = [];
    if (horizontalOverflow) {
      for (const el of doc.querySelectorAll('body *')) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.right > innerWidth + 1.5) {
          offenders.push({
            tag: el.tagName.toLowerCase(),
            className: typeof el.className === 'string' ? el.className.slice(0, 80) : '',
            right: Math.round(rect.right),
            width: Math.round(rect.width),
            text: (el.textContent ?? '').trim().slice(0, 40),
          });
          if (offenders.length >= 5) break;
        }
      }
    }
    const brokenImages = [];
    for (const img of doc.querySelectorAll('img')) {
      if (img.complete && img.naturalWidth === 0) {
        brokenImages.push({
          src: (img.currentSrc || img.getAttribute('src') || '').slice(0, 120),
          alt: (img.getAttribute('alt') || '').slice(0, 40),
        });
        if (brokenImages.length >= 10) break;
      }
    }
    return {
      innerWidth,
      innerHeight: win.innerHeight,
      scrollWidth,
      horizontalOverflow,
      offenders,
      brokenImages,
    };
  });
}

async function ensureFreshBuild(autoBuild) {
  try {
    return await assertBuild();
  } catch (error) {
    if (!autoBuild) throw error;
    const result = await build({ progress: () => {} });
    if (result.status !== 'PASS') {
      const stepErrors = (result.steps ?? [])
        .filter((step) => step.error)
        .map((step) => `${step.name}: ${step.error}`);
      throw new Error(
        `Auto-build failed: ${[...(result.failures ?? []), ...stepErrors].join('; ')}`
      );
    }
    return assertBuild();
  }
}

async function pruneDefaultSnaps(baseDir, keepCount = DEFAULT_SNAP_RETENTION) {
  if (!existsSync(baseDir)) return;
  const entries = (await readdir(baseDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('snap-'))
    .map((entry) => entry.name)
    .sort();
  const excess = entries.slice(0, Math.max(0, entries.length - keepCount));
  await Promise.all(
    excess.map((name) =>
      rm(path.join(baseDir, name), { recursive: true, force: true }).catch(() => {})
    )
  );
}

export async function runUiSnap(options) {
  const started = Date.now();
  const runId = `snap-${newId()}`;
  const defaultBaseDir = path.join(root, 'output', 'ui-snap');
  const usingDefaultOut = !options.outDir;
  const outDir = options.outDir ?? path.join(defaultBaseDir, runId);
  const runtimeDir = path.join(tmpdir(), `uimori-ui-snap-${runId}`);
  const serverLogDir = path.join(runtimeDir, 'server');
  await mkdir(outDir, { recursive: true });
  await mkdir(serverLogDir, { recursive: true });

  const executablePath = browserPath();
  if (!executablePath || !existsSync(executablePath)) {
    throw new Error('Local test browser unavailable (check Chrome/Edge or UIMORI_BROWSER_PATH)');
  }

  const identity = await ensureFreshBuild(options.autoBuild);
  const children = new Set();
  const contexts = new Set();
  let fixture = null;
  let browser = null;

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const screenshots = [];
  const overflows = [];
  const brokenImages = [];

  try {
    if (options.fixture) fixture = await startProviderFixture();
    const dbPath = path.join(runtimeDir, 'ui-snap.sqlite');
    const env = localVerificationEnv({
      UIMORI_BUILD_ID: identity.buildId,
      UIMORI_DB: dbPath,
      UIMORI_INSTANCE: runId,
      ...(fixture ? { UIMORI_PROVIDER_FIXTURE_URL: fixture.url } : {}),
    });
    const server = await startServer(env, serverLogDir, children);
    const url = server.ready.url;
    const api = createApiClient(url);
    const seeded = await seedData(api, options.seed, fixture?.url ?? null);

    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-proxy-server'],
    });

    const openPage = async (viewportInput = options.viewports[0], contextOptions = {}) => {
      const { prodUi = options.prodUi, ...playwrightContextOptions } = contextOptions;
      const vp =
        typeof viewportInput === 'string'
          ? parseViewportSpec(viewportInput)
          : {
              name: viewportInput.name ?? `${viewportInput.width}x${viewportInput.height}`,
              width: viewportInput.width,
              height: viewportInput.height,
            };
      const context = await browser.newContext({
        baseURL: url,
        viewport: { width: vp.width, height: vp.height },
        reducedMotion: 'reduce',
        ...playwrightContextOptions,
      });
      contexts.add(context);
      const page = await context.newPage();
      if (prodUi) {
        await page.route('**/api/health', async (route) => {
          const response = await route.fetch();
          const health = await response.json();
          await route.fulfill({ response, json: { ...health, testMode: false } });
        });
      }
      const localConsoleErrors = [];
      const localPageErrors = [];
      const localFailedRequests = [];

      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          const entry = `[${vp.name}] ${msg.text()}`;
          localConsoleErrors.push(entry);
          consoleErrors.push(entry);
        }
      });
      page.on('pageerror', (err) => {
        const entry = `[${vp.name}] ${err.message}`;
        localPageErrors.push(entry);
        pageErrors.push(entry);
      });
      page.on('response', (res) => {
        if (res.status() >= 400) {
          const entry = `[${vp.name}] ${res.status()} ${res.request().method()} ${res.url()}`;
          localFailedRequests.push(entry);
          failedRequests.push(entry);
        }
      });

      return {
        context,
        page,
        viewport: vp,
        diagnostics: () => ({
          consoleErrors: [...localConsoleErrors],
          pageErrors: [...localPageErrors],
          failedRequests: [...localFailedRequests],
        }),
      };
    };

    const capture = async (page, filename, captureOptions = {}) => {
      const safeName = filename.endsWith('.png') ? filename : `${filename}.png`;
      const targetPath = path.join(outDir, safeName);
      await mkdir(path.dirname(targetPath), { recursive: true });
      const layout = await inspectPageLayout(page);
      await page.screenshot({
        path: targetPath,
        fullPage: captureOptions.fullPage ?? options.fullPage,
      });
      const vp = page.viewportSize();
      const record = {
        name: safeName,
        path: targetPath,
        viewport: vp ? `${vp.width}x${vp.height}` : 'unknown',
        horizontalOverflow: layout.horizontalOverflow,
        scrollWidth: layout.scrollWidth,
        innerWidth: layout.innerWidth,
        brokenImages: layout.brokenImages.length,
      };
      screenshots.push(record);
      if (layout.horizontalOverflow) {
        overflows.push({ name: safeName, ...layout });
      }
      if (layout.brokenImages.length > 0) {
        brokenImages.push({ name: safeName, images: layout.brokenImages });
      }
      return { ...record, layout };
    };

    const waitForAppReady = async (page) => {
      await page.waitForSelector('#root > *', { state: 'visible', timeout: 10_000 });
      await page.waitForTimeout(200);
    };

    const openSettings = async (page, sectionLabel) => {
      const settingsBtn = page.getByRole('button', { name: '설정', exact: true }).first();
      if (!(await settingsBtn.isVisible().catch(() => false))) {
        const navBtn = page.getByRole('button', { name: /메뉴|탐색/u }).first();
        await navBtn.waitFor({ state: 'visible', timeout: 10_000 });
        await navBtn.click();
      }
      await settingsBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await settingsBtn.click();
      const dialog = page.locator('dialog.settings-dialog[open], .app-settings-panel').first();
      await dialog.waitFor({ state: 'visible', timeout: 10_000 });
      if (sectionLabel) {
        const tab = dialog.getByRole('tab', { name: sectionLabel, exact: false }).first();
        const fallback = dialog.getByText(sectionLabel, { exact: false }).first();
        const target = (await tab.count()) > 0 ? tab : fallback;
        await target.waitFor({ state: 'visible', timeout: 10_000 });
        await target.click();
        await page
          .waitForFunction(
            () => {
              const inner = globalThis.document.querySelector(
                '.app-settings-panel section.settings-page:not([hidden]) .settings-page-inner'
              );
              if (!inner) return false;
              if (inner.querySelector('[aria-busy="true"]')) return false;
              return inner.children.length >= 2 || (inner.textContent ?? '').trim().length > 40;
            },
            undefined,
            { timeout: 5_000 }
          )
          .catch(() => {});
        await page.waitForTimeout(200);
      }
    };

    const defaultPath = options.path ?? (seeded.chat ? `/?chat=${seeded.chat.id}` : '/');
    let scenarioResult = null;

    if (options.scenario) {
      if (!existsSync(options.scenario)) {
        throw new Error(`Scenario file not found: ${options.scenario}`);
      }
      const mod = await import(pathToFileURL(options.scenario).href);
      const fn = mod.default ?? mod.run;
      if (typeof fn !== 'function') {
        throw new Error(`Scenario ${options.scenario} must export a default or run() function`);
      }
      scenarioResult =
        (await fn({
          url,
          dbPath,
          fixtureUrl: fixture?.url ?? null,
          outDir,
          defaultPath,
          seeded,
          browser,
          viewports: options.viewports,
          api,
          openPage,
          openSettings,
          capture,
          checkLayout: inspectPageLayout,
        })) ?? null;
    } else {
      for (const vp of options.viewports) {
        const { context, page } = await openPage(vp);
        try {
          await page.goto(defaultPath, { waitUntil: 'domcontentloaded' });
          await waitForAppReady(page);
          if (options.seed === 'risu' && !options.path) {
            await page
              .locator('.risu-message-surface')
              .first()
              .waitFor({ state: 'visible', timeout: 5_000 })
              .catch(() => {});
          }
          if (options.settingsSection) {
            await openSettings(page, options.settingsSection);
          }
          for (const text of options.clickTexts) {
            const target = page.getByText(text, { exact: false }).first();
            await target.waitFor({ state: 'visible', timeout: 10_000 });
            await target.click();
            await page.waitForTimeout(200);
          }
          if (options.waitFor) {
            await page
              .locator(options.waitFor)
              .first()
              .waitFor({ state: 'visible', timeout: 10_000 });
          }
          await page.waitForTimeout(150);
          await capture(page, `${vp.name}.png`);
        } finally {
          contexts.delete(context);
          await context.close();
        }
      }
    }

    const status = pageErrors.length > 0 ? 'FAIL' : consoleErrors.length > 0 ? 'WARN' : 'PASS';
    const report = {
      status,
      runId,
      outDir,
      seed: options.seed,
      prodUi: options.prodUi,
      defaultPath,
      screenshots,
      consoleErrors,
      pageErrors,
      failedRequests,
      overflows,
      brokenImages,
      ...(scenarioResult !== null ? { scenarioResult } : {}),
      ...(options.keepRuntime ? { runtimeDir, dbPath } : {}),
      elapsedMs: Date.now() - started,
    };
    await json(path.join(outDir, 'report.json'), report);
    if (usingDefaultOut) await pruneDefaultSnaps(defaultBaseDir);
    if (status === 'FAIL' && options.failOnError) {
      process.exitCode = 1;
    }
    return report;
  } finally {
    for (const context of contexts) {
      await context.close().catch(() => {});
    }
    if (browser) await browser.close().catch(() => {});
    for (const child of children) {
      await killOwned(child).catch(() => {});
    }
    if (fixture) await fixture.close().catch(() => {});
    if (!options.keepRuntime) {
      await rm(runtimeDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

if (isMain(import.meta.url)) {
  try {
    const options = parseSnapArgs(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
    } else {
      const report = await runUiSnap(options);
      console.log(JSON.stringify(report, null, 2));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
