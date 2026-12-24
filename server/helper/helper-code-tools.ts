import type { HelperReadFit } from './helper-read-fit.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { formatJsonPointer } from '../../core/json-pointer.js';
import { isNativePromptProgram } from '../../core/creative-preset.js';
import {
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  type Content,
  type PromptPreset,
} from '../../core/product.js';
import {
  compileAndInspectWorkScripts,
  runWorkScriptRenderView,
} from '../work-scripts/work-script-runtime.js';
import { previewNativeWorkOpening } from '../library/package-start.js';
import {
  nativeRisuRegexEntries,
  nativeRisuSources,
  type RisuContentSource,
} from '../../core/risu-native.js';
import { clipText, splitsSurrogatePair, textPageEnd } from '../../core/text-pages.js';
import { HelperToolError } from '../app-errors.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import { readResource } from '../library/resource-service.js';
import {
  CODE_DIAGNOSIS_SECTIONS,
  diagnoseRisuCode,
  PRESET_DIAGNOSIS_SECTIONS,
  type CodeDiagnosisSection,
  type CodeDiagnosisTarget,
  type CodeFinding,
} from '../risu/risu-code-diagnosis.js';
import { nativeRisuDraftPreview, nativeRisuStartPreview } from '../risu/risu-native-preview.js';
import type { Store } from '../store.js';

const PAGE_CHARS = 8000;
const NAME_CHARS = 200;

type Loaded = {
  kind: 'content' | 'prompt-preset';
  id: string;
  revision: number;
  title: string;
  root: string;
  target: CodeDiagnosisTarget;
};

function loadTarget(store: Store, args: Record<string, unknown>): Loaded {
  const id = text(args.id, 'resource ID', 100);
  if (args.kind === 'content') {
    const content = readResource(store, 'content', id) as Content;
    const native = isLegacyRisuContent(content)
      ? (content.package as { nativeRisu?: RisuContentSource } | undefined)?.nativeRisu
      : undefined;
    if (!native)
      throw new HelperToolError(400, 'NATIVE_RISU_REQUIRED', 'this content has no Risu source');
    return {
      kind: 'content',
      id,
      revision: content.revision,
      title: content.title,
      root: '/package/nativeRisu',
      target: { kind: 'content', native },
    };
  }
  if (args.kind === 'prompt-preset') {
    const saved = readResource(store, 'prompt-preset', id) as PromptPreset;
    const preset = isNativePromptProgram(saved.program)
      ? undefined
      : saved.program.nativeRisuPreset?.preset;
    if (!preset) throw new HelperToolError(400, 'NATIVE_RISU_PRESET_REQUIRED');
    return {
      kind: 'prompt-preset',
      id,
      revision: saved.revision,
      title: saved.title,
      root: '/program/nativeRisuPreset/preset',
      target: { kind: 'prompt-preset', preset },
    };
  }
  throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'kind must be content or prompt-preset');
}

const clipped = (value: string) => clipText(value, NAME_CHARS);

function bounded<T>(build: () => T, shrink: () => boolean, fits: HelperReadFit): T {
  let result = build();
  while (!fits(result)) {
    if (!shrink()) throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'narrow the request');
    result = build();
  }
  return result;
}

function stringRecord(value: unknown, name: string): Record<string, string> {
  if (value === undefined) return {};
  const input = record(value);
  const result: Record<string, string> = Object.create(null);
  for (const [key, item] of Object.entries(input)) {
    if (typeof item !== 'string' || key.length > 200 || item.length > 10_000)
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', `${name} must map names to strings`);
    result[key] = item;
  }
  return result;
}

