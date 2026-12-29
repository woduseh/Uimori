import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export function readFeatureMap(directory = root) {
  return JSON.parse(readFileSync(path.join(directory, 'tests/feature-map.json'), 'utf8'));
}

export function browserSpecs(map) {
  return new Map(
    Object.values(map.domains).flatMap((domain) => domain.specs.map((entry) => [entry.file, entry]))
  );
}

const DOMAIN_PATH_HINTS = {
  chat: /^(?:web\/features\/(?:story|settings|workspace|reader)\/|server\/chat\/)|input-?suggestion|user-preferences/iu,
  illustration: /^(?:web\/features\/illustration|server\/illustration)\//u,
  providers: /^(?:web\/features\/providers|server\/providers)\//u,
  library: /^(?:web\/features\/library|server\/library)\//u,
  risu: /risu/iu,
  'story-ui': /story-ui/iu,
  narrative: /narrative|native-work|work-script|visuals|opening-gallery|entity-graph/iu,
  push: /push|^web\/(?:public\/sw\.js|lib\/pwa\.ts)$/iu,
  'self-host': /session-gate|network-policy|self-host/iu,
};

export function browserSourceDomains(files, map) {
  const sources = files.filter((file) =>
    /^(?:core|packages|server|web|tests\/fixtures)\//u.test(file)
  );
  return Object.keys(map.domains).filter((domain) =>
    sources.some((file) => DOMAIN_PATH_HINTS[domain]?.test(file))
  );
}

export function suggestedBrowserChecks(files, changedSpecs, map) {
  const targets = new Set(changedSpecs);
  for (const domain of browserSourceDomains(files, map)) {
    for (const spec of map.domains[domain].specs) targets.add(spec.file);
  }
  const runnable = [];
  let selfHost = false;
  for (const [file, spec] of browserSpecs(map)) {
    if (!targets.has(file)) continue;
    const launch = { ...map.defaults?.launch, ...spec.launch };
    if (launch.privateMaterials || launch.privateMaterialsEnv || launch.requiredEnv?.length)
      continue;
    if (launch.runner === 'self-host') selfHost = true;
    else if (!launch.runner || launch.runner === 'browser-harness') runnable.push(file);
  }
  return { runnable, selfHost };
}
