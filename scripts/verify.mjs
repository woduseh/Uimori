import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runBrowserVerification } from './browser-verification.mjs';
import { browserSpecs, readFeatureMap } from './feature-map.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const usage =
  'Usage: npm run verify -- <name>... | tests/<file>.spec.ts[:line[@title-key]]... [--grep <pattern>] [--visual] [--keep-output] [--workers <n>] [--shard <i/n>] [--repeat-each <n>]';
const fullRegression = 'all';
const engines = {
  'risu-native-samples': {
    script: 'scripts/verify-risu-native-samples.mjs',
    title: 'Private local CHARX acceptance; needs UIMORI_RISU_SAMPLE_ROOT',
  },
};
const runnerScripts = {
  'self-host': { script: 'scripts/verify-self-host.mjs', options: ['--grep'] },
};
const valueOptions = new Set(['--grep', '--workers', '--shard', '--repeat-each']);
const harnessOptions = new Set([...valueOptions, '--visual', '--keep-output']);
const minimumTimeout = 900_000;
const perFileTimeout = 60_000;
const fullTimeout = 3_600_000;

export function parseArguments(argv) {
  const firstOption = argv.findIndex((argument) => argument.startsWith('--'));
  const names = firstOption === -1 ? argv : argv.slice(0, firstOption);
  if (!names.length) throw new Error(usage);
  return { names, options: firstOption === -1 ? [] : argv.slice(firstOption) };
}

export function verificationNames(map) {
  const names = new Map([[fullRegression, { kind: 'all', title: 'Complete browser regression' }]]);
  const add = (name, kind, title) => {
    if (names.has(name))
      throw new Error(
        `Verification name ${name} is taken twice (${names.get(name).kind}, ${kind})`
      );
    names.set(name, { kind, title });
  };
  for (const [name, domain] of Object.entries(map.domains)) add(name, 'domain', domain.title);
  for (const [name, preset] of Object.entries(map.presets ?? {})) add(name, 'preset', preset.title);
  for (const [name, engine] of Object.entries(engines)) add(name, 'engine', engine.title);
  return names;
}

function describeNames(names) {
  return [...names]
    .map(([name, { kind, title }]) => `  ${name.padEnd(22)} ${kind.padEnd(7)} ${title}`)
    .join('\n');
}

function launchOf(map, entry, env) {
  const launch = {
    runner: 'browser-harness',
    providerFixture: false,
    ...map.defaults?.launch,
    ...entry.launch,
  };
  return {
    runner: launch.runner,
    providerFixture: launch.providerFixture,
    privateMaterials:
      launch.privateMaterials === true ||
      Boolean(launch.privateMaterialsEnv && env[launch.privateMaterialsEnv]),
    missingEnv: (launch.requiredEnv ?? []).filter((name) => !env[name]),
  };
}

function launchRuns(map, entries, { name, scope, grep, env, skipped }) {
  const groups = new Map();
  for (const entry of entries) {
    const launch = launchOf(map, entry, env);
    if (launch.missingEnv.length) {
      skipped.push({ file: entry.file, missingEnv: launch.missingEnv });
      continue;
    }
    const key = JSON.stringify([launch.runner, launch.privateMaterials, launch.providerFixture]);
    if (!groups.has(key)) groups.set(key, { launch, files: [] });
    groups.get(key).files.push(entry.file);
  }
  return [...groups.values()].map(({ launch, files }) =>
    launch.runner === 'browser-harness'
      ? {
          kind: 'harness',
          name: launch.privateMaterials ? `${name}-private` : name,
          scope,
          files,
          ...(grep ? { grep } : {}),
          providerFixture: launch.providerFixture,
          privateMaterials: launch.privateMaterials,
          timeout: Math.max(minimumTimeout, files.length * perFileTimeout),
        }
      : { kind: 'script', name: launch.runner, ...runnerScripts[launch.runner] }
  );
}

export function runOptions(run, options) {
  if (!run.options) return { kept: options, dropped: [] };
  const kept = [];
  const dropped = [];
  for (let index = 0; index < options.length; index++) {
    const option = options[index];
    const value = options[index + 1];
    const takesValue = valueOptions.has(option);
    const hasValue = Boolean(value) && !value.startsWith('--');
    const width = takesValue && hasValue ? 2 : 1;
    const accepted = !harnessOptions.has(option) || run.options.includes(option);
    (accepted || (takesValue && !hasValue) ? kept : dropped).push(
      ...options.slice(index, index + width)
    );
    index += width - 1;
  }
  return { kept, dropped };
}

