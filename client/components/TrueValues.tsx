import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { pageTitleProblem, type Audience, type AudienceIds, type FieldValue, type HistoryChange, type Page, type PagesFieldEntry, type TrueValuePart } from "#shared/pages.ts";
import type { Field as TypeField } from "#shared/pageTypes.ts";
import { idsOf } from "../lib/audienceIds.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { DMS_ALONE } from "../lib/moreSee.ts";
import { asksOf, parseDraft, textOf, type PageState } from "../lib/pageState.ts";
import type { PageStore } from "../lib/pageStore.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { signedOut } from "../lib/session.ts";
import { color, font, gap, layout, leading, radius } from "../lib/theme.ts";
import { FieldDraft, realNameAt, storeWrites, TITLE_PART, TrueValues, type TrueValuesState } from "../lib/trueValues.ts";
import { audienceLook } from "../lib/audienceWords.ts";
import { everShared, partLead, partWords } from "../lib/revealWords.ts";
import { titleProblemWords } from "../lib/pageWords.ts";
import { onlyKey } from "../lib/typedEdits.ts";
import { valueWords } from "../lib/valueWords.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { Add, AddLine } from "./Add.tsx";
import { AskStep } from "./AskStep.tsx";
import { Button } from "./Button.tsx";
import { useDmCount } from "./dmCount.ts";
import { fieldStyle, selectStyle } from "./Field.tsx";
import { IconButton } from "./IconButton.tsx";
import { MoreSeeStep } from "./MoreSee.tsx";
import { NameInText } from "./NameInText.tsx";
import { OpenButton } from "./OpenButton.tsx";
import { PagesField } from "./PagesField.tsx";
import { ItemAudience, ItemLines } from "./Reveals.tsx";
import { SAVES_ITSELF } from "../live/reload.ts";
import { useGuardAsTaken, useNews, usePressGuard } from "./rowsInPlace.ts";
import { guardDoubleTap } from "./doubleTap.ts";

/*
 * A DM's alias and values only the DMs see (docs/design/m4-audiences.md,
 * sections 5.10 and 8, Appendix C): the box under the title that says which
 * name players see, with the card it opens, **Use an alias** among the
 * other names, and under each field the value only the DMs read, with who
 * sees it as its label, or the Add that opens it, "Location only you see". client/lib/trueValues.ts holds what they do and
 * client/lib/valueWords.ts what they say.
 */

/**
 * One page screen's writes of its alias and values, made for a DM who
 * writes the page outside the trash, else null. The server sends `values`
 * only on a page with no owner, so a promoted DM's own page has none
 * (B3-FABLE-2, M4C3-ASTRA-06).
 */
export function useTrueValues({ campaignId, page, store, session, moved }: { campaignId: string; page: Page | null; store: PageStore | null; session: ScreenSession | null; moved: () => void }): { values: TrueValues | null; state: TrueValuesState | null } {
  const writes = page !== null && writesValues(page);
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
      page: () => latest.current.page,
      moved: () => {
        store.dispatch({ type: "read" });
        latest.current.moved();
      },
      stands: () => stands(fence),
      signedOut: () => signedOut(fence.since),
    });
    setValues(made);
    // The page's store closes before this does, and sends what its queue holds by then.
    const stop = store.beforeClose(() => made.leave());
    return () => {
      stop();
      made.leave();
      made.end();
      setValues(null);
    };
  }, [writes, session, store, campaignId, pageId]);
  const state = useSyncExternalStore(values?.subscribe ?? noSubscribe, values?.snapshot ?? noState);
  return { values, state: values === null ? null : state };
}

const noSubscribe = () => () => undefined;
const noState = (): TrueValuesState | null => null;

/** Whether a DM writes the page's alias and values here, known before `useTrueValues()` made what does it. */
export function writesValues(page: Page): boolean {
  return page.values !== undefined && page.canEdit && !page.trashed;
}

/**
 * The name players see in place of the title (section 5.10), which saves on
 * Enter and as the field is left, or as its page is. The title saves at a
 * pause too, but players would read half a name here, and each change is one
 * of the few an hour takes. A name that can't be used stays to fix, while the page keeps
 * the one it has. `end` stands on the field's line.
 */
