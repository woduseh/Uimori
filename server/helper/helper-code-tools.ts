import { indexCbsReferences } from '../../core/cbs-references.js';
import { DEFAULT_READ_FIT, type HelperReadFit } from './helper-read-fit.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { isNativeCreativeProgram } from '../../core/creative-preset.js';
import {
  isLegacyRisuContent,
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
import { declaredToggleVariables } from '../../core/risu-effective-controls.js';
import { nativeRisuVariableDefaults } from '../risu/risu-native-cbs.js';
import { clipText, splitsSurrogatePair, textPageEnd } from '../../core/text-pages.js';
import { HelperToolError } from '../app-errors.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import { readResource } from '../library/resource-service.js';
import {
  analyzeCbsText,
  cbsTextFindings,
  CODE_DIAGNOSIS_SECTIONS,
  codeDiagnosisReferenceInput,
  diagnoseRisuCode,
  PRESET_DIAGNOSIS_SECTIONS,
  textPosition,
  type CodeDiagnosisSection,
  type CodeDiagnosisTarget,
  type CodeFinding,
} from '../risu/risu-code-diagnosis.js';
import { NATIVE_RISU_REGEX_MODES, processNativeRisuText } from '../risu/risu-native-render.js';
import { nativeRisuDraftPreview, nativeRisuStartPreview } from '../risu/risu-native-preview.js';
import type { Store } from '../store.js';

const MAX_CBS_TEXT = 200_000;
const MAX_TRACE_TEXT = 20_000;
const LIST_CAP = 100;
const USES_CAP = 20;
const EXCERPT_CHARS = 160;
const STEP_CONTEXT = 120;
const PAGE_CHARS = 8000;
const NAME_CHARS = 200;
const VALUE_CHARS = 1000;

type Loaded = {
  kind: 'content' | 'prompt-preset';
  id: string;
  revision: number;
  title: string;
  root: string;
  document: Record<string, unknown>;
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
      document: native as unknown as Record<string, unknown>,
      target: { kind: 'content', native },
    };
  }
  if (args.kind === 'prompt-preset') {
    const saved = readResource(store, 'prompt-preset', id) as PromptPreset;
    const preset = isNativeCreativeProgram(saved.program)
      ? undefined
      : saved.program.nativeRisuPreset?.preset;
    if (!preset) throw new HelperToolError(400, 'NATIVE_RISU_PRESET_REQUIRED');
    return {
      kind: 'prompt-preset',
      id,
      revision: saved.revision,
      title: saved.title,
      root: '/program/nativeRisuPreset/preset',
      document: preset,
      target: { kind: 'prompt-preset', preset },
    };
  }
  throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'kind must be content or prompt-preset');
}

function pointer(root: unknown, path: string): unknown {
  if (path === '') return root;
  if (!path.startsWith('/')) return undefined;
  let value = root;
  for (const raw of path.slice(1).split('/')) {
    const part = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(value) && /^(0|[1-9]\d*)$/u.test(part)) value = value[Number(part)];
    else if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.hasOwn(value, part)
    )
      value = (value as Record<string, unknown>)[part];
    else return undefined;
  }
  return value;
}

const clipped = (value: string) => clipText(value, NAME_CHARS);

function excerpt(source: string, line: number) {
  const value = source.split('\n')[line - 1] ?? '';
  return value.length > EXCERPT_CHARS ? `${value.slice(0, EXCERPT_CHARS - 1)}…` : value;
}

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

