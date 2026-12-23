import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Role } from "#shared/campaigns.ts";
import { pageWideFields, type Page, type RevealItem } from "#shared/pages.ts";
import { OTHER_NAMES, PAGE_TYPES, type Field as TypeField } from "#shared/pageTypes.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { linkedFromHeading } from "../lib/linkWords.ts";
import { makesPages } from "../lib/newPage.ts";
import { editable, heldNameOf, namesLocked, namesOf, readsAlone, textOf, type PageState } from "../lib/pageState.ts";
import type { PageStore } from "../lib/pageStore.ts";
import { removalHistory, type SharingState } from "../lib/sharing.ts";
import type { TrueValues, TrueValuesState } from "../lib/trueValues.ts";
import { whoSeesWords } from "../lib/audienceWords.ts";
import { heldNameWords, PAGE_WORDS, shownValue } from "../lib/pageWords.ts";
import { itemName, partWords } from "../lib/revealWords.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { useRowFocus } from "../lib/rowFocus.ts";
import { valueWords } from "../lib/valueWords.ts";
import { color, font, gap, leading, space, weight } from "../lib/theme.ts";
import { Add, AddLine } from "./Add.tsx";
import { AskTwiceIcon } from "./AskTwice.tsx";
import { Button } from "./Button.tsx";
import { fieldStyle, selectStyle } from "./Field.tsx";
import { Icon } from "./Icon.tsx";
import { LinkedFrom } from "./LinkedFrom.tsx";
import { PagesField } from "./PagesField.tsx";
import { WhoSeesThis } from "./Sharing.tsx";
import { ValueReveal } from "./Reveals.tsx";
import { usePressGuard } from "./rowsInPlace.ts";
import { AliasControl, OnlyYouPages, OnlyYouValue, takesOnlyYou } from "./TrueValues.tsx";
import type { ItemReveals } from "../lib/reveals.ts";
import { SAVES_ITSELF } from "../live/reload.ts";

/**
 * The properties panel (docs/design/m3-pages.md, sections 5.3 and 8,
 * Appendix G): **Details**, the type's fields, **Other names** and **Who
 * sees this**. Every value it shows and every change it makes go through
 * the page's store (client/lib/pageStore.ts), which keeps the drafts and
 * sends the writes one at a time, the title's included. An empty field
 * shows only to a writer, as an Add with its name, and one emptied while
 * the page is open keeps its label and its height, so nothing below it
 * moves. A pages field links
 * the pages it names (PagesField.tsx), and **Linked from** lists the pages
 * that link here (LinkedFrom.tsx). The store's
 * `notice` is a refusal that outlives the field it was about, such as one
 * the type no longer has, and `readError` says the read that would tell
 * failed. **Who sees this** shows the page's audience, and a DM its
 * history (docs/design/m4-audiences.md, section 5.5), and since milestone
 * 4c a DM who writes the page its alias, and each field the value only
 * the DMs see (section 5.10, client/components/TrueValues.tsx). A reader
 * has no **Who sees this**, which the chip under the title says already.
 * Where the panel stands below the text (`below`), a reader's facts stand
 * above it (PageFacts.tsx), so the panel leaves them out.
 */
