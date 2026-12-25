import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { pageTitleProblem, type Audience, type FieldValue, type HistoryChange, type Page, type PagesFieldEntry } from "#shared/pages.ts";
import type { Field as TypeField } from "#shared/pageTypes.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import type { PageStore } from "../lib/pageStore.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { signedOut } from "../lib/session.ts";
import { color, font, gap, leading } from "../lib/theme.ts";
import { FieldDraft, storeWrites, TITLE_PART, TrueValues, type TrueValuesState } from "../lib/trueValues.ts";
import { everShared, partLead, partWords } from "../lib/revealWords.ts";
import { titleProblemWords } from "../lib/pageWords.ts";
import { valueWords } from "../lib/valueWords.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { Add, AddLine } from "./Add.tsx";
import { AskStep } from "./AskStep.tsx";
import { AskTwiceButton } from "./AskTwice.tsx";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { fieldStyle, selectStyle } from "./Field.tsx";
import { OpenButton } from "./OpenButton.tsx";
import { PagesField } from "./PagesField.tsx";
import { SAVES_ITSELF } from "../live/reload.ts";
import { usePressGuard } from "./rowsInPlace.ts";

/*
 * A DM's alias and values only the DMs see (docs/design/m4-audiences.md,
 * sections 5.10 and 8, Appendix C): **Use an alias** and **Remove alias**
 * in **Who sees this**, each after its step, and under each field the
 * value only the DMs read, "Only you: Dead", or the Add that opens it,
 * "Location only you see". client/lib/trueValues.ts holds what they do and
 * client/lib/valueWords.ts what they say.
 */

/**
 * One page screen's writes of its alias and values, made for a DM who
 * writes the page outside the trash, else null. The server sends `values`
 * only on a page with no owner, so a promoted DM's own page has none
 * (B3-FABLE-2, M4C3-ASTRA-06).
 */
export function useTrueValues({ campaignId, page, store, session, moved }: { campaignId: string; page: Page | null; store: PageStore | null; session: ScreenSession | null; moved: () => void }): { values: TrueValues | null; state: TrueValuesState | null } {
  const writes = page !== null && page.values !== undefined && page.canEdit && !page.trashed;
  const latest = useRef({ page, moved });
  latest.current = { page, moved };
  const [values, setValues] = useState<TrueValues | null>(null);
  const pageId = page?.id ?? null;
  useEffect(() => {
    if (!writes || session === null || store === null || pageId === null) return;
    const fence = fenceNow();
    const made = new TrueValues({
      // In the page's queue, with its reads, so none sent before a write answers after it (M4C3-ASTRA-12).
      ...storeWrites(store),
      title: () => latest.current.page?.title ?? "",
      moved: () => {
        store.dispatch({ type: "read" });
        latest.current.moved();
      },
      stands: () => stands(fence),
      signedOut: () => signedOut(fence.since),
    });
    setValues(made);
    return () => {
      made.end();
      setValues(null);
    };
  }, [writes, session, store, campaignId, pageId]);
  const state = useSyncExternalStore(values?.subscribe ?? noSubscribe, values?.snapshot ?? noState);
  return { values, state: values === null ? null : state };
}

const noSubscribe = () => () => undefined;
const noState = (): TrueValuesState | null => null;

/**
 * **Use an alias** and **Remove alias** (section 5.10), in **Who sees
 * this**: the form for the title players see with the step that says who
 * reads which name from now on, or the alias that stands with its removal
 * and its step. `reveal` draws the real name's **Reveal…** on the line under
 * the alias, with what it is given at that line's other end.
 */
