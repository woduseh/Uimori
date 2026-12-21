import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSafeRegex } from '../core/safe-regex.js';
import {
  defaultIllustrationSettings,
  IllustrationError,
  isAllowedComfyAuthorizationEnv,
  validateComfyAuthorizationEnv,
} from '../core/illustration.js';
import { createApp } from '../server/app.js';
import { comfyUISystemStats } from '../server/illustration/comfyui-client.js';
import { validateIllustrationSettings } from '../server/illustration/illustration-settings.js';
import { executeRisuNative } from '../server/risu/risu-native-runtime.js';
import { activateLore } from '../third_party/risuai/cad8595a/lore-activation.js';
import {
  decodeCssEscapes,
  isUnsafeStoryUiCssValue,
} from '../web/features/reader/story-ui-theme.js';
import {
  isSafeResourceUrl,
  sanitizeInlineStyle,
  sanitizeSrcset,
  sanitizeUntrustedCss,
  stripCssImportRules,
} from '../web/lib/css-sanitizer.js';

describe('Regex ReDoS defense across Story UI, Risu triggers, and lore activation', () => {
  it('blocks adjacent, overlapping, nested, and backreference ReDoS patterns while keeping legitimate card regexes', () => {
    const dangerous = [
      'a*a*a*a*a*b',
      'a+a+b',
      'a+a*b',
      '.*.*x',
      '.+.+x',
      '\\w*\\w*x',
      '[a-z]+[a-z]+x',
      'a*b?a*x',
      '(a*)a*x',
      '(?:a)+a+x',
      '\\s+\\s+x',
      'a{1,50}a{1,50}x',
      '(a+)+$',
      '(a|aa)+$',
      '(.*a){10}',
      '(a)\\1+',
      '(?<g>a)\\k<g>',
      '(?=a)+',
      'a'.repeat(257),
    ];
    for (const pattern of dangerous) {
      expect(
        isSafeRegex(pattern, { maxLength: 256 }),
        `expected dangerous pattern rejected: ${pattern}`
      ).toBe(false);
    }

    const safe = [
      '^[A-Z]{3}-\\d{2,4}$',
      '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$',
      '<[^>]+>[^<]*</[^>]+>',
      '^\\[([^\\]]+)\\]:\\s*(\\S.*)$',
      '.*harbor.*',
      '\\d+-\\d+-\\d+',
      '(foo|bar|qux)+',
      'status:\\s*(open|closed)',
      'HP:\\s*\\d+/\\d+',
    ];
    for (const pattern of safe) {
      expect(
        isSafeRegex(pattern, { maxLength: 1024 }),
        `expected safe pattern allowed: ${pattern}`
      ).toBe(true);
    }
  });

  it('guards Risu v2 trigger regex execution against adversarial ReDoS without stalling', async () => {
    const hostileText = `${'a'.repeat(30_000)}!`;
    const started = performance.now();
    const res = await executeRisuNative({
      event: 'output',
      charName: 'Mira',
      userName: 'Jae',
      variables: {},
      messages: [{ role: 'char', data: hostileText }],
      native: { version: 1, card: {}, assets: [], sourceHash: 'test-hash' },
      effectiveTriggers: [
        {
          type: 'output',
          conditions: [{ type: 'exists', type2: 'regex', value: 'a*a*a*a*a*b', depth: 1 }],
          effect: [{ type: 'v2DeclareLocalVar', var: 'hit', value: 'yes' }],
        },
        {
          type: 'output',
          conditions: [],
          effect: [
            {
              type: 'v2ExtractRegex',
              outputVar: 'badExtract',
              value: hostileText,
              regex: 'a+a+a+a+b',
              flags: 'u',
            },
            {
              type: 'v2ReplaceString',
              outputVar: 'badReplace',
              source: hostileText,
              mode: 'regex',
              regex: 'a*a*a*a*b',
              replacement: 'X',
              flags: 'g',
            },
            {
              type: 'v2ExtractRegex',
              outputVar: 'goodExtract',
              value: 'HP: 42/100',
              regex: 'HP:\\s*(\\d+)/(\\d+)',
              result: '$1',
            },
            {
              type: 'v2ReplaceString',
              outputVar: 'goodReplace',
              source: 'Room 12 -> Room 34',
              mode: 'regex',
              regex: '\\d+',
              replacement: '#',
              flags: 'g',
            },
          ],
        },
      ],
    });
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(500);
    expect(res.variables.badExtract).toBe('');
    expect(res.variables.badReplace).toBe(hostileText);
    expect(res.variables.goodExtract).toBe('42');
    expect(res.variables.goodReplace).toBe('Room # -> Room #');
  });

  it('guards lore regex keys with isSafeRegex while keeping normal regex keys active', () => {
    const hostile = `/a*a*a*a*a*b/i`;
    const started = performance.now();
    const result = activateLore(
      {
        entries: [
          {
            key: hostile,
            secondkey: '',
            insertorder: 10,
            comment: 'Hostile regex lore',
            content: 'Should never stall or activate',
            mode: 'normal',
            alwaysActive: false,
            selective: false,
            useRegex: true,
          },
          {
            key: '/harbor/i',
            secondkey: '',
            insertorder: 20,
            comment: 'Safe regex lore',
            content: 'Activated by safe regex',
            mode: 'normal',
            alwaysActive: false,
            selective: false,
            useRegex: true,
          },
        ],
        messages: [{ role: 'user', data: `${'a'.repeat(30_000)}! /harbor` }],
        settings: {
          scanDepth: 5,
          tokenBudget: 1000,
          recursiveScanning: false,
          fullWordMatching: false,
        },
      },
      {
        estimateTokens: () => 5,
        random: () => 0.5,
        getChatVar: () => '',
        isSafeRegex: (pattern) => isSafeRegex(pattern, { maxLength: 1024 }),
      }
    );
    expect(performance.now() - started).toBeLessThan(500);
    expect(result.activated.map((item) => item.source)).toEqual(['Safe regex lore']);
  });
});

