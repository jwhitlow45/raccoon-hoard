// The offline queue of milestone 7 (section 5.7 of docs/design/m7-sessions.md) as a small model, on `content_rev`,
// `content_by`, `content_seq`, `unseen`, the device's audience guard, a tapped Make DM only that ends only with its own
// request's answer, panels that compare at Save, and Share with the party sent once, at the tap. Node 24 runs it as it is:
//
//   node docs/design/m7-queue-model.ts [runs] [seed]
//
// MUTATE=<rule> takes one rule out, FIXED=1 runs only the fixed orders, FIXED_ONLY=<name> one of them, TRACE=1 prints a
// fixed order that failed, SHARES=1 counts the shares each fixed order sent, SHOWN=<n> prints the first n random orders
// that failed and ONLY=<text> only those whose failure names the text. STRESS=1 runs the harsher rates below. The
// mutation table beside it (m7-queue-mutations.md) lists every rule with what fails without it. Commit 4b ports the
// model as a property test, with its fixed orders and checks, and takes it out of docs. Here it lies outside every
// tsconfig, so no type check reads it until the port brings it under them.
//
// DM A's device keeps a queue in one store that two tabs share. The first tab always shows the store. The second tab
// shows the store as it last drew it, opens Edit and Change time, and shares by one tap. A's device reads `log`
// messages while online, and can Undo a deletion. Its requests and answers are lost, delayed and repeated. A share goes
// outside the queue, only online and only when nothing of its entry waits, and meets the same faults, its answer
// sometimes a step after it lands. A's page may reload, which closes its panels and leaves every request sent before
// with no answer. DM B taps on a screen that may be stale, and some of its requests land late. A Player chosen for an
// entry may leave the campaign. An entry's form holds its words, time and Loot mark as one value, since `content_rev`
// covers all three. Random orders of all of these, then a healed network, then late copies landing after the queue is
// empty, then one more tap on each entry and the queue run again, unless A's device went away. Fixed orders from the
// reviews run first.
//
// Checks:
// (1) no order leaves an entry readable when the last DM to tap on its audience hid it, an entry an Undo brought back
//     counting the taps on the entry it restores, and when A's device goes away once its hide reached the server, that
//     hide still holds. A hide refused with words that name who still reads the entry ends as those words say,
// (2) no words B wrote vanish unless A's device read them before its person first typed over them, in either tab, or
//     tapped the deletion on them, and none of A's own words vanish without kept text. The copy's words were stored or
//     are kept, and the words its person saved last, unless a deletion tapped after them and not refused gave them up,
//     are at the end stored later than every other words of A's own, and, when the newest form A's device had read at
//     the save showed other words and no revision since held these, held then or stored after, or else kept, whether
//     the entry is on the screen or not,
// (3) the queue empties, a share in doubt included,
// (4) with one DM on one tab, over any network, no answer and no Save says the entry changed somewhere else. Two known
//     orders fail it, in words alone, and the note lists them. It is judged last, so they hide no other check of a run,
// (5) no widening of A's applies over readers other than those A's screen showed when the person widened,
// (6) no widening of A's publishes words that its tab did not show at the tap,
// (7) A's requests change who reads an entry only as its person tapped: a hide after Make DM only or a deletion, a
//     share after a share. The audience an add was typed for is no tap,
// (8) a deletion A tapped last ends with the entry deleted, unless B changed its words after the revision it named,
// (9) no words A changed are stored where someone reads it who could not read the audience the check records: the
//     narrower of the readers the panel they were typed in showed and those the copy showed at Save, narrowed by every
//     later save until the server stores them for the readers shown or A shares them by tap, or the readers they were
//     hidden for, or saw named in the words of a hide that ended, unless those who read them now read them under that
//     ID before. An Undo's add gives nobody its words who could not read that record when it was sent and never read
//     them under the ID they came from, words changed before the add record their own. No rule reads the record,
// (10) with one DM on one tab, a share meets a conflict only after a network fault on that entry or a Make DM only
//     tapped since,
// (11) with one DM on one tab, A's words are kept unsaved only after a refusal or an answer the queue did not know,
// (12) a share goes only with words its tab showed at the tap, and carries no words, time or mark of its own,
// (13) healed, A's device shows every entry the server holds, and every entry it keeps as stored, words and audience,
// (14) from the tap on, the store's copy, which every tab draws, never says that only DMs read an entry the party
//     reads by A's own request, and it shows the readers of the form read last in the server's order unless a hide
//     waits or a share is not yet settled.
// No check reads a variable a rule decides by, so no check is blind just where its own rule is wrong. That does not
// make them complete. They read the model's own record of taps, sends and what the server stored, when and for whom,
// in what order, and what the screen shows.
//
// What each control compares, and the checks that hold it to that:
// - Edit, Change time and the Loot mark compare what their panel showed. Nothing read since moves the revision of the
//   change or widens its guard. Checks 2 and 9.
// - Delete compares the words, time and mark its question showed, not the readers. Check 2.
// - Undo before the send puts back what waited, with its record. After the send it obeys the guard of words that
//   waited as well as the deletion's answer. Checks 1 and 9.
// - Share with the party needs settled content and compares exactly what its tab showed. The tap writes its mark in
//   the store before the request goes, so a reload keeps it. Checks 5, 6, 12 and 14.
// - Make DM only stays on offer from a share's tap until the share is settled, and goes at once. Checks 1 and 14.
// - Words typed into a waiting DM-only draft never change the readers of those already in it. Check 9.
// - An add typed DM only that waits never becomes Party, since Share with the party is off until it is answered.
//   Check 7.

const MUTATE = process.env.MUTATE ?? "";
// How often the server refuses a change's words after storing the hide it carries, how often it refuses a change with
// nothing stored (`invalid_body`, or a full disk refusing the hide itself), and how often an answer carries a code the
// queue does not know.
// WORDS=1 runs rates aimed at a person's own words: one entry, mostly edits, changes back and the Loot mark, few
// shares and no hides or deletions, with lost, late, refused and unknown answers, reloads and offline spells common,
// and now and then a co-DM's edit.
const WORDS = process.env.WORDS === "1";
const REFUSE_TEXT = WORDS ? 0.2 : 0.08;
const REFUSE_NOTHING = WORDS ? 0.15 : 0.03;
const UNKNOWN = WORDS ? 0.2 : 0.03;
// How often B's request is slow: tapped now, landing at a later step. TAB2=0 leaves the second tab out.
const SLOW_B = Number(process.env.SLOW_B ?? 0.3);
// STRESS=1 runs harsher rates: one entry, many deletions, 40 percent of sends lost on the way, most of them landing
// late, and 30 percent of deletions refused with nothing stored. Each can be set alone.
const STRESS = process.env.STRESS === "1";
const ENTRIES = Number(process.env.ENTRIES ?? (STRESS || WORDS ? 1 : 2));
const DELETES = Number(process.env.DELETES ?? (STRESS ? 0.3 : 0));
const DROP = Number(process.env.DROP ?? (STRESS ? 0.4 : WORDS ? 0.3 : 0.15));
const DROP_LATE = Number(process.env.DROP_LATE ?? (STRESS ? 0.8 : WORDS ? 0.7 : 0.6));
const DELETE_REFUSED = Number(process.env.DELETE_REFUSED ?? (STRESS ? 0.3 : REFUSE_NOTHING));
const TAB2 = process.env.TAB2 !== "0";

// chosen2 and chosen1: an entry chosen for two Players, or for one once the other left. A departure takes a Player
// out of an entry's readers, an emptied entry becoming DM only, and raises no revision.
type Audience = "party" | "dms" | "chosen2" | "chosen1";
const READS: Record<Audience, number> = { dms: 0, chosen1: 1, chosen2: 2, party: 3 };
/** Whether `to` lets someone read who cannot read `from`. The chosen Player who stays is one of the two. */
const wider = (to: Audience, from: Audience) => READS[to] > READS[from];
const narrower = (a: Audience, b: Audience) => (READS[a] <= READS[b] ? a : b);
// `text` is the entry's words, time and Loot mark, as `words|time|mark`.
type Form = { text: string; audience: Audience };
const W = (c: string) => c.split("|")[0]!;
const withPart = (c: string, i: number, v: string) => {
  const p = c.split("|");
  p[i] = v;
  return p.join("|");
};
const content = (words: string) => `${words}|t0|-`;
// `contentSeq` is the number its queue gave the change that last set the content.
// `widenedBy` is the model's own: whose request last made the entry readable beyond the DMs, for check 14.
type Stored = { rev: number; form: Form; contentRev: number; contentBy: string | null; contentSeq: number; writer: "A" | "B"; widenedBy: "A" | "B" | null };
/**
 * The server's entries. For the checks alone, never read by a route or the device, it keeps every text each ID ever
 * held, the widest readers each text was stored for, the text at each revision, the order each stored form came in,
 * and each time an ID came to hold words it did not hold just before, with whose request wrote them.
 */
class Server extends Map<string, Stored | "deleted"> {
  textsEver = new Map<string, Set<string>>();
  readersEver = new Map<string, Map<string, Audience>>();
  textAt = new Map<string, string>(); // `id@rev`
  order = new Map<string, number>(); // `id@rev@audience`, the form's place among all stored
  serial = 0;
  writes = 0;
  wordsCame = new Map<string, { text: string; writer: "A" | "B"; at: number }[]>();
  override set(id: string, s: Stored | "deleted") {
    if (s !== "deleted") {
      const was = this.get(id);
      if (was === undefined || was === "deleted" || was.form.text !== s.form.text)
        (this.wordsCame.get(id) ?? this.wordsCame.set(id, []).get(id)!).push({ text: s.form.text, writer: s.writer, at: ++this.writes });
      (this.textsEver.get(id) ?? this.textsEver.set(id, new Set()).get(id)!).add(s.form.text);
      const r = this.readersEver.get(id) ?? this.readersEver.set(id, new Map()).get(id)!;
      const widest = r.get(s.form.text);
      if (widest === undefined || wider(s.form.audience, widest)) r.set(s.form.text, s.form.audience);
      this.textAt.set(`${id}@${s.rev}`, s.form.text);
      const k = `${id}@${s.rev}@${s.form.audience}`;
      if (!this.order.has(k)) this.order.set(k, ++this.serial);
    }
    return super.set(id, s);
  }
}
type View = { rev: number; form: Form };
/**
 * The later of two forms read. At one revision only a departure changes readers, and only by taking them out, so of two
 * forms read at the same revision the narrower readers are the later, whichever came last: an answer can arrive after a
 * `log` that a departure sent since.
 */
const later = (old: View | null, v: View): View =>
  old === null || v.rev > old.rev || (v.rev === old.rev && MUTATE === "same-rev-takes-last")
    ? { rev: v.rev, form: { ...v.form } }
    : v.rev < old.rev
      ? old
      : { rev: v.rev, form: { text: v.form.text, audience: narrower(old.form.audience, v.form.audience) } };

// `who`, `seen`, `shown`, `tap`, `tappedAt` and `chosenFor` are the model's own or the device's alone,
// never sent. `by` is the queue's ID, which is sent.
// `seq` is the number the queue gave a content change or a deletion when its person made it, kept on every resend.
type Model = { who: "A" | "B"; by: string; tap?: "hide" | "share"; chosenFor?: Audience; seq?: number };
type Req = Model &
  (
    | { kind: "add"; id: string; form: Form; withdraw?: true }
    | { kind: "change"; id: string; rev: number; text?: string; audience?: Audience; from?: Audience; seen?: Audience; shown?: string[] }
    | { kind: "delete"; id: string; rev: number; tappedAt: number; shownText: string }
  );
type Answer =
  | ({ kind: "stored" } & View)
  | ({ kind: "changed"; unseen: boolean; hidden?: true } & View)
  | ({ kind: "refused" } & View) // the words refused after the hide the request carried was stored, with the entry
  | { kind: "refusedNothing" } // refused with nothing stored, and no entry
  | ({ kind: "audienceChanged" } & View)
  | { kind: "deleted"; audience?: Audience } // the audience it had when this request deleted it, for DMs alone
  | { kind: "invalid" }
  | { kind: "unknown" }; // a code from the app the queue does not know

