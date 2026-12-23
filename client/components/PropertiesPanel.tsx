import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Role } from "#shared/campaigns.ts";
import { pageWideFields, type FieldValue, type RevealItem } from "#shared/pages.ts";
import { OTHER_NAMES, PAGE_TYPES, type Field as TypeField } from "#shared/pageTypes.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { linkedFromHeading } from "../lib/linkWords.ts";
import { makesPages } from "../lib/newPage.ts";
import { editable, heldNameOf, namesLocked, namesOf, textOf, type PageState } from "../lib/pageState.ts";
import type { PageStore } from "../lib/pageStore.ts";
import { removalHistory, type SharingState } from "../lib/sharing.ts";
import type { TrueValues, TrueValuesState } from "../lib/trueValues.ts";
import { whoSeesWords } from "../lib/audienceWords.ts";
import { heldNameWords, PAGE_WORDS } from "../lib/pageWords.ts";
import { itemName, partWords } from "../lib/revealWords.ts";
import { useRowFocus } from "../lib/rowFocus.ts";
import { valueWords } from "../lib/valueWords.ts";
import { color, font, gap, leading, space, weight } from "../lib/theme.ts";
import { AskTwiceIcon } from "./AskTwice.tsx";
import { Button } from "./Button.tsx";
import { fieldStyle, selectStyle } from "./Field.tsx";
import { LinkedFrom } from "./LinkedFrom.tsx";
import { PagesField } from "./PagesField.tsx";
import { WhoSeesThis } from "./Sharing.tsx";
import { ValueReveal } from "./Reveals.tsx";
import { usePressGuard } from "./rowsInPlace.ts";
import { AliasControl, OnlyYouPages, OnlyYouValue, takesOnlyYou } from "./TrueValues.tsx";
import type { ItemReveals } from "../lib/reveals.ts";

/**
 * The properties panel (docs/design/m3-pages.md, sections 5.3 and 8,
 * Appendix G): **Details**, the type's fields, **Other names** and **Who
 * sees this**. Every value it shows and every change it makes go through
 * the page's store (client/lib/pageStore.ts), which keeps the drafts and
 * sends the writes one at a time, the title's included. An empty field
 * shows only to a writer, as **Add** beside its label. A pages field links
 * the pages it names (PagesField.tsx), and **Linked from** lists the pages
 * that link here (LinkedFrom.tsx). The store's
 * `notice` is a refusal that outlives the field it was about, such as one
 * the type no longer has, and `readError` says the read that would tell
 * failed. **Who sees this** shows the page's audience, and a DM its
 * history (docs/design/m4-audiences.md, section 5.5), and since milestone
 * 4c a DM who writes the page its alias, and each field the value only
 * the DMs see (section 5.10, client/components/TrueValues.tsx).
 */
export function PropertiesPanel({
  store,
  state,
  dmCount,
  calls,
  role,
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
  const links = { calls, canCreate: canEdit, audience: role === "dm" ? ("dms" as const) : ("author" as const) };
  const details = PAGE_TYPES[page.type].fields.filter((f) => f.kind !== "names");
  const shown = details.filter((f) => canEdit || page.fields[f.key] !== undefined);
  // A DM reads a field's value only they see beside its page-wide one (docs/design/m4-audiences.md, section 5.10).
  const onlyYou = page.values !== undefined;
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
      {details.length > 0 && (
        <Group title="Details">
          {shown.length === 0 ? (
            <p style={muted}>{PAGE_WORDS.noFields}</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: gap.between, width: "100%", minWidth: 0 }}>
              {shown.map((f) => (
                <div key={`${page.type}-${f.key}`} style={{ display: "flex", flexDirection: "column", gap: gap.within, width: "100%", minWidth: 0 }}>
                  <FieldRow field={f} store={store} state={state} canEdit={canEdit} links={links} />
                  {onlyYou &&
                    takesOnlyYou(f) &&
                    (f.kind === "pages" ? (
                      <OnlyYouPages field={f} page={page} values={canEdit ? values : null} state={canEdit ? valuesState : null} store={store} links={links} history={removalHistory(page, sharing)} />
                    ) : (
                      <OnlyYouValue
                        field={f}
                        page={page}
                        values={canEdit ? values : null}
                        state={canEdit ? valuesState : null}
                        history={removalHistory(page, sharing)}
                        reveal={reveals === null ? null : (remove) => <ValueReveal item={{ kind: "field", key: f.key }} page={page} reveals={reveals} open={openReveal} far={remove} />}
                      />
                    ))}
                  {onlyYou && f.kind === "pages" && canEdit && reveals !== null && <ValueReveal item={{ kind: "field", key: f.key }} page={page} reveals={reveals} open={openReveal} />}
                </div>
              ))}
            </div>
          )}
        </Group>
      )}
      {(canEdit || names.length > 0 || truePart !== null) && (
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
      <Group title="Who sees this">
        <WhoSeesThis page={page} words={whoSeesWords(page.audience, dmCount)} state={sharing} />
        {canEdit && ((values !== null && valuesState !== null) || aliasReveal !== null) && (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within, width: "100%", marginTop: gap.between - gap.within, minWidth: 0 }}>
            {values !== null && valuesState !== null ? <AliasControl page={page} values={values} state={valuesState} reveal={aliasReveal} /> : aliasReveal?.(undefined)}
          </div>
        )}
        {!(canEdit && values !== null) && page.values?.alias != null && <p style={muted}>{valueWords.playersSee(page.values.alias)}</p>}
      </Group>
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

