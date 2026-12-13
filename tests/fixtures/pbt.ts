import type fc from 'fast-check';

const DEFAULT_PBT_SEED = 20261213;

export function pbtOptions(defaultRuns = 80): fc.Parameters<unknown> {
  const seedEnv = process.env.UIMORI_PBT_SEED?.trim();
  const runsEnv = Number(process.env.UIMORI_PBT_RUNS);
  const numRuns = Number.isInteger(runsEnv) && runsEnv > 0 ? runsEnv : defaultRuns;
  if (seedEnv === 'random') return { numRuns };
  const parsedSeed = seedEnv ? Number(seedEnv) : Number.NaN;
  return {
    seed: Number.isInteger(parsedSeed) ? parsedSeed : DEFAULT_PBT_SEED,
    numRuns,
  };
}
