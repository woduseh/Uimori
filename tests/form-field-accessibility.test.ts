import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { Connection } from '../core/product.js';
import { THEME_COLOR_KEYS } from '../core/themes.js';
import { NativeWorkDocumentsPanel } from '../web/features/library/NativeWorkDocumentsPanel.js';
import { ProviderConnectionForm } from '../web/features/providers/ProviderConnectionForm.js';
import { ProviderModelFields } from '../web/features/providers/ProviderModelFields.js';
import { initialModel } from '../web/features/providers/provider-model-draft.js';
import { ThemeAssetEditor } from '../web/features/settings/ThemeAssetEditor.js';
import { ThemeEditor } from '../web/features/settings/ThemeEditor.js';
import { LoreContextPolicyEditor } from '../web/features/story/LoreContextPolicyEditor.js';
import { FieldError, useFormFieldIds } from '../web/ui/FormField.js';
import { NoticeBanner } from '../web/ui/NoticeBanner.js';
import { parseSource, sourceFiles, walkAst, type AstNode } from './fixtures/source-imports.js';

const root = fileURLToPath(new URL('../', import.meta.url));

function assertNoButtonInsideLabel(html: string) {
  const labels = html.match(/<label\b[^>]*>[\s\S]*?<\/label>/gu) ?? [];
  for (const labelHtml of labels) {
    expect(labelHtml).not.toMatch(/<button\b/u);
  }
}

function assertInvalidControlsLinkedToRenderedIds(html: string) {
  const ids = new Set<string>();
  for (const match of html.matchAll(/\bid="([^"]+)"/gu)) {
    if (match[1]) ids.add(match[1]);
  }
  const invalidTags = html.match(/<(?:input|select|textarea)\b[^>]*aria-invalid="true"[^>]*>/gu);
  expect(invalidTags && invalidTags.length > 0).toBe(true);
  for (const tag of invalidTags ?? []) {
    const describedByMatch = tag.match(/\baria-describedby="([^"]+)"/u);
    expect(describedByMatch?.[1], `Missing aria-describedby on ${tag}`).toBeTruthy();
    for (const refId of (describedByMatch?.[1] ?? '').split(/\s+/u)) {
      expect(ids.has(refId), `Dangling aria-describedby target "${refId}" in ${html}`).toBe(true);
    }
  }
}

test('useFormFieldIds omits aria-invalid and aria-describedby when valid and links errorId when invalid', () => {
  function Demo({
    invalid,
    hasHint = false,
    live = 'alert',
  }: {
    invalid: boolean;
    hasHint?: boolean;
    live?: 'alert' | 'polite' | 'off';
  }) {
    const field = useFormFieldIds({ invalid, hasHint });
    return createElement(
      'div',
      null,
      createElement('label', { htmlFor: field.inputId }, '필드'),
      createElement('input', { ...field.controlProps, type: 'text' }),
      hasHint ? createElement('small', { id: field.hintId }, '도움말') : null,
      createElement(FieldError, { id: field.errorId, live }, invalid ? '입력 오류' : null)
    );
  }

  const validHtml = renderToStaticMarkup(createElement(Demo, { invalid: false }));
  expect(validHtml).not.toContain('aria-invalid');
  expect(validHtml).not.toContain('aria-describedby');
  expect(validHtml).not.toContain('class="error"');

  const hintHtml = renderToStaticMarkup(createElement(Demo, { invalid: false, hasHint: true }));
  expect(hintHtml).not.toContain('aria-invalid');
  const hintIdMatch = hintHtml.match(/<small id="([^"]+)">도움말<\/small>/u);
  expect(hintIdMatch?.[1]).toBeTruthy();
  expect(hintHtml).toContain(`aria-describedby="${hintIdMatch?.[1]}"`);

  const alertHtml = renderToStaticMarkup(createElement(Demo, { invalid: true, live: 'alert' }));
  assertInvalidControlsLinkedToRenderedIds(alertHtml);
  expect(alertHtml).toContain('role="alert"');
  expect(alertHtml).toContain('class="error"');

  const politeHtml = renderToStaticMarkup(createElement(Demo, { invalid: true, live: 'polite' }));
  assertInvalidControlsLinkedToRenderedIds(politeHtml);
  expect(politeHtml).toContain('aria-live="polite"');
  expect(politeHtml).not.toContain('role="alert"');
});