export function checkCbs(
  store: Store,
  args: Record<string, unknown>,
  fits: HelperReadFit = DEFAULT_READ_FIT
) {
  fields(args, ['text', 'kind', 'id', 'path']);
  let source: Record<string, unknown>;
  let value: string;
  if (args.text !== undefined) {
    if (args.kind !== undefined || args.id !== undefined || args.path !== undefined)
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'pass text or kind, id and path, not both'
      );
    value = text(args.text, 'CBS text', MAX_CBS_TEXT, true);
    source = { text: true };
  } else {
    const loaded = loadTarget(store, args);
    const path = text(args.path, 'path', 1024);
    if (!path.startsWith(`${loaded.root}/`))
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', `path must start with ${loaded.root}/`);
    const field = pointer(loaded.document, path.slice(loaded.root.length));
    if (typeof field !== 'string')
      throw new HelperToolError(
        400,
        'CODE_FIELD_NOT_TEXT',
        'path must point at an existing string field'
      );
    if (field.length > MAX_CBS_TEXT) throw new HelperToolError(413, 'CODE_FIELD_TOO_LARGE');
    value = field;
    source = { kind: loaded.kind, id: loaded.id, revision: loaded.revision, path };
  }
  const analysis = analyzeCbsText(value);
  const findings = cbsTextFindings(value, '', analysis);
  const depth = (block: (typeof analysis.blocks)[number]) => {
    let level = 0;
    for (let parent = block.parent; parent !== null; parent = analysis.blocks[parent]!.parent)
      level++;
    return level;
  };
  const blocks = analysis.blocks.map((block) => {
    const opener = analysis.calls[block.opener]!;
    const closer = block.closer === null ? null : analysis.calls[block.closer]!;
    return {
      keyword: block.keyword,
      ...textPosition(value, opener.from),
      depth: depth(block),
      closed: closer !== null,
      ...(closer ? { closeLine: textPosition(value, closer.from).line } : {}),
      ...(block.elses.length ? { elses: block.elses.length } : {}),
    };
  });
  const variables = new Map<
    string,
    { scope: string; name: string; reads: number; writes: number; line: number }
  >();
  let dynamic = 0;
  for (const reference of analysis.references) {
    if (reference.dynamic) {
      dynamic++;
      continue;
    }
    const key = `${reference.scope}:${reference.name}`;
    const entry = variables.get(key) ?? {
      scope: reference.scope,
      name: reference.name,
      reads: 0,
      writes: 0,
      line: textPosition(value, reference.from).line,
    };
    if (reference.access === 'read') entry.reads++;
    else entry.writes++;
    variables.set(key, entry);
  }
  let cap = LIST_CAP;
  return bounded(
    () => ({
      source,
      length: value.length,
      lines: value.split('\n').length,
      calls: analysis.calls.length,
      totalDiagnostics: findings.length,
      diagnostics: findings.slice(0, cap).map(({ section: _s, path: _p, ...finding }) => ({
        ...finding,
        excerpt: excerpt(value, finding.line ?? 1),
      })),
      totalBlocks: blocks.length,
      blocks: blocks.slice(0, cap),
      totalVariables: variables.size,
      variables: [...variables.values()].slice(0, cap).map((entry) => ({
        ...entry,
        ...(entry.scope === 'global' && entry.name.startsWith('toggle_')
          ? { toggle: entry.name.slice('toggle_'.length) }
          : {}),
      })),
      dynamicReferences: dynamic,
    }),
    () => (cap > 5 ? ((cap = Math.floor(cap / 2)), true) : false),
    fits
  );
}

