import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { AccessTokenForm } from '../web/features/workspace/SessionGate.js';

describe('AccessTokenForm', () => {
  test.each(['작업실 연결', '작업실 다시 연결'])(
    'renders password input with current-password autocomplete for "%s"',
    (submitLabel) => {
      const html = renderToStaticMarkup(
        createElement(AccessTokenForm, {
          token: '',
          busy: false,
          submitLabel,
          onTokenChange: () => {},
          onSubmit: () => {},
        })
      );

      expect(html).toContain('type="password"');
      expect(html).toMatch(/autocomplete="current-password"/i);
      expect(html).toContain('name="password"');
      expect(html).toContain('aria-label="접속 토큰"');
      expect(html).toContain('required=""');
      expect(html).not.toMatch(/autocomplete="off"/i);
      expect(html).toContain(`>${submitLabel}</button>`);
    }
  );

  test('disables submit button with Korean busy copy while submitting', () => {
    const html = renderToStaticMarkup(
      createElement(AccessTokenForm, {
        token: '',
        busy: true,
        submitLabel: '작업실 연결',
        onTokenChange: () => {},
        onSubmit: () => {},
      })
    );

    expect(html).toContain('disabled=""');
    expect(html).toContain('>처리 중…</button>');
  });
});
