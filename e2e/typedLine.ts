import fc from "fast-check";

/**
 * A line of text as a plain list of letters, names and line breaks, and
 * what typing, composing and deleting do to it: the letters go in, or out,
 * at the place asked for and nothing else changes. The browser's tests hold
 * the editor to it (e2e/composing.e2e.ts).
 */

/** What stands on a letter: a page link by its handle, an outside link by its address, and bold. */
type Marks = { page?: string; web?: string; bold?: true };

/** One letter, one line break as "\n", or one name by its handle. A name and a line break hold no mark (D-261225-27). */
export type Unit = { is: string; name?: true } & Marks;

/** The handles of a line's links, both page links and both names. */
export type Handles = { one: string; two: string; mira: string; port: string };

const isText = (unit: Unit) => unit.name !== true && unit.is !== "\n";

export const letters = (text: string, marks: Marks = {}): Unit[] => [...text].map((is) => ({ is, ...marks }));

/** A unit as a body holds it, a name with the text `named` gives for its handle. */
export const nodeOf = (unit: Unit, named: (handle: string) => string): object =>
  unit.name
    ? { type: "pageMention", attrs: { link: unit.is, text: named(unit.is) } }
    : unit.is === "\n"
      ? { type: "hardBreak" }
      : { type: "text", text: unit.is, marks: [...(unit.bold ? [{ type: "bold" }] : []), ...(unit.page === undefined ? [] : [{ type: "pageLink", attrs: { link: unit.page } }]), ...(unit.web === undefined ? [] : [{ type: "link", attrs: { href: unit.web } }])] };

/** The link whose words stand on both sides of a place, with nothing between them there but its own words, names and line breaks. */
function linkAround(line: readonly Unit[], from: number, to: number): Pick<Marks, "page" | "web"> {
  const before = line.slice(0, from).findLast(isText);
  const after = line.slice(to).find(isText);
  const over = line.slice(from, to).filter(isText);
  for (const kind of ["page", "web"] as const) {
    const link = before?.[kind];
    if (link !== undefined && link === after?.[kind] && over.every((unit) => unit[kind] === link)) return { [kind]: link };
  }
  return {};
}

/**
 * What a letter put in over `from` to `to` takes. It is bold, and in an
 * outside link, as the first letter it goes over is, or the one before the
 * cursor, or at a line's start the one after it. It is in a page link only
 * with words of that link on both sides, or in place of some with more of
 * them right after.
 */
function marksOf(line: readonly Unit[], from: number, to: number): Marks {
  const lead = from < to ? line[from] : (line[from - 1] ?? line[from]);
  const next = from === to && from === 0 ? undefined : line[to];
  const around = linkAround(line, from, to);
  const kept: Marks = { ...(lead?.page !== undefined && lead.page === next?.page ? { page: lead.page } : {}), ...(lead?.web === undefined ? {} : { web: lead.web }) };
  return { ...(Object.keys(around).length > 0 ? around : kept), ...(lead?.bold ? { bold: true } : {}) };
}

/** The line with `text` typed over `from` to `to`, a letter at a time. A word an input method composes comes out the same. */
export function typed(line: readonly Unit[], from: number, to: number, text: string): Unit[] {
  let out = [...line];
  let end = to;
  [...text].forEach((is, i) => {
    out = [...out.slice(0, from + i), { is, ...marksOf(out, from + i, end) }, ...out.slice(end)];
    end = from + i + 1;
  });
  return out;
}

/** The line without what a **Backspace**, or a **Delete** with `back` false, takes: the selection, or what stands beside the cursor. */
export function deleted(line: readonly Unit[], from: number, to: number, back: boolean): Unit[] {
  const [start, end] = from < to ? [from, to] : back ? [from - 1, from] : [from, from + 1];
  return line.filter((_unit, i) => i < start || i >= end);
}

/** A line for a person to read: `[..]` a page link with its handle's first letter, `{..}` an outside link, `*..*` bold, `<..>` a name, `/` a line break. */
export function spelled(line: readonly Unit[]): string {
  let out = "";
  const markOf = (unit: Unit | undefined) => JSON.stringify([unit?.page, unit?.web, unit?.bold, unit !== undefined && isText(unit)]);
  for (let i = 0; i < line.length; ) {
    let end = i + 1;
    while (end < line.length && markOf(line[end]) === markOf(line[i]) && isText(line[i]!)) end++;
    const unit = line[i]!;
    const words = unit.name ? `<${unit.is.slice(0, 4)}>` : unit.is === "\n" ? "/" : line.slice(i, end).map((u) => u.is).join("");
    const bolded = unit.bold ? `*${words}*` : words;
    out += unit.page !== undefined ? `[${bolded}]${unit.page.slice(0, 4)}` : unit.web !== undefined ? `{${bolded}}` : bolded;
    i = end;
  }
  return out;
}