function AliasField({ page, values, state, id, autoFocus = false, quiet = false, end }: { page: Page; values: TrueValues; state: TrueValuesState; id: string; autoFocus?: boolean; /** Something else says why the last write was refused. */ quiet?: boolean; end?: ReactNode }) {
  const alias = page.values?.alias ?? "";
  const [draft] = useState(() => {
    const made = new FieldDraft(alias);
    if (state.error?.part === TITLE_PART && state.error.alias !== undefined) made.cameRefused(state.error.alias);
    return made;
  });
  const [text, setText] = useState(draft.text);
  useEffect(() => {
    draft.stored(alias);
    setText(draft.text);
  }, [alias]);
  const save = () => {
    const now = values.page();
    // Another DM took the alias away, and this field with it, so half a name doesn't put it back.
    if (alias !== "" && now !== null && now.values?.alias == null) return;
    const name = draft.text.trim();
    // The name as stored goes too while an older write waits, since that write may store another first.
    if (name === alias && !draft.waiting()) {
      draft.kept();
      values.problem(id, null);
      setText(alias);
      return;
    }
    const why = pageTitleProblem(name);
    values.problem(id, why === null ? null : why === "empty" ? valueWords.aliasMissing : titleProblemWords(why));
    if (why !== null) return;
    values.dismiss();
    const settle = draft.sent();
    void values.setAlias(name).then(settle);
  };
  const latest = useRef(save);
  latest.current = save;
  // A widening waits until the field shows what is stored (B4-FABLE-2).
  useEffect(() => values.track(id, draft, () => latest.current()), [values, draft, id]);
  const refused = quiet || state.error?.part !== TITLE_PART ? null : state.error.words;
  const words = state.problems[id] ?? refused;
  return (
    <div style={{ ...column, gap: gap.line, width: "100%" }}>
      <label htmlFor={id} style={{ fontSize: font.small, color: color.textMuted }}>
        {valueWords.aliasLabel}
      </label>
      <div style={{ display: "flex", alignItems: "center", gap: gap.within, width: "100%" }}>
        <input
          id={id}
          {...SAVES_ITSELF}
          type="text"
          autoComplete="off"
          autoFocus={autoFocus}
          value={text}
          placeholder={valueWords.aliasPlaceholder}
          aria-invalid={words !== null || undefined}
          aria-describedby={words === null ? undefined : `${id}-why`}
          onChange={(e) => {
            draft.typed(e.target.value);
            setText(e.target.value);
            values.problem(id, null);
          }}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            save();
          }}
          style={{ ...fieldStyle, flex: 1, minWidth: 0, borderColor: words === null ? color.controlBorder : color.dangerText }}
        />
        {end}
      </div>
      {words !== null && (
        <p id={`${id}-why`} role="status" style={{ ...line, color: color.dangerText }}>
          {words}
        </p>
      )}
    </div>
  );
}

/**
 * The box under the title that says which name players see (section 5.10).
 * It opens the alias's card right under itself.
 */
export function AliasBox({ page, open, onClick }: { page: Page; open: boolean; onClick: () => void }) {
  return (
    <OpenButton open={open} controls={ALIAS_CARD} sign="venetian-mask" onClick={onClick} style={{ maxWidth: "100%", minWidth: 0 }}>
      {aliasWords(page)}
    </OpenButton>
  );
}

const ALIAS_CARD = "page-alias";
/** The field in the alias's card, by its id. */
export const ALIAS_NAME = "alias-name";

/** Which name players see on a page with an alias: the real one once the whole party reads it, though the alias stands until it is removed (D-261206-40). */
export function aliasWords(page: Page): string {
  return page.values?.parts.find((p) => p.part === TITLE_PART)?.audience === "party" ? valueWords.forPlayersReal : valueWords.forPlayers(page.values?.alias ?? "");
}

