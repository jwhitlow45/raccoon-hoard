import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Audience, FieldValue, LinkMap, MatchRow, PagesFieldEntry } from "#shared/pages.ts";
import type { Field, PageType } from "#shared/pageTypes.ts";
import { ApiError } from "../lib/api.ts";
import { drawn, menuLines, stateOf } from "../lib/kinds.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { PAGE_REFUSED } from "../lib/linkWords.ts";
import { PageMenu, rememberType } from "../lib/pageMenu.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { pagesEntries, type PagesEntry } from "../lib/pageState.ts";
import type { PageStore } from "../lib/pageStore.ts";
import { markOf, pageRefusal } from "../lib/pageWords.ts";
import { PRESS_AGAIN_MS } from "../lib/pressAgain.ts";
import { pagePath } from "../lib/router.ts";
import { useRowFocus } from "../lib/rowFocus.ts";
import { color, gap, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { Add, AddLine } from "./Add.tsx";
import { AskStep } from "./AskStep.tsx";
import { AskTwiceIcon } from "./AskTwice.tsx";
import { Button } from "./Button.tsx";
import { MentionCover } from "./coverAvatar.ts";
import { fieldLook } from "./Field.tsx";
import { linkTargetPull } from "./Form.tsx";
import { IconButton } from "./IconButton.tsx";
import { Link } from "./Link.tsx";
import { MarkedName } from "./MarkedName.tsx";
import { PageMenuList, useMenuCombobox } from "./PageMenuList.tsx";
import { alwaysCounts, useGuardBehind, usePressGuard } from "./rowsInPlace.ts";

/** The room that a list of names takes back above and below them, held by padding, since a name can take two lines. */
const heldRoom: CSSProperties = { boxSizing: "border-box", paddingBlock: -linkTargetPull, lineHeight: leading.body };

/**
 * A page that a field names: a link to it, or its stored text where the
 * reader can't read it. A live entry names its target and holds its stored
 * text, which a copy or a drag of it carries in place of the name drawn
 * (`copyStored()`). A `whole` name takes the lines it needs.
 */
function PageName({ entry: { target, text }, campaignId, whole }: { entry: PagesEntry; campaignId: string; whole: boolean }) {
  return (
    <span style={{ flex: 1, minWidth: 0, display: "flex" }} {...(target === null ? {} : { "data-type": "pageMention", "data-hoard-page": target.pageId, "data-text": text })}>
      {target !== null ? (
        <Link href={pagePath(campaignId, target.pageId)} style={{ minWidth: 0, minHeight: touch, display: "flex", alignItems: "center", color: color.link, ...(whole ? heldRoom : {}) }}>
          {/* A box of their own, whose first line is the name's, so a label beside the link stands level with the name and not with the picture. */}
          <span style={{ minWidth: 0, display: "flex", alignItems: "baseline", gap: space(1.5) }}>
            {/* The page's cover before its name, 1.25em, so the line keeps its height (docs/design/m4b-covers.md, section 5.3). */}
            {target.cover !== null && <MentionCover campaignId={campaignId} type={target.type} cover={target.cover} style={{ alignSelf: "center" }} />}
            <MarkedName title={target.title} mark={markOf(target.type, target.status)} whole={whole} />
          </span>
        </Link>
      ) : (
        <span style={{ ...heldRoom, overflowWrap: "anywhere" }}>{text}</span>
      )}
    </span>
  );
}

/** The pages a field names, for somebody who only reads, each a line as tall as a finger needs. */
export function PageNames({ named, campaignId }: { named: readonly PagesEntry[]; campaignId: string }) {
  return (
    <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.line }}>
      {named.map((n) => (
        <li key={n.link} style={{ display: "flex", alignItems: "center", minWidth: 0, minHeight: touch }}>
          <PageName entry={n} campaignId={campaignId} whole />
        </li>
      ))}
    </ul>
  );
}