export function PropertiesPanel({
  store,
  state,
  dmCount,
  calls,
  role,
  below,
  sharing,
  values = null,
  valuesState = null,
  reveals = null,
  openReveal = () => undefined,
}: {
  store: PageStore;
  state: PageState;
  dmCount: number;
  calls: LinkCalls;
  role: Role;
  below: boolean;
  sharing: SharingState | null;
  values?: TrueValues | null;
  valuesState?: TrueValuesState | null;
  /** The page's reveals, for a DM who writes it, else null (docs/design/m4-audiences.md, section 5.12). */
  reveals?: ItemReveals | null;
  openReveal?: (item: RevealItem) => void;
}) {
  const [linkedTitle, setLinkedTitle] = useState(linkedFromHeading(null));
  const page = state.server;
  if (page === null) return null;
  const canEdit = editable(state);
  const reader = readsAlone(state);
  const links = { calls, canCreate: canEdit, audience: role === "dm" ? ("dms" as const) : ("author" as const) };
  const details = PAGE_TYPES[page.type].fields.filter((f) => f.kind !== "names");
  const shown = details.filter((f) => canEdit || page.fields[f.key] !== undefined);
  const names = namesOf(state);
  // A list of Other names only some read, which a DM reads in `fields` beside the page-wide one (section 5.10).
  const truePart = page.values?.parts.find((p) => p.part === OTHER_NAMES) ?? null;
  const listed = page.fields[OTHER_NAMES];
  // The real name's **Reveal…**, once an alias stands in for it.
  const aliasReveal = reveals === null || page.values?.alias == null ? null : (far: ReactNode) => <ValueReveal item={{ kind: "title" }} page={page} reveals={reveals} open={openReveal} far={far} />;
  const trueNames = truePart !== null && Array.isArray(listed) ? listed.filter((n): n is string => typeof n === "string") : [];
  return (
    <aside aria-label="Properties" style={{ display: "flex", flexDirection: "column", gap: gap.section, minWidth: 0 }}>
      {[state.notice, state.readError].map(
        (words) =>
          words !== null && (
            <p key={words} role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body, overflowWrap: "anywhere" }}>
              {words}
            </p>
          ),
      )}
      {details.length > 0 && !(reader && below) && (
        <Group title="Details">
          {shown.length === 0 ? (
            <p style={muted}>{PAGE_WORDS.noFields}</p>
          ) : (
            // For a writer a field can hold a second value and what adds one, 16 px apart, so the fields stand further apart than that.
            <div style={{ display: "flex", flexDirection: "column", gap: canEdit ? gap.section : gap.between, width: "100%", minWidth: 0 }}>
              {shown.map((f) => (
                <FieldBlock
                  key={`${page.type}-${f.key}`}
                  field={f}
                  page={page}
                  store={store}
                  state={state}
                  canEdit={canEdit}
                  links={links}
                  values={canEdit ? values : null}
                  valuesState={canEdit ? valuesState : null}
                  reveals={canEdit ? reveals : null}
                  openReveal={openReveal}
                  history={removalHistory(page, sharing)}
                />
              ))}
            </div>
          )}
        </Group>
      )}
      {(canEdit || (names.length > 0 && !(reader && below)) || truePart !== null) && (
        <Group title="Other names">
          {/* Read only while they wait for this device's earlier changes to them (D-261202-42). */}
          <OtherNames names={names} store={store} state={state} canEdit={canEdit && !namesLocked(state)} />
          {canEdit && namesLocked(state) && <NamesWaiting store={store} state={state} />}
          {truePart !== null && (
            // The list only some read, with **Reveal…**, **Hide again** and its history as any value's row (section 5.12).
            <div style={{ display: "flex", flexDirection: "column", gap: gap.line, width: "100%", minWidth: 0 }}>
              <p id="other-names-only" style={{ margin: 0, fontSize: font.small, color: color.textMuted, overflowWrap: "anywhere" }}>{`${itemName({ kind: "field", key: OTHER_NAMES }, page)}, ${partWords(truePart)}`}</p>
              <ul aria-labelledby="other-names-only" style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.line, width: "100%" }}>
                {trueNames.map((name, i) => (
                  <li key={`${i}-${name}`} style={{ minWidth: 0, overflowWrap: "anywhere", lineHeight: leading.body }}>
                    {name}
                  </li>
                ))}
              </ul>
              {canEdit && reveals !== null && <ValueReveal item={{ kind: "field", key: OTHER_NAMES }} page={page} reveals={reveals} open={openReveal} />}
            </div>
          )}
        </Group>
      )}
      {!reader && (
        <Group title="Who sees this">
          <WhoSeesThis page={page} words={whoSeesWords(page.audience, dmCount)} state={sharing} />
          {canEdit && ((values !== null && valuesState !== null) || aliasReveal !== null) && (
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within, width: "100%", marginTop: gap.between - gap.within, minWidth: 0 }}>
              {values !== null && valuesState !== null ? <AliasControl page={page} values={values} state={valuesState} reveal={aliasReveal} /> : aliasReveal?.(undefined)}
            </div>
          )}
          {!(canEdit && values !== null) && page.values?.alias != null && <p style={muted}>{valueWords.playersSee(page.values.alias)}</p>}
        </Group>
      )}
      <Group title={linkedTitle}>
        <LinkedFrom pageId={page.id} calls={calls} heading={setLinkedTitle} writesPages={makesPages(state.membership.role, state.membership.archived)} />
      </Group>
    </aside>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within, minWidth: 0 }}>
      <h2 style={{ margin: 0, fontSize: font.small, fontWeight: weight.bold, color: color.textMuted, textTransform: "uppercase", letterSpacing: "0.06em" }}>{title}</h2>
      {children}
    </section>
  );
}