export async function diagnoseCode(
  store: Store,
  args: Record<string, unknown>,
  fits: HelperReadFit,
  signal?: AbortSignal
) {
  fields(args, ['kind', 'id', 'sections', 'severity', 'offset', 'limit']);
  if (args.kind === 'prompt-preset' && typeof args.id === 'string') {
    const saved = readResource(
      store,
      'prompt-preset',
      text(args.id, 'resource ID', 100)
    ) as PromptPreset;
    if (isNativePromptProgram(saved.program)) {
      return {
        kind: 'prompt-preset' as const,
        format: saved.program.kind,
        id: saved.id,
        revision: saved.revision,
        title: saved.title,
        controlsCount: saved.program.controls?.length ?? 0,
        counts: {},
        total: 0,
        findings: [],
        nextOffset: null,
      };
    }
  }
  if (args.kind === 'content' && typeof args.id === 'string') {
    const content = readResource(store, 'content', text(args.id, 'resource ID', 100)) as Content;
    if (isNativeWorkContent(content)) {
      const findings: {
        section: string;
        severity: 'error' | 'warning' | 'info';
        code: string;
        message: string;
        path: string;
      }[] = [];
      let detectedHooks: string[] = [];
      let detectedExports: string[] = [];
      let logs: string[] = [];
      const scripts = content.work.scripts;
      if (scripts?.modules.length) {
        const inspected = await compileAndInspectWorkScripts(scripts);
        logs = inspected.logs;
        if (!inspected.ok) {
          findings.push({
            section: 'scripts',
            severity: 'error',
            code: inspected.code,
            message: inspected.message,
            path: inspected.moduleId
              ? formatJsonPointer('work', 'scripts', 'modules', inspected.moduleId)
              : '/work/scripts',
          });
        } else {
          detectedHooks = inspected.hooks;
          detectedExports = inspected.exports;
          if (detectedHooks.length === 0) {
            findings.push({
              section: 'scripts',
              severity: 'warning',
              code: 'SCRIPT_NO_HOOKS_EXPORTED',
              message:
                'No recognized hook exported (expected any of onAction, onTurnCommitted, renderView, projectContext, renderOpening).',
              path: formatJsonPointer('work', 'scripts', 'modules', inspected.bundle.entry),
            });
          }
        }
      }
      for (const view of content.work.views ?? []) {
        if (!detectedHooks.includes('renderView')) {
          findings.push({
            section: 'views',
            severity: 'warning',
            code: 'VIEW_SCRIPT_RENDER_MISSING',
            message: `Custom view "${view.tag}" requires work.scripts to export renderView.`,
            path: formatJsonPointer('work', 'views', view.tag),
          });
        }
      }
      const ranks = ['info', 'warning', 'error'];
      const minimum = args.severity === undefined ? 0 : ranks.indexOf(String(args.severity));
      if (minimum < 0) {
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'severity is error, warning or info');
      }
      const shown = findings.filter((f) => ranks.indexOf(f.severity) >= minimum);
      const counts = {
        scripts: {
          error: findings.filter((f) => f.section === 'scripts' && f.severity === 'error').length,
          warning: findings.filter((f) => f.section === 'scripts' && f.severity === 'warning')
            .length,
          info: findings.filter((f) => f.section === 'scripts' && f.severity === 'info').length,
        },
        views: {
          error: findings.filter((f) => f.section === 'views' && f.severity === 'error').length,
          warning: findings.filter((f) => f.section === 'views' && f.severity === 'warning').length,
          info: findings.filter((f) => f.section === 'views' && f.severity === 'info').length,
        },
      };
      return {
        kind: 'content' as const,
        format: 'native-work-v1' as const,
        id: content.id,
        revision: content.revision,
        title: content.title,
        hooks: detectedHooks,
        exports: detectedExports,
        counts,
        total: shown.length,
        findings: shown,
        logs,
        nextOffset: null,
      };
    }
    if (isNativePersonaContent(content) || isNativeModuleContent(content)) {
      const inner = isNativePersonaContent(content) ? content.persona : content.module;
      return {
        kind: 'content' as const,
        format: content.format,
        id: content.id,
        revision: content.revision,
        title: content.title,
        documentsCount: inner.documents?.length ?? 0,
        imagesCount: inner.images.length,
        counts: {},
        total: 0,
        findings: [],
        nextOffset: null,
      };
    }
  }
  const loaded = loadTarget(store, args);
  const applicable: readonly CodeDiagnosisSection[] =
    loaded.kind === 'content' ? CODE_DIAGNOSIS_SECTIONS : PRESET_DIAGNOSIS_SECTIONS;
  let sections = applicable;
  if (args.sections !== undefined) {
    if (
      !Array.isArray(args.sections) ||
      !args.sections.length ||
      args.sections.some((section) => !CODE_DIAGNOSIS_SECTIONS.includes(section))
    )
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        `sections are ${CODE_DIAGNOSIS_SECTIONS.join(', ')}`
      );
    sections = applicable.filter((section) => (args.sections as unknown[]).includes(section));
  }
  const ranks = ['info', 'warning', 'error'];
  const minimum = args.severity === undefined ? 0 : ranks.indexOf(String(args.severity));
  if (minimum < 0)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'severity is error, warning or info');
  const all = await diagnoseRisuCode(loaded.target, sections, signal);
  const counts: Record<string, Record<CodeFinding['severity'], number>> = {};
  for (const section of sections) counts[section] = { error: 0, warning: 0, info: 0 };
  for (const finding of all) counts[finding.section]![finding.severity]++;
  const shown = all.filter((finding) => ranks.indexOf(finding.severity) >= minimum);
  const start = args.offset === undefined ? 0 : number(args.offset, 'offset', 0, shown.length);
  let limit = args.limit === undefined ? 50 : number(args.limit, 'limit', 1, 500);
  return bounded(
    () => {
      const page = shown.slice(start, start + limit);
      return {
        kind: loaded.kind,
        id: loaded.id,
        revision: loaded.revision,
        title: loaded.title,
        sections,
        counts,
        total: shown.length,
        findings: page.map((finding) => ({ ...finding, path: `${loaded.root}${finding.path}` })),
        nextOffset: start + page.length < shown.length ? start + page.length : null,
      };
    },
    () => (limit > 1 ? ((limit = Math.ceil(limit / 2)), true) : false),
    fits
  );
}