test('NoticeBanner forwards optional id prop', () => {
  const html = renderToStaticMarkup(
    createElement(
      NoticeBanner,
      { id: 'backup-error-banner', tone: 'error' } as Parameters<typeof NoticeBanner>[0],
      '오류 안내'
    )
  );
  expect(html).toContain('id="backup-error-banner"');
  expect(html).toContain('role="alert"');
});

test('ThemeEditor separates color reset IconButton from label elements and preserves htmlFor links', () => {
  const html = renderToStaticMarkup(
    createElement(ThemeEditor, {
      draft: {
        id: null,
        model: {
          title: '테스트 테마',
          description: '',
          colors: { light: { bg: '#ffffff' }, dark: {} },
          appCss: '',
          messageCss: '',
          templateHtml: '',
          templateCss: '',
        },
        storyUiFocused: false,
        sessionKey: 1,
      },
      dirty: false,
      mode: 'light',
      onModeChange: () => {},
      busy: false,
      saving: false,
      disabled: false,
      previewing: false,
      onPatch: () => {},
      onSave: async () => true,
      onPreview: () => {},
      onStopPreview: () => {},
      onClose: () => {},
      onError: () => {},
    })
  );

  assertNoButtonInsideLabel(html);
  const colorInputs = [...html.matchAll(/<input\b[^>]*id="([^"]+)"[^>]*type="color"/gu)];
  expect(colorInputs.length).toBe(THEME_COLOR_KEYS.length);
  for (const match of colorInputs) {
    expect(html).toContain(`<label for="${match[1]}">`);
  }
});

test('ProviderConnectionForm separates API key delete button from label element', () => {
  const connectionDraft = {
    title: 'OpenAI',
    protocol: 'openai-responses-v1' as const,
    endpoint: 'https://api.openai.com/v1',
    apiKey: '',
    credentialRef: 'cred-1',
    enabled: true,
    organization: '',
    project: '',
  };
  const html = renderToStaticMarkup(
    createElement(ProviderConnectionForm, {
      hidden: false,
      testMode: false,
      draft: {
        value: connectionDraft,
        editing: undefined,
        copy: false,
        started: true,
        baseline: JSON.stringify(connectionDraft),
      },
      connections: [],
      conflict: false,
      deleted: false,
      busy: false,
      saving: false,
      operationBusy: false,
      formRef: createRef<HTMLFormElement>(),
      onChange: () => {},
      onUploadBusy: () => {},
      onSubmit: async () => true,
      onReload: () => {},
      onDone: () => {},
      deleteAction: null,
    })
  );

  assertNoButtonInsideLabel(html);
  const apiKeyInput = html.match(/<input\b[^>]*id="([^"]+)"[^>]*aria-label="API 키"/u);
  expect(apiKeyInput?.[1]).toBeTruthy();
  expect(html).toContain(`<label for="${apiKeyInput?.[1]}">API 키</label>`);
  expect(html).toContain('등록한 키 삭제');
});

test('ProviderModelFields links invalid executionMode, providerOptions, and stopSequences controls to rendered FieldErrors', () => {
  const vertexNonGlobalConnection: Connection = {
    id: 'conn-vertex',
    title: 'Vertex Seoul',
    protocol: 'vertex-gemini-v1',
    endpoint:
      'https://asia-northeast3-aiplatform.googleapis.com/v1/projects/p/locations/asia-northeast3/publishers/google/models',
    enabled: true,
    revision: 1,
    catalog: [],
    catalogError: null,
  };
  const invalidBasicDraft = {
    ...initialModel(),
    modelId: 'gemini-2.5-pro',
    executionMode: 'batch' as const,
  };
  const basicHtml = renderToStaticMarkup(
    createElement(ProviderModelFields, {
      section: 'basic',
      session: 's1',
      value: invalidBasicDraft,
      onChange: () => {},
      connection: vertexNonGlobalConnection,
    })
  );
  assertInvalidControlsLinkedToRenderedIds(basicHtml);

  const invalidAdvancedDraft = {
    ...initialModel(),
    modelId: 'gemini-2.5-pro',
    providerOptions: '{invalid json',
  };
  const advancedHtml = renderToStaticMarkup(
    createElement(ProviderModelFields, {
      section: 'advanced',
      session: 's1',
      value: invalidAdvancedDraft,
      onChange: () => {},
      connection: vertexNonGlobalConnection,
    })
  );
  assertInvalidControlsLinkedToRenderedIds(advancedHtml);
  expect(advancedHtml).toContain('aria-live="polite"');

  const validHtml = renderToStaticMarkup(
    createElement(ProviderModelFields, {
      section: 'advanced',
      session: 's1',
      value: { ...initialModel(), modelId: 'gemini-2.5-pro' },
      onChange: () => {},
      connection: vertexNonGlobalConnection,
    })
  );
  expect(validHtml).not.toContain('aria-invalid');
  expect(validHtml).not.toContain('aria-describedby');
});