type Links = { calls: LinkCalls; canCreate: boolean; audience: "dms" | "author" };

/**
 * One field, and for a DM the value only they see under it (section 5.10):
 * its own control, or until there is one its Add, on the line of the
 * field's **Add** while the field is empty too, else under its value.
 */
function FieldBlock({
  field,
  page,
  store,
  state,
  canEdit,
  links,
  values,
  valuesState,
  reveals,
  openReveal,
  history,
}: {
  field: TypeField;
  page: Page;
  store: PageStore;
  state: PageState;
  canEdit: boolean;
  links: Links;
  values: TrueValues | null;
  valuesState: TrueValuesState | null;
  reveals: ItemReveals | null;
  openReveal: (item: RevealItem) => void;
  history: ReturnType<typeof removalHistory>;
}) {
  const [adding, setAdding] = useState(false);
  const takes = page.values !== undefined && takesOnlyYou(field);
  const held = page.values?.parts.some((p) => p.part === field.key) === true;
  const offered = takes && !held && !adding && values !== null && valuesState !== null;
  // Once the list of pages only the DMs see showed, its label and an Add stay until the page is opened again, as a field's own do.
  const [left, setLeft] = useState(false);
  if (!left && field.kind === "pages" && (held || adding)) setLeft(true);
  const opener = useRef<HTMLButtonElement>(null);
  useOutcomeFocus(opener, offered);
  const words = valueWords.addValue(field);
  // It stands in its field's own group, so its words leave the field's name to a screen reader.
  const onlyYou = (
    <Add
      ref={opener}
      // A plus says "add" to the eye alone.
      aria-label={`Add ${words}`}
      onClick={() => {
        values?.dismiss();
        setAdding(true);
      }}
    >
      {left ? (
        "Add"
      ) : (
        <>
          <Icon name="lock" size={14} />
          {valueWords.onlyYouSee}
        </>
      )}
    </Add>
  );
  const reveal = (far?: ReactNode) => reveals !== null && <ValueReveal item={{ kind: "field", key: field.key }} page={page} reveals={reveals} open={openReveal} far={far} />;
  const own = { page, values, state: valuesState, adding, setAdding, history };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: canEdit ? gap.between : gap.within, width: "100%", minWidth: 0 }}>
      <FieldRow field={field} store={store} state={state} canEdit={canEdit} links={links} also={offered && !left ? onlyYou : null} />
      {offered && left && (
        <div style={{ display: "flex", flexDirection: "column", gap: gap.line, width: "100%", minWidth: 0 }}>
          <p style={{ margin: 0, fontSize: font.small, color: color.textMuted }}>{`${field.label}, ${valueWords.onlyYou.toLowerCase()}`}</p>
          <AddLine under="control" style={{ marginBottom: 0 }}>
            {onlyYou}
          </AddLine>
        </div>
      )}
      {takes && (field.kind === "pages" ? <OnlyYouPages field={field} store={store} links={links} {...own} /> : <OnlyYouValue field={field} reveal={reveals === null ? null : reveal} {...own} />)}
      {held && field.kind === "pages" && reveal()}
    </div>
  );
}

