/** The keys that move the pick of one of a few, as a radio group's do (WAI-ARIA, Radio Group Pattern). */
const STEPS: Readonly<Record<string, 1 | -1>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/**
 * Where a key moves the pick, from place `at` of `count`, or null for a key
 * that is not one of the group's. An arrow goes around at either end.
 */
export function pickedByKey(key: string, at: number, count: number): number | null {
  if (count === 0) return null;
  const step = STEPS[key];
  return step === undefined ? null : (at + step + count) % count;
}
