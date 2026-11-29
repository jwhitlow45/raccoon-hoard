// From raccoon-vtt d2768be0258d shared/propertyTestutil.ts, its run settings
// only. Core keeps the same seed and variables, so a property fails alike in
// core's CI and in an app's. Paths in its comments are RaccoonVTT's.

import fc from "fast-check";

/**
 * The run settings every property test (`*.prop.test.ts`) shares. `pnpm
 * test` runs each property on one fixed seed, so a run is the same cases
 * every time and a failure in continuous integration reproduces on any
 * machine. FC_SEED picks other cases and FC_RUNS sets how many each
 * property tries, for a longer search by hand (docs/development.md).
 */
const DEFAULT_SEED = 20_261_101;

type Env = Readonly<Record<string, string | undefined>>;

function wholeNumber(env: Env, name: string, least: number): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  // A typo here would quietly run the defaults, or no cases at all, which reads as a search that found nothing.
  if (!Number.isSafeInteger(value) || value < least) {
    throw new Error(Number.isFinite(least) ? `${name} must be a whole number of at least ${least}, not "${raw}"` : `${name} must be a whole number, not "${raw}"`);
  }
  return value;
}

/** The seed every property runs on, and the run count that replaces each property's own, from FC_SEED and FC_RUNS. */
export function runSettings(env: Env): { seed: number; runs: number | undefined } {
  return { seed: wholeNumber(env, "FC_SEED", -Infinity) ?? DEFAULT_SEED, runs: wholeNumber(env, "FC_RUNS", 1) };
}

const { seed, runs } = runSettings(process.env);

/**
 * Checks a property over `numRuns` generated cases, or FC_RUNS of them. Each
 * property picks its own count, so the whole set stays a few seconds of the
 * unit suite. A failure prints the shrunk counterexample with its seed and path.
 */
export function holds<Ts>(property: fc.IProperty<Ts>, numRuns: number): void {
  fc.assert(property, { seed, numRuns: runs ?? numRuns });
}