export function codeReferences(
  store: Store,
  args: Record<string, unknown>,
  fits: HelperReadFit = DEFAULT_READ_FIT
) {
  fields(args, ['kind', 'id', 'name', 'scope', 'offset', 'limit']);
  const loaded = loadTarget(store, args);
  const filter = args.name === undefined ? '' : text(args.name, 'name', 200).toLocaleLowerCase();
  if (args.scope !== undefined && !['chat', 'temp', 'global'].includes(String(args.scope)))
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'scope must be chat, temp or global');
  const index = indexCbsReferences(codeDiagnosisReferenceInput(loaded.target));
  const matches = (scope: string, name: string) =>
    (args.scope === undefined || args.scope === scope) &&
    (!filter || name.toLocaleLowerCase().includes(filter));
  const selected = index.variables.filter((entry) => matches(entry.scope, entry.name));
  const start = args.offset === undefined ? 0 : number(args.offset, 'offset', 0, selected.length);
  let limit = args.limit === undefined ? 20 : number(args.limit, 'limit', 1, 200);
  let usesCap = USES_CAP;
  const located = (path: string, from: number) => {
    const field = pointer(loaded.document, path);
    return typeof field === 'string' ? textPosition(field, from) : {};
  };
  const findings = index.findings.filter((finding) => matches(finding.scope, finding.name));
  return bounded(
    () => {
      const page = selected.slice(start, start + limit);
      const pageNames = new Set(page.map((entry) => `${entry.scope}:${entry.name}`));
      return {
        kind: loaded.kind,
        id: loaded.id,
        revision: loaded.revision,
        total: selected.length,
        variables: page.map((entry) => ({
          scope: entry.scope,
          name: clipped(entry.name),
          ...(entry.toggle === null ? {} : { toggle: clipped(entry.toggle) }),
          reads: entry.reads,
          writes: entry.writes,
          defined: entry.defined,
          totalUses: entry.uses.length,
          uses: entry.uses.slice(0, usesCap).map((use) => ({
            path: `${loaded.root}${use.path}`,
            ...located(use.path, use.range.from),
            access: use.access,
            origin: use.origin,
            ...(use.label ? { label: clipped(use.label) } : {}),
          })),
        })),
        totalFindings: findings.length,
        findings: findings
          .filter((finding) => pageNames.has(`${finding.scope}:${finding.name}`))
          .map((finding) => ({ ...finding, name: clipped(finding.name) })),
        dynamic: index.dynamic,
        nextOffset: start + page.length < selected.length ? start + page.length : null,
      };
    },
    () => {
      if (limit > 1) limit = Math.ceil(limit / 2);
      else if (usesCap > 1) usesCap = Math.ceil(usesCap / 2);
      else return false;
      return true;
    },
    fits
  );
}

