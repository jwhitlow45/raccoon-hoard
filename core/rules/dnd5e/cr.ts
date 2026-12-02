// From raccoon-vtt 0a4ede20ec70 shared/model.ts.
// No zod here, so a module that imports only these constants never loads zod.

/** Every challenge rating a stat block can print. */
export const CR_VALUES = ["0", "1/8", "1/4", "1/2", ...Array.from({ length: 30 }, (_, i) => String(i + 1))] as const;