export function AliasControl({ page, values, state, reveal }: { page: Page; values: TrueValues; state: TrueValuesState; reveal: ((far: ReactNode) => ReactNode) | null }) {
  const alias = page.values?.alias ?? null;
  const [open, setOpen] = useState<"set" | "remove" | null>(null);
  const error = state.error?.part === TITLE_PART ? state.error.words : null;
  // Remove's step puts its own **Remove alias**, which shows players the real name, where **Reveal…** stood below.
  const guard = usePressGuard([open ?? "", error ?? ""]);
  const [typed, setTyped] = useState("");
  const problem = pageTitleProblem(typed.trim());
  const valid = problem === null;
  // What opened the form goes while it shows, so the focus goes back to what stands there after it.
  const opener = useRef<HTMLButtonElement>(null);
  useOutcomeFocus(opener, open === null);
  const remover = useRef<HTMLButtonElement>(null);
  const close = () => {
    outcomeReplacesControl();
    setOpen(null);
    setTyped("");
  };
  // Its own write is out, or waits in the page's store for the write before it.
  const [going, setGoing] = useState(false);
  const send = (out: Promise<boolean>) => {
    setGoing(true);
    void out.then((done) => {
      setGoing(false);
      if (done) close();
    });
  };
  if (open === "set") {
    return (
      <div role="group" aria-label={valueWords.useAnAlias} style={column}>
        <label htmlFor="alias-title" style={{ marginBottom: gap.line - gap.within, fontSize: font.small, color: color.textMuted }}>
          {valueWords.aliasLabel}
        </label>
        <input id="alias-title" type="text" autoComplete="off" autoFocus value={typed} placeholder={valueWords.aliasPlaceholder} onChange={(e) => setTyped(e.target.value)} style={fieldStyle} />
        {problem !== null && (
          <p id="alias-missing" style={line}>
            {problem === "empty" ? valueWords.aliasMissing : titleProblemWords(problem)}
          </p>
        )}
        {valid && <p style={line}>{valueWords.aliasStep(page.title, typed.trim())}</p>}
        {valid && (page.values?.linkedFrom ?? 0) > 0 && <p style={line}>{valueWords.linksStep(page.title, typed.trim(), page.values?.linkedFrom ?? 0)}</p>}
        {error !== null && (
          <p role="status" style={{ ...line, color: color.dangerText }}>
            {error}
          </p>
        )}
        <Foot
          leave={
            <Button kind="leave" onClick={close}>
              {valueWords.cancel}
            </Button>
          }
        >
          <Button
            kind="main"
            disabled={!valid}
            aria-describedby={valid ? undefined : "alias-missing"}
            aria-busy={going || undefined}
            onClick={() => send(values.setAlias(typed.trim()))}
          >
            {valueWords.useAlias}
          </Button>
        </Foot>
      </div>
    );
  }
  if (alias === null) {
    return (
      <AddLine under="words">
        <Add
          ref={opener}
          onClick={() => {
            values.dismiss();
            setOpen("set");
          }}
        >
          {valueWords.useAnAlias}
        </Add>
      </AddLine>
    );
  }
  const removes = (
    <Button
      ref={remover}
      kind="remove"
      sign="trash-2"
      aria-label={valueWords.removeAlias}
      aria-expanded={open === "remove"}
      onClick={() => {
        values.dismiss();
        setOpen(open === "remove" ? null : "remove");
        setTyped("");
      }}
    >
      {valueWords.remove}
    </Button>
  );
  return (
    <div {...guard} style={{ ...column, width: "100%" }}>
      <div style={{ ...row, flexWrap: "nowrap" }}>
        <p style={{ ...line, flex: 1, minWidth: 0 }}>{valueWords.forPlayers(alias)}</p>
        <OpenButton
          ref={opener}
          open={false}
          aria-label={valueWords.changeAlias}
          onClick={() => {
            values.dismiss();
            setTyped(alias);
            setOpen("set");
          }}
        >
          {valueWords.change}
        </OpenButton>
      </div>
      {reveal === null ? <Foot far={removes} /> : reveal(removes)}
      {open === "remove" && (
        <AskStep
          question={valueWords.removeStep(page.title)}
          opener={remover}
          leave={valueWords.cancel}
          onLeave={() => setOpen(null)}
          act={
            <Button
              kind="remove"
              armed
              sign="trash-2"
              aria-busy={going || undefined}
              onClick={() => send(values.removeAlias())}
            >
              {valueWords.removeAlias}
            </Button>
          }
        >
          {error !== null && (
            <p role="status" style={{ ...line, color: color.dangerText }}>
              {error}
            </p>
          )}
        </AskStep>
      )}
    </div>
  );
}

/** The kinds of field whose value only the DMs see the panel writes here: one value, chosen or typed, or the pages a pages field names. */
export function takesOnlyYou(field: TypeField): boolean {
  return field.kind === "text" || field.kind === "number" || field.kind === "choice" || field.kind === "date" || field.kind === "pages";
}

/**
 * Under a pages field, for a DM (section 5.10, M4C3-OPUS-9): the pages
 * only the DMs read it names, "Location, only you", each a link while it
 * reads, with the field's own controls while they write the page, or
 * nothing until its Add opens it (`adding`). Its entries are link rows of
 * the value's own, which no reader of the page-wide value reads.
 */