describe('Story UI CSS escape and custom-property exfiltration defense', () => {
  it('decodes CSS escapes and blocks obfuscated url()/image-set() and custom property smuggling', () => {
    expect(decodeCssEscapes('u\\72l(https://evil.example)')).toBe('url(https://evil.example)');
    expect(decodeCssEscapes('\\75\\72\\6c (https://evil.example)')).toBe(
      'url(https://evil.example)'
    );

    const blockedValues = [
      'url(https://evil.example/track.png)',
      'url("https://evil.example/track.png")',
      'url(//evil.example/track.png)',
      'url(data:image/svg+xml,<svg/>)',
      'u\\72l(https://evil.example/track.png)',
      '\\75\\72\\6c (https://evil.example/track.png)',
      'u\\000072 l(https://evil.example/track.png)',
      'u/**/rl(https://evil.example/track.png)',
      'url(\\68ttps://evil.example/track.png)',
      'url("/api/assets/abc/../secret")',
      'url("/api/assets/abc?leak=1")',
      'image-set(url("/api/assets/abc") 1x)',
      'i\\6d age-set(url("/api/assets/abc") 1x)',
      'i\\00006dage-set(url("/api/assets/abc") 1x)',
      '-webkit-image-set(url("/api/assets/abc") 1x)',
      'cross-fade(url("/api/assets/abc"), url("/api/assets/def"))',
      'url("/api/assets/abc") url(https://evil.example/x)',
      'url(',
    ];
    for (const value of blockedValues) {
      expect(isUnsafeStoryUiCssValue(value), `expected blocked CSS value: ${value}`).toBe(true);
    }

    // Custom properties must block any URL/fetching/scheme fragment smuggling
    expect(isUnsafeStoryUiCssValue('u\\72l(https://evil.example)', { customProperty: true })).toBe(
      true
    );
    expect(isUnsafeStoryUiCssValue('url("/api/assets/abc_1")', { customProperty: true })).toBe(
      true
    );
    expect(isUnsafeStoryUiCssValue('https://evil.example', { customProperty: true })).toBe(true);
    expect(isUnsafeStoryUiCssValue('#faf8f4', { customProperty: true })).toBe(false);
    expect(isUnsafeStoryUiCssValue('12px 16px', { customProperty: true })).toBe(false);

    // Safe stored image URLs and ordinary CSS declarations remain allowed
    expect(isUnsafeStoryUiCssValue('url("/api/assets/abc_123-XYZ")')).toBe(false);
    expect(isUnsafeStoryUiCssValue("url('/api/package-image-blobs/blob_9')")).toBe(false);
    expect(isUnsafeStoryUiCssValue('url(/api/illustration-images/img-7)')).toBe(false);
    expect(isUnsafeStoryUiCssValue('url("/api/theme-assets/deadbeef_01")')).toBe(false);
    expect(isUnsafeStoryUiCssValue('url("/api/fonts/font_1/file") format("woff2")')).toBe(false);
    expect(isUnsafeStoryUiCssValue('url("/api/fonts/font_1/other")')).toBe(true);
    expect(isUnsafeStoryUiCssValue('var(--story-paper)')).toBe(false);
    expect(isUnsafeStoryUiCssValue('linear-gradient(180deg, #fff, #eee)')).toBe(false);
  });

  it('strips @import rules, unsafe CSS url() values, and external resource URLs while keeping local /api/ assets', () => {
    const rawCss = [
      '@import url("https://evil.example/a.css");',
      '@\\69mport "https://evil.example/b.css";',
      '.card { color: #222; background-image: url("https://evil.example/bg.png"); }',
      '.local { background-image: url("/api/assets/img_1"); border-color: #333; }',
      '@font-face { font-family: Local; src: url("/api/fonts/f_1/file") format("woff2"); }',
      '.theme { background: url("/api/theme-assets/hash_9"); }',
    ].join('\n');

    expect(stripCssImportRules(rawCss)).not.toContain('evil.example/a.css');
    expect(stripCssImportRules(rawCss)).not.toContain('evil.example/b.css');

    const cleaned = sanitizeUntrustedCss(rawCss);
    expect(cleaned).not.toContain('@import');
    expect(cleaned).not.toContain('evil.example');
    expect(cleaned).toContain('color: #222');
    expect(cleaned).toContain('/api/assets/img_1');
    expect(cleaned).toContain('/api/fonts/f_1/file');
    expect(cleaned).toContain('/api/theme-assets/hash_9');

    expect(
      sanitizeInlineStyle(
        'color: red; background-image: url("https://evil.example/x.png"); padding: 4px'
      )
    ).toBe('color: red; padding: 4px');
    expect(
      sanitizeInlineStyle('background-image: image-set(url("https://evil.example/x.png") 1x)')
    ).toBe('');
    expect(sanitizeInlineStyle('background-image: url("/api/package-image-blobs/b_1")')).toContain(
      '/api/package-image-blobs/b_1'
    );

    expect(isSafeResourceUrl('/api/assets/abc_1')).toBe(true);
    expect(isSafeResourceUrl('/api/package-image-blobs/hash_1')).toBe(true);
    expect(isSafeResourceUrl('/api/illustration-images/img_1')).toBe(true);
    expect(isSafeResourceUrl('/api/theme-assets/theme_1')).toBe(true);
    expect(isSafeResourceUrl('/api/fonts/font_1/file')).toBe(true);
    expect(isSafeResourceUrl('data:image/png;base64,iVBORw0KGgo=', { allowData: true })).toBe(true);
    expect(isSafeResourceUrl('data:text/html,<script>alert(1)</script>', { allowData: true })).toBe(
      false
    );
    expect(
      isSafeResourceUrl('blob:http://127.0.0.1:3000/550e8400-e29b-41d4-a716-446655440000', {
        allowBlob: true,
      })
    ).toBe(true);
    expect(isSafeResourceUrl('https://evil.example/track.png', { allowData: true })).toBe(false);
    expect(isSafeResourceUrl('//evil.example/track.png', { allowData: true })).toBe(false);
    expect(isSafeResourceUrl('/api/assets/../secret')).toBe(false);

    expect(
      sanitizeSrcset('https://evil.example/a.png 1x, /api/assets/local_1 2x', { allowData: true })
    ).toBe('/api/assets/local_1 2x');
  });
});