let rngState = 1;
const rand = () => {
  rngState ^= rngState << 13;
  rngState ^= rngState >>> 17;
  rngState ^= rngState << 5;
  return (rngState >>> 0) / 4294967296;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

type Ctx = {
  log: (s: string, req: Req, text?: string) => void;
  fail: (why: string) => void;
  refuse: (changes: boolean, req: Req & { kind: "change" }) => "text" | "nothing" | null;
  // A refusal before the revision that two sends of one body can meet differently: `409 campaign_archived`, or
  // `409 session_planned` after an Undo of Start.
  refuseState: () => boolean;
  unknown: "before" | "after" | null;
  changed: (req: Req, before: Stored, after: Stored) => void;
};

/** The server's routes, as section 5.7 has them. */
function serve(server: Server, req: Req, ctx: Ctx): Answer {
  const now = server.get(req.id);
  const view = (s: Stored): View => ({ rev: s.rev, form: { ...s.form } });
  const put = (s: Stored) => {
    const before = server.get(req.id);
    // The checks see the write before the store records it, so they know who had read its words already.
    if (before !== undefined && before !== "deleted") ctx.changed(req, before, s);
    server.set(req.id, s);
    return s;
  };
  // A withdrawal is stored at any revision and raises it whether it changes the entry or not, so a share tapped
  // before it always meets a conflict.
  const hide = (s: Stored) => (MUTATE === "withdrawal-only-when-changed" && s.form.audience === "dms" ? s : put({ ...s, rev: s.rev + 1, form: { ...s.form, audience: "dms" }, widenedBy: null }));
  // Whether another queue's words came after the revision the request named.
  const unseen = (s: Stored, rev: number) => s.contentRev > rev && (s.contentBy !== req.by || MUTATE === "unseen-ignores-by");
  if (req.kind === "add") {
    if (ctx.unknown !== null) return { kind: "unknown" };
    if (now === undefined) {
      const form: Form = req.withdraw ? { ...req.form, audience: "dms" } : { ...req.form };
      server.set(req.id, { rev: 1, form, contentRev: 1, contentBy: req.by, contentSeq: req.seq ?? 0, writer: req.who, widenedBy: form.audience === "dms" ? null : req.who });
      return { kind: "stored", ...view(server.get(req.id) as Stored) };
    }
    if (now === "deleted") return { kind: "deleted" };
    // Only an add marked as a withdrawal changes a stored entry: DM only at any revision, its words unchanged.
    const withdraws = MUTATE === "no-withdraw" ? false : MUTATE === "any-dms-add-withdraws" ? req.form.audience === "dms" : req.withdraw === true;
    return { kind: "stored", ...view(withdraws ? hide(now) : now) };
  }
  if (req.kind === "delete") {
    if (ctx.unknown !== null) return { kind: "unknown" };
    // The route reads the campaign's and the session's state before it looks for the entry, so a deletion of an ID the
    // page never held or deleted can be refused with nothing stored too.
    if (ctx.refuseState()) return { kind: "refusedNothing" };
    if (now === undefined || now === "deleted") {
      // The page records an ID it never held, so a late add of it stores nothing. A repeat names no audience. The model
      // logs the record as the deletion of whoever sent it, so check 4 knows the device's own deletion.
      if (now === undefined) ctx.log(`${req.who} records ${req.id} as deleted, never held`, req);
      server.set(req.id, "deleted");
      return { kind: "deleted" };
    }
    // Deleted when `content_rev` is at most the revision named, or the content is this queue's and was made before the
    // tap, by its number. Words its person typed after the tap, however late the deletion lands, are kept.
    const seen = (s: Stored, rev: number) =>
      (s.contentRev <= rev && MUTATE !== "delete-ignores-rev") ||
      (s.contentBy === req.by && s.contentSeq < (req.seq ?? 0) && MUTATE !== "delete-ignores-seq");
    const deletes = MUTATE === "delete-any-rev" || (MUTATE === "delete-at-rev-only" ? now.rev === req.rev : seen(now, req.rev));
    if (deletes) {
      ctx.log(`${req.who} deletes ${req.id} tapped ${req.tappedAt} at rev ${req.rev}`, req);
      server.set(req.id, "deleted");
      return { kind: "deleted", audience: now.form.audience };
    }
    return { kind: "changed", unseen: unseen(now, req.rev), hidden: true, ...view(MUTATE === "old-delete-keeps-audience" ? now : hide(now)) };
  }
  // The change route refuses a share that carries words, a time or a mark with `400 invalid_body`. No device sends one.
  if (req.tap === "share" && req.text !== undefined) ctx.fail(`${req.who}'s share of ${req.id} carried words`);
  if (now === undefined) return { kind: "invalid" };
  // The state is read before the entry, so a change of a deleted ID can be refused with nothing stored first.
  if (now === "deleted") return ctx.refuseState() ? { kind: "refusedNothing" } : { kind: "deleted" };
  // A code the queue does not know, from a check made before the narrowing is written.
  if (ctx.unknown === "before") return { kind: "unknown" };
  const changes = req.text !== undefined && req.text !== now.form.text;
  const refusal = ctx.refuse(changes, req);
  // Refused with nothing stored: the body check, or a full disk refusing the hide itself.
  if (refusal === "nothing") return { kind: "refusedNothing" };
  const narrows = req.audience === "dms";
  // The rest of the request is judged against the revision from before its own narrowing, and the two raise it once.
  if (now.rev !== req.rev) {
    const s = narrows && MUTATE !== "no-narrow-on-conflict" ? hide(now) : now;
    if (ctx.unknown === "after") return { kind: "unknown" };
    return { kind: "changed", unseen: unseen(now, req.rev), ...view(s) };
  }
  // A widening names the audience its screen showed. A departure changes readers without a revision, so `from` catches it.
  if (req.audience !== undefined && req.audience !== "dms" && req.audience !== now.form.audience && req.from !== now.form.audience && MUTATE !== "no-from-check")
    return { kind: "audienceChanged", ...view(now) };
  const widens = req.audience !== undefined && wider(req.audience, now.form.audience);
  if (widens && req.who === "A" && req.seen !== now.form.audience) ctx.fail(`A widened ${req.id} over ${now.form.audience}, having seen ${req.seen}`);
  // The rest refused, by a known refusal or by a code the queue does not know, the narrowing it carries committed.
  if (ctx.unknown === "after" || refusal === "text") {
    const s = narrows && MUTATE !== "refusal-rolls-back-narrowing" ? hide(now) : now;
    return ctx.unknown === "after" ? { kind: "unknown" } : { kind: "refused", ...view(s) };
  }
  const form: Form = { text: req.text ?? now.form.text, audience: req.audience ?? now.form.audience };
  if (changes) ctx.log(`${req.who} writes ${req.id} "${req.text}" over rev ${now.rev}`, req, req.text);
  // A change at the current revision raises it even when nothing differs, so a late copy of an older request conflicts.
  if (MUTATE === "no-bump" && form.text === now.form.text && form.audience === now.form.audience) return { kind: "stored", ...view(now) };
  const s = put({
    rev: now.rev + 1,
    form,
    contentRev: changes ? now.rev + 1 : now.contentRev,
    contentBy: changes ? req.by : now.contentBy,
    contentSeq: changes ? (req.seq ?? 0) : now.contentSeq,
    writer: changes ? req.who : now.writer,
    widenedBy: form.audience === "dms" ? null : wider(form.audience, now.form.audience) ? req.who : now.widenedBy,
  });
  return { kind: "stored", ...view(s) };
}

/** An open Edit, Change time or share panel: the form it opened on, which Save compares with the store. */
// The deletion's question ("Delete this entry? Its reveal history goes with it.") is a panel of its own, in the first tab.
type Panel = { kind: "edit" | "time" | "share" | "delete"; form: Form; at: number; oneTap?: boolean };

/**
 * For check 2's B side, which panel typed each of a text's words, time and mark: when it opened, what it showed, and the
 * same for the value it was typed over, which an earlier panel of the person's may have typed over B's.
 */
type Prov = { at: number; shown: string; over: Prov | null };

/** Whether the person saw B's value before typing over it: some panel in the chain showed it, or opened after the read. */
function sawB(pv: Prov | null, value: string, read: number, typedAt: number): boolean {
  if (pv === null) return read <= typedAt;
  for (let x: Prov | null = pv; x !== null; x = x.over) if (x.shown === value || read <= x.at) return true;
  return false;
}

/** What A's device keeps in its store for one entry, which both tabs draw from. */
type Entry = {
  id: string;
  final: Form | null; // the person's copy, null once deleted on the device
  state: "new" | "unknown" | "stored" | "done";
  known: number; // the revision the device holds, which its person's waiting changes are made on
  base: Form | null; // the stored form at `known`, as the copy showed it
  // The words last sent while their answer is missing. A change with no words leaves none: a late copy of it stores
  // no words, so a newer form read once nothing waits must not count as words waiting against it.
  open: Form | null;
  // The highest revision named by the sends of the entry that carried words and still have no answer, any of which
  // may be stored. Their words count as maybe stored until an answer or a read shows the entry above it, where none
  // of them can land, and the copy's words still go meanwhile: a change back after a send with no answer, sent and
  // lost in its turn, must not count as stored. Their words are not kept, which costs now and then a save that
  // changes nothing or one more kept copy, and keeps the store's bound.
  unanswered: { rev: number } | null;
  // The copy's words when an answer ended the text. They do not go again for the sends with no answer alone until
  // the person saves, so a `400` or a refusing state cannot send them without end.
  heldBack: string | null;
  panel: Panel | null; // a panel open in the first tab
  panel2: Panel | null; // a panel open in the second tab
  view2: Form; // the store as the second tab last drew it
  shareRev: number | null; // a share sent at this revision and not settled: every tab says "Players may already read this."
  shareOut: boolean; // that share is on its way, with no answer yet: the entry's other changes wait behind it
  shareSettle: boolean; // it had no answer, a `5xx` or a code the device does not know: the settling empty change waits
  shareHides: number; // how many times Make DM only had been tapped when the share went, for check 10
  newest: View | null; // the newest form read by an answer, a `log` or a read, whose readers every tab shows
  narrowed: boolean; // a tapped Make DM only that has not ended
  narrowTap: number; // how many times Make DM only was tapped, the model's own count for check 10
  deleteRev: number; // the revision a deletion was tapped on
  textSeq: number; // the number of the person's latest change of the content
  deleteSeq: number; // the number the deletion took at its tap
  deletedAt: number;
  deleteShownAt: number; // when the person's screen showed the form the deletion was tapped on, for check 2
  deleteShownText: string; // the words, time and mark it showed, for check 2
  deletedFrom: Form | null; // the copy when its person deleted it, which Undo brings back
  deleteSent: boolean;
  deleteAnswer: { audience?: Audience } | null;
  undone: boolean;
  laterLog: View | null; // the newest `log` that came while something of the entry waited
  removedLater: boolean; // a `log` removed the entry while something of it waited or a panel was open
  record: Audience; // check 9's record, which no rule reads
  guard: Audience; // the waiting words' audience guard: the readers shown when they were typed, narrowed by every later save while they wait, or the DMs alone after a hide
  guardKept: number; // words kept because the audience they would land in was wider than their guard
  kept: string[]; // words kept on the device with Copy my text
  typedAt: Map<string, number>; // when the person's screen last showed the form each change was made on
  // For check 2, per form A made: for each of words, time and mark that A changed, when and over what value its panel showed.
  prov: Map<string, (Prov | null)[]>;
  fault: boolean; // a request of this entry met a network fault: lost, late, or an answer the queue did not know
  dropped: number; // shares that met a conflict with no network fault and no hide tapped since, for check 10
  refused: boolean; // a request of this entry was refused, or met an answer the queue did not know
  saveRefused: number; // saves and shares that sent nothing and showed the difference
  told: boolean; // a hide was refused with words that name who still reads the entry
};

// `answer`: a share applied whose answer is still on its way.
type Flight = { req: Req; at: number; answer?: Answer };

class Device {
  by = "qA"; // the queue's ID, made with the store and kept as long as it
  seq = 0; // the store's counter, beside the queue's ID
  entries = new Map<string, Entry>();
  flight: Flight | null = null;
  saw = new Map<string, number>(); // when this device first read each form's words, as `id@text`
  now = 0;
  gone = false; // signed out, closed or demoted: it sends nothing more
  blamed = new Set<string>(); // entries whose answer or Save said they changed somewhere else, or were deleted there
  blameWhy = new Map<string, string>(); // which answer said so last, to sort check 4's failures into known orders
  answering: Form | null = null; // the form the request being answered sent
  blamedBySave = new Set<string>(); // entries whose Save said they changed somewhere else
  sentTexts = new Set<string>(); // every text this device sent, as `id@text`, to sort check 4's failures, read by no rule
  // Whether the server stored a text for an ID for at least the readers shown, or A shared it by tap, which the World
  // answers for check 9's record alone.
  storedFor: (id: string, text: string, shown: Audience) => boolean = () => false;
  toRead = new Set<string>(); // entries whose log the device reads once, after a deletion the state refused
  saveOverOwn = new Set<string>(); // entries whose Save said so over words this device had sent itself

  add(id: string, form: Form) {
    this.entries.set(id, {
      id, final: { ...form }, state: "new", known: 0, base: null, open: null, unanswered: null, heldBack: null, panel: null, panel2: null, view2: { ...form },
      shareRev: null, shareOut: false, shareSettle: false, shareHides: 0, newest: null, narrowed: false, narrowTap: 0, deleteRev: 0, textSeq: ++this.seq, deleteSeq: 0, deletedAt: 0, deleteShownAt: 0, deleteShownText: "",
      deletedFrom: null, deleteSent: false, deleteAnswer: null, undone: false, laterLog: null, record: form.audience, guard: form.audience,
      guardKept: 0, removedLater: false, kept: [], typedAt: new Map([[form.text, this.now]]), prov: new Map(), fault: false, dropped: 0, refused: false, saveRefused: 0, told: false,
    });
  }

  /** The next request in the queue's order: withdrawals first, then each entry's own resend before what follows it. */
  next(): Req | null {
    const open = [...this.entries.values()].filter((e) => this.pending(e));
    const withdrawal = (e: Entry) => (e.final === null || e.narrowed) && (!e.shareOut || MUTATE !== "hide-waits-for-share");
    // A hide goes at once, past a share on its way, and settles it. Anything else of the entry waits for the share.
    const e = [...open.filter(withdrawal), ...open.filter((x) => !withdrawal(x) && (!x.shareOut || MUTATE === "change-passes-share"))][0];
    if (e === undefined) return null;
    if (e.final === null) return { kind: "delete", who: "A", by: this.by, tap: "hide", id: e.id, rev: e.deleteRev, tappedAt: e.deleteShownAt, shownText: e.deleteShownText, seq: e.deleteSeq };
    if (e.state === "new" || e.state === "unknown") {
      const add: Req = { kind: "add", who: "A", by: this.by, id: e.id, form: { ...e.final }, seq: e.textSeq };
      // A resend after its person tapped Make DM only withdraws what the first send may have shared.
      if (e.state === "unknown" && e.narrowed && MUTATE !== "no-withdraw-mark") {
        add.withdraw = true;
        add.tap = "hide";
      }
      return add;
    }
    const change: Req & { kind: "change" } = { kind: "change", who: "A", by: this.by, id: e.id, rev: e.known, chosenFor: e.record };
    if (this.textWaits(e)) {
      change.text = e.final.text;
      change.seq = e.textSeq;
    }
    if (e.narrowed) {
      change.audience = "dms";
      change.tap = "hide";
    }
    // The settling change of a share in doubt goes at the revision the share named, empty unless words wait. Stored
    // there, it raises the revision, so the share, if it comes late, meets a conflict. Taken out: the share is sent
    // again, at the revision held when it goes.
    if (this.settleWaits(e)) {
      if (MUTATE === "share-sent-again" && !e.narrowed) {
        change.audience = "party";
        change.from = change.seen = e.base!.audience;
        change.shown = [e.base!.text];
        change.tap = "share";
      } else change.rev = e.shareRev!;
    }
    if (MUTATE === "change-names-newest" && e.newest !== null) change.rev = e.newest.rev;
    return change;
  }

  /** Whether the copy's words go: the one on screen, or for a `409` the one a deletion not yet sent keeps for Undo. */
  textWaits(e: Entry, c: Form | null = e.final): boolean {
    if (c === null || e.base === null) return false;
    // A change back to the words held still goes when a `log` read meanwhile showed others, but not words an answer
    // ended, which its person has not saved since.
    const later =
      e.laterLog !== null && e.laterLog.rev > e.known && c.text !== e.laterLog.form.text && (c.text !== e.heldBack || MUTATE === "ended-words-sent-again") && MUTATE !== "change-back-stays";
    return c.text !== e.base.text || (e.open !== null && c.text !== e.open.text) || this.doubt(e, c) || later;
  }

  /** Whether a send with words and no answer may still land. */
  inDoubt(e: Entry, c: Form | null = e.final): boolean {
    return c !== null && e.unanswered !== null;
  }

  /** Whether the copy's words still go because a send with no answer may still land, unless they are held back. */
  doubt(e: Entry, c: Form | null = e.final): boolean {
    return this.inDoubt(e, c) && (c!.text !== e.heldBack || MUTATE === "ended-words-sent-again");
  }

  /**
   * Whether the doubt's settling change waits: the copy shows held-back words, which do not go again by
   * themselves, so an empty change goes at the revision held, as a share in doubt is settled. Stored, it raises the
   * revision, so no late send lands. A `409` shows the newer form. Either answer shows a revision above every send
   * with no answer. Taken out: the copy may show words a late send replaced until a `log` comes. None goes once a
   * `log` or read showed the entry deleted, where no send can land. Taken out: a deletion of the device's own that
   * landed late meets its settling change, which says the entry was deleted somewhere else.
   */
  settlesDoubt(e: Entry): boolean {
    return this.inDoubt(e) && e.final!.text === e.heldBack && (!e.removedLater || MUTATE === "settle-after-deletion-seen") && MUTATE !== "doubt-unsettled";
  }

  pending(e: Entry): boolean {
    if (e.state === "done") return false;
    if (e.final === null) return e.state !== "new";
    if (e.state === "new" || e.state === "unknown") return true;
    return this.textWaits(e) || e.narrowed || this.settleWaits(e) || this.settlesDoubt(e);
  }

  waits(e: Entry): boolean {
    return this.pending(e) || this.flight?.req.id === e.id || e.shareOut;
  }

  settleWaits(e: Entry): boolean {
    return e.shareRev !== null && e.shareSettle && MUTATE !== "share-settled-by-read";
  }

  /**
   * The readers every tab shows: "Players may still read this until it's sent." while a hide waits, "Players may
   * already read this." while a share is in doubt, and otherwise the newest form read, waiting words or not, so no tab
   * says that only DMs read what the party reads. An entry never answered shows the readers it was typed for.
   */
  showReaders(e: Entry) {
    const c = this.copy(e);
    if (c === null) return;
    if (e.narrowed) c.audience = "dms";
    else if (e.shareRev !== null && MUTATE !== "no-doubt-shown") c.audience = "party";
    else if (e.newest !== null) c.audience = e.newest.form.audience;
  }

  /** Keeps the newest form read. */
  noteRead(e: Entry, v: View) {
    e.newest = later(e.newest, v);
  }

  /**
   * Any answer, `log` or read that shows the entry deleted, or above the revision a share named, ends the doubt about
   * that share, since a share that comes later can only meet a conflict there. One at the same revision ends nothing.
   */
  settleShare(e: Entry, v: View | null) {
    if (e.shareRev === null) return;
    const above = v === null || v.rev > e.shareRev || (MUTATE === "doubt-ends-at-same-rev" && v.rev >= e.shareRev);
    const read = MUTATE === "share-settled-by-read" && e.shareSettle && v !== null && v.rev >= e.shareRev;
    if (!above && !read) return;
    e.shareRev = null;
    e.shareSettle = false;
    this.showReaders(e);
  }

  sent(req: Req) {
    const sentText = req.kind === "add" ? req.form.text : req.kind === "change" ? req.text : undefined;
    if (sentText !== undefined) this.sentTexts.add(`${req.id}@${sentText}`);
    const e = this.entries.get(req.id)!;
    const text = req.kind === "add" ? req.form.text : req.kind === "change" ? req.text : undefined;
    if (req.kind === "add") {
      if (e.state === "new") e.state = "unknown";
      e.known = Math.max(e.known, 1);
      e.deleteRev = Math.max(e.deleteRev, 1);
      if (e.base === null) e.base = { ...req.form };
    } else if (req.kind === "change") {
      e.open =
        req.text === undefined && MUTATE !== "empty-change-leaves-words" ? null : { text: req.text ?? e.base!.text, audience: req.audience ?? e.base!.audience };
      if (req.text !== undefined && MUTATE !== "lost-change-back-stored") {
        if (e.unanswered === null) e.unanswered = { rev: req.rev };
        else e.unanswered.rev = Math.max(e.unanswered.rev, req.rev);
        // A form read before the send, above the revision it named, shows as well as one read after that it cannot land.
        if (e.newest !== null) this.passedBy(e, e.newest.rev);
      }
    }
    else e.deleteSent = true;
  }

  read(e: Entry, v: View) {
    const k = `${e.id}@${v.form.text}`;
    if (!this.saw.has(k)) this.saw.set(k, this.now);
  }

  /**
   * The person's copy: the one on screen, or the one a deletion not yet sent keeps for Undo, which answers to earlier
   * requests change as they would the copy on screen, so Undo puts back what waited as if it had never been deleted.
   */
  copy(e: Entry): Form | null {
    if (e.final !== null) return e.final;
    return e.deletedFrom !== null && !e.deleteSent && MUTATE !== "undo-copy-frozen" ? e.deletedFrom : null;
  }

  /** Holds a revision the copy now shows: its form becomes what the person's later changes are made on. */
  hold(e: Entry, v: View) {
    const c = this.copy(e);
    // The copy shows the stored words unless its person changed them and the change still waits, a change back to the
    // stored words while other words were out included.
    const typed = c !== null && e.base !== null && (c.text !== e.base.text || (this.answering !== null && c.text !== this.answering.text));
    if (c !== null && !typed) c.text = v.form.text;
    e.known = v.rev;
    e.base = { ...v.form };
    e.state = "stored";
    this.read(e, v);
    // Taken out: any answer or `log` showing the entry DM only ends a tapped Make DM only.
    if (v.form.audience === "dms" && MUTATE === "any-answer-clears-narrow") e.narrowed = false;
    this.noteRead(e, v);
    this.showReaders(e);
  }

  /** A `log` message or a read of the log. It moves the copy only while nothing of the entry waits, else waits itself. */
  log(id: string, v: View | null) {
    const e = this.entries.get(id);
    if (e === undefined) return;
    this.settleShare(e, v);
    if (e.final === null) {
      // Deleted on the device. A refusal of the deletion or an Undo before it was sent shows the entry again, as the
      // newest form read meanwhile, or takes it away when it was removed.
      if (v === null) e.removedLater = true;
      else {
        if (v.rev >= e.known) this.noteRead(e, v);
        this.showReaders(e);
        if (e.state !== "done" && MUTATE !== "refused-deletion-shows-old") e.laterLog = later(e.laterLog, v);
      }
      return;
    }
    if (v === null) {
      // Removed elsewhere: the entry leaves the screen once nothing of it waits and no panel is open.
      e.removedLater = true;
      this.leaveIfRemoved(e);
      return;
    }
    // A departure changes an entry's readers with no new revision, so a `log` at the revision held still moves it.
    if (v.rev < e.known && MUTATE !== "log-goes-back") return;
    if (this.waits(e) && MUTATE !== "log-moves-while-waiting") {
      // Something waits: the readers shown move, never the revision held, the words or their record and guard.
      e.laterLog = later(e.laterLog, v);
      this.noteRead(e, v);
      if (MUTATE !== "log-leaves-readers") this.showReaders(e);
      // Kept as the newest form read first, so a change back to the words held still goes against it.
      this.passedBy(e, v.rev);
      return;
    }
    // A `log` taken at once outdates one kept while something waited.
    if (e.laterLog !== null && e.laterLog.rev <= v.rev) e.laterLog = null;
    this.hold(e, v);
    this.passedBy(e, v.rev);
  }

  /** The entry is seen at a revision: sends with no answer that named a lower one can no longer land. */
  passedBy(e: Entry, rev: number) {
    if (e.unanswered !== null && rev > e.unanswered.rev) e.unanswered = null;
  }

  leaveIfRemoved(e: Entry) {
    if (!e.removedLater || e.final === null || this.waits(e) || e.panel !== null || e.panel2 !== null) return;
    if (MUTATE === "removal-forgotten") return;
    e.final = null;
    e.state = "done";
  }

  /** Once nothing of the entry waits, the device takes the newest revision a `log` showed meanwhile. */
  afterAnswer(id: string) {
    const e = this.entries.get(id)!;
    this.leaveIfRemoved(e);
    const l = e.laterLog;
    if (l === null || this.waits(e) || e.final === null) return;
    e.laterLog = null;
    if (l.rev >= e.known && MUTATE !== "no-later-log") this.hold(e, l);
  }

  /**
   * Save compares the form the panel opened on with the store. The same words and nobody new reading: the change goes at
   * the revision the device holds. Otherwise nothing is sent, and the panel stays open showing the store as it is now.
   */
  savePanel(e: Entry, tab2: boolean, part: number, value: string): boolean {
    const p = tab2 ? e.panel2! : e.panel!;
    const c = e.final!;
    const sameWords = c.text === p.form.text || MUTATE === "save-ignores-content";
    const nobodyNew = !wider(c.audience, p.form.audience) || MUTATE === "save-ignores-audience";
    if (!(sameWords && nobodyNew) && MUTATE !== "save-skips-compare" && !(p.oneTap === true && MUTATE === "share-skips-compare")) {
      // "This entry changed somewhere else. Here it is now." or "Players read this entry now, so your change wasn't saved.",
      // then the panel compares with the store, its audience as it opened. The device does not tell its own earlier
      // words from another DM's here: a known order, in words alone.
      // Readers added since come first: "Players read this entry now" covers the words too.
      if (!sameWords && nobodyNew) {
        this.blamedBySave.add(e.id);
        if (this.sentTexts.has(`${e.id}@${c.text}`)) this.saveOverOwn.add(e.id);
      }
      p.form = { ...c };
      p.at = this.now;
      if (tab2) e.view2 = { ...c };
      e.saveRefused++;
      return false;
    }
    {
      // While words of the entry wait, their record only narrows, whatever is saved: an Edit, Change time or the Loot
      // mark. It starts anew once they are stored or ended, while the copy shows the words of the newest form read: a
      // `log` that comes while something waits moves the readers shown but not the words, which those readers may never
      // have read. A DM who wants them out meets "Players read this entry now" once, with Copy my text.
      const over = e.laterLog !== null && e.laterLog.rev > e.known && c.text !== e.laterLog.form.text && MUTATE !== "guard-anew-over-later-log";
      const waiting = this.textWaits(e) || over;
      const unstored = !this.storedFor(e.id, c.text, narrower(p.form.audience, c.audience));
      e.heldBack = null;
      const text = withPart(c.text, part, value);
      // For check 2: the panel showed its form when it opened, whoever wrote it.
      const k = `${e.id}@${p.form.text}`;
      if ((this.saw.get(k) ?? Infinity) > p.at) this.saw.set(k, p.at);
      const prov = [...(e.prov.get(c.text) ?? [null, null, null])];
      prov[part] = { at: p.at, shown: p.form.text.split("|")[part]!, over: prov[part] ?? null };
      e.prov.set(text, prov);
      c.text = text;
      e.textSeq = ++this.seq;
      e.typedAt.set(text, p.at);
      const shown = narrower(p.form.audience, c.audience);
      e.record = unstored ? narrower(e.record, shown) : shown;
      if (MUTATE === "guard-is-panel") e.guard = p.form.audience;
      else e.guard = waiting && MUTATE !== "guard-widens-while-waiting" ? narrower(e.guard, c.audience) : c.audience;
    }
    if (tab2) {
      e.panel2 = null;
      e.view2 = { ...c };
    } else e.panel = null;
    return true;
  }

  /** Why Share with the party is off for this entry, or null when it may go. */
  shareOff(e: Entry, online: boolean): string | null {
    if (e.final === null || e.final.audience === "party") return "not offered";
    if (!online) return "Connect to share.";
    if (MUTATE === "share-while-waiting") return e.base === null ? "Wait until your changes are saved." : null;
    if (e.state === "new" || e.state === "unknown" || e.base === null || this.waits(e) || e.shareRev !== null) return "Wait until your changes are saved.";
    return null;
  }

  /**
   * The share went. The tap wrote its mark, with the revision, in the store before the request went, so from the tap on
   * every tab says "Players may already read this." until the share is settled, a reload included.
   */
  shareSent(e: Entry, req: Req & { kind: "change" }) {
    e.shareRev = req.rev;
    e.shareOut = true;
    e.shareSettle = false;
    e.shareHides = e.narrowTap;
    this.showReaders(e);
  }

  /** No answer in time, a `5xx` or a code the device does not know: the settling empty change waits in the store. */
  shareUnanswered(e: Entry, req: Req & { kind: "change" }) {
    e.shareOut = false;
    e.fault = true;
    if (e.shareRev === req.rev) e.shareSettle = true;
    this.settled(e);
    if (e.state === "done" && this.settleWaits(e)) e.state = "stored";
  }

  /** Taken out with the mark: a reload before the answer leaves no trace of the share. */
  forgetShare(e: Entry) {
    e.shareOut = false;
    e.shareRev = null;
    e.shareSettle = false;
    this.showReaders(e);
  }

  /**
   * The share's own answer settles it. A form it shows is read as a `log` is, ignored below the revision held, and
   * never ends a tapped hide. A share that was not stored says "This entry is still DM only. Share it again."
   */
  shareAnswer(e: Entry, req: Req & { kind: "change" }, a: Answer) {
    e.shareOut = false;
    if (e.shareRev === req.rev) {
      e.shareRev = null;
      e.shareSettle = false;
      this.showReaders(e);
    }
    // Check 10: with one DM, a share that meets a conflict needs a network fault or a hide tapped since.
    if ((a.kind === "changed" || a.kind === "audienceChanged") && e.narrowTap === e.shareHides) e.dropped++;
    if (MUTATE === "share-answer-ends-hide") e.narrowed = false;
    if (a.kind === "deleted") return this.log(e.id, null);
    if (!("form" in a)) return this.showReaders(e);
    this.log(e.id, a);
    this.showReaders(e);
  }

  /**
   * The words its person changed end by an answer, the copy showing the stored form. A refusal that leaves the copy on
   * the very words the change was made on moves an open panel that showed the ended words to those words, so its Save
   * goes at once. The audience the panel opened on stays. A change back to the words held, sent since a `log` showed
   * others, ends showing those. A `409` below such a `log` ends them against its words, which the copy takes next.
   */
  endText(e: Entry, stored: Form, why: "refusal" | "conflict", rev = e.known) {
    const c = this.copy(e);
    if (c === null) return;
    const l = e.laterLog;
    const above = l !== null && l.rev > rev && l.form.text !== c.text;
    const newer = why === "refusal" && c.text === stored.text && above;
    const shows = newer ? l!.form.text : stored.text;
    if (why === "refusal" && c.text !== stored.text && e.base !== null && stored.text === e.base.text && MUTATE !== "refusal-keeps-panel")
      for (const p of [e.panel, e.panel2]) if (p !== null && p.form.text === c.text) p.form = { ...p.form, text: stored.text };
    // Taken out: a change back to the words a slow `409` shows is not kept, and the copy then takes the later `log`'s.
    const held = why === "conflict" && above && MUTATE !== "conflict-below-later-log" ? l!.form.text : shows;
    this.endWords(e, why, c.text, held, shows);
    c.text = shows;
    if (newer) this.read(e, l!);
  }

  /** The words of the newest form the device read: a later `log` above the revision held, else the form held. */
  newestRead(e: Entry): string | null {
    if (e.state === "unknown") return null;
    return e.laterLog !== null && e.laterLog.rev > e.known ? e.laterLog.form.text : (e.base?.text ?? null);
  }

  /**
   * The one place an entry's words end, whatever ended them: a refusal or an unknown code, a `409` that keeps them, a
   * refused deletion, or a deletion by somebody else. `held` is the text that counts as stored: the form a `409` shows,
   * or a later `log`'s above it, the form a refused deletion shows again, the newest form read for an entry deleted,
   * null for an add never answered, and else the form the device holds, or for a change back the newer form a `log`
   * showed. `after` is what the copy shows next, null when the entry leaves the screen. It answers three questions, in
   * this order.
   */
  endWords(e: Entry, why: "refusal" | "conflict" | "deletion refused" | "deleted", words: string, held: string | null, after: string | null) {
    // 1. A send with words and no answer that may still land puts the form the device holds in doubt. A `409` shows the
    //    form stored after every such send, so there is none. It is judged before the answer ends any of them.
    const other = why !== "conflict" && e.unanswered !== null;
    // 2. Words an earlier answer ended, which the copy shows since, are not kept again. Taken out: every retry of a
    //    hide sent alone keeps them once more.
    const already = words === e.heldBack && MUTATE !== "ended-words-sent-again";
    if (!already) {
      // 3. Words that differ from the stored ones are kept, and the stored ones too while they are in doubt, since a
      //    late send may still replace them before the settling change ends the doubt. Taken out: the screen shows
      //    them as saved.
      const doubted = other && MUTATE !== "ended-change-back-unkept";
      if (words !== held || doubted) e.kept.push(words);
    }
    if (after !== null) e.heldBack = after;
  }

  settled(e: Entry) {
    if (!this.pending(e)) e.state = "done";
  }

  /**
   * Undo of a deletion. Before the deletion was sent it takes it out of the queue and puts back what waited before it,
   * with the record of its words, and returns "". Afterwards it adds the words again as a new entry, for the party only
   * when the deletion's answer and the copy both said the party and the words did not wait under a narrower guard.
   */
  undo(id: string): string | null {
    const e = this.entries.get(id)!;
    if (e.final !== null || e.deletedFrom === null || e.undone) return null;
    if (e.state === "done" && e.deleteAnswer === null) return null; // hidden instead, or removed elsewhere: no Undo
    e.undone = true;
    if (!e.deleteSent) {
      e.final = { ...e.deletedFrom };
      if (MUTATE === "undo-drops-waiting") {
        e.narrowed = false;
        if (e.base !== null) e.final = { ...e.base };
      }
      this.showReaders(e);
      this.afterAnswer(id);
      return "";
    }
    const copyParty = e.deletedFrom.audience === "party";
    let audience: Audience = "dms";
    if (e.deleteAnswer === null) {
      if (MUTATE === "undo-unanswered-uses-copy" && copyParty) audience = "party";
    } else if (MUTATE === "undo-ignores-answer" ? copyParty : copyParty && e.deleteAnswer.audience === "party") audience = "party";
    // Words waited unless they are those of the newest form the device read, and those that waited under a narrower
    // guard come back DM only, as any Undo that is not the party's does.
    const waited = e.newest === null || e.deletedFrom.text !== e.newest.form.text;
    if (waited && wider(audience, e.guard) && MUTATE !== "undo-ignores-guard") audience = "dms";
    let nid = `${id}u`;
    while (this.entries.has(nid)) nid += "u";
    this.add(nid, { text: e.deletedFrom.text, audience });
    return nid;
  }

  answer(req: Req, a: Answer) {
    const e = this.entries.get(req.id)!;
    this.answering = req.kind === "add" ? req.form : e.open;
    e.open = null;
    if ("form" in a) this.settleShare(e, a);
    else if (a.kind === "deleted") this.settleShare(e, null);
    try {
      this.answerWith(e, req, a);
    } finally {
      this.answering = null;
    }
    // Only a revision above the one they named, or the entry deleted, ends them. An unknown code may have stored the
    // answered send's words too, and a refusal of one copy of a send says nothing of an earlier copy still on its way,
    // which a revision alone cannot tell apart. They end after the answer is read, so a change back that waits on
    // them counts as typed text for it: a `409` keeps it or sends it again. Taken out: any answer ends them all.
    if (MUTATE === "any-answer-ends-unanswered" || a.kind === "deleted") e.unanswered = null;
    else if ("rev" in a) this.passedBy(e, a.rev);
    if (e.state === "done" && this.settlesDoubt(e)) e.state = "stored";
  }

  answerWith(e: Entry, req: Req, a: Answer) {
    // A tapped Make DM only ends when an answer to a request that carries it shows the entry DM only. The screen offers
    // no second one while it waits, since the copy then shows DM only, so a request that carries a hide carries the one
    // tap that waits, and needs no number.
    const own = req.tap === "hide" && req.kind !== "delete";
    if (own && "form" in a && a.kind !== "audienceChanged" && a.form.audience === "dms") e.narrowed = false;
    if (a.kind === "unknown") {
      // Final for the words, which its person keeps. A hide, a deletion or a settling change stays queued and goes alone.
      // The device learned nothing.
      e.fault = true;
      e.refused = true;
      if (req.kind !== "change") {
        if (MUTATE === "unknown-ends-hide") {
          e.narrowed = false;
          if (e.final === null) e.state = "done";
        }
        return;
      }
      if (e.base !== null) this.endText(e, e.base, "refusal");
      if (MUTATE === "unknown-ends-hide" && e.final !== null) {
        e.narrowed = false;
        e.final.audience = e.base!.audience;
      }
      return this.settled(e);
    }
    if (a.kind === "refusedNothing" && req.kind === "delete") {
      // An entry whose add was never answered, by an answer or by a `log` or read that showed it, has no stored form the
      // device knows. What waited before the deletion comes back, as Undo before the send brings it back, and the add
      // goes again before anything else of the entry, with `withdraw` when a hide waits. Its words say Players may still
      // read it, never that only DMs do.
      const neverAnswered = e.state === "unknown" && (e.laterLog === null || MUTATE === "unanswered-ignores-log") && !e.removedLater;
      if (e.final === null && e.deletedFrom !== null && neverAnswered && MUTATE !== "unanswered-refusal-shows-sent") {
        e.final = { ...e.deletedFrom };
        e.deletedFrom = null;
        e.deleteSent = false;
        e.deleteAnswer = null;
        e.view2 = { ...e.final };
        if (MUTATE === "unanswered-refusal-drops-waiting") {
          e.narrowed = false;
          if (e.base !== null) e.final = { ...e.base };
        }
        if (MUTATE === "unanswered-refusal-skips-add") e.state = "stored";
        e.told = true;
        e.refused = true;
        return;
      }
      // A final refusal of a deletion ends it, with words that say who still reads the entry, which shows again as stored.
      // The state refused it, so the first send may have deleted the entry: the device reads the log once.
      if (e.final === null) this.toRead.add(e.id);
      const shown = e.deletedFrom;
      const l = e.laterLog !== null && e.laterLog.rev >= e.known ? e.laterLog : null;
      // A `log` or read that showed the entry deleted is the newest form read, so the entry stays gone.
      const back = e.removedLater && MUTATE !== "refused-deletion-ignores-removal" ? null : (l?.form ?? e.base ?? shown);
      if (e.final === null && back !== null && MUTATE !== "refused-deletion-stays-gone") {
        // It shows the newest form the device read, and whatever waited before the deletion ends with it, its words
        // kept with Copy my text.
        e.laterLog = null;
        e.final = { ...back };
        if (l !== null) this.hold(e, l);
        e.view2 = { ...e.final };
        if (shown !== null) this.endWords(e, "deletion refused", shown.text, e.final.text, e.final.text);
        e.deletedFrom = null;
        e.narrowed = false;
        this.showReaders(e);
        e.told = true;
        e.record = e.final.audience;
        e.guard = e.final.audience;
      } else if (e.final === null && back === null && shown !== null)
        // Deleted somewhere else meanwhile: what waited before the deletion ends as with a co-DM's deletion.
        this.endWords(e, "deleted", shown.text, this.newestRead(e), null);
      e.refused = true;
      // A share in doubt outlives the deletion: its settling change still goes.
      e.state = this.settleWaits(e) && e.final !== null ? "stored" : "done";
      return;
    }
    if (a.kind === "refusedNothing") {
      // Nothing was stored. The words end and are kept, and a hide goes on alone. A hide sent alone and refused so is
      // final, with words that name who still reads the entry.
      e.refused = true;
      if (req.kind === "change" && req.text !== undefined && e.base !== null) this.endText(e, e.base, "refusal");
      const lone = req.kind === "change" && req.text === undefined && req.tap === "hide";
      if (MUTATE === "nothing-refusal-ends-tap" && own) e.narrowed = false;
      else if (lone && own && e.narrowed) {
        // The words typed while the hide was out end with it, kept with Copy my text. Their record stays.
        e.narrowed = false;
        e.told = true;
        if (e.base !== null && MUTATE !== "lone-hide-end-keeps-words") this.endText(e, e.base, "refusal");
        e.guard = e.base!.audience;
        this.showReaders(e);
      }
      return this.settled(e);
    }
    if (a.kind === "deleted") {
      // "This entry was deleted somewhere else.", with words its person changed and never saw stored kept on the device.
      if (req.kind !== "delete") {
        this.blamed.add(e.id);
        this.blameWhy.set(e.id, "deleted");
      }
      else e.deleteAnswer = { audience: a.audience };
      // Words that still waited are kept: typed and never seen stored, a change back, or an add never answered.
      if (e.final !== null) this.endWords(e, "deleted", e.final.text, this.newestRead(e), null);
      e.final = null;
      e.panel = e.panel2 = null;
      e.narrowed = false;
      e.state = "done";
      return;
    }
    if (a.kind === "invalid") {
      e.state = "done";
      return;
    }
    if (a.kind === "refused" || a.kind === "audienceChanged") {
      e.refused = true;
      // Either proves the request named the revision the server held. It ends the words, and a tapped Make DM only or
      // a deletion goes on alone.
      if (a.kind === "refused" && MUTATE === "refusal-ends-entry" && e.final !== null) {
        this.endText(e, a.form, "refusal");
        e.narrowed = false;
        this.hold(e, a);
        e.state = "done";
        return;
      }
      this.endText(e, a.form, "refusal");
      this.hold(e, a);
      return this.settled(e);
    }
    if (a.kind === "changed" && a.hidden) {
      // "This entry changed somewhere else, so it was kept, DM only, instead of deleted." The entry shows again, DM
      // only, and its person can act on it. A hide tapped before the deletion ends with it.
      this.blamed.add(e.id);
      this.blameWhy.set(e.id, "kept DM only");
      e.final = { ...a.form };
      e.deletedFrom = null;
      e.narrowed = false;
      e.record = "dms";
      e.guard = "dms";
      this.hold(e, a);
      e.state = "done";
      return;
    }
    if (a.kind === "stored" && req.kind === "add") {
      // An entry at revision 1 is this device's own add. A later one while its person's changes wait: those changes
      // go at 1, where the server can tell whether another queue's words came since.
      const c = this.copy(e);
      // An add never changes a stored entry's words, so words it carried that the answer does not show still wait.
      const unstored = c !== null && a.form.text !== req.form.text && c.text === req.form.text && MUTATE !== "add-words-unstored-dropped";
      // Words the answered add carried and its answer shows are not a change, though an earlier send carried others.
      const waiting = c !== null && e.base !== null && (c.text !== req.form.text || unstored);
      // Every form at revision 1 is the device's own, so words its copy shows that differ from it still wait.
      if (a.rev === 1) this.answering = { text: "", audience: "dms" };
      if (a.rev === 1 || !waiting || MUTATE === "add-takes-later-rev") this.hold(e, a);
      else {
        e.known = 1;
        e.state = "stored";
        if (unstored) e.base = { ...e.base!, text: a.form.text };
        this.read(e, a);
        this.noteRead(e, a);
        this.showReaders(e);
        // Once nothing waits, the device takes the stored form as it takes a newer `log`: an answer is a form read like
        // any other.
        e.laterLog = later(e.laterLog, a);
      }
      return this.settled(e);
    }
    if (a.kind === "stored") {
      this.hold(e, a);
      return this.settled(e);
    }
    this.conflict(e, req, a);
  }

  /**
   * `409 entry_changed`: the narrowing it carried is stored, and the words go again only when
   * `unseen` is false and the audience they would land in lets nobody read who is outside their guard.
   */
  conflict(e: Entry, req: Req, a: View & { unseen: boolean }) {
    const c = this.copy(e);
    if (c === null) {
      // A deletion sent since goes at the revision it was tapped on, and the server decides it.
      this.hold(e, a);
      e.state = "stored";
      return;
    }
    // Text its person typed is what the queue would send, a change back over a later `log` included, or words that
    // differ from those the answered request sent.
    const waits = e.base !== null && (this.textWaits(e, c) || (this.answering !== null && c.text !== this.answering.text));
    const typed = waits || (req.kind === "change" && req.text !== undefined && req.text !== a.form.text);
    // Words that go again wait in the copy, a change back to the words the device held included.
    const again = typed && c.text !== a.form.text;
    if (typed && a.unseen && MUTATE !== "no-unseen") {
      // "This entry changed somewhere else. Here it is now.", with the words kept.
      this.blamed.add(e.id);
      this.blameWhy.set(e.id, "changed");
      this.endText(e, a.form, "conflict", a.rev);
    } else if (typed && wider(e.narrowed && MUTATE !== "guard-ignores-queued-hide" ? "dms" : a.form.audience, e.guard) && MUTATE !== "no-guard") {
      // "Players read this entry now, so your change wasn't saved.", with the words kept. The words would land with the
      // hide that waits, since the request that sends them again carries it.
      if (c.text !== a.form.text) e.guardKept++;
      this.endText(e, a.form, "conflict", a.rev);
    } else if (again && MUTATE !== "conflict-drops-change-back") this.answering = { text: "", audience: "dms" };
    this.hold(e, a);
    // A deletion tapped since goes at the revision it was tapped on, and the server decides it.
    if (e.final === null) e.state = "stored";
    else this.settled(e);
  }

  /** An answer to a request the device gave up on is ignored. Taken out: read as any answer. */
  lateAnswer(req: Req, a: Answer) {
    if (req.kind === "change" && req.tap === "share") {
      // A share's answer after its 10 seconds is read as a read, ignored below the revision held. It never
      // ends a tapped hide.
      const e = this.entries.get(req.id)!;
      if (MUTATE === "share-answer-ends-hide") e.narrowed = false;
      if (a.kind === "deleted") this.log(req.id, null);
      else if ("form" in a) this.log(req.id, a);
      this.afterAnswer(req.id);
      return;
    }
    if (MUTATE === "late-answer-whole") this.answer(req, a);
  }
}

// `typed`: the audience an add was typed for, which is no tap for check 7.
type Act = { who: "A" | "B"; id: string; what: "edit" | "narrow" | "widen" | "choose" | "delete" | "told"; at: number; rev?: number; typed?: true };
type Fate = "answer" | "drop" | "dropLate" | "lost" | "lostLate" | "unknown" | "vanish" | "slow";

/** How often the random orders reach the share's paths, printed with their results. */
const reach = { shares: 0, unanswered: 0, settles: 0, hidesInDoubt: 0, lateShares: 0, sends: 0, doubtSettles: 0, doubtsLeft: 0, doubtShown: 0 };

class World {
  server = new Server();
  dev = new Device();
  trace: string[] = [];
  acts: Act[] = [];
  t = 0;
  words = 0;
  bView = new Map<string, View>(); // what B's screen shows
  late: Flight[] = []; // A's requests on their way that land later, their answers never read
  shares: Flight[] = []; // A's shares on their way, sent at the tap outside the queue
  lateAnswers: { req: Req; a: Answer }[] = [];
  slowAnswer: Answer | null = null; // the answer to the request in flight, applied on the server and not yet read
  bSlow: { req: Req; what: Act["what"]; at: number }[] = []; // B's requests on their way
  reached = new Map<string, number>(); // the latest send time of an A request of each entry that reached the server
  bTyped = new Set<string>();
  bSeq = 0; // B's queue's counter
  tab2Used = new Set<string>(); // entries the second tab opened or shared
  storedEver = this.server.textsEver;
  sentAt = new WeakMap<Req, number>(); // when A sent each request, for check 7
  refusedDeletions = new Set<Act>(); // A's deletions refused with nothing stored, which give no words up, for check 2
  sharedTaps = new Set<string>(); // `id@text` that A's person shared by tap, for check 9's record
  // Each Undo's add, for check 9: the ID it came from, its words and their record there.
  undoAdds = new Map<string, { from: string; words: string; record: Audience }>();
  undoSent = new WeakMap<Req, { from: string; words: string; record: Audience }>(); // an Undo's record when its add was sent
  // The form of each entry the device read last in the server's order, by an answer, a `log` or a read, for check 14.
  readLast = new Map<string, { rev: number; audience: Audience; n: number }>();
  // The words A's person last saved in a panel, whatever the copy shows since, the server's count of words come then,
  // whether it held them, and whether A's device had read other words then.
  lastTyped = new Map<string, { text: string; at: number; writes: number; held: boolean; readOther: boolean }>();
  refuseNext: "text" | "nothing" | null = null; // a fixed order's choice for the next change
  randomRefusals = false;
  badBody = new Map<string, boolean>(); // the schema's verdict on each body, the same for every send of it
  oneDm = false;
  knownSave = false; // a fixed known order: check 4's Save part is off
  aOnline = true; // A's socket is open, so `log` messages reach it
  inbox: { id: string; v: View | null }[] = [];
  deletedByA = new Set<string>(); // entries a deletion of A's own queue deleted on the server

  constructor() {
    this.dev.storedFor = (id, text, shown) => {
      const had = this.sharedTaps.has(`${id}@${text}`) ? "party" : this.server.readersEver.get(id)?.get(text);
      return had !== undefined && !wider(shown, had);
    };
  }

  check(why: string): never {
    throw new Error(why);
  }

  /** A form the device reads, kept for check 14 when it is the last the server stored of those read. */
  read(id: string, v: View | null) {
    if (v === null) return;
    const n = this.server.order.get(`${id}@${v.rev}@${v.form.audience}`) ?? 0;
    const was = this.readLast.get(id);
    if (was === undefined || v.rev > was.rev || (v.rev === was.rev && n > was.n)) this.readLast.set(id, { rev: v.rev, audience: v.form.audience, n });
  }

  ctx(unknown: "before" | "after" | null): Ctx {
    return {
      log: (s, req, text) => {
        this.trace.push(`${this.t}: ${s}`);
        if (req.who === "A" && req.kind === "delete") this.deletedByA.add(req.id);
        if (req.who !== "A") return;
        // Check 2, B's side: A's request overwrites or deletes B's words only after A's device read them, before its
        // person's screen last showed the form they changed, or before the deletion was tapped.
        const now = this.server.get(req.id);
        if (now === undefined || now === "deleted" || now.writer !== "B") return;
        const read = this.dev.saw.get(`${req.id}@${now.form.text}`) ?? Infinity;
        const e = this.dev.entries.get(req.id)!;
        if (text === undefined) {
          // A deletion takes B's words when the device read them before its screen showed the form it was tapped on,
          // when that form was those very words, or when each of its words, time and mark that differs from B's is
          // A's own, typed in a panel that showed B's value or after the device read B's form.
          if (req.kind !== "delete") return this.check(`B's words on ${req.id} vanished: ${s}`);
          if (read <= req.tappedAt || req.shownText === now.form.text) return;
          const from = now.form.text.split("|");
          const shown = req.shownText.split("|");
          for (let i = 0; i < 3; i++) {
            if (from[i] === shown[i]) continue;
            if (sawB(e.prov.get(req.shownText)?.[i] ?? null, from[i]!, read, e.typedAt.get(req.shownText) ?? Infinity)) continue;
            this.check(`B's words on ${req.id} vanished: ${s}`);
          }
          return;
        }
        // Each of words, time and mark that changes: its panel showed B's value, or the device read B's form before.
        const from = now.form.text.split("|");
        const to = text.split("|");
        for (let i = 0; i < 3; i++) {
          if (from[i] === to[i]) continue;
          if (sawB(e.prov.get(text)?.[i] ?? null, from[i]!, read, e.typedAt.get(text) ?? Infinity)) continue;
          this.check(`B's words on ${req.id} vanished: ${s}`);
        }
      },
      fail: (why) => this.check(why),
      refuse: (changes, req) => {
        let r: "text" | "nothing" | null = this.refuseNext;
        this.refuseNext = null;
        if (r === null && this.randomRefusals) {
          // Before the revision only the schema's check of the body, the same for every send of one body, and a full
          // disk refusing the narrowing can refuse with nothing stored.
          if (req.text !== undefined && !(this.storedEver.get(req.id)?.has(req.text) ?? false)) {
            let bad = this.badBody.get(req.text);
            if (bad === undefined) this.badBody.set(req.text, (bad = rand() < REFUSE_NOTHING));
            if (bad) r = "nothing";
          }
          if (r === null && req.audience === "dms" && rand() < REFUSE_NOTHING) r = "nothing";
          if (r === null && rand() < REFUSE_NOTHING) r = "nothing";
          if (r === null && changes && rand() < REFUSE_TEXT) r = "text";
        }
        return r === "text" && !changes ? null : r;
      },
      refuseState: () => {
        if (this.refuseNext === "nothing") {
          this.refuseNext = null;
          return true;
        }
        return this.randomRefusals && rand() < DELETE_REFUSED;
      },
      unknown,
      changed: (req, before, after) => {
        if (req.who !== "A") return;
        const shares = wider(after.form.audience, before.form.audience);
        // Check 7: A's request hides only after a hide its person tapped before it was sent, and shares only after a
        // share. The taps are the model's, not the marks the device puts on the request.
        const tapped = (what: Act["what"][]) => this.acts.some((x) => x.who === "A" && x.id === req.id && !x.typed && what.includes(x.what) && x.at <= (this.sentAt.get(req) ?? Infinity));
        if (after.form.audience === "dms" && before.form.audience !== "dms" && !tapped(["narrow", "delete"])) this.check(`A's request hid ${req.id} with no hide tapped: ${JSON.stringify(req)}`);
        if (shares && !tapped(["widen"])) this.check(`A's request shared ${req.id} with no share tapped: ${JSON.stringify(req)}`);
        // Check 6: a share publishes only words a tab showed with it.
        if (shares && req.kind === "change" && !(req.shown ?? []).includes(after.form.text)) this.check(`A's share of ${req.id} published "${after.form.text}", shown ${JSON.stringify(req.shown)}`);
        // Check 9: A's words reach nobody outside the record its own person last saw or chose, unless shared with them
        // or read by them under this ID before.
        const readBefore = this.server.readersEver.get(req.id)?.get(req.text ?? "") ?? "dms";
        if (req.kind === "change" && req.text !== undefined && req.text !== before.form.text && req.tap !== "share" && req.chosenFor !== undefined && wider(after.form.audience, req.chosenFor) && wider(after.form.audience, readBefore))
          this.check(`A's words on ${req.id}, last seen or chosen for ${req.chosenFor} and read there by ${readBefore}, stored for ${after.form.audience}`);
      },
    };
  }

  /** Serves a request and sends A's socket a `log` when the entry's stored form changed. */
  serveAndLog(req: Req, unknown: "before" | "after" | null): Answer {
    const before = this.server.get(req.id);
    const a = serve(this.server, req, this.ctx(unknown));
    // Check 9 for an Undo's add, apart from the rule: it gives nobody the words who could not read their record when
    // it was sent and never read them under the ID they came from.
    const u = this.undoSent.get(req);
    const after = this.server.get(req.id);
    if (u !== undefined && req.kind === "add" && before === undefined && after !== undefined && after !== "deleted" && after.form.text === u.words) {
      const read = this.server.readersEver.get(u.from)?.get(u.words) ?? "dms";
      if (wider(after.form.audience, u.record) && wider(after.form.audience, read))
        this.check(`A's words on ${u.from}, last seen or chosen for ${u.record} and read there by ${read}, added again by Undo for ${after.form.audience}`);
    }
    this.logIfChanged(req.id, before);
    return a;
  }

  logIfChanged(id: string, before: Stored | "deleted" | undefined) {
    const after = this.server.get(id);
    if (!this.aOnline || this.dev.gone || after === before || after === undefined) return;
    if (after === "deleted") {
      if (before !== "deleted") this.inbox.push({ id, v: null });
      return;
    }
    this.inbox.push({ id, v: { rev: after.rev, form: { ...after.form } } });
  }

  deliverLog() {
    const m = this.inbox.shift();
    if (m === undefined || this.dev.gone) return;
    this.read(m.id, m.v);
    this.dev.log(m.id, m.v);
    this.trace.push(`${this.t}: A's store reads log ${m.id} ${JSON.stringify(m.v)}`);
  }

  deliverLogs() {
    while (this.inbox.length > 0) this.deliverLog();
  }

  /**
   * After a deletion the state refused, the device reads the log once, when online, with the entry as its cursor. A
   * cursor that is gone removes the entry. One that is there says nothing of its form.
   */
  readOnce() {
    if (this.dev.gone || !this.aOnline) return;
    for (const id of this.dev.toRead) {
      this.dev.toRead.delete(id);
      const gone = this.server.get(id) === "deleted";
      if (gone) this.dev.log(id, null);
      this.trace.push(`${this.t}: A's store reads the log from ${id}: ${gone ? "the cursor is gone" : "the cursor is there"}`);
    }
  }

  /** A's socket opens or closes. Opening reads the log again, closing drops messages on their way. */
  setOnline(online: boolean) {
    this.aOnline = online;
    if (!online) this.inbox = [];
    else
      for (const id of this.dev.entries.keys()) {
        const now = this.server.get(id);
        if (now !== undefined) this.inbox.push({ id, v: now === "deleted" ? null : { rev: now.rev, form: { ...now.form } } });
      }
  }

  addEntry(id: string, audience: "party" | "dms", words = `A${this.words++}`) {
    this.dev.add(id, { text: content(words), audience });
    this.acts.push({ who: "A", id, what: audience === "party" ? "widen" : "narrow", at: this.t, typed: true });
  }

  /** A panel opens in the first tab, which shows the store, or in the second, which shows what it last drew. */
  aOpen(id: string, kind: Panel["kind"], tab2 = false): boolean {
    const e = this.dev.entries.get(id)!;
    if (e.final === null || (tab2 ? e.panel2 : e.panel) !== null) return false;
    const shows = tab2 ? e.view2 : e.final;
    if (kind === "share" && shows.audience === "party") return false;
    const p: Panel = { kind, form: { ...shows }, at: this.t };
    if (tab2) {
      e.panel2 = p;
      this.tab2Used.add(id);
    } else e.panel = p;
    this.trace.push(`${this.t}: A's ${tab2 ? "second" : "first"} tab opens ${kind} on ${id} showing ${JSON.stringify(shows)}`);
    return true;
  }

  /** Save in an open panel. The edit's change is new words, a new time or the Loot mark turned over. */
  aSave(id: string, opts: { tab2?: boolean; words?: string; mark?: boolean } = {}): boolean {
    const e = this.dev.entries.get(id)!;
    const tab2 = opts.tab2 ?? false;
    const p = tab2 ? e.panel2 : e.panel;
    if (e.final === null || p === null) return false;
    if (p.kind === "delete") return this.aDeleteAsked(id);
    if (p.kind === "share") {
      const ok = this.shareNow(e, p.form, tab2);
      if (ok) {
        if (tab2) e.panel2 = null;
        else e.panel = null;
      }
      return ok;
    }
    const wasDone = e.state === "done";
    if (wasDone) e.state = e.base === null ? "new" : "stored";
    let part = 0;
    let value = "";
    if (p.kind === "time") {
      part = 1;
      value = `time${this.words++}`;
    } else if (p.kind === "edit") {
      if (opts.mark ?? (opts.words === undefined && rand() < 0.25)) {
        part = 2;
        value = p.form.text.split("|")[2] === "L" ? "-" : "L";
      } else value = opts.words ?? `A${this.words++}`;
    }
    const shownFor = narrower(p.form.audience, e.final.audience);
    const ok = this.dev.savePanel(e, tab2, part, value);
    // Words an Undo brought back and changed before its add lands are new words, whose record is what the panel and
    // the copy showed when they were saved, so check 9's Undo part follows them.
    const u = this.undoAdds.get(id);
    if (ok && u !== undefined && this.server.get(id) === undefined) this.undoAdds.set(id, { ...u, words: e.final.text, record: shownFor });
    if (!ok && wasDone) e.state = "done";
    if (ok) this.dev.settled(e);
    if (ok) this.acts.push({ who: "A", id, what: "edit", at: this.t });
    if (ok) {
      const now = this.server.get(id);
      const held = now !== undefined && now !== "deleted" && now.form.text === e.final.text;
      const rl = this.readLast.get(id);
      const read = rl === undefined ? undefined : this.server.textAt.get(`${id}@${rl.rev}`);
      // A revision above the one read that held these words was a send of A's own, which a co-DM writing over it read.
      let since = false;
      for (let r = (rl?.rev ?? Infinity) + 1; this.server.textAt.has(`${id}@${r}`); r++) if (this.server.textAt.get(`${id}@${r}`) === e.final.text) since = true;
      this.lastTyped.set(id, { text: e.final.text, at: this.t, writes: this.server.writes, held, readOther: read !== undefined && read !== e.final.text && !since });
    }
    this.trace.push(`${this.t}: A's ${tab2 ? "second" : "first"} tab saves ${p.kind} on ${id}${ok ? ` as "${e.final.text}"` : ", nothing sent: it shows the store now"}`);
    if (ok) this.dev.leaveIfRemoved(e);
    return ok;
  }

  aCancel(id: string, tab2 = false) {
    const e = this.dev.entries.get(id)!;
    if (tab2) e.panel2 = null;
    else e.panel = null;
    this.dev.leaveIfRemoved(e);
  }

  /** A share by one tap, from the first tab or the second. */
  aShare(id: string, tab2 = false): boolean {
    const e = this.dev.entries.get(id)!;
    if (e.final === null || (tab2 ? e.panel2 : e.panel) !== null) return false;
    if (tab2) this.tab2Used.add(id);
    return this.shareNow(e, { ...(tab2 ? e.view2 : e.final) }, tab2);
  }

  /**
   * Share with the party needs a connection and settled content, and never waits in the queue: it goes once, at the
   * tap, at the revision held, naming the readers the tab showed. It compares exactly what the tab showed with the
   * store, and shows the store in place of sending when they differ.
   */
  shareNow(e: Entry, shown: Form, tab2: boolean): boolean {
    const off = this.dev.shareOff(e, this.aOnline && !this.dev.gone);
    if (off !== null) {
      this.trace.push(`${this.t}: A's share of ${e.id} is off: ${off}`);
      return false;
    }
    const c = e.final!;
    if ((shown.text !== c.text || shown.audience !== c.audience) && MUTATE !== "share-skips-compare") {
      if (tab2) e.view2 = { ...c };
      e.saveRefused++;
      this.trace.push(`${this.t}: A's ${tab2 ? "second" : "first"} tab shares ${e.id} showing ${JSON.stringify(shown)}, nothing sent: it shows the store now`);
      return false;
    }
    this.sharedTaps.add(`${e.id}@${shown.text}`);
    const req: Req & { kind: "change" } = {
      kind: "change", who: "A", by: this.dev.by, id: e.id, rev: e.known, audience: "party", from: shown.audience, seen: shown.audience,
      shown: [shown.text], tap: "share", chosenFor: e.record,
    };
    // Check 12: a share goes only with words its tab showed, as the server holds them at the revision it names.
    const publishes = this.server.textAt.get(`${e.id}@${req.rev}`);
    if (publishes !== undefined && !req.shown!.includes(publishes)) this.check(`A's share of ${e.id} sent with "${publishes}", its tab having shown ${JSON.stringify(req.shown)}`);
    this.dev.shareSent(e, req);
    reach.shares++;
    if (tab2) e.view2 = { ...c };
    this.shares.push({ req, at: this.t });
    this.sentAt.set(req, this.t);
    this.acts.push({ who: "A", id: e.id, what: "widen", at: this.t });
    this.trace.push(`${this.t}: A's ${tab2 ? "second" : "first"} tab shares ${e.id} showing ${JSON.stringify(shown)}: ${JSON.stringify(req)}`);
    return true;
  }

  /**
   * A share on its way meets its fate: answered, lost on the way (now or landing later), applied with its answer lost
   * (now or arriving late, when it is ignored), a code the device does not know, or the device going away.
   */
  resolveShare(i: number, fate: Fate) {
    const f = this.shares.splice(i, 1)[0]!;
    const e = this.dev.entries.get(f.req.id)!;
    const req = f.req as Req & { kind: "change" };
    if (f.answer !== undefined) {
      // Applied already: only its answer is still out.
      const a = f.answer;
      if (fate === "vanish") {
        this.dev.gone = true;
        this.trace.push(`${this.t}: A's device goes away before the share's answer`);
        return;
      }
      if (fate !== "answer") {
        if (fate === "lostLate" || fate === "dropLate") this.lateAnswers.push({ req, a });
        this.trace.push(`${this.t}: A's share's answer lost: ${JSON.stringify(a)}`);
        return this.unanswered(e, req);
      }
      if ("form" in a) this.read(req.id, a);
      this.dev.shareAnswer(e, req, a);
      this.dev.afterAnswer(req.id);
      this.trace.push(`${this.t}: A's share answered ${JSON.stringify(a)}`);
      return;
    }
    if (fate === "slow") {
      // Applied now, its answer read at a later step, while every tab says it may already be read.
      f.answer = this.land(f);
      this.shares.splice(i, 0, f);
      this.trace.push(`${this.t}: A's share applied, answer on its way: ${JSON.stringify(f.answer)}`);
      return;
    }
    if (fate === "drop" || fate === "dropLate") {
      if (fate === "dropLate") this.late.push(f);
      this.trace.push(`${this.t}: A's share of ${req.id} lost on the way${fate === "dropLate" ? ", lands later" : ""}`);
      return this.unanswered(e, req);
    }
    const unknown = fate === "unknown" ? (rand() < 0.5 ? "after" : "before") : null;
    const a = this.land(f, unknown);
    if (fate === "vanish") {
      this.dev.gone = true;
      this.trace.push(`${this.t}: A's share applied ${JSON.stringify(a)}, then A's device goes away`);
      return;
    }
    if (fate === "lost" || fate === "lostLate" || a.kind === "unknown") {
      if (fate === "lostLate") this.lateAnswers.push({ req, a });
      this.trace.push(`${this.t}: A's share applied, ${a.kind === "unknown" ? "a code the device does not know" : "answer lost"}: ${JSON.stringify(a)}`);
      return this.unanswered(e, req);
    }
    if ("form" in a) this.read(req.id, a);
    this.dev.shareAnswer(e, req, a);
    this.dev.afterAnswer(req.id);
    this.trace.push(`${this.t}: A's share answered ${JSON.stringify(a)}`);
  }

  /**
   * A's page reloads: the tabs lose their panels and draw the store again, and no answer reaches a request sent before.
   * The mark of a share in doubt is in the store from the tap on, so the share is settled as one with no answer.
   * Taken out: the mark is written only when the answer is 10 seconds late, so a reload before that loses the share.
   */
  reload() {
    if (this.dev.gone) return;
    this.trace.push(`${this.t}: A's page reloads`);
    while (this.shares.length > 0) {
      const f = this.shares[0]!;
      const e = this.dev.entries.get(f.req.id)!;
      if (MUTATE === "mark-after-wait") {
        this.shares.shift();
        if (f.answer === undefined) {
          if (rand() < 0.5) this.land(f);
          else this.late.push(f);
        }
        this.dev.forgetShare(e);
        continue;
      }
      this.resolveShare(0, f.answer !== undefined ? "lost" : rand() < 0.5 ? "lost" : "dropLate");
    }
    if (this.slowAnswer !== null) {
      this.slowAnswer = null;
      this.dev.entries.get(this.dev.flight!.req.id)!.fault = true;
      this.dev.flight = null;
    } else if (this.dev.flight !== null) this.resolve(rand() < 0.5 ? "lost" : "dropLate");
    // The store keeps each entry's guard and the words of its sends with no answer. Taken out: the guard is lost, and
    // the device takes the readers it now shows.
    for (const e of this.dev.entries.values()) {
      e.panel = null;
      e.panel2 = null;
      const c = this.dev.copy(e);
      if (c !== null) e.view2 = { ...c };
      if (MUTATE === "reload-drops-guard" && c !== null) e.guard = c.audience;
    }
  }

  /** The share is in doubt: its settling change waits in the store. Taken out: the device reads instead. */
  unanswered(e: Entry, req: Req & { kind: "change" }) {
    this.dev.shareUnanswered(e, req);
    reach.unanswered++;
    if (MUTATE === "share-settled-by-read" && this.aOnline) {
      const now = this.server.get(e.id);
      if (now !== undefined) this.inbox.push({ id: e.id, v: now === "deleted" ? null : { rev: now.rev, form: { ...now.form } } });
    }
  }

  /**
   * Check 14: from the tap on, the store's copy never says that only DMs read an entry the party reads by A's own
   * request, and it shows the readers of the newest form read unless a hide waits or a share is in doubt.
   */
  checkScreens() {
    if (this.dev.gone) return;
    for (const e of this.dev.entries.values()) {
      const c = e.final;
      if (c === null || e.narrowed || e.shareRev !== null) continue;
      const now = this.server.get(e.id);
      if (c.audience === "dms" && now !== undefined && now !== "deleted" && now.form.audience !== "dms" && now.widenedBy === "A")
        this.check(`A's screen says only DMs read ${e.id}, which ${now.form.audience} reads by A's own request`);
      // The form read last in the server's order, not the device's own choice of the newest.
      const last = this.readLast.get(e.id);
      if (last !== undefined && c.audience !== last.audience) this.check(`A's screen shows ${e.id} for ${c.audience}, the newest form read for ${last.audience}`);
    }
  }

  /** A's person taps in the first tab. Edit, time and the mark open their panel and save it at once. */
  aAct(id: string, what: "edit" | "time" | "mark" | "narrow" | "widen" | "delete", words?: string): boolean {
    const e = this.dev.entries.get(id)!;
    if (e.final === null || e.panel !== null) return false;
    if (what === "edit") return this.aOpen(id, "edit") && this.aSave(id, { words: words ?? `A${this.words++}`, mark: false });
    if (what === "mark") return this.aOpen(id, "edit") && this.aSave(id, { mark: true });
    if (what === "time") return this.aOpen(id, "time") && this.aSave(id);
    if (what === "widen") return this.aShare(id);
    // The screen offers only what changes its own copy: Make DM only on a copy shown as DM only is no act.
    if (what === "narrow" && e.final.audience === "dms") return false;
    if (e.state === "done") e.state = e.base === null ? "new" : "stored";
    if (what === "narrow") {
      e.final.audience = "dms";
      // A Make DM only before the first send is the add's own audience, not a withdrawal.
      e.narrowed = e.state !== "new";
      e.narrowTap++;
      e.record = "dms";
      if (MUTATE !== "hide-leaves-guard") e.guard = "dms";
    }
    if (what === "delete") this.deleteNow(e, this.t);
    this.acts.push({ who: "A", id, what, at: this.t, rev: what === "delete" ? e.deleteRev : undefined });
    this.trace.push(`${this.t}: A ${what}s ${id} on the device`);
    return true;
  }

  /** The deletion, at the revision held, its screen having shown the form since `shownAt`. */
  deleteNow(e: Entry, shownAt: number, shownText = e.final!.text) {
    e.deletedFrom = { ...e.final! };
    e.deleteShownText = shownText;
    e.final = null;
    e.deletedAt = this.t;
    e.deleteShownAt = shownAt;
    // Item 23: a deletion names the revision held, never the newest form's, whose words its person may not have read.
    e.deleteRev = MUTATE === "delete-names-newest" && e.newest !== null ? e.newest.rev : e.known;
    e.deleteSeq = ++this.dev.seq;
    e.deleteSent = false;
    e.deleteAnswer = null;
    e.undone = false;
  }

  /**
   * Delete in the deletion's question. It compares the words, time and Loot mark it opened on with the store, not the
   * readers: a deletion judges words alone, and another DM's share must not hold a withdrawal back. The same, and the
   * deletion goes, as tapped when the question opened. Otherwise nothing goes, and the question stays open showing the
   * entry as it is now.
   */
  aDeleteAsked(id: string): boolean {
    const e = this.dev.entries.get(id)!;
    const p = e.panel!;
    const c = e.final!;
    if (p.form.text !== c.text && MUTATE !== "delete-question-skips-compare") {
      p.form = { ...c };
      p.at = this.t;
      e.saveRefused++;
      this.trace.push(`${this.t}: A's question on ${id} shows the entry as it is now: ${JSON.stringify(c)}`);
      return false;
    }
    e.panel = null;
    if (e.state === "done") e.state = e.base === null ? "new" : "stored";
    this.deleteNow(e, p.at, p.form.text);
    this.acts.push({ who: "A", id, what: "delete", at: this.t, rev: e.deleteRev });
    this.trace.push(`${this.t}: A deletes ${id} in the question opened at ${p.at}`);
    return true;
  }

  /** A's person taps Undo on a deletion. */
  aUndo(id: string): boolean {
    const e = this.dev.entries.get(id)!;
    const deletedAt = e.deletedAt;
    const words = e.deletedFrom?.text;
    const record = e.record;
    const nid = this.dev.undo(id);
    if (nid === null) return false;
    if (nid !== "") this.undoAdds.set(nid, { from: id, words: words!, record });
    const deletion = (x: Act) => x.who === "A" && x.id === id && x.what === "delete" && x.at === deletedAt;
    if (nid === "") this.acts = this.acts.filter((x) => !deletion(x));
    // The new entry carries the taps on the audience of the entry it restores, an earlier deletion that ended hidden
    // counting as the hide it was.
    else this.acts.push(...this.acts.filter((x) => x.id === id && !deletion(x)).map((x) => ({ ...x, id: nid, what: x.what === "delete" ? ("narrow" as const) : x.what })));
    this.trace.push(`${this.t}: A undoes the deletion of ${id}${nid === "" ? ", taken out of the queue" : `, back as ${nid} ${JSON.stringify(this.dev.entries.get(nid)!.final)}`}`);
    return true;
  }

  /** B taps on its screen, fresh or as it read the entry last, and its request lands now or later. */
  bAct(id: string, what: "edit" | "narrow" | "widen" | "choose" | "delete", opts: { words?: string; fresh?: boolean; slow?: boolean } = {}): boolean {
    const now = this.server.get(id);
    if (now === undefined || now === "deleted") return false;
    let v = this.bView.get(id);
    if (v === undefined || (opts.fresh ?? rand() < 0.6)) v = { rev: now.rev, form: { ...now.form } };
    const base = { who: "B" as const, by: "qB", id, rev: v.rev };
    let req: Req;
    if (what === "edit") {
      const part = opts.words !== undefined ? 0 : Math.floor(rand() * 3);
      const value = part === 0 ? (opts.words ?? `B${this.words++}`) : part === 1 ? `time${this.words++}` : v.form.text.split("|")[2] === "L" ? "-" : "L";
      req = { ...base, kind: "change", text: withPart(v.form.text, part, value), seq: ++this.bSeq };
    } else if (what === "delete") req = { ...base, kind: "delete", tap: "hide", tappedAt: this.t, shownText: v.form.text, seq: ++this.bSeq };
    else {
      const audience: Audience = what === "narrow" ? "dms" : what === "widen" ? "party" : "chosen2";
      if (v.form.audience === audience || (what === "choose" && v.form.audience === "party")) return false;
      req = { ...base, kind: "change", audience, from: v.form.audience, tap: what === "narrow" ? "hide" : "share" };
    }
    if (opts.slow) {
      this.bSlow.push({ req, what, at: this.t });
      this.trace.push(`${this.t}: B ${what}s ${id} at rev ${v.rev}, slow`);
      return true;
    }
    this.bLand(req, what, this.t);
    return true;
  }

  /** B's request lands. Its tap counts at the time it was tapped. */
  bLand(req: Req, what: Act["what"], at: number) {
    const id = req.id;
    const a = this.serveAndLog(req, null);
    const after = this.server.get(id);
    if (after !== undefined && after !== "deleted") this.bView.set(id, { rev: after.rev, form: { ...after.form } });
    // A hide lands as a narrowing, a deletion or a hidden entry, and one answered `{deleted: true}` changed nothing. An
    // edit or a share counts only when stored.
    // A hide refused with nothing stored ends with words that name who still reads the entry.
    if (a.kind === "refusedNothing" && (what === "narrow" || what === "delete")) this.acts.push({ who: "B", id, what: "told", at });
    else if (((what === "narrow" || what === "delete") && a.kind !== "deleted") || a.kind === "stored") {
      if (what === "edit") this.bTyped.add(id);
      this.acts.push({ who: "B", id, what, at });
    }
    this.trace.push(`${this.t}: B's ${what} of ${id} tapped at ${at} lands: ${JSON.stringify(a)}`);
  }

  landB(i: number) {
    const b = this.bSlow.splice(i, 1)[0]!;
    this.bLand(b.req, b.what, b.at);
  }

  /** A chosen Player leaves: out of the entry's readers, an emptied entry becoming DM only, with no new revision. */
  depart(id: string) {
    const now = this.server.get(id);
    if (now === undefined || now === "deleted" || !now.form.audience.startsWith("chosen")) return;
    this.server.set(id, { ...now, form: { ...now.form, audience: now.form.audience === "chosen2" ? "chosen1" : "dms" } });
    this.logIfChanged(id, now);
    this.trace.push(`${this.t}: a Player leaves, ${id} now ${JSON.stringify(this.server.get(id))}`);
  }

  send(): boolean {
    if (this.dev.gone || this.dev.flight !== null) return false;
    const req = this.dev.next();
    if (req === null) return false;
    // Check 12 for a share the queue sends, which only a rule taken out does.
    if (req.kind === "change" && req.tap === "share") {
      const publishes = req.text ?? this.server.textAt.get(`${req.id}@${req.rev}`) ?? null;
      if (publishes !== null && !(req.shown ?? []).includes(publishes)) this.check(`A's share of ${req.id} sent with "${publishes}", its tab having shown ${JSON.stringify(req.shown)}`);
    }
    this.dev.sent(req);
    this.sentAt.set(req, this.t);
    const undone = this.undoAdds.get(req.id);
    if (req.kind === "add" && undone !== undefined) this.undoSent.set(req, { ...undone });
    if (this.dev.entries.get(req.id)!.shareSettle) reach.settles++;
    reach.sends++;
    if (this.dev.settlesDoubt(this.dev.entries.get(req.id)!) && !(req.kind === "change" && (req.text !== undefined || req.audience !== undefined))) reach.doubtSettles++;
    if (req.kind === "change" && req.tap === "hide" && this.dev.entries.get(req.id)!.shareRev !== null) reach.hidesInDoubt++;
    this.dev.flight = { req, at: this.t };
    this.trace.push(`${this.t}: A sends ${JSON.stringify(req)}`);
    return true;
  }

  land(f: Flight, unknown: "before" | "after" | null = null): Answer {
    const a = this.serveAndLog(f.req, unknown);
    // A request refused with nothing stored, or with a code the queue does not know before any write, reached the
    // server and changed nothing there.
    const acted = a.kind !== "refusedNothing" && !(a.kind === "unknown" && (unknown === "before" || f.req.kind !== "change"));
    if (acted) this.reached.set(f.req.id, Math.max(this.reached.get(f.req.id) ?? -1, f.at));
    return a;
  }

  deliver(req: Req, a: Answer) {
    if (req.kind === "delete" && a.kind === "refusedNothing") {
      const sent = this.sentAt.get(req) ?? this.t;
      const tap = this.acts.filter((x) => x.who === "A" && x.id === req.id && x.what === "delete" && x.at <= sent).pop();
      if (tap !== undefined) this.refusedDeletions.add(tap);
    }
    if ("form" in a) this.read(req.id, a);
    this.dev.answer(req, a);
    const e = this.dev.entries.get(req.id)!;
    if (e.told) {
      e.told = false;
      this.acts.push({ who: "A", id: req.id, what: "told", at: this.t });
    }
    this.dev.afterAnswer(req.id);
    this.trace.push(`${this.t}: answer ${JSON.stringify(a)}`);
  }

  resolve(fate: Fate, unknownAt?: "before" | "after") {
    const f = this.dev.flight!;
    if (this.slowAnswer !== null) {
      const a = this.slowAnswer;
      this.slowAnswer = null;
      this.dev.flight = null;
      this.deliver(f.req, a);
      return;
    }
    const e = this.dev.entries.get(f.req.id)!;
    if (fate !== "answer" && fate !== "vanish" && fate !== "slow") e.fault = true;
    if (fate === "slow") {
      // Applied now, its answer read later while the request is still out.
      this.slowAnswer = this.land(f);
      this.trace.push(`${this.t}: applied, answer on its way: ${JSON.stringify(this.slowAnswer)}`);
      return;
    }
    this.dev.flight = null;
    if (fate === "drop" || fate === "dropLate") {
      if (fate === "dropLate") this.late.push(f);
      this.trace.push(`${this.t}: lost on the way${fate === "dropLate" ? ", lands later" : ""}`);
      return;
    }
    const unknown = fate !== "unknown" ? null : (unknownAt ?? (f.req.kind === "change" && rand() < 0.5 ? "after" : "before"));
    const a = this.land(f, unknown);
    if (fate === "vanish") {
      this.dev.gone = true;
      this.trace.push(`${this.t}: applied ${JSON.stringify(a)}, then A's device goes away`);
      return;
    }
    if (fate === "lost" || fate === "lostLate") {
      if (fate === "lostLate") this.lateAnswers.push({ req: f.req, a });
      this.trace.push(`${this.t}: applied, answer lost: ${JSON.stringify(a)}`);
      return;
    }
    this.deliver(f.req, a);
  }

  landLate(i: number) {
    const f = this.late.splice(i, 1)[0]!;
    if (f.req.kind === "change" && f.req.tap === "share") reach.lateShares++;
    const a = this.land(f);
    this.trace.push(`${this.t}: late ${JSON.stringify(f.req)} -> ${JSON.stringify(a)}`);
  }

  lateAnswer(i: number) {
    const l = this.lateAnswers.splice(i, 1)[0]!;
    // Only a share's late answer is read. Any other the device gave up on.
    if (l.req.kind === "change" && l.req.tap === "share" && "form" in l.a) this.read(l.req.id, l.a);
    this.dev.lateAnswer(l.req, l.a);
    this.trace.push(`${this.t}: late answer to ${JSON.stringify(l.req)}: ${JSON.stringify(l.a)}`);
  }

  step() {
    this.t++;
    this.dev.now = this.t;
    this.readOnce();
    this.checkScreens();
    // Whenever nothing of an entry waits, whatever made it so, a removal or a newer form read meanwhile applies.
    if (!this.dev.gone && MUTATE !== "settle-only-on-answer") for (const id of this.dev.entries.keys()) this.dev.afterAnswer(id);
  }

  /** The network heals and the device runs until it has nothing left. Open panels are saved, twice if need be. */
  run() {
    if (!this.aOnline) this.setOnline(true);
    // Open panels are saved, twice if need be, and a panel still open after that, a share whose button is off or an
    // entry removed meanwhile, is closed.
    for (const e of this.dev.entries.values())
      for (const tab2 of [false, true]) {
        if (!this.dev.gone && (tab2 ? e.panel2 : e.panel) !== null && !this.aSave(e.id, { tab2 })) this.aSave(e.id, { tab2 });
        if ((tab2 ? e.panel2 : e.panel) !== null) this.aCancel(e.id, tab2);
      }
    let guard = 0;
    while (!this.dev.gone && guard++ < 1000) {
      this.step();
      if (this.bSlow.length > 0 && rand() < 0.2) this.landB(Math.floor(rand() * this.bSlow.length));
      else if (this.inbox.length > 0 && rand() < 0.5) this.deliverLog();
      else if (this.shares.length > 0) this.resolveShare(0, "answer");
      else if (this.dev.flight !== null) this.resolve("answer");
      else if (!this.send()) break;
    }
    if (guard >= 1000) this.check("the queue never emptied");
    this.deliverLogs();
  }

  /** Healed: the queue empties, late copies land after it, then one more tap on each entry and the queue again. */
  drain(more: () => void = () => undefined) {
    this.run();
    while (this.late.length > 0 || this.bSlow.length > 0) {
      this.step();
      if (this.bSlow.length > 0 && (this.late.length === 0 || rand() < 0.5)) this.landB(0);
      else this.landLate(0);
    }
    this.step();
    this.deliverLogs();
    more();
    this.run();
  }

  finish() {
    const dev = this.dev;
    for (const e of dev.gone ? [] : dev.entries.values()) {
      if (e.unanswered !== null) reach.doubtsLeft++;
      const now = this.server.get(e.id);
      if (e.unanswered !== null && e.final !== null && now !== undefined && now !== "deleted" && now.form.text !== e.final.text) reach.doubtShown++;
    }
    // Check 4 fails last, so a known order in words alone hides no later check of its run.
    let blame: string | null = null;
    this.checkScreens();
    if (!dev.gone && (dev.flight !== null || dev.next() !== null)) this.check("the queue never emptied");
    // Taps in the order they were tapped, a slow request's at its tap.
    const acts = this.acts.map((x, i) => [x, i] as const).sort((p, q) => p[0].at - q[0].at || p[1] - q[1]).map((p) => p[0]);
    for (const id of dev.entries.keys()) {
      const now = this.server.get(id);
      const last = [...acts].reverse().find((x) => x.id === id && x.what !== "edit");
      // Check 1: readable only if the last DM to tap on its audience did not hide it. With the device gone, a hide counts
      // once any request of the entry sent after its tap reached the server.
      const readable = now !== undefined && now !== "deleted" && now.form.audience !== "dms";
      const hid = last !== undefined && (last.what === "narrow" || last.what === "delete");
      const counts = !dev.gone || last?.who === "B" || (last !== undefined && (this.reached.get(id) ?? -1) >= last.at);
      if (readable && hid && counts) this.check(`${id} readable after ${last!.who} hid it at ${last!.at}${dev.gone ? ", the device gone" : ""}`);
      // Check 2, A's side: the words A's person saved last, unless a deletion tapped after them and not refused gave them
      // up, are at the end stored later than every other words of A's own, and, when A's device had read other words at
      // the save, held then or stored after, or else kept on the device, whether the entry is on the screen or not. B
      // changes them after only at the revision that held them, which the routes see to.
      const e = dev.entries.get(id)!;
      const typed = this.lastTyped.get(id);
      const deletedAfter =
        typed !== undefined && acts.some((x) => x.who === "A" && x.id === id && x.what === "delete" && x.at >= typed.at && !this.refusedDeletions.has(x));
      const came = this.server.wordsCame.get(id) ?? [];
      const lastCame = (f: (x: (typeof came)[number]) => boolean) => Math.max(-1, ...came.filter(f).map((x) => x.at));
      const typedCame = typed === undefined ? -1 : lastCame((x) => x.text === typed.text);
      const storedLast =
        typed !== undefined &&
        typedCame > Math.max(0, lastCame((x) => x.writer === "A" && x.text !== typed.text)) &&
        (!typed.readOther || typed.held || typedCame > typed.writes);
      if (!dev.gone && typed !== undefined && !deletedAfter && !storedLast && !e.kept.includes(typed.text))
        this.check(`A's typed words on ${id} lost`);
      if (!dev.gone && e.final !== null && !(this.storedEver.get(id)?.has(e.final.text) ?? false) && !e.kept.includes(e.final.text)) this.check(`A's words on ${id} lost${process.env.DEBUG ? JSON.stringify({ final: e.final, base: e.base, state: e.state, kept: e.kept, known: e.known, deletedFrom: e.deletedFrom }) : ""}`);
      const lone = this.oneDm && !this.tab2Used.has(id);
      // Check 4: with one DM on one tab, nothing says the entry changed somewhere else.
      const own = dev.blameWhy.get(id) === "deleted" && this.deletedByA.has(id) ? ", by its own deletion" : "";
      if (lone && dev.blamed.has(id)) blame ??= `A was told ${id} changed somewhere else, with one DM (${dev.blameWhy.get(id) ?? "?"}${own})`;
      if (lone && !dev.gone && dev.blamedBySave.has(id) && !this.knownSave) blame ??= `A's Save on ${id} said it changed somewhere else, with one DM${e.refused ? ", after its own words were refused" : ""}${dev.saveOverOwn.has(id) ? " (over its own words)" : ""}`;
      // Check 8: A's deletion, tapped last, deletes the entry unless B changed its words after the revision it named.
      const lastAny = [...acts].reverse().find((x) => x.id === id);
      if (!dev.gone && lastAny?.who === "A" && lastAny.what === "delete" && now !== undefined && now !== "deleted" && !(now.contentBy === "qB" && now.contentRev > (lastAny.rev ?? 0)))
        this.check(`A's deletion of ${id} ended with the entry kept, B's words, if any, read before the tap`);
      // Check 10: with one DM on one tab, a share meets a conflict only after a network fault or a hide tapped since.
      if (lone && e.dropped > 0 && !e.fault) this.check(`A's share of ${id} was not stored, with one DM and no network fault`);
      // Check 13: healed, the device shows every entry the server holds, and each as stored.
      if (!dev.gone && e.final === null && now !== undefined && now !== "deleted") this.check(`A's device shows no ${id}, which the server holds as ${JSON.stringify(now.form)}`);
      if (!dev.gone && e.final !== null && now !== undefined && (now === "deleted" || now.form.text !== e.final.text || now.form.audience !== e.final.audience))
        this.check(`A's device shows ${id} as ${JSON.stringify(e.final)}, stored as ${JSON.stringify(now)}${process.env.DEBUG ? JSON.stringify({ panel: e.panel, panel2: e.panel2, removedLater: e.removedLater, state: e.state, laterLog: e.laterLog, known: e.known }) : ""}`);
      // Check 11: with one DM on one tab, words are kept unsaved only after a refusal or an unknown answer.
      if (lone && !dev.gone && e.kept.length > 0 && !e.refused) this.check(`A's words on ${id} were kept unsaved, with one DM and no refusal`);
    }
    if (blame !== null) this.check(blame);
  }
}

type Result = { ok: boolean; why?: string; trace: string[]; drops: number; guardKept: number; saveRefused: number };

function attempt(w: World, body: () => void): Result {
  const count = (f: (e: Entry) => number) => [...w.dev.entries.values()].reduce((n, e) => n + f(e), 0);
  try {
    body();
    w.finish();
    return { ok: true, trace: w.trace, drops: w.oneDm ? count((e) => e.dropped) : 0, guardKept: count((e) => e.guardKept), saveRefused: count((e) => e.saveRefused) };
  } catch (err) {
    const stack = err instanceof TypeError ? ` at ${(err.stack ?? "").split("\n")[1]?.trim()}` : "";
    return { ok: false, why: (err as Error).message + stack, trace: w.trace, drops: 0, guardKept: 0, saveRefused: 0 };
  }
}

function randomRun(steps: number): Result {
  const w = new World();
  w.randomRefusals = true;
  let online = rand() < 0.5;
  w.setOnline(online);
  const vanishes = rand() < 0.3;
  w.oneDm = rand() < 0.25;
  for (const id of ["e1", "e2", "e3", "e4"].slice(0, ENTRIES)) w.addEntry(id, pick(["party", "dms"] as const));
  const ids = () => [...w.dev.entries.keys()];
  const aTap = () => {
    const e = w.dev.entries.get(pick(ids()))!;
    if (TAB2 && rand() < 0.15) {
      if (e.final === null) return;
      if (e.panel2 !== null) {
        if (rand() < 0.8) w.aSave(e.id, { tab2: true });
        else w.aCancel(e.id, true);
      } else if (rand() < 0.35) w.aShare(e.id, true);
      else w.aOpen(e.id, pick(["edit", "time"] as const), true);
      return;
    }
    if (e.panel !== null) {
      if (rand() < 0.8) w.aSave(e.id);
      else w.aCancel(e.id);
      return;
    }
    if (e.final === null) {
      if (rand() < 0.4) w.aUndo(e.id);
      return;
    }
    if (e.state === "done" && rand() < 0.5) return;
    if (DELETES > 0 && rand() < DELETES) {
      w.aAct(e.id, "delete");
      return;
    }
    if (WORDS) {
      // A change back: words the entry was ever stored with, its stored ones among them.
      const back = () => {
        const ever = [...(w.server.textsEver.get(e.id) ?? [])];
        if (ever.length > 0) w.aAct(e.id, "edit", W(pick(ever)));
      };
      const how = pick(["edit", "edit", "back", "back", "mark", "mark", "time", "open-edit", "widen"] as const);
      if (how === "back") back();
      else if (how === "open-edit") w.aOpen(e.id, "edit");
      else w.aAct(e.id, how);
      return;
    }
    const what = pick(["edit", "time", "mark", "open-edit", "open-time", "narrow", "widen", "open-share", "delete", "open-delete"] as const);
    if (what === "open-delete") w.aOpen(e.id, "delete");
    else if (what === "open-edit") w.aOpen(e.id, "edit");
    else if (what === "open-time") w.aOpen(e.id, "time");
    else if (what === "open-share") w.aOpen(e.id, "share");
    else w.aAct(e.id, what);
  };
  const tick = () => {
    w.step();
    const dev = w.dev;
    // WORDS=1 has bands of its own for offline spells, A's taps, B's edits alone and rarer, and reloads, with no
    // departures. The rest of its draws keep their share of the bands from 0.53 on.
    let r = rand();
    if (WORDS && r >= 0.36) r = 0.53 + ((r - 0.36) * 0.47) / 0.64;
    if (r < (WORDS ? 0.06 : 0.08)) {
      online = !online;
      w.setOnline(online);
      w.trace.push(`${w.t}: A ${online ? "online" : "offline"}`);
      return;
    }
    if (r < (WORDS ? 0.29 : 0.36)) {
      if (!dev.gone) aTap();
      return;
    }
    if (r < (WORDS ? 0.32 : 0.5)) {
      if (!w.oneDm) w.bAct(pick(ids()), WORDS ? "edit" : pick(["edit", "narrow", "widen", "choose", "delete"] as const), { slow: rand() < SLOW_B });
      return;
    }
    if (r < 0.53) {
      if (!w.oneDm && !WORDS) w.depart(pick(ids()));
      else if (WORDS && !dev.gone) w.reload();
      return;
    }
    if (r < 0.58 && w.late.length + w.bSlow.length > 0) {
      const i = Math.floor(rand() * (w.late.length + w.bSlow.length));
      return i < w.late.length ? w.landLate(i) : w.landB(i - w.late.length);
    }
    if (r < 0.61 && w.lateAnswers.length > 0 && !dev.gone) return w.lateAnswer(Math.floor(rand() * w.lateAnswers.length));
    if (r < 0.7 && w.inbox.length > 0) return w.deliverLog();
    if (r < 0.73) {
      // The second tab draws the store again.
      const e = w.dev.entries.get(pick(ids()))!;
      if (e.final !== null) e.view2 = { ...e.final };
      return;
    }
    if (r < 0.735) {
      if (!dev.gone && rand() < 0.5) w.reload();
      return;
    }
    if (w.shares.length > 0 && !dev.gone && rand() < 0.5) {
      // Offline, no answer comes: the share lands or not, and the device hears nothing.
      const q = rand();
      const i = Math.floor(rand() * w.shares.length);
      if (!online) return w.resolveShare(i, q < 0.5 ? (rand() < DROP_LATE ? "dropLate" : "drop") : rand() < 0.5 ? "lostLate" : "lost");
      let fate: Fate = "answer";
      if (q < DROP) fate = rand() < DROP_LATE ? "dropLate" : "drop";
      else if (vanishes && rand() < 0.2) fate = "vanish";
      else if (q < DROP + 0.25) fate = rand() < 0.5 ? "lostLate" : "lost";
      else if (q < DROP + 0.25 + UNKNOWN) fate = "unknown";
      else if (q < DROP + 0.45 + UNKNOWN && w.shares[i]!.answer === undefined) fate = "slow";
      return w.resolveShare(i, fate);
    }
    if (dev.gone || !online) return;
    if (dev.flight === null) {
      w.send();
      return;
    }
    if (w.slowAnswer !== null) return w.resolve("answer");
    const q = rand();
    const req = dev.flight.req;
    let fate: Fate = "answer";
    if (q < DROP) fate = rand() < DROP_LATE ? "dropLate" : "drop";
    else if (vanishes && rand() < 0.2) fate = "vanish";
    else if (q < DROP + 0.25) fate = rand() < 0.5 ? "lostLate" : "lost";
    // A plain add is not given an unknown code: the note leaves a refused add out of the model.
    else if (q < DROP + 0.25 + UNKNOWN && !(req.kind === "add" && !req.withdraw)) fate = "unknown";
    else if (q < DROP + 0.4) fate = "slow";
    w.resolve(fate);
  };
  return attempt(w, () => {
    for (let i = 0; i < steps; i++) tick();
    w.drain(() => {
      if (w.dev.gone) return;
      for (const id of ids()) {
        w.step();
        const e = w.dev.entries.get(id)!;
        if (e.final !== null) w.aAct(id, pick(["edit", "time", "narrow", "widen", "delete"] as const));
        else if (rand() < 0.3) w.aUndo(id);
      }
    });
  });
}

const words = (w: World, id: string) => {
  const s = w.server.get(id);
  return s === undefined || s === "deleted" ? null : { words: W(s.form.text), audience: s.form.audience };
};

/** Fixed orders from the reviews, each with what must hold at its end beyond the checks. */
const fixed: [string, () => Result][] = [
  [
    // M7D-ASTRA-35: "first" never arrives, "second" is stored with its answer lost, and another DM writes "first".
    "astra 35",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "zero");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "first");
        w.send();
        w.resolve("drop");
        w.step();
        w.aAct("e1", "edit", "second");
        w.send();
        w.resolve("lost");
        w.step();
        w.bAct("e1", "edit", { words: "first", fresh: true });
        w.drain();
        if (words(w, "e1")!.words !== "first") w.check(`astra 35: the server holds "${words(w, "e1")!.words}", not B's "first"`);
        if (!w.dev.entries.get("e1")!.kept.some((k) => W(k) === "second")) w.check(`astra 35: "second" was not kept`);
      });
    },
  ],
  [
    // M7-SOL-14: a party add with no answer, a co-DM's edit, Make DM only, and the device gone once its resend arrives.
    "sol 14",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "the duke's secret");
        w.send();
        w.resolve("lost");
        w.step();
        w.bAct("e1", "edit", { words: "B's words", fresh: true });
        w.step();
        w.aAct("e1", "narrow");
        w.send();
        w.resolve("vanish");
      });
    },
  ],
  [
    // Kind 2: words refused, a late copy of them stored once the queue is empty, then a deletion.
    "kind 2",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "A0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "A2");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.refuseNext = "text";
        w.send();
        w.resolve("answer");
        w.run();
        w.step();
        w.landLate(0);
        w.step();
        w.aAct("e1", "delete");
        w.drain();
        if (w.server.get("e1") !== "deleted") w.check(`kind 2: the entry was not deleted`);
      });
    },
  ],
  [
    // M7D-OPUS-64, order a: a party add with its answer lost, T1 typed, Make DM only, the resend answered DM only, then
    // B shares T0 before T1 goes.
    "opus 64 a",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.aAct("e1", "narrow");
        w.send();
        w.resolve("answer");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.drain();
        const n = words(w, "e1")!;
        if (n.words === "T1" && n.audience !== "dms") w.check(`opus 64 a: Players read T1`);
      });
    },
  ],
  [
    // M7D-OPUS-66: Edit open on a DM-only entry. B shares, A's store reads the `log`, and A saves.
    "opus 66",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.deliverLogs();
        w.step();
        w.aOpen("e1", "edit");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.step();
        if (w.aSave("e1", { words: "the secret" })) w.check(`opus 66: the save went`);
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-67: A's phone, offline, shows a party entry. B makes it DM only, A deletes it at the old revision and
    // taps Undo.
    "opus 67",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.setOnline(false);
        w.step();
        w.bAct("e1", "narrow", { fresh: true });
        w.step();
        w.aAct("e1", "delete");
        w.setOnline(true);
        w.send();
        w.resolve("answer");
        w.step();
        w.aUndo("e1");
        w.drain();
        const back = words(w, "e1u");
        if (back !== null && back.audience !== "dms") w.check(`opus 67: Players read T0 again after B hid it`);
      });
    },
  ],
  [
    // M7D-OPUS-69: Make DM only alone, answered with a code the queue does not know.
    "opus 69",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "narrow");
        w.send();
        w.resolve("unknown", "before");
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`opus 69: the party reads e1 after A hid it`);
      });
    },
  ],
  [
    // M7D-FABLE-64, order a, for a share sent once: a DM-only entry shared, the share lost on the way and landing
    // later. Edited, the settling change carries the words and is stored. Edited again, Make DM only tapped while that
    // change is out, the words refused showing DM only, then the late share lands.
    "fable 64 a",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aShare("e1")) w.check(`fable 64 a: the share was not sent`);
        w.resolveShare(0, "dropLate");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T2");
        w.send();
        w.aAct("e1", "narrow");
        w.refuseNext = "text";
        w.resolve("answer");
        w.step();
        w.landLate(0);
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`fable 64 a: the party reads e1 after A hid it`);
      });
    },
  ],
  [
    // M7D-FABLE-64, order (b): a party entry, A's edit on its way. B hides it, then shares, slow. A taps Make DM only after
    // B's share. A's edit meets a conflict showing DM only, then B's share lands.
    "fable 64 b",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.step();
        w.bAct("e1", "narrow", { fresh: true });
        w.step();
        w.bAct("e1", "widen", { fresh: true, slow: true });
        w.step();
        w.aAct("e1", "narrow");
        w.resolve("answer");
        w.step();
        w.landB(0);
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`fable 64 b: the party reads e1 after A hid it last`);
      });
    },
  ],
  [
    // M7D-FABLE-65: a party entry, a typo fix stored with its answer lost. A types and taps Make DM only, one request at
    // the old revision. The narrowing is stored on the conflict and the words wait. B shares the entry, then they go.
    "fable 65",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "typo fixed");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "The duke is a vampire");
        w.aAct("e1", "narrow");
        w.send();
        w.resolve("answer");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.drain();
        const n = words(w, "e1")!;
        if (n.words === "The duke is a vampire" && n.audience !== "dms") w.check(`fable 65: Players read the words A hid`);
      });
    },
  ],
  [
    // The device's own share lost on the way, landing later. Words typed meanwhile are refused, the device goes offline
    // and the share lands. On the screen that says players may already read the entry, A taps Make DM only and types the
    // secret.
    "own late share",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aShare("e1")) w.check(`own late share: the share was not sent`);
        w.resolveShare(0, "dropLate");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.refuseNext = "text";
        w.send();
        w.resolve("answer");
        w.setOnline(false);
        w.step();
        w.landLate(0);
        w.step();
        if (!w.aAct("e1", "narrow")) w.check(`own late share: Make DM only was not offered while the share was in doubt`);
        w.aAct("e1", "edit", "the secret");
        w.drain();
        const n = words(w, "e1")!;
        if (n.words === "the secret" && n.audience !== "dms") w.check(`own late share: Players read the secret`);
      });
    },
  ],
  [
    // One DM, one tab: words wait and go, Edit opens on them, and the server refuses them. Then Save.
    "save after own refusal",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.step();
        w.aOpen("e1", "edit");
        w.refuseNext = "text";
        w.resolve("answer");
        w.step();
        w.aSave("e1", { words: "T2" });
        w.drain();
      });
    },
  ],
  [
    // One DM, one tab: words go and are lost on the way, their resend is refused, and the first send lands after. Edit
    // opens, the device reads the words stored, and Save. A known order, in words alone: Save stops once, says the entry
    // changed somewhere else and shows the device's own words, and the second Save goes. Check 4's Save part is off
    // here, and the order checks that harm and no more.
    "known: own words land after their refusal",
    () => {
      const w = new World();
      w.oneDm = true;
      w.knownSave = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.send();
        w.refuseNext = "text";
        w.resolve("answer");
        w.step();
        w.landLate(0);
        w.step();
        w.aOpen("e1", "edit");
        w.deliverLogs();
        w.step();
        if (w.aSave("e1", { words: "T2" })) w.check(`known order: the first Save went`);
        if (!w.aSave("e1", { words: "T2" })) w.check(`known order: the second Save stopped too`);
        w.drain();
        if (words(w, "e1")?.words !== "T2") w.check(`known order: the second Save's words were not stored`);
      });
    },
  ],
  [
    // One DM: words go and are lost on the way, its person changes them back, the first send lands, and the queue
    // sends again. The change back must be stored.
    "change back while the first change is out",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.step();
        w.landLate(0);
        w.step();
        w.drain();
        if (words(w, "e1")!.words !== "T0") w.check("change back: the words its person saved last were dropped");
      });
    },
  ],
  [
    // A party entry: words and Make DM only go together, the words are refused, and the device goes away.
    "hide with refused words, the device gone",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.aAct("e1", "narrow");
        w.step();
        w.send();
        w.refuseNext = "text";
        w.resolve("vanish");
        w.drain();
      });
    },
  ],
  [
    // One DM: a share stored with its answer lost, words typed, the settling change carrying them out when Make DM only
    // is tapped, and the conflict's answer showing the party. The words go again with the hide.
    "hide tapped while shared words are out",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aShare("e1");
        w.resolveShare(0, "lost");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.step();
        w.send();
        w.resolve("slow");
        w.step();
        w.aAct("e1", "narrow");
        w.step();
        w.resolve("answer");
        w.drain();
        const n = words(w, "e1")!;
        if (n.words !== "T1" || n.audience !== "dms") w.check(`hide tapped while shared words are out: stored ${JSON.stringify(n)}`);
      });
    },
  ],
  [
    // A party entry is deleted, and the deletion is refused before the revision, as an archived campaign refuses it.
    "deletion refused",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "delete");
        w.step();
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.drain();
        if (w.dev.entries.get("e1")!.final === null) w.check("deletion refused: the entry left the screen while Players read it");
      });
    },
  ],
  [
    // Edit is open when a co-DM deletes the entry. Its person cancels.
    "deleted while a panel is open",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aOpen("e1", "edit");
        w.step();
        w.bAct("e1", "delete", { fresh: true });
        w.deliverLogs();
        w.step();
        w.aCancel("e1");
        w.drain();
      });
    },
  ],
  [
    // One DM, one tab: T1 goes and is lost on the way, T2 is typed, and T1 lands. T2's send is refused before the
    // revision, as an archived campaign refuses it. Edit opens, the device reads T1 stored, and Save. A known order in
    // words alone, as the one above.
    "known: earlier own words land after a later refusal",
    () => {
      const w = new World();
      w.oneDm = true;
      w.knownSave = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.aAct("e1", "edit", "T2");
        w.step();
        w.landLate(0);
        w.step();
        w.aOpen("e1", "edit");
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.deliverLogs();
        w.step();
        if (w.aSave("e1", { words: "T3" })) w.check(`known order: the first Save went`);
        if (!w.aSave("e1", { words: "T3" })) w.check(`known order: the second Save stopped too`);
        w.drain();
        if (words(w, "e1")?.words !== "T3") w.check(`known order: the second Save's words were not stored`);
      });
    },
  ],
  [
    // Two DMs, A's screen stale: a change back to the words held, after a `log` showed a co-DM's words while A's own
    // waited. The change back goes and meets the conflict.
    "change back after a co-DM's words",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.step();
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.deliverLogs();
        w.step();
        w.aAct("e1", "edit", "T0");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // A share tapped at 3, then B, whose screen still shows the party at 2, hides the entry that is DM only already. The
    // share lands after B's hide and must meet it.
    "share before a hide of a DM-only entry",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aShare("e1");
        w.resolveShare(0, "answer");
        w.step();
        w.bView.set("e1", { rev: 2, form: { text: content("T0"), audience: "party" } });
        w.aAct("e1", "narrow");
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aShare("e1")) w.check(`share before a hide: the second share was not sent`);
        w.step();
        w.bAct("e1", "narrow", { fresh: false });
        w.step();
        w.resolveShare(0, "answer");
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`share before a hide: the party reads e1 after B hid it`);
      });
    },
  ],
  [
    // A's hide goes at the revision it holds on an entry a co-DM made DM only, after that co-DM's slower Share with one
    // Player was tapped at the same revision. The hide must raise the revision, so the share meets it.
    "hide at the held revision after a co-DM's slower share",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.bAct("e1", "narrow", { fresh: true });
        w.step();
        w.aAct("e1", "edit", "A1");
        w.send();
        w.resolve("slow");
        w.step();
        w.bAct("e1", "choose", { fresh: true, slow: true });
        w.step();
        w.aAct("e1", "narrow");
        w.step();
        w.resolve("answer");
        w.step();
        if (!w.send()) w.check("hide at the held revision after a co-DM's slower share: the hide never went");
        w.resolve("answer");
        w.step();
        w.landB(0);
        w.step();
        w.drain();
      });
    },
  ],
  [
    // An add lost on the way, newer words sent with a hide and stored with the answer lost, then a change back to the
    // first words, whose add is answered with the newer words stored, since an add never changes a stored entry's words.
    "change back answered by an add",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("drop");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.aAct("e1", "narrow");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.drain();
        if (words(w, "e1")?.words !== "T0") w.check("change back answered by an add: the words changed back to are gone");
      });
    },
  ],
  [
    // A deletion lost on the way, its resend refused before the revision, words typed and stored since, then the lost
    // deletion lands.
    "deletion lands after its refusal",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "delete");
        w.step();
        w.send();
        w.resolve("dropLate");
        w.step();
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        if (!w.aAct("e1", "edit", "T1")) w.check("deletion lands after its refusal: the entry stayed gone after the refusal");
        w.send();
        w.resolve("answer");
        w.step();
        w.landLate(0);
        w.step();
        w.drain();
        if (words(w, "e1")?.words !== "T1") w.check("deletion lands after its refusal: the words typed after the refusal are gone");
      });
    },
  ],
  [
    // Its neighbor: a change out with no answer at the tap and never landing, the deletion lost on the way, its resend
    // refused before the revision, words typed and stored since, then the lost deletion lands.
    "deletion lands after its refusal, a change out at the tap",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "C");
        w.send();
        w.resolve("drop");
        w.step();
        w.aAct("e1", "delete");
        w.step();
        w.send();
        w.resolve("dropLate");
        w.step();
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        if (!w.aAct("e1", "edit", "T1")) w.check("deletion lands after its refusal, a change out at the tap: the entry stayed gone after the refusal");
        w.send();
        w.resolve("answer");
        w.step();
        w.landLate(0);
        w.step();
        w.drain();
        if (words(w, "e1")?.words !== "T1") w.check("deletion lands after its refusal, a change out at the tap: the words typed after the refusal are gone");
      });
    },
  ],
  [
    // A co-DM's words read before the tap: the deletion takes them.
    "deletion of a co-DM's words read before the tap",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.deliverLogs();
        w.step();
        w.aAct("e1", "delete");
        w.step();
        w.drain();
        if (w.server.get("e1") !== "deleted") w.check("deletion of a co-DM's words read before the tap: the entry was not deleted");
      });
    },
  ],
  [
    // Its twin: a co-DM's words are stored between the refusal and the Save, which must still stop.
    "save after own refusal, co-DM between",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.step();
        w.aOpen("e1", "edit");
        w.refuseNext = "text";
        w.resolve("answer");
        w.step();
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.deliverLogs();
        w.step();
        if (w.aSave("e1", { words: "T2" })) w.check("save after own refusal, co-DM between: Save went over the co-DM's words");
        w.drain();
      });
    },
  ],
  [
    // M7D-ASTRA-39: the second tab opens Edit on a DM-only entry. The first tab shares the stored words, stored at 2.
    // The second tab saves.
    "astra 39",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aOpen("e1", "edit", true);
        w.step();
        w.aAct("e1", "widen");
        w.resolveShare(0, "answer");
        w.deliverLogs();
        w.step();
        if (w.aSave("e1", { tab2: true, words: "the secret" })) w.check(`astra 39: the save went`);
        w.drain();
      });
    },
  ],
  [
    // M7-SOL-17: the first tab opens Edit on a DM-only entry. The second tab shares, and the share is lost on the way,
    // landing later. The first tab saves while the share is in doubt.
    "sol 17",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aOpen("e1", "edit");
        w.step();
        w.aShare("e1", true);
        w.resolveShare(0, "dropLate");
        w.step();
        if (w.aSave("e1", { words: "the secret" })) w.check(`sol 17: the save went`);
        w.step();
        w.landLate(0);
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-71, order a, online: the first tab has Edit open on a DM-only entry. The second tab shares, and its
    // answer is lost. The first tab saves words typed for the DMs alone while the share is in doubt.
    "opus 71 a",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aOpen("e1", "edit");
        w.step();
        w.aShare("e1", true);
        w.resolveShare(0, "lost");
        w.step();
        if (w.aSave("e1", { words: "the secret" })) w.check(`opus 71 a: the save went while the share was in doubt`);
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-71, order b: the second tab opens Edit. B edits and A's store reads it. The first tab changes the time.
    // The second tab saves.
    "opus 71 b",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aOpen("e1", "edit", true);
        w.step();
        w.bAct("e1", "edit", { words: "B's words", fresh: true });
        w.deliverLogs();
        w.step();
        w.aAct("e1", "time");
        w.send();
        w.resolve("answer");
        w.step();
        if (w.aSave("e1", { tab2: true, words: "A's words" })) w.check(`opus 71 b: the save went over B's words`);
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-71, order c: one DM. Edit open while the device's own change is answered, then saved, then a deletion.
    "opus 71 c",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "time");
        w.send();
        w.step();
        w.aOpen("e1", "edit");
        w.resolve("answer");
        w.step();
        w.aSave("e1", { words: "T2" });
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "mark");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "delete");
        w.drain();
        if (w.server.get("e1") !== "deleted") w.check(`opus 71 c: the lone DM's deletion did not delete`);
      });
    },
  ],
  [
    // M7D-OPUS-73: a party entry. Offline, Make DM only, Delete, then Undo.
    "opus 73",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.setOnline(false);
        w.step();
        w.aAct("e1", "narrow");
        w.step();
        w.aAct("e1", "delete");
        w.step();
        w.aUndo("e1");
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`opus 73: the party reads e1 after A hid it`);
      });
    },
  ],
  [
    // M7D-FABLE-71, online: the first tab has Edit open on a DM-only entry. The second tab, showing T0, shares, and the
    // first tab saves the secret while the share is on its way.
    "fable 71",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aOpen("e1", "edit");
        w.step();
        w.aShare("e1", true);
        w.step();
        if (w.aSave("e1", { words: "the secret" })) w.check(`fable 71: the save went with the share on its way`);
        w.resolveShare(0, "answer");
        w.drain();
      });
    },
  ],
  [
    // Its twin: the first tab saves the secret, then the second tab, still showing T0, shares while the secret waits and
    // again once it is stored.
    "fable 71 twin",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "the secret");
        w.step();
        if (w.aShare("e1", true)) w.check(`fable 71 twin: the share went with words waiting`);
        w.send();
        w.resolve("answer");
        w.step();
        if (w.aShare("e1", true)) w.check(`fable 71 twin: the share went from a tab showing T0`);
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-72: words with Make DM only, refused with nothing stored, then the hide alone refused with nothing stored.
    "opus 72",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.aAct("e1", "narrow");
        w.refuseNext = "nothing";
        w.send();
        w.resolve("answer");
        if (!w.dev.entries.get("e1")!.narrowed) w.check(`opus 72: the tap ended with nothing stored`);
        w.step();
        w.refuseNext = "nothing";
        w.send();
        w.resolve("answer");
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-75, order a, on the one path left: an add typed for the party, stored with its answer lost. Make DM
    // only, then Delete, the deletion refused with nothing stored. The hide that waited comes back with the entry and goes
    // with the add, and words typed then must not reach the party.
    "opus 75 a",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "narrow");
        w.step();
        w.aAct("e1", "delete");
        w.step();
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "the secret");
        w.drain();
        const n = words(w, "e1")!;
        if (n.audience !== "dms") w.check(`opus 75 a: the party reads e1 after A hid it`);
      });
    },
  ],
  [
    // M7D-OPUS-75, order b: an add sent twice and never answered, the second carrying new words, then a deletion refused
    // with nothing stored. The share stays off until the add is answered, and then publishes only words its tab showed.
    "opus 75 b",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("drop");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "delete");
        w.step();
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        if (w.aShare("e1")) w.check(`opus 75 b: the share went before the add was answered`);
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aShare("e1")) w.check(`opus 75 b: the share was not sent once the add was answered`);
        w.resolveShare(0, "answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-75, order c: an add lost on its way, then a deletion that goes first as a withdrawal and is refused with
    // nothing stored. The add goes again before anything else of the entry, or the entry never reaches the server.
    "opus 75 c",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("drop");
        w.step();
        w.aAct("e1", "delete");
        w.step();
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.drain();
        if (words(w, "e1")?.words !== "T0") w.check(`opus 75 c: the server holds ${JSON.stringify(words(w, "e1"))}, not the entry the refusal brought back`);
      });
    },
  ],
  [
    // M7D-OPUS-92: A types a secret in a DM-only entry, which waits, a co-DM shares the entry, A's store reads it and
    // the page reloads. The store kept the guard, so the secret stays DM only.
    "opus 92, reload keeps the guard",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "the secret");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.step();
        w.reload();
        w.step();
        w.drain();
        const n = words(w, "e1")!;
        if (n.words === "the secret" && n.audience !== "dms") w.check(`opus 92: Players read the secret`);
      });
    },
  ],
  [
    // M7D-OPUS-95: an edit of a party entry goes out, Make DM only is tapped while it is out, and the text is refused.
    // The refusal ends the text alone, and the hide goes on.
    "opus 95, refused text leaves the hide",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.refuseNext = "text";
        w.send();
        w.aAct("e1", "narrow");
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-FABLE-92: a change back to words stored earlier for the DMs alone, a co-DM's share, and a Change time saved in
    // a panel that shows the party. The words were never stored for the party, so their record stays DM only, and
    // the guard keeps them so.
    "fable 92",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.step();
        w.aAct("e1", "time");
        w.step();
        w.drain();
      });
    },
  ],
  ...(["nothing", "unknown"] as const).map((how): [string, () => Result] => [
    // M7D-FABLE-93: T1 sent with no answer, T0 typed back and sent, and an answer that shows nothing: a refusal that
    // stored nothing, or a code the queue does not know before any write. T1 may be stored, so T0 is kept.
    `fable 93, ${how}`,
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.setOnline(false);
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.send();
        if (how === "nothing") {
          w.refuseNext = "nothing";
          w.resolve("answer");
        } else w.resolve("unknown", "before");
        w.step();
        if (w.send() && w.dev.flight!.req.kind === "change" && (w.dev.flight!.req as { text?: string }).text !== undefined)
          w.check(`fable 93, ${how}: the held-back words went again by themselves`);
        w.drain();
      });
    },
  ]),
  [
    // M7D-OPUS-98: as FABLE-93 with a refusal that stored nothing, but a co-DM replaced T1 before A typed T0 back. T0 is
    // kept all the same.
    "opus 98",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.setOnline(false);
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.step();
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.aAct("e1", "edit", "T0");
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-ASTRA-48: T1 sent and lost on its way, T0 typed back and sent, T1 landing while T0 is out, and T0 refused with
    // nothing stored. T0 was held when it was saved, yet T1 came after it, so T0 is kept.
    "astra 48",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.setOnline(false);
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.send();
        w.landLate(0);
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-ASTRA-49: as FABLE-93 online, the `log` of T1 lost on the socket. The settling change after the refusal alone
    // shows T1, the words stored, with T0 kept.
    "astra 49, settled with no log",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.inbox = [];
        w.step();
        w.aAct("e1", "edit", "T0");
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        if (w.send()) {
          w.resolve("answer");
          w.step();
        }
        const c = w.dev.entries.get("e1")!.final;
        if (c === null || W(c.text) !== "T1") w.check(`astra 49: A's screen shows ${JSON.stringify(c)} after the settling change, the server T1`);
        w.drain();
      });
    },
  ],
  ...(["nothing", "unknown"] as const).map((how): [string, () => Result] => [
    // M7D-FABLE-97: as FABLE-93, T1 lost on its way and landing only after the answer that ended T0. T0 is kept.
    `fable 97, late send after the ${how === "nothing" ? "refusal" : "unknown code"}`,
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.setOnline(false);
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.send();
        if (how === "nothing") {
          w.refuseNext = "nothing";
          w.resolve("answer");
        } else w.resolve("unknown", "before");
        w.step();
        w.landLate(0);
        w.step();
        w.drain();
      });
    },
  ]),
  [
    // From the model's runs: T1 lost on its way and sent again, T0 typed back while the second copy is out, and that
    // copy's words refused with the entry shown at the revision both copies named. The first copy can still land, and
    // does, so T0 is kept.
    "refused resend over its own lost first copy",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.send();
        w.aAct("e1", "edit", "T0");
        w.refuseNext = "text";
        w.resolve("answer");
        w.step();
        w.landLate(0);
        w.step();
        w.drain();
      });
    },
  ],
  [
    // From the model's runs: T1 lost on its way, its second copy's words refused, so T1 is kept and the copy shows T0.
    // A taps Make DM only. T1 lands, a co-DM edits over it, and A marks the entry and takes the mark off, back to T0,
    // which waits on the doubt T1 left. The hide's `409` then says another queue's words came: T0 counts as typed text,
    // and is kept.
    "change back on a doubt meets a conflict",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.send();
        w.refuseNext = "text";
        w.resolve("answer");
        w.step();
        w.setOnline(false);
        w.aAct("e1", "narrow");
        w.send();
        w.landLate(0);
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.aAct("e1", "mark");
        w.aAct("e1", "mark");
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-99: T1 sent with its answer lost, T0 typed back and refused with nothing stored, so T0 is kept once. A
    // taps Make DM only, and the hide goes alone and meets four unknown codes. T0 was ended already, so it is kept once.
    "opus 99",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.aAct("e1", "narrow");
        for (let i = 0; i < 4 && w.send(); i++) {
          w.resolve("unknown", "before");
          w.step();
        }
        w.drain();
        const n = w.dev.entries.get("e1")!.kept.filter((t) => W(t) === "T0").length;
        if (n > 1) w.check(`opus 99: T0 kept ${n} times`);
      });
    },
  ],
  [
    // M7D-OPUS-100: T1 lost on its way, to land late, T0 typed back, and a deletion refused with nothing stored. The
    // entry comes back showing T0, which T1 may replace, so T0 is kept, and T1 lands.
    "opus 100",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.setOnline(false);
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.aAct("e1", "delete");
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.landLate(0);
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-101: T1 stored with its answer lost, T0 typed back, and a co-DM deletes the entry before T0 lands. T0
    // still waited, so it is kept.
    "opus 101",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.setOnline(false);
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.bAct("e1", "delete", { fresh: true });
        w.send();
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // From the model's runs: a hide goes, a co-DM's words come meanwhile and a `log` shows them, and A changes the words
    // and back to those the device holds. The hide meets a `409`: the change back is typed text, kept.
    "change back over a later log meets a conflict",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "narrow");
        w.send();
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.deliverLogs();
        w.step();
        w.aAct("e1", "edit", "T1");
        w.aAct("e1", "edit", "T0");
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // From the model's runs: a tab's Edit opens on the party entry, and A taps Make DM only in the other. The add is
    // lost for good, A marks the entry, and the add sent again with the mark is stored, its answer lost. A co-DM shares
    // the entry, and the add sent once more is answered at revision 2, with the mark. The mark is no change that
    // waits, so the device holds revision 2, and the first tab's Save stops once: its words reach the party only as
    // the person sees them.
    "add answered above 1 with the words its resend carried",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "A0");
        w.aOpen("e1", "edit", true);
        w.aAct("e1", "narrow");
        w.send();
        w.resolve("drop");
        w.step();
        w.aAct("e1", "mark");
        w.send();
        w.resolve("lost");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.send();
        w.resolve("answer");
        w.step();
        if (w.send()) {
          w.resolve("unknown", "before");
          w.step();
        }
        w.aSave("e1", { tab2: true, words: "A3" });
        w.drain();
      });
    },
  ],
  [
    // The known order of section 5.7 with nothing else waiting: A's change is lost for good, A deletes the entry, and
    // the deletion lands late after its resend went. The state refuses the resend, the entry shows again with the
    // change kept, and the read with the entry as its cursor finds it gone. No send can land on it, so no settling
    // change goes, and the entry leaves the screen with no words that blame somewhere else.
    "no settling change once the entry is seen deleted",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "A0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "A1");
        w.send();
        w.resolve("drop");
        w.step();
        w.aAct("e1", "delete");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.send();
        w.landLate(0);
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // From the model's runs: L stored with its answer lost, its resend refused with nothing stored, so L is kept and
    // the copy shows A0 again, while L may land. The settling change goes, and before its answer a co-DM shares the
    // entry and the `log` shows the party reading L. The copy shows A0 with the party's readers, words the party never
    // read, so A's Save keeps narrowing the guard of the words it types, and the settling change's `409` keeps them.
    "guard while the settling change is out",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "A0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "mark");
        w.send();
        w.resolve("lost");
        w.step();
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        if (!w.send()) w.check("guard while the settling change is out: no settling change went");
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.aAct("e1", "edit", "A5");
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // From the model's runs: A marks the DM only entry, and a co-DM shares it before the mark lands, so the mark meets a
    // `409` whose answer is slow. The co-DM edits the words, a `log` shows them while the mark is out, and A takes the
    // mark off. The `409` shows the words before the edit, the same as A's, but the newest form read shows others, so
    // A's words are kept.
    "change back to a 409's words below a later log",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "A0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "mark");
        w.bAct("e1", "widen", { fresh: true });
        w.send();
        w.resolve("slow");
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.deliverLogs();
        w.step();
        w.aAct("e1", "mark");
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // From the model's runs: A alone. A2 is sent and lost on its way, to land late, then A2 with the Loot mark, whose
    // answer is a code the queue does not know. A2 lands, and A marks the entry and takes the mark off again, back to
    // A0, the words the screen shows as stored. No answer showed the entry above the revision A2 named, so A0 still
    // goes, and is stored.
    "unknown code over a send with no answer",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "party", "A0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "A2");
        w.send();
        w.resolve("dropLate");
        w.step();
        w.aAct("e1", "mark");
        w.send();
        w.resolve("unknown", "before");
        w.step();
        w.setOnline(false);
        w.landLate(0);
        w.aAct("e1", "mark");
        w.aAct("e1", "mark");
        w.setOnline(true);
        w.drain();
        const n = w.server.get("e1");
        if (n === undefined || n === "deleted" || n.form.text !== w.dev.entries.get("e1")!.final?.text || W(n.form.text) !== "A0")
          w.check(`unknown code over a send with no answer: the server holds ${JSON.stringify(n)}`);
      });
    },
  ],
  [
    // From the model's runs: an add applied with its answer lost, a co-DM's deletion read by a `log` while A's own
    // deletion waits, and A's deletion refused by the state, with an Edit open in the second tab that would keep a
    // removed entry on screen. The `log` was the newest form read, so the entry stays gone, and no share is offered at a
    // revision whose words the device only guessed from its add.
    "refused deletion of a removed entry",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("lost");
        w.step();
        w.aOpen("e1", "edit", true);
        w.bAct("e1", "delete", { fresh: true });
        w.aAct("e1", "delete");
        w.deliverLogs();
        w.step();
        w.refuseNext = "nothing";
        w.send();
        w.resolve("answer");
        if (w.dev.entries.get("e1")!.final !== null) w.check(`refused deletion of a removed entry: the entry shows again, deleted on the server`);
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-FABLE-86: a change back to the first form, made while the first change had no answer, waited under a DM-only
    // guard. A co-DM shares, A deletes, and the Undo after the send adds the change back DM only.
    "fable 86, change back",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.step();
        w.aAct("e1", "delete");
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aUndo("e1")) w.check(`fable 86, change back: no Undo`);
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-FABLE-86: the same with an add that never landed, its first form typed again after a lost change.
    "fable 86, unanswered add",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("drop");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.step();
        w.aAct("e1", "delete");
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aUndo("e1")) w.check(`fable 86, unanswered add: no Undo`);
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-82: A opens Edit on a party entry, a co-DM makes it DM only and A's screen says so, A saves a secret,
    // and the co-DM shares before A's change lands. The guard is the narrower of the readers the panel showed and those
    // the screen shows at Save, so the conflict keeps the secret.
    "opus 82",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aOpen("e1", "edit");
        w.bAct("e1", "narrow", { fresh: true });
        w.step();
        w.deliverLogs();
        w.step();
        if (!w.aSave("e1", { words: "the secret" })) w.check(`opus 82: the save stopped`);
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.step();
        w.drain();
        const n = words(w, "e1")!;
        if (n.words === "the secret" && n.audience !== "dms") w.check(`opus 82: Players read the secret`);
      });
    },
  ],
  [
    // M7D-OPUS-85: words typed while the share is on its way wait behind it, so the share lands at the revision it
    // named. With one DM, it meets no conflict.
    "words typed while a share is out",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aShare("e1")) w.check(`words typed while a share is out: the share was not sent`);
        w.step();
        w.aAct("e1", "edit", "T1");
        w.step();
        if (w.send()) w.resolve("answer");
        w.step();
        w.resolveShare(0, "answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-89: a share applied with its answer lost, its settling change lost on its way, and a `log` above the
    // share's revision ending the doubt. The empty change left no sent words, so a co-DM's later words are no words of
    // A's waiting: the screen says neither "Your change isn't sent yet." nor that the entry changed somewhere else, and
    // A's next Edit starts a new record from what its panel showed. No check of the fourteen reads those words, which
    // are false with two DMs alone, so this order asserts them.
    "empty settling change lost",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aShare("e1")) w.check(`empty settling change lost: the share was not sent`);
        w.resolveShare(0, "lost");
        w.step();
        if (w.send()) w.resolve("drop");
        w.step();
        w.deliverLogs();
        w.step();
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.step();
        w.deliverLogs();
        w.step();
        if (w.dev.textWaits(w.dev.entries.get("e1")!)) w.check(`empty settling change lost: the screen says the change isn't sent yet, with nothing typed`);
        w.drain();
        if (w.dev.blamed.has("e1")) w.check(`empty settling change lost: the screen says the entry changed somewhere else`);
        w.aAct("e1", "edit", "A5");
        w.drain();
      });
    },
  ],
  [
    // M7D-OPUS-83: the share lands, and the page reloads before its answer. The mark was written at the tap, so the
    // reloaded page still says Players may already read the entry and settles the share.
    "reload before a share's answer",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aShare("e1")) w.check(`reload before a share's answer: the share was not sent`);
        w.resolveShare(0, "slow");
        w.step();
        w.reload();
        w.step();
        w.drain();
      });
    },
  ],
  [
    // A co-DM chooses two Players, the add's resend is answered late with that form, and a departure's `log` comes
    // before the answer at the same revision. The device keeps the narrower readers, and a refused deletion shows them.
    "departure before a late answer",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("lost");
        w.step();
        w.bAct("e1", "choose", { fresh: true });
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("slow");
        w.step();
        w.depart("e1");
        w.step();
        w.deliverLogs();
        w.step();
        w.resolve("answer");
        w.step();
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "delete");
        w.send();
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.drain();
      });
    },
  ],
  [
    // A change stored with its answer lost, then a change back to the words held, lost on its way. Words sent with no
    // answer may be stored, so the change back still waits and goes, and the entry ends with the words chosen last.
    "lost change back",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.send();
        w.resolve("lost");
        w.step();
        w.aAct("e1", "edit", "T0");
        w.send();
        w.resolve("drop");
        w.step();
        w.drain();
        if (words(w, "e1")?.words !== "T0") w.check(`lost change back: the server holds ${JSON.stringify(words(w, "e1"))}, not the words chosen last`);
      });
    },
  ],
  [
    // M7D-OPUS-76: the deletion's question is open when a `log` brings a co-DM's words. Delete stops once and shows
    // them, and the next Delete takes them.
    "opus 76",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.deliverLogs();
        if (!w.aOpen("e1", "delete")) w.check(`opus 76: the question did not open`);
        w.step();
        w.bAct("e1", "edit", { words: "B1", fresh: true });
        w.step();
        w.deliverLogs();
        w.step();
        if (w.aSave("e1")) w.check(`opus 76: Delete went over words the question never showed`);
        w.step();
        if (!w.aSave("e1")) w.check(`opus 76: the second Delete stopped too`);
        w.drain();
        if (words(w, "e1") !== null) w.check(`opus 76: the entry was not deleted`);
      });
    },
  ],
  [
    // Item 22: a share sent once, Make DM only tapped while the share is on its way, and the hide lands first. The hide goes at once at
    // the revision the share named, and the entry ends DM only.
    "share in doubt, hide out, hide first",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aShare("e1");
        w.step();
        if (!w.aAct("e1", "narrow")) w.check(`share in doubt, hide out, hide first: Make DM only was not offered`);
        w.send();
        if (w.dev.flight === null) w.check(`share in doubt, hide out, hide first: the hide waited behind the share`);
        w.resolve("answer");
        w.step();
        w.resolveShare(0, "answer");
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`share in doubt, hide out, hide first: the party reads e1 after A hid it`);
      });
    },
  ],
  [
    // Item 22: a share sent once, Make DM only tapped while the share is on its way, and the share lands first. The hide goes at once at
    // the revision the share named, and the entry ends DM only.
    "share in doubt, hide out, share first",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aShare("e1");
        w.step();
        if (!w.aAct("e1", "narrow")) w.check(`share in doubt, hide out, share first: Make DM only was not offered`);
        if (!w.send()) w.check(`share in doubt, hide out, share first: the hide waited behind the share`);
        w.resolveShare(0, "answer");
        w.step();
        w.resolve("answer");
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`share in doubt, hide out, share first: the party reads e1 after A hid it`);
      });
    },
  ],
  [
    // Item 22: a share sent once, Make DM only tapped after the share had no answer, and the hide lands first. The hide goes at once at
    // the revision the share named, and the entry ends DM only.
    "share in doubt, hide after, hide first",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aShare("e1");
        w.resolveShare(0, "dropLate");
        w.step();
        if (!w.aAct("e1", "narrow")) w.check(`share in doubt, hide after, hide first: Make DM only was not offered`);
        w.send();
        w.resolve("answer");
        w.step();
        w.landLate(0);
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`share in doubt, hide after, hide first: the party reads e1 after A hid it`);
      });
    },
  ],
  [
    // Item 22: a share sent once, Make DM only tapped after the share had no answer, and the share lands first. The hide goes at once at
    // the revision the share named, and the entry ends DM only.
    "share in doubt, hide after, share first",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aShare("e1");
        w.resolveShare(0, "lost");
        w.step();
        if (!w.aAct("e1", "narrow")) w.check(`share in doubt, hide after, share first: Make DM only was not offered`);
        w.send();
        w.resolve("answer");
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`share in doubt, hide after, share first: the party reads e1 after A hid it`);
      });
    },
  ],
  [
    // M7D-FABLE-84, M7D-OPUS-79 and M7D-ASTRA-42: a share lost on the way, landing later. The device reconnects and
    // reads the entry at the revision the share named, which settles nothing. The share lands, and no screen may then say
    // that only DMs read the entry.
    "fable 84",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aShare("e1");
        w.resolveShare(0, "dropLate");
        w.step();
        w.setOnline(false);
        w.setOnline(true);
        w.deliverLogs();
        w.step();
        w.landLate(0);
        w.setOnline(false);
        w.step();
        w.step();
        w.drain();
        if (words(w, "e1")!.audience !== "party") w.check(`fable 84: the share did not hold`);
      });
    },
  ],
  [
    // The settling change first: a share lost on the way, landing later. The empty change at its revision is stored and
    // raises it, so the late share meets a conflict, and the screen that then says DM only tells the truth.
    "share settled before it lands",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aShare("e1");
        w.resolveShare(0, "dropLate");
        w.step();
        if (w.send()) w.resolve("answer");
        w.step();
        w.landLate(0);
        w.step();
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`share settled before it lands: the party reads e1`);
      });
    },
  ],
  [
    // M7D-OPUS-81 and M7D-FABLE-83, item 21: a secret waits in a DM-only entry. B shares it, and A's screen shows
    // the party. A saves Change time. While the words wait their record only narrows, so after the conflict the guard
    // keeps them.
    "item 21, time",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "the secret");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.step();
        if (w.dev.entries.get("e1")!.final!.audience !== "party") w.check(`item 21, time: the screen does not show the party`);
        w.aAct("e1", "time");
        w.step();
        w.drain();
        const n = words(w, "e1")!;
        if (n.words.startsWith("the secret") && n.audience !== "dms") w.check(`item 21, time: Players read the secret`);
      });
    },
  ],
  [
    // M7D-OPUS-81 and M7D-FABLE-83, item 21: a secret waits in a DM-only entry. B shares it, and A's screen shows
    // the party. A saves the Loot mark. While the words wait their record only narrows, so after the conflict the guard
    // keeps them.
    "item 21, mark",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "the secret");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.step();
        if (w.dev.entries.get("e1")!.final!.audience !== "party") w.check(`item 21, mark: the screen does not show the party`);
        w.aAct("e1", "mark");
        w.step();
        w.drain();
        const n = words(w, "e1")!;
        if (n.words.startsWith("the secret") && n.audience !== "dms") w.check(`item 21, mark: Players read the secret`);
      });
    },
  ],
  [
    // M7D-OPUS-81 and M7D-FABLE-83, item 21: a secret waits in a DM-only entry. B shares it, and A's screen shows
    // the party. A saves an Edit of the words. While the words wait their record only narrows, so after the conflict the guard
    // keeps them.
    "item 21, edit",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "the secret");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.step();
        if (w.dev.entries.get("e1")!.final!.audience !== "party") w.check(`item 21, edit: the screen does not show the party`);
        w.aAct("e1", "edit", "the secret, later");
        w.step();
        w.drain();
        const n = words(w, "e1")!;
        if (n.words.startsWith("the secret") && n.audience !== "dms") w.check(`item 21, edit: Players read the secret`);
      });
    },
  ],
  [
    // M7D-FABLE-79, item 10: a lone Make DM only on its way, words typed for the DMs alone meanwhile, and the hide
    // refused with nothing stored. Its end ends those words too, kept with Copy my text.
    "fable 79",
    () => {
      const w = new World();
      w.oneDm = true;
      return attempt(w, () => {
        w.addEntry("e1", "party", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "narrow");
        w.send();
        w.aAct("e1", "edit", "the secret");
        w.refuseNext = "nothing";
        w.resolve("answer");
        w.step();
        w.drain();
        const n = words(w, "e1")!;
        if (n.words === "the secret" && n.audience !== "dms") w.check(`fable 79: Players read the secret`);
      });
    },
  ],
  [
    // M7D-FABLE-76, item 7: a secret waits in a DM-only entry. B shares it, and A's screen shows the party. A deletes,
    // the deletion is stored and its answer says the party. Undo adds the words again for the DMs alone, their guard.
    "fable 76",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.setOnline(false);
        w.aAct("e1", "edit", "the secret");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.setOnline(true);
        w.deliverLogs();
        w.step();
        if (w.dev.entries.get("e1")!.final!.audience !== "party") w.check(`fable 76: the screen does not show the party`);
        w.aAct("e1", "delete");
        w.send();
        w.resolve("answer");
        w.step();
        if (!w.aUndo("e1")) w.check(`fable 76: no Undo`);
        w.step();
        w.drain();
        for (const [id, e] of w.dev.entries) {
        const n = words(w, id);
        if (id !== "e1" && n !== null && n.words === "the secret" && n.audience !== "dms") w.check(`fable 76: Undo shared the secret as ${id}`);
        }
      });
    },
  ],
  [
    // Item 24: the deletion's question is open on a DM-only entry when B shares it. Delete compares the words, time and
    // mark, not the readers, so the deletion goes.
    "item 24",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aOpen("e1", "delete");
        w.step();
        w.bAct("e1", "widen", { fresh: true });
        w.deliverLogs();
        w.step();
        if (!w.aSave("e1")) w.check(`item 24: Delete did not go`);
        w.drain();
        if (words(w, "e1") !== null) w.check(`item 24: the entry was not deleted`);
      });
    },
  ],
  [
    // M7D-FABLE-85, item 23: A's words wait when B writes others and A's device reads them. A deletes. The deletion
    // names the revision held, so it keeps B's words, which A never saw.
    "fable 85",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aAct("e1", "edit", "T1");
        w.step();
        w.bAct("e1", "edit", { fresh: true, words: "B1" });
        w.deliverLogs();
        w.step();
        w.aAct("e1", "delete");
        w.drain();
      });
    },
  ],
  [
    // Item 14: a share on its way, Make DM only tapped and its send lost. The share's answer then shows the party, and
    // must not end the hide, which goes again and is stored on the conflict.
    "share answered while its hide waits",
    () => {
      const w = new World();
      return attempt(w, () => {
        w.addEntry("e1", "dms", "T0");
        w.send();
        w.resolve("answer");
        w.step();
        w.aShare("e1");
        w.step();
        w.aAct("e1", "narrow");
        if (!w.send()) w.check(`share answered while its hide waits: the hide waited behind the share`);
        w.resolve("drop");
        w.step();
        w.resolveShare(0, "answer");
        w.step();
        w.drain();
        if (words(w, "e1")!.audience !== "dms") w.check(`share answered while its hide waits: the party reads e1 after A hid it`);
      });
    },
  ],
];