/** One field: its label, then its value, or for a writer its control, or an Add with its name while it is empty. `also` is what else can be added to it. */
function FieldRow({ field, store, state, canEdit, links, also }: { field: TypeField; store: PageStore; state: PageState; canEdit: boolean; links: Links; also: ReactNode }) {
  const [adding, setAdding] = useState(false);
  const id = `field-${field.key}`;
  // A field's page-wide value, which its control writes, while a DM reads the one only they see below it.
  const stored = state.server === null ? undefined : pageWideFields(state.server)[field.key];
  const draft = state.drafts[field.key];
  const empty = stored === undefined && draft === undefined;
  const opener = useRef<HTMLButtonElement>(null);
  useOutcomeFocus(opener, canEdit && empty && !adding);
  // Once it showed its control it stays as tall until the page is opened again, so nothing below comes up under a second quick tap.
  const [tall, setTall] = useState(!empty);
  if (!tall && (!empty || adding)) setTall(true);
  // A field emptied and saved goes back to its Add.
  useEffect(() => {
    if (stored === undefined && draft === undefined) setAdding(false);
  }, [stored, draft]);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.line, width: "100%", minWidth: 0 }}>
      {tall && (
        <label id={`${id}-label`} htmlFor={canEdit && (!empty || adding) ? id : undefined} style={{ fontSize: font.small, color: color.textMuted, whiteSpace: "nowrap" }}>
          {field.label}
        </label>
      )}
      {canEdit && empty && !adding && (
        <AddLine under={tall ? "control" : "words"} indents={!tall} style={tall ? { marginBottom: 0 } : undefined}>
          {/* A plus says "add" to the eye alone. */}
          <Add ref={opener} leads={!tall} onClick={() => setAdding(true)} aria-label={`Add ${field.label}`}>
            {tall ? "Add" : field.label}
          </Add>
          {!tall && also}
        </AddLine>
      )}
      {field.kind === "pages" ? (
        (stored !== undefined || adding) && (
          <PagesField field={field} value={stored} links={state.server?.links ?? {}} labels={state.server?.labels} canEdit={canEdit} store={store} calls={links.calls} canCreate={links.canCreate} audience={links.audience} id={id} adding={adding} setAdding={setAdding} />
        )
      ) : canEdit && (!empty || adding) ? (
        <FieldControl id={id} field={field} store={store} state={state} autoFocus={adding && stored === undefined} />
      ) : (
        stored !== undefined && <p style={{ margin: 0, lineHeight: leading.body, overflowWrap: "anywhere" }}>{shownValue(field, stored)}</p>
      )}
      {canEdit && draft?.error && (
        <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body }}>
          {draft.error}
        </p>
      )}
      {also !== null && tall && <AddLine under="control">{also}</AddLine>}
    </div>
  );
}

/**
 * A field's control, showing the store's draft, else the stored value. A
 * choice saves as it changes and shows its pick until the answer, a date
 * when the field loses focus, and text and a number on Enter and when the
 * field loses focus, an empty one deleting the field.
 */
function FieldControl({ id, field, store, state, autoFocus }: { id: string; field: TypeField; store: PageStore; state: PageState; autoFocus: boolean }) {
  const value = textOf(state, field.key);
  const invalid = (state.drafts[field.key]?.error ?? null) !== null;
  const type = (text: string) => store.dispatch({ type: "type", key: field.key, value: text });
  const submit = () => store.dispatch({ type: "submit", key: field.key });

  if (field.kind === "choice") {
    return (
      <select id={id} {...SAVES_ITSELF} value={value} autoFocus={autoFocus} onChange={(e) => store.dispatch({ type: "choose", key: field.key, value: e.target.value })} style={selectStyle}>
        <option value="">None</option>
        {field.choices.map((c) => (
          <option key={c.key} value={c.key}>
            {c.label}
          </option>
        ))}
      </select>
    );
  }
  if (field.kind === "date") {
    return <input id={id} {...SAVES_ITSELF} type="date" min="0001-01-01" max="9999-12-31" value={value} autoFocus={autoFocus} onChange={(e) => type(e.target.value)} onBlur={submit} style={fieldStyle} />;
  }
  return (
    <input
      id={id}
      {...SAVES_ITSELF}
      type="text"
      inputMode={field.kind === "number" ? "numeric" : undefined}
      autoComplete="off"
      value={value}
      autoFocus={autoFocus}
      aria-invalid={invalid || undefined}
      onChange={(e) => type(e.target.value)}
      onBlur={submit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submit();
        }
      }}
      style={{ ...fieldStyle, borderColor: invalid ? color.dangerText : color.controlBorder }}
    />
  );
}