export async function diagnoseCode(
  store: Store,
  args: Record<string, unknown>,
  fits: HelperReadFit,
  signal?: AbortSignal
) {
  fields(args, ['kind', 'id', 'sections', 'severity', 'offset', 'limit']);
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
              ? `/work/scripts/modules/${inspected.moduleId}`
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
              path: `/work/scripts/modules/${inspected.bundle.entry}`,
            });
          }
        }
      }
      for (const view of content.work.views ?? []) {
        if (view.renderMode === 'script' && !detectedHooks.includes('renderView')) {
          findings.push({
            section: 'views',
            severity: 'warning',
            code: 'VIEW_SCRIPT_RENDER_MISSING',
            message: `Custom view "${view.tag}" has renderMode="script" but work.scripts does not export renderView.`,
            path: `/work/views/${view.tag}`,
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

function change(before: string, after: string) {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  const from = Math.max(0, head - STEP_CONTEXT);
  const clip = (value: string, end: number) => {
    const to = Math.min(value.length, end + STEP_CONTEXT);
    const slice = value.slice(from, to);
    return `${from > 0 ? '…' : ''}${slice.length > 1200 ? `${slice.slice(0, 1199)}…` : slice}${to < value.length ? '…' : ''}`;
  };
  return {
    at: textPosition(before, head),
    before: clip(before, before.length - tail),
    after: clip(after, after.length - tail),
    lengths: [before.length, after.length],
  };
}

export async function traceCodeRegex(
  store: Store,
  args: Record<string, unknown>,
  fits: HelperReadFit,
  signal?: AbortSignal
) {
  fields(args, ['kind', 'id', 'stage', 'text', 'variables', 'toggles', 'userName', 'offset']);
  const loaded = loadTarget(store, args);
  const modes: readonly string[] = NATIVE_RISU_REGEX_MODES;
  if (!modes.includes(String(args.stage)))
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', `stage is ${modes.join(', ')}`);
  const stage = args.stage as (typeof NATIVE_RISU_REGEX_MODES)[number];
  const sample = text(args.text, 'sample text', MAX_TRACE_TEXT, true);
  const variables = stringRecord(args.variables, 'variables');
  const toggles = stringRecord(args.toggles, 'toggles');
  const userName = args.userName === undefined ? 'User' : text(args.userName, 'user name', 200);
  let native: RisuContentSource;
  let base: string;
  let raw: unknown[];
  let globals: Record<string, string>;
  let templateDefaultVariables: string | undefined;
  if (loaded.target.kind === 'content') {
    native = loaded.target.native;
    const sources = nativeRisuSources(native);
    base = `${loaded.root}${sources.regex.path}`;
    raw = Array.isArray(sources.regex.entries) ? sources.regex.entries : [];
    globals = declaredToggleVariables(sources.toggles.text, toggles);
  } else {
    const preset = loaded.target.preset;
    const key = preset.regex == null && preset.presetRegex != null ? 'presetRegex' : 'regex';
    raw = Array.isArray(preset[key]) ? (preset[key] as unknown[]) : [];
    base = `${loaded.root}/${key}`;
    native = { version: 1, card: {}, module: { regex: raw }, assets: [], sourceHash: '' };
    globals = declaredToggleVariables(
      typeof preset.customPromptTemplateToggle === 'string'
        ? preset.customPromptTemplateToggle
        : '',
      toggles
    );
    templateDefaultVariables =
      typeof preset.templateDefaultVariables === 'string' ? preset.templateDefaultVariables : '';
  }
  const entries = nativeRisuRegexEntries(native);
  const card = native.card;
  const result = await processNativeRisuText(
    {
      native,
      text: sample,
      mode: stage,
      trace: true,
      context: {
        variables,
        globalVariables: globals,
        messages: [],
        charName: typeof card.name === 'string' && card.name ? card.name : loaded.title,
        userName,
        displaying: stage === 'editdisplay',
        ...(templateDefaultVariables === undefined ? {} : { templateDefaultVariables }),
      },
    },
    signal
  );
  signal?.throwIfAborted();
  const script = regexScript(entries, base);
  const steps = (result.steps ?? []).map((step) => ({
    ...(step.script === null ? { cbs: true } : { script: script(step.script) }),
    ...change(step.before, step.after),
  }));
  const issues = evaluatorIssues(result.issues, script);
  const defaults = nativeRisuVariableDefaults(
    nativeRisuSources(native).defaultVariables.text,
    templateDefaultVariables
  );
  const original = { ...defaults, ...variables };
  const changed = Object.entries(result.variables).filter(
    ([key, value]) => !Object.hasOwn(original, key) || original[key] !== value
  );
  const start = args.offset === undefined ? 0 : number(args.offset, 'offset', 0, steps.length);
  let limit = 20;
  let output = 4000;
  let listCap = LIST_CAP;
  let valueChars = VALUE_CHARS;
  return bounded(
    () => {
      const page = steps.slice(start, start + limit);
      return {
        kind: loaded.kind,
        id: loaded.id,
        revision: loaded.revision,
        stage,
        scripts: raw.length,
        totalSteps: steps.length,
        steps: page,
        ...(result.stepsTruncated ? { stepsTruncated: true } : {}),
        nextOffset: start + page.length < steps.length ? start + page.length : null,
        totalIssues: issues.length,
        issues: issues.slice(0, listCap),
        result: {
          length: result.text.length,
          text: clipText(result.text, output),
        },
        totalChangedVariables: changed.length,
        changedVariables: Object.fromEntries(
          changed.slice(0, listCap).map(([key, value]) => [key, clipText(value, valueChars)])
        ),
      };
    },
    () => {
      if (limit > 1) limit = Math.ceil(limit / 2);
      else if (output > 200) output = Math.floor(output / 2);
      else if (listCap > 1) listCap = Math.ceil(listCap / 2);
      else if (valueChars > 100) valueChars = Math.floor(valueChars / 2);
      else if (listCap > 0) listCap = 0;
      else return false;
      return true;
    },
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