/** One field: its label, then its value, or for a writer its control, or **Add** while it is empty. */
function FieldRow({ field, store, state, canEdit, links }: { field: TypeField; store: PageStore; state: PageState; canEdit: boolean; links: { calls: LinkCalls; canCreate: boolean; audience: "dms" | "author" } }) {
  const [adding, setAdding] = useState(false);
  const id = `field-${field.key}`;
  // A field's page-wide value, which its control writes, while a DM reads the one only they see below it.
  const stored = state.server === null ? undefined : pageWideFields(state.server)[field.key];
  const draft = state.drafts[field.key];
  const empty = stored === undefined && draft === undefined;
  // A field emptied and saved goes back to **Add**.
  useEffect(() => {
    if (stored === undefined && draft === undefined) setAdding(false);
  }, [stored, draft]);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.line, width: "100%", minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: space(2), minWidth: 0 }}>
        <label id={`${id}-label`} htmlFor={canEdit ? id : undefined} style={{ fontSize: font.small, color: color.textMuted, whiteSpace: "nowrap" }}>
          {field.label}
        </label>
        {canEdit && empty && !adding && (
          // Named by its field, its visible word first, since a panel holds several (B5-OPUS-03).
          <Button onClick={() => setAdding(true)} aria-label={`Add ${field.label}`}>
            Add
          </Button>
        )}
      </div>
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
    </div>
  );
}

/** A stored value as a reader sees it: a choice's label, a date as the browser writes one, the rest as stored. */
function shownValue(field: TypeField, value: FieldValue): string {
  if (field.kind === "choice") return field.choices.find((c) => c.key === value)?.label ?? String(value);
  if (field.kind === "date" && typeof value === "string") {
    const [y, m, d] = value.split("-").map(Number);
    const date = new Date(Date.UTC(2000, (m ?? 1) - 1, d ?? 1));
    date.setUTCFullYear(y ?? 1);
    return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
  }
  return String(value);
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
      <select id={id} value={value} autoFocus={autoFocus} onChange={(e) => store.dispatch({ type: "choose", key: field.key, value: e.target.value })} style={selectStyle}>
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
    return <input id={id} type="date" min="0001-01-01" max="9999-12-31" value={value} autoFocus={autoFocus} onChange={(e) => type(e.target.value)} onBlur={submit} style={fieldStyle} />;
  }
  return (
    <input
      id={id}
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
 * Other names: each with a bin that asks on its own spot, and **Add a name** while there are
 * fewer than 10. The list shows the edits not yet answered. The store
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
  return (
    <>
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
                store.dispatch({ type: "submitName" });
              }
            }}
            style={fieldStyle}
          />
        ) : (
          names.length < 10 && <Button ref={add} onClick={() => store.dispatch({ type: "openName" })}>Add a name</Button>
        ))}
      {canEdit && <p style={muted}>{PAGE_WORDS.upToTen}</p>}
      {canEdit && state.namesError !== null && (
        <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body }}>
          {state.namesError}
        </p>
      )}
    </>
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