export async function previewCode(
  store: Store,
  args: Record<string, unknown>,
  signal?: AbortSignal
) {
  fields(args, [
    'id',
    'greeting',
    'openingId',
    'viewTag',
    'text',
    'toggles',
    'variables',
    'userName',
    'offset',
    'limit',
  ]);
  const id = text(args.id, 'bot ID', 100);
  if (args.text !== undefined && args.greeting !== undefined)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'pass greeting or text, not both');
  const content = readResource(store, 'content', id) as Content;
  if (isNativeWorkContent(content)) {
    const userName = args.userName === undefined ? 'User' : text(args.userName, 'user name', 200);
    const controls = args.toggles !== undefined ? stringRecord(args.toggles, 'toggles') : {};
    const state = args.variables !== undefined ? stringRecord(args.variables, 'variables') : {};
    if (args.viewTag !== undefined) {
      const viewTag = text(args.viewTag, 'view tag', 64);
      const viewDef = content.work.views?.find((v) => v.tag === viewTag);
      const rendered = await runWorkScriptRenderView(store, {
        content,
        tag: viewTag,
        placement: viewDef?.placement ?? 'block',
        workState: state,
        workControls: controls,
        userName,
        canChangeOpening: true,
        ...(args.text !== undefined
          ? {
              sceneText: text(args.text, 'text', 200_000),
              recentScenes: [{ sourceId: 'preview', text: text(args.text, 'text', 200_000) }],
            }
          : {}),
      });
      if (!rendered.ok) {
        return {
          id,
          revision: content.revision,
          format: 'native-work-v1' as const,
          viewTag,
          failure: `${rendered.code}: ${rendered.message}`,
          logs: rendered.logs,
        };
      }
      const html = rendered.html ?? '';
      return {
        id,
        revision: content.revision,
        format: 'native-work-v1' as const,
        viewTag,
        html,
        ...(rendered.css ? { css: rendered.css } : {}),
        totalChars: html.length,
        nextOffset: null,
        issues: [],
        logs: rendered.logs,
      };
    }
    const openingId =
      args.openingId !== undefined
        ? text(args.openingId, 'opening ID', 120)
        : content.work.openings[
            args.greeting === undefined ? 0 : number(args.greeting, 'greeting', 0, 10_000)
          ]?.id;
    if (!openingId) {
      throw new HelperToolError(404, 'GREETING_NOT_FOUND', 'no opening found for this work');
    }
    const preview = await previewNativeWorkOpening(store, {
      id,
      revision: content.revision,
      openingId,
      userName,
      workControls: controls,
      workState: state,
    });
    const html = preview.textMd;
    const start = args.offset === undefined ? 0 : number(args.offset, 'offset', 0, html.length);
    const limit = args.limit === undefined ? PAGE_CHARS : number(args.limit, 'limit', 1, 100_000);
    const end = textPageEnd(html, start, limit);
    return {
      id,
      revision: content.revision,
      format: 'native-work-v1' as const,
      openingId: preview.openingId,
      title: preview.title,
      usedScript: preview.usedScript,
      html: html.slice(start, end),
      offset: start,
      totalChars: html.length,
      nextOffset: end < html.length ? end : null,
      issues: preview.error ? [{ code: 'SCRIPT_ERROR', name: preview.error }] : [],
      logs: preview.logs,
    };
  }
  const native = isLegacyRisuContent(content)
    ? (content.package as { nativeRisu?: RisuContentSource } | undefined)?.nativeRisu
    : undefined;
  if (!native)
    throw new HelperToolError(400, 'NATIVE_RISU_REQUIRED', 'this content has no Risu source');
  const greeting = args.greeting === undefined ? 0 : number(args.greeting, 'greeting', 0, 10_000);
  const options = { toggleValues: stringRecord(args.toggles, 'toggles') };
  const userName = args.userName === undefined ? undefined : text(args.userName, 'user name', 200);
  let rendered: { html: string; issues: string[] } | { failure: string };
  if (args.text !== undefined) {
    rendered = await nativeRisuDraftPreview(
      store,
      id,
      {
        revision: content.revision,
        nativeRisu: native,
        text: text(args.text, 'first message', SOURCE_TEXT_MAX_CHARS, true),
        ...(userName === undefined ? {} : { userName }),
      },
      signal,
      options
    );
  } else {
    try {
      rendered = await nativeRisuStartPreview(
        store,
        id,
        {
          revision: content.revision,
          startId: `start-${greeting}`,
          ...(userName === undefined ? {} : { userName }),
        },
        signal,
        options
      );
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 404)
        throw new HelperToolError(404, 'GREETING_NOT_FOUND', 'no first message has this number');
      throw error;
    }
  }
  const base = {
    id,
    revision: content.revision,
    ...(args.text === undefined ? { greeting } : { replacement: true }),
  };
  if ('failure' in rendered) return { ...base, failure: rendered.failure };
  const html = rendered.html;
  const start = args.offset === undefined ? 0 : number(args.offset, 'offset', 0, html.length);
  const limit = args.limit === undefined ? PAGE_CHARS : number(args.limit, 'limit', 1, 100_000);
  if (splitsSurrogatePair(html, start))
    throw new HttpError(400, 'Text offset splits a Unicode character');
  const end = textPageEnd(html, start, limit);
  return {
    ...base,
    html: html.slice(start, end),
    offset: start,
    totalChars: html.length,
    nextOffset: end < html.length ? end : null,
    issues: evaluatorIssues(
      rendered.issues,
      regexScript(
        nativeRisuRegexEntries(native),
        `/package/nativeRisu${nativeRisuSources(native).regex.path}`
      )
    ),
  };
}

function regexScript(entries: ReturnType<typeof nativeRisuRegexEntries>, base: string) {
  return (index: number) => {
    const entry = entries[index];
    const comment = entry && typeof entry.script.comment === 'string' ? entry.script.comment : '';
    return entry
      ? {
          index: entry.index,
          path: `${base}/${entry.index}`,
          ...(comment ? { comment: clipped(comment) } : {}),
        }
      : { index };
  };
}

function evaluatorIssues(issues: string[], script: ReturnType<typeof regexScript>) {
  return issues.map((issue) => {
    const found = /^(regex|regex-command|asset):(.*)$/u.exec(issue);
    if (found?.[1] === 'asset') return { code: 'asset.missing', name: clipped(found[2]!) };
    return found && /^\d+$/u.test(found[2]!)
      ? {
          code: found[1] === 'regex' ? 'regex.failed' : 'regex.command-unsupported',
          script: script(Number(found[2])),
        }
      : /^[A-Z][A-Z0-9_]*$/u.test(issue)
        ? { code: issue }
        : { code: 'cbs.unsupported', name: clipped(issue) };
  });
}
