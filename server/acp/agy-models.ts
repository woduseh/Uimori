import { ACP_THOUGHT_ORDER, formatAcpThoughtLabel, type AcpConfigOption } from '../../core/acp.js';
import { buildAcpEnvironment, ensureAcpWorkspace, type AcpPaths } from './acp-environment.js';
import { isAcpAuthError, resolveAcpExecutable } from './acp-process.js';
import { runNonInteractiveAgy, type AgyCommandRunResult } from './acp-quota.js';

const DEFAULT_MODELS_TIMEOUT_MS = 10_000;
const EFFORT_SUFFIX_RE = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/iu;
const EFFORT_PAREN_RE = /\s*\((?:none|minimal|low|medium|high|xhigh|extra|max)\)\s*$/iu;

export type AgyModelEntry = {
  id: string;
  name: string;
};

export type AcpModelsProbeResult = {
  authRequired: boolean;
  configOptions: AcpConfigOption[];
};

function sortEffortValues(levels: Iterable<string>): string[] {
  const unique = [...new Set(levels)];
  const order = (value: string) => {
    const idx = (ACP_THOUGHT_ORDER as readonly string[]).indexOf(value.toLowerCase());
    return idx >= 0 ? idx : ACP_THOUGHT_ORDER.length;
  };
  return unique.sort((a, b) => order(a) - order(b));
}

function splitAgyModelEntry(entry: AgyModelEntry): {
  baseId: string;
  baseName: string;
  effort: string | null;
} {
  const id = entry.id.trim();
  const name = entry.name.trim() || id;
  const match = EFFORT_SUFFIX_RE.exec(id);
  if (!match) return { baseId: id, baseName: name, effort: null };
  const baseId = match[1]!.trim();
  const effort = match[2]!.toLowerCase();
  const strippedName = name.replace(EFFORT_PAREN_RE, '').trim();
  return { baseId, baseName: strippedName || baseId, effort };
}

export function parseAgyModelEntries(
  entries: ReadonlyArray<AgyModelEntry>,
  currentModelId?: string | null
): AcpConfigOption[] {
  if (!entries.length) return [];
  const models = new Map<
    string,
    { id: string; name: string; defaultEffort: string | null; efforts: string[] }
  >();
  let currentBaseId: string | null = null;
  let currentEffort: string | null = null;
  if (currentModelId?.trim()) {
    const parsed = splitAgyModelEntry({ id: currentModelId.trim(), name: currentModelId.trim() });
    currentBaseId = parsed.baseId;
    currentEffort = parsed.effort;
  }

  for (const raw of entries) {
    const id = raw.id.trim();
    if (!id) continue;
    const { baseId, baseName, effort } = splitAgyModelEntry({ id, name: raw.name });
    let group = models.get(baseId);
    if (!group) {
      group = { id: baseId, name: baseName, defaultEffort: effort, efforts: [] };
      models.set(baseId, group);
    }
    if (effort && !group.efforts.includes(effort)) {
      group.efforts.push(effort);
    }
  }

  const ordered = [...models.values()];
  if (!ordered.length) return [];
  const defaultModelId =
    currentBaseId && models.has(currentBaseId) ? currentBaseId : ordered[0]!.id;

  const result: AcpConfigOption[] = [
    {
      id: 'model',
      name: '모델',
      category: 'model',
      currentValue: defaultModelId,
      options: ordered.map(({ id, name }) => ({ value: id, name })),
    },
  ];

  for (const model of ordered) {
    if (!model.efforts.length) continue;
    const sorted = sortEffortValues(model.efforts);
    const activeEffort =
      model.id === defaultModelId && currentEffort && sorted.includes(currentEffort)
        ? currentEffort
        : model.defaultEffort && sorted.includes(model.defaultEffort)
          ? model.defaultEffort
          : sorted[0]!;
    result.push({
      id: `thought_level:${model.id}`,
      category: 'thought_level',
      name: '사고 강도',
      currentValue: activeEffort,
      options: sorted.map((value) => ({ value, name: formatAcpThoughtLabel(value) })),
    });
  }
  return result;
}

export function parseAgyModelsOutput(stdout: string): AcpConfigOption[] {
  const entries: AgyModelEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const tab = line.indexOf('\t');
    const id = line.slice(0, tab).trim();
    const name = line.slice(tab + 1).trim();
    if (!id || /\s/u.test(id)) continue;
    entries.push({ id, name: name || id });
  }
  return parseAgyModelEntries(entries);
}