test('ThemeAssetEditor omits aria-invalid and aria-describedby when variable name is empty', () => {
  const html = renderToStaticMarkup(
    createElement(ThemeAssetEditor, {
      assets: [],
      onChange: () => {},
      onError: () => {},
    })
  );
  expect(html).not.toContain('aria-invalid');
  expect(html).not.toContain('aria-describedby');
});

test('LoreContextPolicyEditor links invalid token field to rendered validation alert', () => {
  const invalidHtml = renderToStaticMarkup(
    createElement(LoreContextPolicyEditor, {
      value: { ...DEFAULT_LORE_CONTEXT, maxRetainedTokens: -5 },
      onChange: () => {},
      profileRevision: 1,
    })
  );
  assertInvalidControlsLinkedToRenderedIds(invalidHtml);
  expect(invalidHtml).toContain('role="alert"');

  const validHtml = renderToStaticMarkup(
    createElement(LoreContextPolicyEditor, {
      value: DEFAULT_LORE_CONTEXT,
      onChange: () => {},
      profileRevision: 1,
    })
  );
  expect(validHtml).not.toContain('aria-invalid');
  expect(validHtml).not.toContain('aria-describedby');
});

test('NativeWorkDocumentsPanel links empty document title to rendered FieldError', () => {
  const html = renderToStaticMarkup(
    createElement(NativeWorkDocumentsPanel, {
      work: {
        ...createEmptyNativeWork(),
        documents: [
          {
            id: 'doc_1',
            title: '   ',
            mode: 'on-demand',
            visibility: { kind: 'public' },
            textMd: '',
          },
        ],
      },
      entities: [],
      epistemics: [],
      disabled: false,
      onChangeWork: () => {},
    })
  );
  assertInvalidControlsLinkedToRenderedIds(html);
  expect(html).toContain('aria-live="polite"');
});

test('every JSX element setting aria-invalid in web/ also wires aria-describedby', () => {
  const files = sourceFiles(root, 'web').filter((file) => file.endsWith('.tsx'));
  const violations: string[] = [];

  for (const rel of files) {
    const file = join(root, rel);
    const source = readFileSync(file, 'utf8');
    if (!source.includes('aria-invalid')) continue;
    const ast = parseSource(source, file);
    walkAst(ast.program, (node) => {
      if (node.type !== 'JSXOpeningElement') return;
      const attributes = (node.attributes as AstNode[] | undefined) ?? [];
      let hasAriaInvalid = false;
      let hasAriaDescribedBy = false;
      for (const attr of attributes) {
        if (attr.type === 'JSXAttribute') {
          const nameNode = attr.name as AstNode | undefined;
          const attrName = nameNode?.type === 'JSXIdentifier' ? String(nameNode.name) : '';
          if (attrName === 'aria-invalid') hasAriaInvalid = true;
          if (attrName === 'aria-describedby') hasAriaDescribedBy = true;
        }
      }
      if (hasAriaInvalid && !hasAriaDescribedBy) {
        violations.push(rel);
      }
    });
  }

  expect(
    violations,
    'Every control setting aria-invalid directly must also provide aria-describedby (or spread useFormFieldIds().controlProps).'
  ).toEqual([]);
});