describe('Document Content-Security-Policy hardening', () => {
  it('returns a strict Content-Security-Policy header on GET /', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-csp-test-'));
    const webRoot = join(dir, 'web');
    const dbPath = join(dir, 'app.sqlite');
    const app = await (async () => {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(webRoot, { recursive: true });
      writeFileSync(join(webRoot, 'index.html'), '<!doctype html><html><body>ok</body></html>');
      return createApp({ dbPath, buildId: 'test-csp', webRoot, testMode: true });
    })();
    try {
      const res = await app.inject({ method: 'GET', url: '/' });
      expect(res.statusCode).toBe(200);
      const csp = String(res.headers['content-security-policy'] ?? '');
      for (const directive of [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'self'",
      ]) {
        expect(csp, `expected CSP to include ${directive}`).toContain(directive);
      }
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ComfyUI authorizationEnv allowlist', () => {
  it('restricts authorizationEnv to ComfyUI prefixes in validation and runtime client', async () => {
    expect(isAllowedComfyAuthorizationEnv('')).toBe(true);
    expect(isAllowedComfyAuthorizationEnv('UIMORI_COMFYUI_AUTHORIZATION')).toBe(true);
    expect(isAllowedComfyAuthorizationEnv('COMFYUI_API_KEY')).toBe(true);
    expect(isAllowedComfyAuthorizationEnv('COMFY_AUTH_HEADER')).toBe(true);

    for (const forbidden of [
      'UIMORI_ACCESS_TOKEN',
      'UIMORI_MCP_TOKEN',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'PATH',
      'CALLBACK_ONLY',
      'COMFYUI-BAD',
    ]) {
      expect(isAllowedComfyAuthorizationEnv(forbidden), `should reject ${forbidden}`).toBe(false);
      expect(() => validateComfyAuthorizationEnv(forbidden)).toThrow(IllustrationError);
    }

    const { revision: _rev, ...base } = defaultIllustrationSettings();
    expect(() =>
      validateIllustrationSettings(
        { ...base, comfyui: { ...base.comfyui, authorizationEnv: 'UIMORI_ACCESS_TOKEN' } },
        { revision: 1 }
      )
    ).toThrow(/Invalid ComfyUI credential env/u);
    expect(
      validateIllustrationSettings(
        {
          ...base,
          comfyui: { ...base.comfyui, authorizationEnv: 'UIMORI_COMFYUI_AUTHORIZATION' },
        },
        { revision: 1 }
      ).comfyui.authorizationEnv
    ).toBe('UIMORI_COMFYUI_AUTHORIZATION');

    // Defense-in-depth: comfyui-client rejects disallowed env names before touching credentials
    let resolverCalled = false;
    await expect(
      comfyUISystemStats(
        { baseUrl: 'http://127.0.0.1:8188', authorizationEnv: 'UIMORI_ACCESS_TOKEN' },
        {
          signal: new AbortController().signal,
          resolveCredential: () => {
            resolverCalled = true;
            return 'leaked-secret';
          },
        }
      )
    ).rejects.toMatchObject({ code: 'COMFYUI_CREDENTIAL_ENV_INVALID' });
    expect(resolverCalled).toBe(false);
  });
});