/** The card the alias's box opens: the name players see, with the bin that takes it away after its step, and under it the real name with who sees that. */
export function AliasCard({ page, values, state }: { page: Page; values: TrueValues; state: TrueValuesState }) {
  const [asking, setAsking] = useState(false);
  // Its own write is out, or waits in the page's store for the write before it.
  const [going, setGoing] = useState(false);
  const bin = useRef<HTMLButtonElement>(null);
  const error = state.error?.part === TITLE_PART ? state.error.words : null;
  // The step puts its own **Remove alias**, which shows players the real name, near what stood there before, and another
  // DM's rename puts another name in its question.
  const name = realNameAt(page);
  const renamed = useNews(name, Object.is, (_, now) => now === null || !values.wrote(TITLE_PART, now));
  const guard = usePressGuard([asking ? "asking" : "", error ?? "", renamed]);
  const remove = () => {
    if (going) return;
    setGoing(true);
    void values.removeAlias(name).then((done) => {
      setGoing(false);
      // The box and its card go, and the page comes up.
      if (done) guardDoubleTap();
    });
  };
  // The page can come without its alias before the write that removed it answers here, and another DM's comes with no
  // write at all. Either way what had the focus goes with the card, and the page comes up under the finger.
  useGuardAsTaken(() => document.getElementById(ALIAS_CARD));
  useLayoutEffect(
    () => () => {
      if (document.getElementById(ALIAS_CARD)?.contains(document.activeElement)) outcomeReplacesControl();
    },
    [],
  );
  return (
    <div id={ALIAS_CARD} role="group" aria-label={valueWords.alias} {...guard} style={card}>
      <AliasField
        page={page}
        values={values}
        state={state}
        id={ALIAS_NAME}
        quiet={asking}
        end={
          <IconButton
            ref={bin}
            icon="trash-2"
            kind="remove"
            label={valueWords.removeAlias}
            aria-expanded={asking}
            onClick={() => {
              values.dismiss();
              setAsking(!asking);
            }}
          />
        }
      />
      {asking && (
        <AskStep
          question={valueWords.removeStep(page.title)}
          opener={bin}
          leave={valueWords.cancel}
          inside
          onLeave={() => setAsking(false)}
          act={
            <Button kind="remove" armed sign="trash-2" aria-busy={going || undefined} onClick={remove}>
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
      <RealName page={page} />
      {/* Its button has an edge, so the card's foot needs as much room as its sides. */}
      <NameInText page={page} under={gap.between - gap.line} />
    </div>
  );
}

/**
 * **Use an alias**, for a page without one, among its other names. Its
 * field saves by itself, so what a name here does stands under it from the
 * start (D-261206-23). It stays once the name is stored, until the page is
 * opened again, so nothing under it moves. From then on the box under the
 * title changes it.
 */
export function AliasAdd({ page, values, state }: { page: Page; values: TrueValues; state: TrueValuesState }) {
  const alias = page.values?.alias ?? null;
  const [adding, setAdding] = useState(false);
  const add = useRef<HTMLButtonElement>(null);
  useOutcomeFocus(add, alias === null && !adding);
  // An alias removed again leaves its Add.
  const had = useRef(alias !== null);
  useEffect(() => {
    if (had.current && alias === null) setAdding(false);
    had.current = alias !== null;
  }, [alias]);
  if (adding) {
    return (
      <div style={{ ...column, width: "100%", marginTop: afterAdd }}>
        <AliasField page={page} values={values} state={state} id="alias-new" autoFocus />
        <p style={{ ...line, color: color.textMuted }}>{valueWords.aliasLine(page.title, page.values?.linkedFrom ?? 0)}</p>
        <NameInText page={page} />
      </div>
    );
  }
  if (alias !== null) return null;
  return (
    <AddLine under="control" style={{ marginTop: afterAdd }}>
      <Add
        ref={add}
        onClick={() => {
          values.dismiss();
          setAdding(true);
        }}
      >
        {valueWords.useAnAlias}
      </Add>
    </AddLine>
  );
}

/** What stands under **Add a name**, in a group whose parts are 8 px apart, keeps clear of its target as under any other line. */
const afterAdd = gap.between - gap.within;

/** The real name an alias stands in for, and who sees it. */
export function RealName({ page }: { page: Page }) {
  return (
    <div style={{ width: "100%", minWidth: 0 }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: gap.between, minWidth: 0 }}>
        <span style={{ minWidth: 0, lineHeight: leading.body, overflowWrap: "anywhere" }}>{page.title}</span>
        <ItemAudience item={{ kind: "title" }} />
      </div>
      <ItemLines item={{ kind: "title" }} page={page} />
    </div>
  );
}

/** The kinds of field whose value only the DMs see the panel writes here: one value, chosen or typed, or the pages a pages field names. */
export function takesOnlyYou(field: TypeField): boolean {
  return field.kind === "text" || field.kind === "number" || field.kind === "choice" || field.kind === "date" || field.kind === "pages";
}

/**
 * Under a pages field, for a DM (section 5.10, M4C3-OPUS-9): the pages
 * only the DMs read it names, each a link while it reads, with the field's own controls while they write the page, or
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
  const dmCount = useDmCount();
  const part = page.values?.parts.find((p) => p.part === field.key);
  const held = part !== undefined;
  const stored = held ? page.fields[field.key] : undefined;
  useEffect(() => {
    if (held) setAdding(false);
  }, [held]);
  // A pick goes as it is made, for whom the screen shows the value set for then.
  const write = (value: PagesFieldEntry[] | null): Promise<boolean> => (values === null ? Promise.resolve(false) : values.setPages(field.key, value, setFor(part)));
  const writes = values !== null && state !== null;
  if (!held && !(writes && adding)) return null;
  const id = `only-${field.key}`;
  const error = state?.error?.part === field.key ? state.error.words : null;
  // Its own name in each control's label, "Change Location, only you", apart from the page-wide value's beside it.
  const named = { ...field, label: `${field.label}, ${partWords(part, dmCount)}` };
  return (
    <div style={{ ...column, gap: 0, width: "100%" }}>
      <ItemAudience item={{ kind: "field", key: field.key }} label={part === undefined ? undefined : { look: audienceLook(part.audience), words: partLead(part, dmCount) }} over />
      <div style={{ ...column, width: "100%" }}>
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
        <ItemLines item={{ kind: "field", key: field.key }} page={page} />
      </div>
    </div>
  );
}

/**
 * Under a field, for a DM (section 5.10): the value only the DMs read,
 * "Only you: Dead", or while they write the page its control under who sees
 * it, or nothing until its Add opens it (`adding`). Its text is a draft of
 * the page's store, as every other field's is.
 *
 * An emptied control takes the value away. That asks first for one whose
 * reveal history goes with it. A text that would go over something its DM
 * has not seen stays in the field, which asks (D-261225-15, D-261225-21).
 */
export function OnlyYouValue({
  field,
  page,
  store,
  state,
  writes,
  adding,
  setAdding,
  history = null,
}: {
  field: TypeField;
  page: Page;
  store: PageStore;
  state: PageState;
  /** Whether the DM writes the page's values here (`writesValues()`). */
  writes: boolean;
  adding: boolean;
  setAdding: (on: boolean) => void;
  /** The page's history as the DM last read it, which says whether the value was ever shared, or null while it cannot tell (`removalHistory()`). */
  history?: readonly HistoryChange[] | null;
}) {
  const key = onlyKey(field.key);
  const dmCount = useDmCount();
  const part = page.values?.parts.find((p) => p.part === field.key);
  const held = part !== undefined;
  const draft = state.drafts[key];
  // A value with a reveal history asks before an emptied field takes it away (B4-FABLE-4).
  // What opened the step: Enter in the emptied field, whose question then takes the focus, or the field left empty.
  const [removing, setRemoving] = useState<"asked" | "left" | null>(null);
  const control = useRef<HTMLInputElement & HTMLSelectElement>(null);
  useEffect(() => {
    if (held) setAdding(false);
    setRemoving(null);
  }, [held]);
  const type = (value: string) => store.dispatch({ type: "type", key, value });
  // Backing out keeps the value, and the field shows it again, emptied or typed on as it may have been. One another DM
  // took away meanwhile leaves the field open, empty, for the focus that comes back to it.
  const keep = () => {
    setRemoving(null);
    if (!held) setAdding(true);
    store.dispatch({ type: "drop", key });
  };
  // The question was about the value that stood here, so once another DM wrote another it goes, and the field shows that
  // one. Before it is drawn, or a press between would take away a value nobody here had read. The DM's own write that
  // lands as they empty the field is what they emptied.
  const valueAt = part?.valueAt;
  useLayoutEffect(() => {
    if (removing !== null && valueAt !== undefined && !store.wrote(field.key, valueAt)) keep();
  }, [valueAt]);
  const send = (how: "asked" | "left" = "left") => {
    // One that was refused goes again, though nothing was typed since, as when the server had no time for it.
    const refused = store.snapshot().drafts[key];
    if (refused?.state === "refused" && refused.error !== null) type(refused.value);
    const now = store.snapshot();
    const read = now.server === null ? null : parseDraft(now.server.type, key, textOf(now, key));
    if (read === null || !("ok" in read) || read.ok !== null) {
      // The question was about the value this one replaces.
      setRemoving(null);
      store.dispatch({ type: "submit", key });
    } else if (!held) {
      store.dispatch({ type: "drop", key });
      setAdding(false);
    } else if (now.drafts[key]?.state !== "typing") return;
    // The open step stays as it is while its question takes the focus off the field, which is a blur of the field too.
    else if (everShared(part, history)) setRemoving((before) => (how === "asked" ? how : (before ?? how)));
    else remove();
  };
  const remove = () => {
    setRemoving(null);
    outcomeReplacesControl();
    store.dispatch({ type: "submit", key, clears: true });
  };
  // No blur comes from a field taken off the page, so what is typed in it goes as it does, and one left empty keeps its value.
  useEffect(() => () => store.dispatch({ type: "leave", key }), [store, key]);
  if (!writes) {
    const stored = held ? page.fields[field.key] : undefined;
    if (part === undefined || stored === undefined) return null;
    return (
      <div style={{ ...column, gap: gap.line }}>
        <p style={line}>{`${partLead(part, dmCount)}: ${shown(field, stored)}`}</p>
        <ItemLines item={{ kind: "field", key: field.key }} page={page} />
      </div>
    );
  }
  if (!held && !adding && draft === undefined) return null;
  const id = `only-${field.key}`;
  const question = `${id}-question`;
  const text = textOf(state, key);
  const error = draft?.error ?? null;
  const asks = removing === null ? asksOf(state, key) : null;
  // Named for who reads it, "Status, only you" or after a reveal "Status, shared with Bree" (section 5.12), since the label over it says only who sees it.
  const name = `${field.label}, ${partWords(part, dmCount)}`;
  return (
    <div style={{ ...column, gap: 0, width: "100%" }}>
      <ItemAudience item={{ kind: "field", key: field.key }} over />
      <div style={{ ...column, width: "100%" }}>
        {field.kind === "choice" ? (
          // A list, as the field's own is (PropertiesPanel.tsx, D-261225-45).
          <select
            ref={control}
            id={id}
            aria-label={name}
            aria-describedby={removing === null && asks === null ? undefined : question}
            {...SAVES_ITSELF}
            value={text}
            autoFocus={adding && !held}
            onChange={(e) => {
              type(e.target.value);
              send();
            }}
            style={selectStyle}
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
            ref={control}
            id={id}
            aria-label={name}
            aria-invalid={error !== null || undefined}
            aria-describedby={removing !== null || asks !== null ? question : error !== null ? `${id}-why` : undefined}
            {...SAVES_ITSELF}
            type={field.kind === "date" ? "date" : "text"}
            inputMode={field.kind === "number" ? "numeric" : undefined}
            autoComplete="off"
            autoFocus={adding && !held}
            value={text}
            onChange={(e) => type(e.target.value)}
            onBlur={() => send()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                send("asked");
              }
            }}
            style={{ ...fieldStyle, borderColor: error === null ? color.controlBorder : color.dangerText }}
          />
        )}
        {removing !== null && (
          <AskStep
            key={removing}
            question={valueWords.removeValueStep}
            questionId={question}
            opener={control}
            // A field left empty gave the focus to wherever the person went on to, and a list keeps it for the next arrow key.
            takesFocus={removing === "asked"}
            leave={valueWords.cancel}
            onLeave={keep}
            act={
              <Button kind="remove" armed sign="trash-2" onClick={remove}>
                {valueWords.remove}
              </Button>
            }
          />
        )}
        {asks !== null && (
          <MoreSeeStep
            item={{ kind: "field", key: field.key }}
            asks={asks}
            page={page}
            opener={control}
            questionId={question}
            save={(saw, over) => store.dispatch({ type: "save", key, saw, over })}
            drop={keep}
          />
        )}
        {error !== null && (
          <p id={`${id}-why`} role="status" style={{ ...line, color: color.dangerText }}>
            {error}
          </p>
        )}
        <ItemLines item={{ kind: "field", key: field.key }} page={page} />
      </div>
    </div>
  );
}

/** Whom a pages field's value is set for, as a pick says its screen showed it. One nobody has yet starts as the DMs' alone. */
function setFor(part: TrueValuePart | undefined): AudienceIds {
  return part === undefined ? DMS_ALONE : idsOf({ kind: part.audience, readers: part.readers });
}

/** A stored value as a reader sees it: a choice's label, the rest as stored. */
export function shown(field: TypeField, value: FieldValue): string {
  if (field.kind === "choice") return field.choices.find((c) => c.key === value)?.label ?? String(value);
  return String(value);
}

const column: CSSProperties = { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within, minWidth: 0 };
/** Under the boxes, no wider than any other form. */
const card: CSSProperties = { ...column, boxSizing: "border-box", width: "100%", maxWidth: layout.formWidth, padding: `${gap.between}px ${gap.between}px ${gap.line}px`, border: `1px solid ${color.border}`, borderRadius: radius.lg, background: color.surface };
const line: CSSProperties = { margin: 0, lineHeight: leading.body, overflowWrap: "anywhere" };