/**
 * Other names: each with a bin that asks on its own spot, and **Add a
 * name** while there are fewer than 10, in whose place the tenth says why
 * no more fit. The list shows the edits not yet answered. The store
 * builds each edit on the names as they are when its turn comes, so a
 * quick second removal never brings the first back, and sends a name being
 * added once, so Enter then blur adds it once (M3B-ASTRA-02, M3B-ASTRA-08).
 */
function OtherNames({ names, store, state, canEdit }: { names: readonly string[]; store: PageStore; state: PageState; canEdit: boolean }) {
  const draft = state.nameDraft;
  // A name goes at one tap, and the next one's **Remove** comes up in its place.
  const guard = usePressGuard(names);
  const add = useRef<HTMLButtonElement>(null);
  const { list, removes } = useRowFocus(names.length, add, guard.ref);
  const full = names.length >= 10;
  useOutcomeFocus(add, canEdit && draft === null && !full);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.line, width: "100%", minWidth: 0 }}>
      {names.length > 0 && (
        <ul {...guard} ref={list} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.line, width: "100%" }}>
          {names.map((name, i) => (
            <li key={`${i}-${name}`} style={{ display: "flex", alignItems: "center", gap: space(2), minWidth: 0 }}>
              <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{name}</span>
              {canEdit && (
                <AskTwiceIcon
                  label={`Remove ${name} from Other names`}
                  of={name}
                  onAct={() => {
                    removes(i);
                    store.dispatch({ type: "removeName", name });
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit &&
        (draft !== null ? (
          <input
            aria-label="Other name"
            {...SAVES_ITSELF}
            type="text"
            autoComplete="off"
            autoFocus
            value={draft.value}
            placeholder="Harbormaster"
            onChange={(e) => store.dispatch({ type: "typeName", value: e.target.value })}
            onBlur={() => store.dispatch({ type: "submitName" })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                outcomeReplacesControl();
                store.dispatch({ type: "submitName" });
              }
            }}
            style={fieldStyle}
          />
        ) : (
          !full && (
            <AddLine under={names.length > 0 ? "control" : "words"}>
              <Add ref={add} onClick={() => store.dispatch({ type: "openName" })}>
                Add a name
              </Add>
            </AddLine>
          )
        ))}
      {canEdit && full && <p style={muted}>{PAGE_WORDS.upToTen}</p>}
      {canEdit && state.namesError !== null && (
        <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body }}>
          {state.namesError}
        </p>
      )}
    </div>
  );
}

/**
 * The Other names while they wait (D-261202-42): why, a name typed as they
 * locked, shown as typed with words that it is added once they open
 * (D-261202-43), and the refusal of the read they wait for, with **Try
 * again** (M3D-R7-OPUS-1).
 */
function NamesWaiting({ store, state }: { store: PageStore; state: PageState }) {
  const held = heldNameOf(state);
  const failed = state.namesWait?.until === "read" ? state.namesWait.error : null;
  return (
    <>
      {held !== null && (
        <>
          <input aria-label="Other name" type="text" readOnly value={held} style={fieldStyle} />
          <p role="status" style={muted}>
            {heldNameWords(held)}
          </p>
        </>
      )}
      <p role="status" style={muted}>
        {PAGE_WORDS.namesWait}
      </p>
      {failed !== null && (
        <>
          <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body }}>
            {failed}
          </p>
          <Button onClick={() => store.dispatch({ type: "read" })}>Try again</Button>
        </>
      )}
    </>
  );
}

const muted: CSSProperties = { margin: 0, color: color.textMuted, lineHeight: leading.body };