/** A word an input method composes, by what it shows key by key, and what it leaves. */
export type Composed = { shows: readonly string[]; leaves: string };

/**
 * No letter of these stands in a line `lines()` makes, or in another of
 * them, so each step's letters are its own. Every other one grows letter
 * by letter as on a phone, each state with the one before in it, which a
 * browser puts in another way than one that replaces it.
 */
export const WORDS: readonly Composed[] = [
  { shows: ["k", "か", "かな"], leaves: "仮名" },
  { shows: ["G", "GH", "GHI"], leaves: "GHI" },
  { shows: ["s", "そ", "そら"], leaves: "空" },
  { shows: ["N", "NO", "NOT"], leaves: "NOT" },
];
const TYPED: readonly string[] = ["XYZ", "PQR", "UVW", "KLM"];

/**
 * One thing a writer does: at which place, over how much of what follows
 * it, and what. `away` moves the cursor to one end of what was selected
 * first, so nothing is selected any more as the next key comes.
 */
export type Step = { at: number; over: number; away: "left" | "right" | null; does: "type" | "compose" | "compose and type" | "backspace" | "delete" };

/**
 * Whether the right arrow key takes the cursor further than the end of a
 * selection that ends there. From a letter before a line break with a name
 * or another break right after it, Chrome goes on over that break by
 * itself, where the writer sees the cursor and the next letter goes.
 */
const goesOverBreak = (line: readonly Unit[], end: number): boolean => isText(line[end - 1]!) && line[end]?.is === "\n" && end + 1 < line.length && !isText(line[end + 1]!);

/** What a step does to a line, the `nth` of its run, and how: what it selects and whether the cursor moves away from there, from where to where the keys then act, with which word composed, and with which letters typed after it. */
export function step(line: readonly Unit[], { at, over, away: moves, does }: Step, nth: number): { selected: { from: number; to: number }; away: Step["away"]; from: number; to: number; word: Composed | null; text: string; back: boolean; after: Unit[] } {
  const start = at % (line.length + 1);
  const selected = { from: start, to: Math.min(line.length, start + over) };
  const away = selected.from < selected.to && !(moves === "right" && goesOverBreak(line, selected.to)) ? moves : null;
  const from = away === "right" ? selected.to : selected.from;
  const to = away === "left" ? selected.from : selected.to;
  if (does === "backspace" || does === "delete") {
    // At the line's own end there is nothing of it to take, so the key is the other one.
    const back = from === to && (from === 0 || from === line.length) ? from > 0 : does === "backspace";
    return { selected, away, from, to, word: null, text: "", back, after: line.length === 0 ? [] : deleted(line, from, to, back) };
  }
  const word = does === "type" ? null : WORDS[nth % WORDS.length]!;
  const text = does === "compose" ? "" : TYPED[nth % TYPED.length]!;
  return { selected, away, from, to, word, text, back: false, after: typed(line, from, to, (word?.leaves ?? "") + text) };
}

/** Lines of plain words, words of two page links and an outside link, bold ones, names and line breaks. */
export function lines(handles: Handles, address: string): fc.Arbitrary<Unit[]> {
  const marks = fc.constantFrom<Marks>({}, {}, { page: handles.one }, { page: handles.one }, { page: handles.two }, { web: address });
  const words = fc.tuple(fc.string({ unit: fc.constantFrom("a", "b", "c", "d", "e", " "), minLength: 1, maxLength: 5 }), marks, fc.boolean()).map(([text, link, bold]) => letters(text, { ...link, ...(bold ? { bold: true } : {}) }));
  const others = fc.constantFrom<Unit[]>([{ is: handles.mira, name: true }], [{ is: handles.port, name: true }], [{ is: "\n" }]);
  return fc.array(fc.oneof({ weight: 3, arbitrary: words }, { weight: 2, arbitrary: others }), { minLength: 1, maxLength: 6 }).map((pieces) => pieces.flat());
}

/** Runs of what a writer does, half of them at a cursor and half over a selection, some of which the cursor leaves right before. */
export function steps(does: readonly Step["does"][]): fc.Arbitrary<Step[]> {
  const one = fc.record({ at: fc.nat(60), over: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 8 })), away: fc.constantFrom<Step["away"]>(null, null, "left", "right"), does: fc.constantFrom(...does) });
  return fc.array(one, { minLength: 1, maxLength: 4 });
}