/**
 * A pages field in the properties panel (docs/design/m3-pages.md, sections
 * 5.3 and 5.7, Appendix B): each page it names, as a link to it with its
 * Status mark when the reader may read it, else its stored text, and for
 * a writer a field that picks from the page menu, limited to the field's
 * types, its create row included. The one page a field holds has **Change**
 * at the end of its line, which opens the field in the line's place, with
 * **None** at the end of its list. A field that holds several has a cross
 * beside each page and **Add** under them. A change sends the whole list
 * again through the page's store: `{link}` for each entry it keeps,
 * readable or not, and `{pageId}` for a page newly named, so no change
 * drops a link its writer cannot see (D-261202-38). With
 * `write` it writes the field's value only the DMs see instead
 * (docs/design/m4-audiences.md, section 5.10, M4C3-OPUS-9), which answers
 * whether it was stored and says why not under the field itself. An
 * entry's stored text is the label `labels`, a writer's page's, give its
 * handle before the text the entry holds, as a mention's is in the body
 * (`pagesEntries()`, docs/design/m4-audiences.md, section 5.11,
 * M4C3-SOL-07).
 */
export function PagesField({
  field,
  value,
  links,
  labels,
  canEdit,
  store,
  calls,
  canCreate,
  audience,
  id,
  adding,
  setAdding,
  write,
  lastStep = null,
  addFollows = false,
}: {
  field: Extract<Field, { kind: "pages" }>;
  value: FieldValue | undefined;
  links: LinkMap;
  labels: Readonly<Record<string, string>> | undefined;
  canEdit: boolean;
  store: PageStore;
  calls: LinkCalls;
  canCreate: boolean;
  audience: Audience;
  id: string;
  adding: boolean;
  setAdding: (on: boolean) => void;
  write?: (value: PagesFieldEntry[] | null) => Promise<boolean>;
  /** What a step under the field asks before `write` takes its last page away, in place of its cross's own question. */
  lastStep?: string | null;
  /** Another line of Adds stands right under the field, so its own keeps the room below it that a finger hits. */
  addFollows?: boolean;
}) {
  const named = pagesEntries(value, field.key, links, labels);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const menu = useMemo(
    () =>
      new PageMenu({
        campaignId: calls.campaignId,
        match: calls.match,
        types: field.types,
        canCreate,
        online: () => navigator.onLine,
        schedule: (run, ms) => {
          const timer = setTimeout(run, ms);
          return () => clearTimeout(timer);
        },
      }),
    [calls, field.key, canCreate],
  );
  useEffect(() => () => menu.end(), [menu]);
  // Each opening of the field is an interaction of its own: closing it, with Escape or once a change went, and opening
  // it again end the one before, so a choice still waiting for its answer, or a page being made for it, acts on
  // nothing, and the page is made but not added (M3E-ASTRA-08, M3E-SEC-06).
  useEffect(() => {
    menu.drop();
  }, [adding, menu]);
  const combobox = useMenuCombobox(menu, `${id}-pages`, adding);
  useEffect(() => {
    if (adding) menu.ask(text);
  }, [adding, text, menu]);

  // `busy` holds back the second tap only until the write is answered, when the next page's **Remove** comes up in its place.
  const guard = usePressGuard(named.map((n) => n.link));
  const { list, removes } = useRowFocus(named.length, undefined, guard.ref);
  const single = field.max === 1;
  const opener = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // A field that holds all it can has no **Add**, so a page's own button takes the focus: the last one's, right over where **Add** stood, or the first one's.
  const rowButton = (at: 0 | -1) => [...(box.current?.querySelectorAll<HTMLElement>("li button") ?? [])].at(at) ?? null;
  useOutcomeFocus(() => opener.current ?? rowButton(-1), !adding && named.length > 0);
  // The page whose step is open, which asks about it alone, and the cross that opened it. Another page in its place, picked
  // here or on another device, is one nobody was asked about. No cross opens it for a field that holds one page.
  const [asking, setAsking] = useState<string | null>(null);
  const cross = useRef<HTMLButtonElement>(null);
  const asks = canEdit && lastStep !== null && named.length === 1;
  if (asking !== null && (!asks || adding || busy || named[0]?.link !== asking)) setAsking(null);
  // The question goes with the focus in it when another device changes the field, and what would ask again takes it.
  useLayoutEffect(() => (asking === null ? undefined : outcomeReplacesControl), [asking]);
  useOutcomeFocus(() => (asks && !single ? cross : opener).current ?? rowButton(0), asking === null && !adding && named.length > 0);
  // The pages found stand over **None** and come up under a finger as more or fewer of them do.
  const noneGuard = usePressGuard(["none"]);
  // A pick shuts the list, and what stood under it comes up where the second tap of the same finger lands.
  useGuardBehind(adding);
  const openedAt = useRef(0);
  useEffect(() => {
    if (adding) openedAt.current = performance.now();
  }, [adding]);
  // The field goes with the focus in it, which goes to what opens it again.
  const close = () => {
    outcomeReplacesControl();
    setAdding(false);
    setText("");
  };
  const kept = (n: PagesEntry): PagesFieldEntry => ({ link: n.link });

  const send = (entries: PagesFieldEntry[]) => {
    setBusy(true);
    setError(null);
    if (write !== undefined) {
      void write(entries.length === 0 ? null : entries).then((stored) => {
        setBusy(false);
        if (stored) close();
      });
      return;
    }
    store.sendProperties({ fields: { [field.key]: entries.length === 0 ? null : entries } }).then(
      () => {
        setBusy(false);
        close();
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof ApiError && err.code === "link_refused" ? PAGE_REFUSED : pageRefusal(err, { change: true }));
      },
    );
  };
  const pick = (row: MatchRow) => {
    if (busy) return;
    // The name a mention of it stores, a page-wide one, for the text a copy holding the change keeps (B5-OPUS-16).
    store.nameTarget(row.id, row.text);
    if (single) return send([{ pageId: row.id }]);
    // A page the field already names stays where it is.
    if (named.some((n) => n.target?.pageId === row.id)) return close();
    send([...named.map(kept), { pageId: row.id }]);
  };
  // One page made at a time, however fast Enter or the row is pressed again, since `busy` shows only from the next draw.
  const creating = useRef(false);
  // A choice acts only once the field can take it and its interaction is still the menu's, which it then takes, so a
  // second Enter or click of the same interaction acts on nothing (M3E-SEC-06, M3E-ASTRA-11).
  const choose = (row: MatchRow, turn: number) => {
    if (!busy && !creating.current && menu.take(turn)) pick(row);
  };
  const make = (type: PageType, title: string, turn: number) => {
    if (!busy && !creating.current && menu.take(turn)) create(type, title);
  };
  const create = (type: PageType, title: string) => {
    // The page made is added only while no other interaction began meanwhile.
    const turn = menu.turn();
    creating.current = true;
    setBusy(true);
    calls.create(type, title).then(
      (page) => {
        creating.current = false;
        rememberType(type);
        setBusy(false);
        if (menu.take(turn)) pick({ id: page.id, title: page.title, type: page.type, status: null, name: null, text: page.title, cover: null });
      },
      (err: unknown) => {
        creating.current = false;
        setBusy(false);
        setError(pageRefusal(err, { change: false }));
      },
    );
  };

  return (
    <div ref={box} style={{ display: "flex", flexDirection: "column", gap: adding ? gap.within : gap.line, width: "100%", minWidth: 0 }}>
      {named.length > 0 && !(single && adding) && (
        // With no button beside them the names are lines of text, which stand as far from their label as any value does.
        <ul {...guard} ref={list} style={{ listStyle: "none", margin: canEdit ? 0 : `${linkTargetPull}px 0`, padding: 0, display: "flex", flexDirection: "column", gap: gap.line, width: "100%" }}>
          {named.map((n, i) => {
            // An entry the reader cannot read, or whose page is gone, shows and goes by its stored text.
            const shown = n.target?.title ?? n.text;
            return (
              <li key={n.link} style={{ display: "flex", alignItems: "center", gap: space(2), minWidth: 0, minHeight: touch }}>
                <PageName entry={n} campaignId={calls.campaignId} whole={!canEdit} />
                {canEdit && single && (
                  <Button ref={opener} onClick={() => setAdding(true)} aria-label={`Change ${field.label}`}>
                    Change…
                  </Button>
                )}
                {canEdit &&
                  !single &&
                  (asks ? (
                    <IconButton ref={cross} icon="close" kind="leave" label={`Remove ${shown} from ${field.label}`} aria-expanded={asking !== null} disabled={busy} onClick={() => setAsking(asking === null ? n.link : null)} />
                  ) : (
                    <AskTwiceIcon
                      label={`Remove ${shown} from ${field.label}`}
                      of={shown}
                      staysOn
                      disabled={busy}
                      onAct={() => {
                        // The last one takes the whole list with it, and what adds one comes in its place.
                        if (named.length === 1) outcomeReplacesControl();
                        else removes(i);
                        send(named.filter((other) => other.link !== n.link).map(kept));
                      }}
                    />
                  ))}
              </li>
            );
          })}
        </ul>
      )}
      {asking !== null && (
        <AskStep
          question={lastStep}
          opener={single ? opener : cross}
          onLeave={() => setAsking(null)}
          act={
            <Button
              kind="remove"
              armed
              sign="trash-2"
              onClick={() => {
                setAsking(null);
                (single ? opener : cross).current?.focus();
                outcomeReplacesControl();
                send([]);
              }}
            >
              Remove
            </Button>
          }
        />
      )}
      {canEdit &&
        (adding ? (
          <div
            style={{ display: "flex", flexDirection: "column", gap: gap.within, width: "100%", minWidth: 0 }}
            onKeyDown={(e) => {
              if (e.key === "Escape") close();
            }}
          >
            <span style={{ position: "relative", display: "flex" }}>
              <input
                id={id}
                type="text"
                // A value only the DMs see has who sees it over it, and no label of its own.
                aria-label={field.label}
                autoComplete="off"
                autoFocus
                value={text}
                {...combobox}
                onChange={(e) => {
                  setText(e.target.value);
                  setError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    menu.move(e.key === "ArrowDown" ? 1 : -1);
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    // Rows that answer older text wait for the answer to the text typed (B5-OPUS-05).
                    const turn = menu.turn();
                    void menu.pick().then((current) => {
                      if (current?.kind === "page") choose(current.row, turn);
                      else if (current?.kind === "create") make(current.type, current.title, turn);
                    });
                  }
                }}
                {...fieldLook({ style: { paddingInline: `${space(3)}px ${touch}px` } })}
              />
              {/* A finger has no Escape. It stands where Change's own arrow stood, so the second half of a double tap on Change lands here and must neither shut the list nor take the focus from the field. */}
              <IconButton
                icon="chevron-up"
                kind="open"
                label={`Close the list for ${field.label}`}
                hangs={false}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  if (alwaysCounts(e.nativeEvent) || e.timeStamp - openedAt.current >= PRESS_AGAIN_MS) close();
                }}
                style={{ position: "absolute", right: 0, top: 0 }}
              />
            </span>
            <div style={{ width: "100%", padding: space(1), boxSizing: "border-box", borderRadius: radius.md, border: `1px solid ${color.border}`, background: color.surfaceRaised }}>
              <PageMenuList menu={menu} audience={audience} types={field.types} label={field.label} id={`${id}-pages`} held={named.flatMap((n) => (n.target === null ? [] : [n.target.pageId]))} pick={choose} create={make} />
              {single && named.length > 0 && (
                <div {...noneGuard} style={{ marginTop: gap.line, borderTop: `1px solid ${color.border}` }}>
                  <button
                    type="button"
                    aria-label={`None, which empties ${field.label}`}
                    aria-disabled={busy || undefined}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      if (busy) return;
                      // A page chosen a moment ago, which still waits for its answer, is none now.
                      menu.drop();
                      if (!asks) return send([]);
                      // Its step stands under the field's own line, and takes the focus.
                      setAdding(false);
                      setText("");
                      setAsking(named[0]!.link);
                    }}
                    {...drawn(menuLines.actLine, stateOf({ off: busy }), { width: "100%", justifyContent: "flex-start", paddingInline: space(2) - 1, fontWeight: weight.regular })}
                  >
                    None
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : (
          !single &&
          named.length > 0 &&
          named.length < field.max && (
            <AddLine under="control" style={addFollows ? { marginBottom: 0 } : undefined}>
              <Add ref={opener} onClick={() => setAdding(true)} aria-label={`Add ${field.label}`}>
                Add
              </Add>
            </AddLine>
          )
        ))}
      {error !== null && (
        <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body }}>
          {error}
        </p>
      )}
    </div>
  );
}