const runName = (domains) => {
  const joined = domains.join('-');
  return joined.length <= 32 ? joined : `${domains.length}-domains`;
};

export function planVerification(map, requested, { env = process.env, label } = {}) {
  const names = verificationNames(map);
  const specs = browserSpecs(map);
  const selected = [
    ...new Set(requested.map((name) => name.replaceAll('\\', '/').replace(/^\.\//u, ''))),
  ];
  const skipped = [];
  // Only accept registered paths. Passing arbitrary Playwright regexes would lose
  // the per-spec fixture, private material and self-host launch requirements.
  if (selected.some((name) => name.startsWith('tests/'))) {
    const entries = selected.map((target) => {
      const file = target.replace(/:[1-9]\d*(?:@[0-9a-f]{12})?$/u, '');
      const entry = specs.get(file);
      if (!entry) throw new Error(`Expected a registered browser spec: ${target}\n${usage}`);
      const launch = launchOf(map, entry, env);
      if (target !== file && launch.runner !== 'browser-harness')
        throw new Error(`Use npm run verify -- ${launch.runner} --grep <pattern> for ${file}`);
      if (launch.missingEnv.length)
        throw new Error(`${file} requires ${launch.missingEnv.join(', ')}`);
      return { ...entry, file: target };
    });
    return {
      runs: launchRuns(map, entries, {
        name: label ?? 'focused',
        scope: selected.join(', '),
        env,
        skipped,
      }).map((run) => (run.kind === 'harness' ? { ...run, explicitTargets: true } : run)),
      skipped,
    };
  }
  const unknown = selected.filter((name) => !names.has(name));
  if (unknown.length)
    throw new Error(
      `Unknown verification name: ${unknown.join(', ')}\n${usage}\n\n${describeNames(names)}`
    );
  if (selected.includes(fullRegression) && selected.length > 1)
    throw new Error(`${fullRegression} already runs every spec; name it alone`);
  const domains = selected.filter((name) => names.get(name).kind === 'domain');
  const runs = launchRuns(
    map,
    domains.flatMap((name) => map.domains[name].specs),
    {
      name: label ?? runName(domains),
      scope: domains.map((name) => map.domains[name].title).join('; '),
      env,
      skipped,
    }
  );
  for (const name of selected) {
    const { kind } = names.get(name);
    if (kind === 'all')
      runs.push({
        kind: 'harness',
        name: 'browser',
        scope: 'Complete local synthetic browser regression',
        files: [],
        providerFixture: launchOf(map, {}, env).providerFixture,
        privateMaterials: false,
        timeout: fullTimeout,
      });
    else if (kind === 'engine') runs.push({ kind: 'script', name, script: engines[name].script });
    else if (kind === 'preset') {
      const preset = map.presets[name];
      runs.push(
        ...launchRuns(
          map,
          preset.specs.map((file) => specs.get(file)),
          { name, scope: preset.title, grep: preset.grep, env, skipped }
        )
      );
    }
  }
  return { runs, skipped };
}

function runScript(script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, script), ...args], {
      cwd: root,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code === 0));
  });
}

async function execute(run, options) {
  if (run.kind === 'script') {
    const { kept, dropped } = runOptions(run, options);
    if (dropped.length) console.log(`${run.name} ignores ${dropped.join(' ')}`);
    return runScript(run.script, kept);
  }
  const { kind: _kind, ...configuration } = run;
  process.argv = [...process.argv.slice(0, 2), ...options];
  const { summary } = await runBrowserVerification(configuration);
  return summary.status === 'PASS';
}

async function main(argv) {
  const map = readFeatureMap();
  const { names, options } = parseArguments(argv);
  const plan = planVerification(map, names);
  for (const { file, missingEnv } of plan.skipped)
    console.log(`SKIP ${file}: set ${missingEnv.join(', ')} to include it`);
  if (!plan.runs.length) throw new Error('Nothing left to run after skipping specs');
  for (const run of plan.runs) {
    if (!(await execute(run, options))) {
      process.exitCode = 1;
      return;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