export function OnlyYouPages({
  field,
  page,
  values,
  state,
  store,
  links,
  adding,
  setAdding,
  history = null,
}: {
  field: Extract<TypeField, { kind: "pages" }>;
  page: Page;
  values: TrueValues | null;
  state: TrueValuesState | null;
  store: PageStore;
  links: { calls: LinkCalls; canCreate: boolean; audience: Audience };
  adding: boolean;
  setAdding: (on: boolean) => void;
  /** The page's history as the DM last read it, which says whether the value was ever shared, or null while it cannot tell (`removalHistory()`). */
  history?: readonly HistoryChange[] | null;
}) {
  const part = page.values?.parts.find((p) => p.part === field.key);
  const held = part !== undefined;
  const stored = held ? page.fields[field.key] : undefined;
  useEffect(() => {
    if (held) setAdding(false);
  }, [held]);
  const write = (value: PagesFieldEntry[] | null): Promise<boolean> => (values === null ? Promise.resolve(false) : values.setValue(field.key, value));
  const writes = values !== null && state !== null;
  if (!held && !(writes && adding)) return null;
  const id = `only-${field.key}`;
  const error = state?.error?.part === field.key ? state.error.words : null;
  // Its own name in each control's label, "Change Location, only you", apart from the page-wide value's beside it.
  const named = { ...field, label: `${field.label}, ${part === undefined ? valueWords.onlyYou.toLowerCase() : partWords(part)}` };
  return (
    <div style={{ ...column, width: "100%" }}>
      <label htmlFor={writes && adding ? id : undefined} style={{ marginBottom: gap.line - gap.within, fontSize: font.small, color: color.textMuted, whiteSpace: "nowrap" }}>
        {named.label}
      </label>
      <PagesField
        field={named}
        value={stored}
        links={page.links}
        labels={page.labels}
        canEdit={writes}
        store={store}
        calls={links.calls}
        canCreate={links.canCreate}
        audience={links.audience}
        id={id}
        adding={adding}
        setAdding={setAdding}
        write={write}
        // The last page's removal removes the value, which asks first while it has a reveal history (B4-FABLE-4).
        lastStep={part !== undefined && everShared(part, history) ? valueWords.removeValueStep : null}
      />
      {error !== null && (
        <p role="status" style={{ ...line, color: color.dangerText }}>
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Under a field, for a DM (section 5.10): the value only the DMs read,
 * "Only you: Dead", with its control and **Remove** while they write the
 * page, or nothing until its Add opens it (`adding`).
 *
 * `reveal` draws the value's **Reveal…** with **Remove** at the other end
 * of its line. **Remove** asks on its own spot for a value nobody else was
 * ever shown, and opens a step for one whose reveal history goes with it.
 */
export function OnlyYouValue({
  field,
  page,
  values,
  state,
  adding,
  setAdding,
  history = null,
  reveal = null,
}: {
  field: TypeField;
  page: Page;
  values: TrueValues | null;
  state: TrueValuesState | null;
  adding: boolean;
  setAdding: (on: boolean) => void;
  /** The page's history as the DM last read it, which says whether the value was ever shared, or null while it cannot tell (`removalHistory()`). */
  history?: readonly HistoryChange[] | null;
  reveal?: ((remove: ReactNode) => ReactNode) | null;
}) {
  const part = page.values?.parts.find((p) => p.part === field.key);
  const held = part !== undefined;
  const stored = held ? page.fields[field.key] : undefined;
  // A value with a reveal history asks before it is removed, by **Remove** or by emptying its field (B4-FABLE-4).
  // What opened the step: **Remove** or Enter in the emptied field, whose question then takes the focus, or the field left empty.
  const [removing, setRemoving] = useState<"asked" | "left" | null>(null);
  const remover = useRef<HTMLButtonElement>(null);
  // Its own removal is out, or waits in the page's store for the write before it.
  const [going, setGoing] = useState(false);
  // The DM's typing stays through a read that lands meanwhile, the one after their own write included (M4C3-ASTRA-02).
  const [draft] = useState(() => new FieldDraft(asText(stored)));
  const [text, setShown] = useState(draft.text);
  const setText = (next: string) => {
    draft.typed(next);
    setShown(next);
  };
  useEffect(() => {
    draft.stored(asText(stored));
    setShown(draft.text);
  }, [stored]);
  useEffect(() => {
    if (held) setAdding(false);
    setRemoving(null);
  }, [held]);
  // A widening waits until the field shows what is stored (B4-FABLE-2).
  useEffect(() => values?.track(draft), [values, draft]);
  if (values === null || state === null) {
    return held && stored !== undefined ? <p style={line}>{`${partLead(part)}: ${shown(field, stored)}`}</p> : null;
  }
  const error = state.error?.part === field.key ? state.error.words : null;
  if (!held && !adding) return null;
  // Each write settles the draft with its outcome, so an older write's read never replaces newer text and a refused
  // text stays to fix (M4C3-ASTRA-10).
  const write = (value: string | number | null) => {
    if (value === null) outcomeReplacesControl();
    const settle = draft.sent();
    setGoing(value === null);
    void values
      .setValue(field.key, value)
      .then(settle)
      .finally(() => value === null && setGoing(false));
  };
  const asks = part !== undefined && everShared(part, history);
  // Backing out keeps the value, and the field shows it again, emptied as it may have been.
  const keep = () => {
    setRemoving(null);
    draft.kept();
    draft.stored(asText(stored));
    setShown(draft.text);
  };
  const send = (raw: string, how: "asked" | "left" = "left") => {
    const value = parsed(field, raw);
    if (value === undefined) return;
    if (value === null) {
      // The open step stays as it is while its question takes the focus off the field, which is a blur of the field too.
      if (held && asks) setRemoving((now) => (how === "asked" ? how : (now ?? how)));
      else if (held) write(null);
      else {
        draft.kept();
        setAdding(false);
      }
      return;
    }
    // The text as stored goes too while an older write waits, since that write may store something else first.
    if (held && asText(stored) === raw && !draft.waiting()) {
      draft.kept();
      // The field is no longer empty, which is what asked. **Remove**'s own question still stands.
      setRemoving((now) => (now === "left" ? null : now));
      return;
    }
    // The question was about the value this one replaces.
    setRemoving(null);
    write(value);
  };
  const id = `only-${field.key}`;
  const question = `${id}-question`;
  // Named for who reads it, "Status, only you" or after a reveal "Status, shared with Bree" (section 5.12).
  const whom = part === undefined ? valueWords.onlyYou.toLowerCase() : partWords(part);
  const label = `${valueWords.remove} ${field.label}, ${whom}`;
  const removes = asks ? (
    <Button ref={remover} kind="remove" sign="trash-2" aria-expanded={removing !== null} aria-label={label} aria-busy={going || undefined} onClick={() => (removing === "asked" ? keep() : setRemoving("asked"))}>
      {valueWords.remove}
    </Button>
  ) : (
    <AskTwiceButton word={valueWords.remove} of={`${field.label}, ${whom}`} lost={valueWords.lost} aria-label={label} aria-busy={going || undefined} onAct={() => write(null)} />
  );
  return (
    <div style={{ ...column, width: "100%" }}>
      <label htmlFor={id} style={{ marginBottom: gap.line - gap.within, fontSize: font.small, color: color.textMuted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "100%" }}>
        {`${field.label}, ${whom}`}
      </label>
      <div style={row}>
        {field.kind === "choice" ? (
          <select
            id={id}
            aria-describedby={removing === null ? undefined : question}
            {...SAVES_ITSELF}
            value={text}
            autoFocus={!held}
            disabled={state.busy}
            onChange={(e) => {
              setText(e.target.value);
              send(e.target.value);
            }}
            style={{ ...selectStyle, flex: 1 }}
          >
            <option value="">None</option>
            {field.choices.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={id}
            aria-describedby={removing === null ? undefined : question}
            {...SAVES_ITSELF}
            type={field.kind === "date" ? "date" : "text"}
            inputMode={field.kind === "number" ? "numeric" : undefined}
            autoComplete="off"
            autoFocus={!held}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={() => send(text)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                send(text, "asked");
              }
            }}
            style={{ ...fieldStyle, flex: 1 }}
          />
        )}
      </div>
      {held && (reveal === null ? <Foot far={removes} /> : reveal(removes))}
      {removing !== null && (
        <AskStep
          key={removing}
          question={valueWords.removeValueStep}
          questionId={question}
          opener={remover}
          // A field left empty gave the focus to wherever the person went on to, and a list keeps it for the next arrow key.
          takesFocus={removing === "asked"}
          leave={valueWords.cancel}
          onLeave={keep}
          act={
            <Button
              kind="remove"
              armed
              sign="trash-2"
              onClick={() => {
                setRemoving(null);
                remover.current?.focus();
                write(null);
              }}
            >
              {valueWords.remove}
            </Button>
          }
        />
      )}
      {error !== null && (
        <p role="status" style={{ ...line, color: color.dangerText }}>
          {error}
        </p>
      )}
    </div>
  );
}

function asText(value: FieldValue | undefined): string {
  return value === undefined ? "" : String(value);
}

/** A typed value as the route takes it, null for an emptied one, or undefined while it cannot go, as a number with letters. */
function parsed(field: TypeField, raw: string): string | number | null | undefined {
  const text = raw.trim();
  if (text === "") return null;
  if (field.kind === "number") return /^-?\d+$/.test(text) ? Number(text) : undefined;
  return text;
}

/** A stored value as a reader sees it: a choice's label, the rest as stored. */
export function shown(field: TypeField, value: FieldValue): string {
  if (field.kind === "choice") return field.choices.find((c) => c.key === value)?.label ?? String(value);
  return String(value);
}

const column: CSSProperties = { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within, minWidth: 0 };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, width: "100%" };
const line: CSSProperties = { margin: 0, lineHeight: leading.body, overflowWrap: "anywhere" };