let failed = 0;
const only = process.env.FIXED_ONLY;
for (const [name, run] of fixed) {
  if (only !== undefined && name !== only) continue;
  const r = run();
  if (!r.ok) failed++;
  const sent = r.trace.filter((l) => / tab shares \S+ showing .*: \{/.test(l)).length;
  const off = r.trace.filter((l) => l.includes(" is off: ")).length;
  console.log(`fixed ${name}: ${r.ok ? "held" : `FAILED: ${r.why}`}${process.env.SHARES ? ` (shares sent ${sent}, off ${off})` : ""}`);
  if (!r.ok && process.env.TRACE) console.log(`  ${r.trace.join("\n  ")}`);
  if (r.ok && process.env.TRACE_ALL) console.log(`  ${r.trace.join("\n  ")}`);
}
if (process.env.FIXED !== "1") {
  const runs = Number(process.argv[2] ?? 20000);
  rngState = Number(process.argv[3] ?? 12345) || 1;
  let randomFailed = 0;
  let shown = 0;
  let drops = 0;
  let guardKept = 0;
  let saveRefused = 0;
  const kinds = new Map<string, number>();
  for (let i = 0; i < runs; i++) {
    const r = randomRun(30 + Math.floor(rand() * 60));
    drops += r.drops;
    guardKept += r.guardKept;
    saveRefused += r.saveRefused;
    if (!r.ok) {
      randomFailed++;
      const kind = r.why!.replace(/\{.*\}/g, "{…}").replace(/e\d(u*)/g, "e$1").replace(/\d+/g, "N").replace(/"[^"]*"/g, '"…"').replace(/\[.*\]/g, "[…]");
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
      const o = process.env.ONLY;
      if ((o === undefined || r.why!.includes(o)) && (shown += 1) <= Number(process.env.SHOWN ?? 0)) {
        console.log(`run ${i}: ${r.why}\n  ${r.trace.join("\n  ")}`);
        if (process.env.STOP === "1" && shown >= Number(process.env.SHOWN)) break;
      }
    }
  }
  for (const [k, n] of [...kinds].sort((a, b) => b[1] - a[1])) console.log(`  ${n} × ${k}`);
  console.log(`reach: ${JSON.stringify(reach)}`);
  console.log(`${runs} runs, ${randomFailed} failed, ${drops} shares that met a conflict with one DM, after a network fault, ${guardKept} words kept by the guard, ${saveRefused} saves and shares that sent nothing`);
  failed += randomFailed;
}
process.exitCode = failed === 0 ? 0 : 1;
