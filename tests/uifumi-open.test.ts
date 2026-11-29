import { expect, test } from 'vitest';
import { buildUifumiOpenUri } from '../web/UifumiOpenButton.js';

test('buildUifumiOpenUri encodes target metadata cleanly without sensitive parameters', () => {
  const uri = buildUifumiOpenUri({
    origin: 'https://uimori.example.ts.net',
    kind: 'content',
    id: 'bot_123',
    title: '고서관 사서 & 파트너',
  });
  expect(uri.startsWith('uifumi://open?')).toBe(true);
  const params = new URLSearchParams(uri.slice('uifumi://open?'.length));
  expect(params.get('url')).toBe('https://uimori.example.ts.net');
  expect(params.get('kind')).toBe('content');
  expect(params.get('id')).toBe('bot_123');
  expect(params.get('title')).toBe('고서관 사서 & 파트너');
  expect(params.has('token')).toBe(false);
  expect(params.has('accessToken')).toBe(false);
});

test('buildUifumiOpenUri omits blank title and supports prompt-preset kind', () => {
  const uri = buildUifumiOpenUri({
    origin: 'http://127.0.0.1:4310',
    kind: 'prompt-preset',
    id: 'preset_7',
    title: '   ',
  });
  const params = new URLSearchParams(uri.slice('uifumi://open?'.length));
  expect(params.get('url')).toBe('http://127.0.0.1:4310');
  expect(params.get('kind')).toBe('prompt-preset');
  expect(params.get('id')).toBe('preset_7');
  expect(params.has('title')).toBe(false);
});