export function extractAgyAvailableModels(raw: unknown): AcpConfigOption[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.availableModels) ? obj.availableModels : [];
  const entries: AgyModelEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.modelId !== 'string' || !row.modelId.trim()) continue;
    entries.push({
      id: row.modelId.trim(),
      name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.modelId.trim(),
    });
  }
  const currentModelId = typeof obj.currentModelId === 'string' ? obj.currentModelId : null;
  return parseAgyModelEntries(entries, currentModelId);
}

function localizeThoughtOption(option: AcpConfigOption): AcpConfigOption {
  if (option.id !== 'thought_level' && option.category !== 'thought_level') return option;
  return {
    ...option,
    name: '사고 강도',
    options: option.options.map((choice) => ({
      ...choice,
      name: formatAcpThoughtLabel(choice.value, choice.name),
    })),
  };
}

export function mergeAgyConfigOptions(
  existing: AcpConfigOption[],
  liveConfigOptions: AcpConfigOption[],
  availableModelsRaw?: unknown
): AcpConfigOption[] {
  const fromCatalog = extractAgyAvailableModels(availableModelsRaw);
  const perModelThoughts = new Map<string, AcpConfigOption>();
  for (const source of [existing, fromCatalog]) {
    for (const option of source) {
      if (option.id.startsWith('thought_level:')) {
        perModelThoughts.set(option.id, localizeThoughtOption(option));
      }
    }
  }

  if (!liveConfigOptions.length) {
    return fromCatalog.length ? fromCatalog : existing;
  }

  const liveModel = liveConfigOptions.find(
    (option) => option.id === 'model' || option.category === 'model'
  );
  const liveThought = liveConfigOptions.find(
    (option) =>
      option.id === 'thought_level' ||
      (option.category === 'thought_level' && !option.id.startsWith('thought_level:'))
  );
  const activeModelId = liveModel?.currentValue?.trim() || null;

  if (perModelThoughts.size > 0 && activeModelId) {
    if (liveThought && liveThought.options.length > 0) {
      perModelThoughts.set(
        `thought_level:${activeModelId}`,
        localizeThoughtOption({
          ...liveThought,
          id: `thought_level:${activeModelId}`,
          category: 'thought_level',
        })
      );
    } else {
      perModelThoughts.delete(`thought_level:${activeModelId}`);
    }
  }

  const merged: AcpConfigOption[] = [];
  for (const option of liveConfigOptions) {
    if (option.id === 'thought_level' && perModelThoughts.size > 0) continue;
    if (option.id.startsWith('thought_level:')) {
      perModelThoughts.set(option.id, localizeThoughtOption(option));
      continue;
    }
    merged.push(localizeThoughtOption(option));
  }
  for (const option of perModelThoughts.values()) {
    merged.push(option);
  }
  return merged;
}

export function extractAgyAccountTier(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const agyMeta = (meta as Record<string, unknown>).antigravity;
  if (!agyMeta || typeof agyMeta !== 'object' || Array.isArray(agyMeta)) return null;
  const record = agyMeta as Record<string, unknown>;
  if (typeof record.accountTier === 'string' && record.accountTier.trim()) {
    return record.accountTier.trim();
  }
  if (typeof record.tier === 'string' && record.tier.trim()) {
    return record.tier.trim();
  }
  if (record.tier && typeof record.tier === 'object' && !Array.isArray(record.tier)) {
    const name = (record.tier as Record<string, unknown>).name;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return null;
}

export async function probeAgyModels(
  executable: string,
  paths: AcpPaths,
  options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    runCommand?: (
      command: string,
      args: string[],
      cwd: string,
      env: NodeJS.ProcessEnv
    ) => Promise<AgyCommandRunResult>;
  }
): Promise<AcpModelsProbeResult> {
  if (options?.signal?.aborted) return { authRequired: false, configOptions: [] };
  const resolved = resolveAcpExecutable(executable);
  if (!resolved.found) return { authRequired: false, configOptions: [] };
  ensureAcpWorkspace(paths);
  const env = buildAcpEnvironment(paths);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_MODELS_TIMEOUT_MS;
  const run = options?.runCommand
    ? (args: string[]) => options.runCommand!(resolved.command, args, paths.workDir, env)
    : (args: string[]) =>
        runNonInteractiveAgy(resolved.command, args, {
          cwd: paths.workDir,
          env,
          useShell: resolved.useShell,
          timeoutMs,
          signal: options?.signal,
        });

  const res = await run(['models']);
  const configOptions = res.code === 0 ? parseAgyModelsOutput(res.stdout) : [];
  if (!configOptions.length) {
    const combinedError = `${res.stderr}\n${res.stdout}`.trim();
    return {
      authRequired: isAcpAuthError(combinedError),
      configOptions: [],
    };
  }
  return { authRequired: false, configOptions };
}
