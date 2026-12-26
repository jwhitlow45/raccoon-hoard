import type { ChainedCommands, Editor } from "@tiptap/core";
import type { Selection } from "@tiptap/pm/state";
import { useEditorState } from "@tiptap/react";
import { Children, Component, Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from "#shared/editor/extensions.ts";
import { linkProblem, outsideHref } from "#shared/editor/links.ts";
import type { Audience, MatchRow } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { Button } from "../components/Button.tsx";
import { fieldLook, selectLook } from "../components/Field.tsx";
import { linkTarget } from "../components/Form.tsx";
import { visuallyHidden } from "../components/Index.tsx";
import { Icon, type BarIconName } from "../components/Icon.tsx";
import { IconButton } from "../components/IconButton.tsx";
import { Link } from "../components/Link.tsx";
import { MarkedName } from "../components/MarkedName.tsx";
import { Menu, MenuDivider, MenuLine, UNDER_BUTTON } from "../components/Menu.tsx";
import { PageMenuList, useMenuCombobox } from "../components/PageMenuList.tsx";
import { usePressGuard, type Guard } from "../components/rowsInPlace.ts";
import { guardDoubleTap } from "../components/doubleTap.ts";
import { Words } from "../components/Words.tsx";
import { addressParts } from "../lib/addressParts.ts";
import { barRows, leastIcon } from "../lib/barRows.ts";
import { cutInside } from "../lib/cutInside.ts";
import { EDITOR_WORDS, linkProblemWords } from "../lib/editorWords.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { LINK_WORDS } from "../lib/linkWords.ts";
import { PageMenu, rememberType } from "../lib/pageMenu.ts";
import { markOf, pageRefusal } from "../lib/pageWords.ts";
import { pagePath } from "../lib/router.ts";
import { drawn, kinds, stateOf } from "../lib/kinds.ts";
import { inLayout, layoutBox, safeArea, useLayoutFrom, useScale } from "../lib/scale.ts";
import { color, fade, font, gap, layout, leading, space, touch, wholeLine } from "../lib/theme.ts";
import { IMAGE_WORDS } from "../lib/imageWords.ts";
import { SECRET_WORDS } from "../lib/secretWords.ts";
import { watchSize } from "../lib/watchSize.ts";
import { DOING } from "../lib/working.ts";
import { SAVES_ITSELF } from "../live/reload.ts";
import { AddImage } from "./AddImage.tsx";
import { BLOCKS, makeBlock, TEXT_STYLES, type BlockItem, type BlockKey } from "./blocks.ts";
import { makeSecretOff } from "./secrets.ts";
import { insertLinkedAddress, insertLinkedPage } from "./content.ts";
import { linkAround, linkWords, selectLink } from "./linkRange.ts";
import type { LinkView } from "./linkView.ts";
import { useBarFocus } from "./useBarFocus.ts";
import { useTooltip } from "./useTooltip.tsx";

/** What the link field needs to link a page as well as an address (section 5.7): the page's links, its calls, and whether a page can be made here. */
export type BarLinks = { view: LinkView; calls: LinkCalls; canCreate: boolean; audience: Audience; open: (pageId: string) => void };

/**
 * **Image** and **Add an image** (docs/design/m4b-images.md, section 5.6):
 * whether Add an image is open, whether the browser is offline, when
 * **Image** is off, and what a picked file does, which
 * answers the words that refuse it before it is sent, or null.
 */
export type BarImage = { open: boolean; setOpen: (open: boolean) => void; offline: boolean; choose: (file: File) => string | null; address: ((address: string) => string | null) | null };

/*
 * The formatting bar (docs/design/m3-pages.md, sections 5.4 and 8,
 * Appendix G): **Undo**, **Redo**, the text style, bold, italic, the three
 * lists, quote, link, **Make secret** in a DM's page
 * (docs/design/m4-audiences.md, section 5.9), table, image
 * (docs/design/m4b-images.md, section 5.6) and divider, each button an icon
 * with its words as its name and in a tooltip (D-261207-1). It sits above
 * the body on a laptop, where it sticks to the window's top as the page
 * scrolls. On a phone it stands only over the keyboard, following the
 * visual viewport, while the text or the bar itself has the focus, and
 * takes no room in the page, so the line somebody tapped stays where it
 * was. Its buttons take a second row when they do not fit one, so none
 * hides past the edge, but where they would take three: there, as on a
 * 320 px phone, they are one row that scrolls sideways (`OneRow`). A
 * link's address with **Open**, **Edit** and **Remove link**, the link field,
 * **Add an image** from 1,024 px, and the table's tools while the cursor
 * is in a table come in on the side that leaves the icons where they are,
 * so a second quick click on **Table** never lands on one of them: under
 * the icons on a laptop, over them on a phone. There the bar is never
 * higher than what the keyboard leaves of the page, so rows that need
 * more, as a list of pages does, scroll over the icons, which stay.
 */

/** How far the on-screen keyboard reaches up from the bottom of the layout viewport, so a bar fixed to the bottom sits above it. */
function keyboardInset(): number {
  const vv = typeof visualViewport === "undefined" ? null : visualViewport;
  if (!vv) return 0;
  return Math.max(0, Math.round(innerHeight - (vv.height + vv.offsetTop)));
}

/** The keyboard's own height. As a finger pans the page beneath it the inset changes and this doesn't, since the bar then stays where it looks to be. */
function keyboardHeight(): number {
  const vv = typeof visualViewport === "undefined" ? null : visualViewport;
  return vv ? Math.max(0, Math.round(innerHeight - vv.height)) : 0;
}

/** How much of the page the keyboard leaves in view. */
function heightInView(): number {
  const vv = typeof visualViewport === "undefined" ? null : visualViewport;
  return Math.floor(vv?.height ?? innerHeight);
}

/** What `read` makes of the part of the page in view, read again whenever the keyboard or a finger changes that. */
function useVisualViewport(read: () => number): number {
  return useSyncExternalStore(
    (onChange) => {
      const vv = visualViewport;
      vv?.addEventListener("resize", onChange);
      vv?.addEventListener("scroll", onChange);
      return () => {
        vv?.removeEventListener("resize", onChange);
        vv?.removeEventListener("scroll", onChange);
      };
    },
    read,
  );
}

/**
 * How much of the window's top and bottom the bar covers, in the screen's
 * pixels, as ProseMirror counts them: its height at the top on a laptop,
 * where it sticks once the page scrolls, and at the bottom on a phone while
 * it stands above the keyboard. The editor keeps the cursor clear of it.
 */
export type BarCover = { top: number; bottom: number };

/**
 * **Make secret** (docs/design/m4-audiences.md, section 5.9, Appendix C):
 * in a DM's page alone, for text selected outside every secret, which moves
 * the top-level blocks the selection touches into a new one. It stands in
 * the bar with nothing selected too, off, since a button that came with the
 * selection could wrap the bar and move the text under the pointer.
 */
export type BarSecret = { make: () => void };

/**
 * What the page's status says of the save while it is out of sight
 * (`barSays` in client/lib/editorWords.ts), as further down a page nothing
 * else says that the text waits on this device, or why the button of the
 * bar that was just pressed is off, while the line over the text that says
 * so is out of sight. It moves nothing: on a phone it stands at the bar's
 * top, and on a laptop in a row of the bar's own under the icons, over the
 * text. A row as wide as the bar, since words at its end alone read as the
 * end of the line they cover (WORDS-FABLE-3). A screen reader heard it
 * from the page's own.
 */
export type BarStatus = { words: string; warns: boolean; /** One for each news of the save: the same words with another second to the next try are none. None for why a button is off. */ kind?: string };

export function FormattingBar({ editor, narrow, finger, links, image = null, secret = null, status = null, say, cover }: { editor: Editor; narrow: boolean; finger: boolean; links: BarLinks | null; image?: BarImage | null; secret?: BarSecret | null; status?: BarStatus | null; say: (words: string) => void; cover: (covered: BarCover) => void }) {
  const inset = useVisualViewport(keyboardInset);
  const keyboard = useVisualViewport(keyboardHeight);
  const inView = useVisualViewport(heightInView);
  const scale = useScale();
  const bar = useRef<HTMLDivElement>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [tablesMade, setTablesMade] = useState(0);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      link: inLink(e, "link"),
      href: String(linkAttributes(e, "link").href ?? ""),
      pageLink: inLink(e, "pageLink"),
      handle: String(linkAttributes(e, "pageLink").link ?? ""),
      empty: e.state.selection.empty,
      table: e.isActive("table"),
      style: (TEXT_STYLES.find((b) => b.active(e))?.key ?? "text") as BlockKey,
      active: Object.fromEntries(BLOCKS.map((b) => [b.key, b.active(e)])) as Record<BlockKey, boolean>,
      secretOff: makeSecretOff(e.state),
    }),
  });
  const secretOff = state.secretOff === null ? undefined : SECRET_WORDS.makeSecretOff[state.secretOff];
  const focused = useBarFocus(editor, bar);
  const shown = !narrow || focused;
  // A bar that went took the link field with it, which would come back empty with the next tap in the text.
  useEffect(() => {
    if (!shown) setLinkOpen(false);
  }, [shown]);
  const showLink = linkOpen || ((state.link || state.pageLink) && state.empty);
  // The bar's rows come in over the text, where the second tap of a double tap on a link would press **Remove link**.
  const linkRow = showLink ? (linkOpen ? "field" : "link") : "";
  const imageRow = image?.open ? "image" : "";
  const tableRow = state.table ? "table" : "";
  const rowsGuard = usePressGuard([linkRow, imageRow, tableRow]);
  // No row moves the buttons, so each that opens one rests alone. Pressed twice, it would close the field that it had
  // just opened, or put a second table in the first, whose row may be open already.
  const linkGuard = usePressGuard([linkOpen ? "field" : ""]);
  const imageGuard = usePressGuard([imageRow]);
  const tableGuard = usePressGuard([String(tablesMade)]);
  // As the text takes the cursor on a phone, the bar comes over the page's last lines, maybe under the finger, and goes up
  // with the keyboard once that has come.
  const barGuard = usePressGuard([narrow ? (shown ? `above ${keyboard} px` : "away") : "in the page"]);
  const keep = (e: { preventDefault: () => void }) => e.preventDefault();
  const textStyles = useRef<HTMLSelectElement>(null);
  const icon = useIcons(bar, textStyles, narrow, [shown, scale, secret === null, image === null]);
  const hangs = useRef<HTMLParagraphElement>(null);
  const coverRef = useRef(cover);
  coverRef.current = cover;
  // The bar's height changes as it wraps, and as the link field or the table's tools come in.
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return coverRef.current({ top: 0, bottom: 0 });
    const measure = () => {
      // What hangs under a laptop's bar covers the text too.
      const height = el.getBoundingClientRect().height;
      const under = hangs.current?.getBoundingClientRect().height ?? 0;
      coverRef.current(narrow ? { top: 0, bottom: height } : { top: height + under, bottom: 0 });
    };
    measure();
    // On a phone the page's room at its end grows with the bar.
    return watchSize(el, measure);
  }, [shown, narrow, scale, status?.words]);
  useEffect(() => () => coverRef.current({ top: 0, bottom: 0 }), []);
  // Where on the bar the last press was, whose buttons then keep their place, or null for one in the text.
  const pressed = useRef<"icons" | "rows" | null>(null);
  useEffect(() => {
    const elsewhere = () => (pressed.current = null);
    addEventListener("pointerdown", elsewhere, true);
    addEventListener("keydown", elsewhere, true);
    return () => {
      removeEventListener("pointerdown", elsewhere, true);
      removeEventListener("keydown", elsewhere, true);
    };
  }, []);
  // The text lies right behind a row that goes by a press on its own buttons, as **Remove link** or a page picked in the link
  // field takes it away. The second tap would put the cursor there, or on a phone choose a word that the next letter
  // writes over.
  const rowsWere = useRef([linkRow, imageRow, tableRow]);
  useLayoutEffect(() => {
    const now = [linkRow, imageRow, tableRow];
    const went = rowsWere.current.some((row, i) => row !== "" && row !== now[i]);
    rowsWere.current = now;
    if (went && pressed.current === "rows") guardDoubleTap();
  }, [linkRow, imageRow, tableRow]);
  const addImage = image?.open && <AddImage close={() => image.setOpen(false)} choose={image.choose} address={image.address} />;

  const rows = (
    <div
      key="rows"
      onClickCapture={rowsGuard.onClickCapture}
      // After the bar's own, which hears each press before what stands in it.
      onPointerDownCapture={() => (pressed.current = "rows")}
      // Where the keyboard leaves too little even for the icons and one field or one line of buttons, the whole bar scrolls.
      style={narrow ? { flex: "0 1 auto", minHeight: linkOpen ? 2 * touch : showLink || state.table ? touch : 0, overflowY: "auto", overscrollBehavior: "contain" } : undefined}
    >
      {showLink && <LinkRow editor={editor} href={state.link ? state.href : ""} handle={state.pageLink ? state.handle : null} links={links} editing={linkOpen} close={() => setLinkOpen(false)} edit={() => setLinkOpen(true)} over={narrow} />}
      {!narrow && addImage}
      {state.table && <TableRow editor={editor} narrow={narrow} inset={inset} inView={inView} say={say} />}
    </div>
  );
  const icons = (
    <IconRow key="icons" narrow={narrow} {...icon}>
      <BarButton kind="act" icon="undo-2" label="Undo" beside={narrow} disabled={!state.canUndo} onMouseDown={keep} onClick={() => editor.chain().focus().undo().run()} />
      <BarButton kind="act" icon="redo-2" label="Redo" beside={narrow} disabled={!state.canRedo} onMouseDown={keep} onClick={() => editor.chain().focus().redo().run()} />
      <select
        ref={textStyles}
        aria-label="Text style"
        {...SAVES_ITSELF}
        value={state.style}
        onChange={(e) => {
          const item = TEXT_STYLES.find((b) => b.key === e.target.value);
          if (item) makeBlock(editor, item);
        }}
        {...selectLook(textStyle(finger))}
      >
        {TEXT_STYLES.map((b) => (
          <option key={b.key} value={b.key}>
            {b.label}
          </option>
        ))}
      </select>
      <BarButton kind="turnOn" icon="bold" label="Bold" beside={narrow} on={state.bold} onMouseDown={keep} onClick={() => editor.chain().focus().toggleBold().run()} />
      <BarButton kind="turnOn" icon="italic" label="Italic" beside={narrow} on={state.italic} onMouseDown={keep} onClick={() => editor.chain().focus().toggleItalic().run()} />
      {BLOCKS.filter(hasIcon)
        .filter((b) => b.key !== "table" && b.key !== "divider")
        .map((b) => (
          <BarButton key={b.key} kind="turnOn" icon={BLOCK_ICONS[b.key]} label={b.label} beside={narrow} on={state.active[b.key]} onMouseDown={keep} onClick={() => makeBlock(editor, b)} />
        ))}
      <span data-second-part="" style={{ display: "var(--bar-part, none)", flexBasis: "100%" }} />
      <BarButton kind="open" icon="link" label="Link" beside={narrow} guard={linkGuard} on={showLink} onMouseDown={keep} onClick={() => setLinkOpen(!linkOpen)} />
      {secret !== null && <BarButton kind="act" icon="lock" label={SECRET_WORDS.makeSecret} beside={narrow} disabled={secretOff !== undefined} why={secretOff} whenOff={() => secretOff !== undefined && say(secretOff)} onMouseDown={keep} onClick={secret.make} />}
      {BLOCKS.filter(hasIcon)
        .filter((b) => b.key === "table")
        .map((b) => (
          <BarButton key={b.key} kind="act" icon={BLOCK_ICONS[b.key]} label={b.label} beside={narrow} guard={tableGuard} onMouseDown={keep} onClick={() => makeBlock(editor, b) && setTablesMade(tablesMade + 1)} />
        ))}
      {image !== null && (
        <BarButton kind="open" icon="image" label={IMAGE_WORDS.image} beside={narrow} guard={imageGuard} on={image.open} disabled={image.offline} whenOff={() => say(IMAGE_WORDS.offline)} onMouseDown={keep} onClick={() => image.setOpen(!image.open)} />
      )}
      {BLOCKS.filter(hasIcon)
        .filter((b) => b.key === "divider")
        .map((b) => (
          <BarButton key={b.key} kind="act" icon={BLOCK_ICONS[b.key]} label={b.label} beside={narrow} onMouseDown={keep} onClick={() => makeBlock(editor, b)} />
        ))}
    </IconRow>
  );
  const says = status !== null && (
    <p
      ref={hangs}
      key="status"
      aria-hidden="true"
      data-bar-status=""
      style={{
        margin: 0,
        fontSize: font.small,
        lineHeight: leading.body,
        overflowWrap: "anywhere",
        color: status.warns ? color.dangerText : color.textMuted,
        borderStyle: "solid",
        borderColor: color.border,
        borderWidth: "0 0 1px",
        ...(narrow
          ? { flex: "0 0 auto", padding: `${space(1)}px ${space(4)}px` }
          : { position: "absolute", top: "100%", insetInline: 0, padding: `${space(1)}px ${space(3)}px`, background: color.surface, pointerEvents: "none" }),
      }}
    >
      {status.words}
    </p>
  );
  return (
    <>
      {/* A phone's is a sheet over the page, which stays as the text, and the bar with it, loses the focus. */}
      {narrow && addImage}
      <HoldLine rows={`${showLink} ${state.table} ${image?.open === true}`} line={() => (narrow || pressed.current !== null || editor.isDestroyed ? null : editor.view.dom.getBoundingClientRect().top)} />
      {shown && (
        <div
          ref={bar}
          role="toolbar"
          aria-label="Formatting"
          // Without its place, as the bar stands still in the window while the page scrolls.
          onClickCapture={barGuard.onClickCapture}
          onPointerDownCapture={() => (pressed.current = "icons")}
          // Above the keyboard, a tap between the buttons or on a link's address leaves the focus in the text too, or the
          // keyboard would close and the bar go with it.
          onMouseDown={(e) => {
            if (narrow && !(e.target as Element).closest("input, select")) e.preventDefault();
          }}
          style={{
            ...(narrow ? { position: "fixed", left: 0, right: 0, bottom: inLayout(inset), zIndex: 20, boxSizing: "border-box", maxHeight: inLayout(inView), display: "flex", flexDirection: "column", overflowY: "auto", paddingBottom: safeArea("bottom") } : { position: "sticky", top: 0, zIndex: 5 }),
            background: color.surface,
            borderBlock: `1px solid ${color.border}`,
          }}
        >
          {narrow ? [says, rows, icons] : [icons, rows, says]}
        </div>
      )}
    </>
  );
}

/**
 * Keeps the line somebody clicked where it was as a row comes into the bar
 * or goes: a click into a table or a link brings the row in over the text,
 * and the next click would land some lines higher. It measures how far the
 * text moved and scrolls by that, and once more in the next frame, since
 * some browsers scroll by themselves and only once the page is scrolled.
 * `line` is where the text starts, or null when nothing needs holding, as
 * after a press on the bar, whose own buttons then stay where they are.
 */
class HoldLine extends Component<{ rows: string; line: () => number | null }> {
  override getSnapshotBeforeUpdate(before: { rows: string }): number | null {
    return before.rows === this.props.rows ? null : this.props.line();
  }

  override componentDidUpdate(_props: unknown, _state: unknown, stood: number | null): void {
    if (stood === null) return;
    const hold = () => {
      const moved = (this.props.line() ?? stood) - stood;
      if (Math.abs(moved) >= 1) scrollBy({ top: moved, behavior: "instant" });
    };
    hold();
    requestAnimationFrame(hold);
  }

  override render(): ReactNode {
    return null;
  }
}

/** The bar's buttons and each line of a laptop's table tools wrap, so every button is in sight. */
const buttonRow: CSSProperties = { display: "flex", flexWrap: "wrap", gap: space(1), padding: space(1) };
const tableLine: CSSProperties = { display: "flex", flexWrap: "wrap", gap: space(1) };

/** How the icons stand in the bar (`barRows()`), and the least width of one. */
type Icons = { way: ReturnType<typeof barRows>; least: number };

/** Lays the icons out by the room that the `bar` has for them, before it is drawn and whenever that changes, or one of `by` does. */
function useIcons(bar: RefObject<HTMLElement | null>, textStyles: RefObject<HTMLSelectElement | null>, narrow: boolean, by: readonly unknown[]): Icons {
  const [way, setWay] = useState<Icons["way"]>("wrap");
  const [least, setLeast] = useState<number>(touch);
  useLayoutEffect(() => {
    const el = bar.current;
    if (el === null) return;
    // A finger that is one pointer of more, as on a laptop with a touch screen, needs its target too, and can come later.
    const finger = matchMedia("(any-pointer: coarse)");
    const lay = () => {
      const select = textStyles.current;
      const row = select?.parentElement;
      if (!select || !row) return;
      const controls = Array.from(row.children);
      const buttons = (of: Element[]) => of.filter((one) => one.tagName === "BUTTON").length;
      const { marginLeft, marginRight } = getComputedStyle(select);
      // A phone's bar keeps whole targets whatever the browser says of its pointers, which can be that there is no finger.
      const icon = leastIcon(narrow || finger.matches);
      setLeast(icon);
      setWay(
        barRows(layoutBox(el.getBoundingClientRect()).width - 2 * sides(narrow), {
          icons: buttons(controls),
          first: buttons(controls.slice(0, controls.findIndex((one) => one.hasAttribute("data-second-part")))),
          style: layoutBox(select.getBoundingClientRect()).width + parseFloat(marginLeft) + parseFloat(marginRight),
          least: icon,
        }),
      );
    };
    lay();
    finger.addEventListener("change", lay);
    const unwatch = watchSize(el, () => flushSync(lay));
    return () => {
      finger.removeEventListener("change", lay);
      unwatch();
    };
  }, [narrow, ...by]);
  return { way, least };
}

/** The room at each side of the icons' row. A phone's is as wide as the window, whose edge would cut a focus ring that reaches 4 px past its button. */
const sides = (narrow: boolean): number => (narrow ? space(1) : 0);

/**
 * The bar's own row of icons, with no gap between their targets, since each
 * icon already stands in room of its own, so the whole bar takes as few rows
 * as it can: one in a page's whole column (`layout.textWidth`), and beside a
 * mouse, whose icons stand a little closer before the row breaks, in the
 * column at 1,280 px too. For the same reason it has no room at its sides,
 * but on a phone (`sides()`).
 */
function IconRow({ narrow, way, least, children }: { narrow: boolean; children: ReactNode } & Icons) {
  const own = { "--bar-icon": `${least}px`, "--bar-part": way === "parted" ? "block" : "none" } as CSSProperties;
  return (
    <OneRow wraps={way === "scroll" ? undefined : { ...own, gap: 0, padding: `${space(1)}px ${sides(narrow)}px` }}>
      {children}
    </OneRow>
  );
}

/** An icon grows from the least width it may have, by which the rows break, to a whole target. */
const iconBox: CSSProperties = { flex: `1 1 var(--bar-icon, ${touch}px)`, minWidth: `var(--bar-icon, ${touch}px)`, maxWidth: touch };

/**
 * Buttons in one row that scrolls sideways, where they would take so many
 * lines that little of the text is left above the keyboard. The buttons
 * stand so far apart that the row ends inside one and never between two,
 * which would look like the end. That one's icon dims over its
 * last 8 px while more come, and no more once the last is there. Cut off at
 * its whole strength, the list's looks like a narrow icon that is all there,
 * and under half of it, like one switched off. An arrow in its place would
 * look like a button, and one to the right means Go.
 *
 * With `wraps`, the look of a row that has the room, they wrap instead. The
 * row stays the same element, so what has the focus in it keeps it, and a
 * list open in it stays open, as a phone is turned on its side.
 */
function OneRow({ wraps, children }: { wraps?: CSSProperties | undefined; children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const scrolls = wraps === undefined;
  const [more, setMore] = useState(false);
  const [further, setFurther] = useState(0);
  const look = () => {
    const el = row.current;
    if (el !== null) setMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  };
  /** Reads where the buttons stand without the room given them, so it comes to the same however often it is asked. */
  const lay = () => {
    const el = row.current;
    if (el === null) return;
    const given = parseFloat(getComputedStyle(el).columnGap);
    // Without what is not drawn, which has no gap beside it.
    const buttons = Array.from(el.children as HTMLCollectionOf<HTMLElement>).filter((one) => one.offsetWidth > 0);
    const first = buttons[0]?.offsetLeft ?? 0;
    setFurther(cutInside(buttons.map((b, i) => ({ at: space(1) + b.offsetLeft - first - i * given, wide: b.offsetWidth })), el.clientWidth));
  };
  useLayoutEffect(() => {
    if (!scrolls) return;
    lay();
    return watchSize(row.current!, () => flushSync(lay));
  }, [scrolls, Children.count(children)]);
  useLayoutEffect(look, [scrolls, further]);
  useEffect(() => (scrolls ? watchSize(row.current!, look) : undefined), [scrolls]);
  // What has the focus as the row comes to scroll may stand past its end.
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (scrolls && row.current?.contains(focused)) focused?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [scrolls, further]);
  return (
    // The room at its sides is also what a focus ring needs when the row scrolls to a button, which stands clear of the fade.
    <div
      ref={row}
      data-scrolls-sideways={scrolls ? "" : undefined}
      onScroll={look}
      // The browser leaves a button that is in view where it stands, in the fade too, when the keyboard comes to it.
      onFocus={(e) => {
        if (scrolls && e.target.matches(":focus-visible")) e.target.scrollIntoView({ block: "nearest", inline: "nearest" });
      }}
      style={{
        ...buttonRow,
        flex: "0 0 auto",
        ...(wraps ?? { minWidth: 0, gap: further, flexWrap: "nowrap", overflowX: "auto", overscrollBehaviorX: "contain", scrollPaddingInline: `${space(1)}px ${fade}px`, maskImage: more ? `linear-gradient(to left, rgb(0 0 0 / 0.5), #000 ${space(2)}px)` : undefined }),
      }}
    >
      {children}
    </div>
  );
}

/**
 * The text style's select, a list since four words in view have no room
 * beside the icons (D-261225-45). It is as narrow as "Heading 3" allows, so
 * the whole row fits. A finger's keeps the 16 px letters under which iOS
 * zooms the page, in a little less room. Its width is set, so the bar wraps
 * the same before the page's font arrives, and in `em` but for its padding
 * and border, so it grows with the letters where they keep that size at
 * 85%, and a reader who enlarges the letters alone still reads the whole
 * word.
 */
function textStyle(finger: boolean): Parameters<typeof selectLook>[0] {
  const start = space(2);
  const end = finger ? space(5) : space(6);
  return {
    arrow: finger ? { size: 14, edge: space(1), start, end } : { size: 16, edge: space(1.5), start, end },
    style: { flex: "0 0 auto", width: `calc(${finger ? 4.8125 : 4.8572}em + ${end + start + 2}px)`, ...(finger ? {} : { fontSize: font.body14, marginInline: 2 }) },
  };
}

/** The blocks the bar has a button for, each with its icon. The text styles are the select's. */
const BLOCK_ICONS = { bulletList: "list", orderedList: "list-ordered", taskList: "list-todo", blockquote: "quote", table: "table", divider: "minus" } as const satisfies Partial<Record<BlockKey, BarIconName>>;

type IconBlock = BlockItem & { key: keyof typeof BLOCK_ICONS };

function hasIcon(block: BlockItem): block is IconBlock {
  return block.key in BLOCK_ICONS;
}

/**
 * One of the bar's buttons: its icon alone, with its words as its name and
 * in a tooltip (D-261207-1). `kind` says what a tap does: it acts once, as
 * Undo and Table do, turns the writing under the cursor one way or back, as
 * Bold does, whose icon lights up in a yellow ring while `on`, or opens a
 * row beside the icons, as Link and Image do, which shows a light edge while
 * open. Undo and Redo with nothing to take back, and Make secret with
 * nothing it can move, stay focusable and named, `aria-disabled` rather
 * than `disabled`, so their names still show on hover, focus and a long
 * press, and a click does nothing but `whenOff`, as Image offline and Make
 * secret say why.
 * `why` is what is missing, for one that can say it in a few words: the
 * tooltip has it after the name, and a screen reader hears it as the
 * button's description.
 * A long press is for the name, so it neither selects nor calls up the
 * system's menu. `guard` is for a button that opens one of the bar's rows.
 */
function BarButton({ kind, icon, label, beside, guard, on, disabled = false, why, whenOff, onClick, onMouseDown }: { kind: "act" | "turnOn" | "open"; icon: BarIconName; label: string; beside: boolean; guard?: Guard; on?: boolean; disabled?: boolean; why?: string | undefined; whenOff?: () => void; onClick: () => void; onMouseDown: (e: { preventDefault: () => void }) => void }) {
  const tooltip = useTooltip(why === undefined ? label : `${label}. ${why}`, beside);
  const reason = useId();
  const state = stateOf({ off: disabled, chosen: on === true });
  return (
    <>
      <button
        type="button"
        aria-label={label}
        aria-pressed={kind === "turnOn" ? on : undefined}
        aria-expanded={kind === "open" ? on : undefined}
        aria-disabled={disabled || undefined}
        aria-describedby={why === undefined ? undefined : reason}
        {...tooltip.anchor}
        onClickCapture={(e) => {
          tooltip.anchor.onClickCapture(e);
          if (!e.isPropagationStopped()) guard?.onClickCapture(e);
        }}
        onMouseDown={onMouseDown}
        // A long press is for the name: the system's menu, which Android opens at its own long-press time, would close it.
        onContextMenu={(e) => e.preventDefault()}
        onClick={() => {
          if (!disabled) onClick();
          else whenOff?.();
        }}
        {...drawn(kinds[`${kind}Icon`], state, { ...iconBox, userSelect: "none", WebkitTouchCallout: "none" })}
      >
        <Icon name={icon} size={20} />
      </button>
      {/* Hidden, so it is read once, as the button's description. */}
      {why !== undefined && (
        <span id={reason} hidden>
          {why}
        </span>
      )}
      {tooltip.tip}
    </>
  );
}

const TABLE_SIGNS = { add: "plus", remove: "trash-2" } as const;

/** A button of the table's tools, by its words, as Appendix G gives them, after the sign of its kind. `short` is what shows of the words where there is no room for all. `off` is why it can't act now. */
function TableButton({ label, short = label, kind, off, onClick }: { label: string; short?: string; kind: keyof typeof TABLE_SIGNS; off?: string | undefined; onClick: () => void }) {
  const reason = useId();
  return (
    <button
      type="button"
      aria-label={short === label ? undefined : label}
      aria-disabled={off !== undefined || undefined}
      aria-describedby={off === undefined ? undefined : reason}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      {...drawn(kind === "add" ? kinds.add : kinds.removeQuiet, stateOf({ off: off !== undefined }), { flex: "0 0 auto", paddingInline: space(2.5), gap: space(1.5) })}
    >
      <Icon name={TABLE_SIGNS[kind]} size={16} />
      <Words>{short}</Words>
      {off !== undefined && (
        <span id={reason} hidden>
          {off}
        </span>
      )}
    </button>
  );
}

/**
 * A phone's one line of table tools. Its three dots open the rest over the
 * page, right above the line, or lower, over the bar, where the keyboard
 * leaves too little room for the whole list. The list's place counts from
 * the keyboard and not from the bar, which would cut it off at its edge
 * where the bar scrolls.
 */
function PhoneTableRow({ editor, below, right, adds, deletes, press, inset, inView }: { editor: Editor; below: TableTool; right: TableTool; adds: TableTool[]; deletes: TableTool[]; press: (tool: TableTool) => unknown; inset: number; inView: number }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const line = useRef<HTMLDivElement>(null);
  const dots = useRef<HTMLButtonElement>(null);
  const guard = usePressGuard([open ? "open" : ""]);
  const roomy = useLayoutFrom(layout.smallestPhone);
  // From the bar's foot, which stands on the keyboard, up to the line.
  const [under, setUnder] = useState(0);
  useLayoutEffect(() => {
    const bar = line.current?.closest("[role=toolbar]");
    if (!open || line.current === null || !bar) return;
    const measure = () => line.current !== null && setUnder(layoutBox(bar.getBoundingClientRect()).bottom - layoutBox(line.current.getBoundingClientRect()).top);
    measure();
    return watchSize(bar, measure);
  }, [open]);
  // The list is about the table that the cursor was in, so writing on shuts it.
  useEffect(() => {
    if (!open) return;
    const shut = () => setOpen(false);
    editor.on("update", shut).on("selectionUpdate", shut);
    return () => void editor.off("update", shut).off("selectionUpdate", shut);
  }, [open, editor]);
  const toggle = () => {
    // Unlike any other menu this one covers its button where the keyboard leaves little room, and a second tap would delete.
    if (!open) guardDoubleTap();
    setOpen(!open);
  };
  const pick = (tool: TableTool) => () => {
    // By keys the focus is in the list, which goes, and with it a phone's bar. The dots take it, and a tool that acts hands
    // it on to the text. A finger leaves it in the text, whose keyboard would close.
    if (document.getElementById(id)?.contains(document.activeElement)) dots.current?.focus();
    setOpen(false);
    press(tool);
    // The text lies behind the list, where the second tap of a double tap would put the cursor.
    guardDoubleTap();
  };
  return (
    <div ref={line} role="group" aria-label="Table" style={{ display: "flex", alignItems: "center", gap: space(1), padding: space(1), ...edge(true) }}>
      {/* Letters twice as large take a second line here, and leave the dots in view. */}
      <div style={{ flex: "1 1 0", minWidth: 0, display: "flex", flexWrap: "wrap", gap: space(1) }}>
        <TableButton label={below.label} short={roomy ? "Add row" : "Row"} kind="add" off={below.off} onClick={() => press(below)} />
        <TableButton label={right.label} short={roomy ? "Add column" : "Column"} kind="add" off={right.off} onClick={() => press(right)} />
      </div>
      <IconButton ref={dots} kind="open" icon="ellipsis" label="More for this table" hangs={false} aria-expanded={open} aria-controls={id} onClickCapture={guard.onClickCapture} onClick={toggle} />
      {open && (
        <div style={{ position: "fixed", insetInline: 0, bottom: inLayout(inset), zIndex: 21, boxSizing: "border-box", height: inLayout(inView), display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "flex-end", padding: space(2), pointerEvents: "none" }}>
          <Menu id={id} label="More for this table" button={dots} close={() => setOpen(false)} style={{ position: "relative", top: 0, flex: "0 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain", pointerEvents: "auto" }}>
            {adds.map((tool, i) => (
              <Fragment key={tool.label}>
                <MenuLine sign="plus" aria-disabled={tool.off === undefined ? undefined : true} aria-describedby={tool.off === undefined ? undefined : `${id}-${i}`} onClick={pick(tool)}>
                  {tool.label}
                </MenuLine>
                {tool.off !== undefined && (
                  <span id={`${id}-${i}`} hidden>
                    {tool.off}
                  </span>
                )}
              </Fragment>
            ))}
            <MenuDivider />
            {deletes.map((tool) => (
              <MenuLine key={tool.label} kind="remove" sign="trash-2" onClick={pick(tool)}>
                {tool.label}
              </MenuLine>
            ))}
          </Menu>
          {/* What keeps the list over the line gives way first. */}
          <span style={{ flex: `0 1000 ${Math.max(0, under + UNDER_BUTTON - space(2))}px` }} />
        </div>
      )}
    </div>
  );
}

const row: CSSProperties = { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space(2), padding: `${space(1.5)}px ${space(2)}px` };

/** The line between a row and the icons, or the row next to it. */
function edge(over: boolean): CSSProperties {
  const line = `1px solid ${color.border}`;
  return over ? { borderBottom: line } : { borderTop: line };
}

/** What a link goes to. 120 px leave **Remove link** on its line on a 390 px phone. */
const linkGoes: CSSProperties = { flex: "1 1 120px", minWidth: 0, color: color.textMuted, fontSize: font.small };

/** An address may be 2,000 characters long, which would fill a phone's window. What comes after its host ends in an ellipsis on its third line and stays whole for a screen reader. */
const threeLines: CSSProperties = { display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 3, overflow: "hidden", overflowWrap: "anywhere" };

/** Where a link goes, beside the buttons that change it. */
const openLink: CSSProperties = { ...linkTarget, justifyContent: "center" };

/**
 * Whether the link field holds an address rather than a page's name: a
 * scheme with `//`, `mailto:`, `www.`, or text with no space and a dot
 * followed by a letter, as "example.com", which then meets the scheme's
 * refusal rather than offering to make a page of that name (D-261202-39).
 */
export function looksLikeAddress(text: string): boolean {
  const trimmed = text.trim();
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|www\.)/i.test(trimmed) || (!/\s/.test(trimmed) && /\.\p{L}/u.test(trimmed));
}

/**
 * A link at the cursor, or the field to make or change one (Appendix G).
 * An outside link shows its address with **Open**, **Edit** and
 * **Remove link**, and a page link its page's title the same way, or its words
 * when its reader cannot read the page. The field takes an address or a
 * page's name, which lists the matching pages under it as `@` does. `over`
 * says that the row stands over the icons.
 */
function LinkRow({ editor, href, handle, links, editing, close, edit, over }: { editor: Editor; href: string; handle: string | null; links: BarLinks | null; editing: boolean; close: () => void; edit: () => void; over: boolean }) {
  const [text, setText] = useState(href);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(href);
    setError(null);
  }, [href, editing]);
  const subscribe = links?.view.subscribe ?? noSubscribe;
  useSyncExternalStore(subscribe, () => (handle === null || links === null ? null : links.view.resolve(handle)));
  const target = handle === null || links === null ? null : links.view.resolve(handle);
  const pageMode = links !== null && text.trim() !== "" && !looksLikeAddress(text);
  const menu = useMemo(
    () =>
      links === null
        ? null
        : new PageMenu({
            campaignId: links.calls.campaignId,
            match: links.calls.match,
            canCreate: links.canCreate,
            online: () => navigator.onLine,
            schedule: (run, ms) => {
              const timer = setTimeout(run, ms);
              return () => clearTimeout(timer);
            },
          }),
    [links, editing],
  );
  useEffect(() => () => menu?.end(), [menu]);
  const combobox = useMenuCombobox(menu, "link-pages", pageMode && menu !== null);
  // A page being made from the create row, and what it was asked for, so one interaction makes one page.
  const creating = useRef<{ text: string; doc: unknown; selection: Selection } | null>(null);
  const [waiting, setWaiting] = useState(false);
  const textRef = useRef(text);
  textRef.current = text;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      creating.current = null;
    };
  }, []);
  // The row closing or opening for another link ends the interaction a page was being made for.
  useEffect(() => {
    creating.current = null;
    setWaiting(false);
  }, [editing, href]);
  useEffect(() => {
    if (pageMode) menu?.ask(text);
    // Text that stops naming a page, an address or nothing, drops a choice still waiting for its answer (M3E-ASTRA-08).
    else menu?.drop();
  }, [menu, pageMode, text]);

  /**
   * Changes the whole link at the cursor, or the words chosen, and leaves
   * the cursor or those words as they were: a link's words left chosen would
   * go with the next letter typed.
   */
  const onLink = (mark: "link" | "pageLink", change: (chain: ChainedCommands) => ChainedCommands): boolean => {
    const { from, to } = editor.state.selection;
    const whole = editor
      .chain()
      .focus()
      .command(({ tr }) => {
        selectLink(tr, editor.schema.marks[mark]!);
        return true;
      });
    return change(whole).setTextSelection({ from, to }).run();
  };

  if (!editing) {
    // Each keeps the body's focus as the bar's buttons do, since on a phone the bar goes when the body loses it, and
    // the tap's click would land on what stands under it.
    const keep = (e: { preventDefault: () => void }) => e.preventDefault();
    const address = addressParts(href);
    const remove = () => (handle !== null ? onLink("pageLink", (chain) => chain.unsetMark("pageLink")) : onLink("link", (chain) => chain.unsetLink()));
    return (
      <div style={{ ...row, ...edge(over) }}>
        {handle !== null ? (
          <span style={{ ...linkGoes, display: "flex" }}>
            {target !== null ? <MarkedName title={target.title} mark={markOf(target.type, target.status)} /> : linkWords(editor.state.selection.$from, editor.schema.marks.pageLink!)}
          </span>
        ) : (
          <span style={{ ...linkGoes, position: "relative" }}>
            <span style={visuallyHidden}>{address.before}</span>
            <span style={{ display: "flex", flexWrap: "wrap" }}>
              <span style={{ maxWidth: "100%", overflowWrap: "anywhere" }}>{address.host}</span>
              <span style={{ maxWidth: "100%" }}>
                <span style={threeLines}>{address.rest}</span>
              </span>
            </span>
          </span>
        )}
        {target !== null && links !== null ? (
          <Link href={pagePath(links.calls.campaignId, target.pageId)} onMouseDown={keep} style={openLink}>
            Open
          </Link>
        ) : (
          handle === null &&
          outsideHref(href) !== null && (
            <a href={href} target="_blank" rel="noopener noreferrer" onMouseDown={keep} style={openLink}>
              Open
            </a>
          )
        )}
        <Button onMouseDown={keep} onClick={edit}>
          Edit
        </Button>
        {/* No red and no bin, since the page it goes to and its words stay (docs/design/m3-pages.md, D-261223-620). */}
        <Button onMouseDown={keep} onClick={remove} style={{ marginLeft: "auto" }}>
          {EDITOR_WORDS.removeLink}
        </Button>
      </div>
    );
  }

  /**
   * Links the selection, or the page's name typed at the cursor, to the
   * page with a new handle (section 5.7). The name typed is the row's
   * page-wide one, never a real name only the DMs read, since a page
   * link's text stays as typed for every reader of the page
   * (docs/design/m4-audiences.md, section 5.11).
   */
  const linkPage = (page: MatchRow) => {
    if (links === null || creating.current !== null) return;
    const link = crypto.randomUUID();
    links.view.made(link, page.id, { pageId: page.id, title: page.title, type: page.type, status: page.status });
    const done = editor.state.selection.empty && !inLink(editor, "link") && !inLink(editor, "pageLink") ? insertLinkedPage(editor, page.text, link) : onLink(inLink(editor, "link") ? "link" : "pageLink", (chain) => chain.setMark("pageLink", { link }));
    if (done) close();
  };
  /**
   * Makes a page from the create row and links it, one at a time: the
   * field's submit waits while it does, and once the field closed, its text
   * changed, or the body or the selection moved meanwhile, the page is made
   * but nothing is linked, since the text it was asked for is no longer
   * what is selected (M3E-ASTRA-05).
   */
  const createPage = (type: PageType, title: string) => {
    if (links === null || creating.current !== null) return;
    const asked = { text, doc: editor.state.doc, selection: editor.state.selection };
    const turn = menu?.turn() ?? 0;
    creating.current = asked;
    setWaiting(true);
    const settle = () => {
      if (creating.current === asked) creating.current = null;
      if (alive.current) setWaiting(false);
    };
    links.calls.create(type, title).then(
      (page) => {
        rememberType(type);
        const still = alive.current && creating.current === asked && textRef.current === asked.text && editor.state.doc === asked.doc && editor.state.selection.eq(asked.selection) && menu !== null && menu.take(turn);
        settle();
        if (still) linkPage({ id: page.id, title: page.title, type: page.type, status: null, name: null, text: page.title, cover: null });
      },
      (err: unknown) => {
        settle();
        if (alive.current) setError(pageRefusal(err, { change: false }));
      },
    );
  };

  // A choice acts only once the field can take it and its interaction is still the menu's, which it then takes, so a
  // second Enter or click of the same interaction acts on nothing (M3E-SEC-06, M3E-ASTRA-11).
  const choosePage = (row: MatchRow, turn: number) => {
    if (links !== null && creating.current === null && menu !== null && menu.take(turn)) linkPage(row);
  };
  const makePage = (type: PageType, title: string, turn: number) => {
    if (links !== null && creating.current === null && menu !== null && menu.take(turn)) createPage(type, title);
  };

  const save = () => {
    if (creating.current !== null) return;
    if (pageMode && menu !== null) {
      // Rows that answer older text wait for the answer to the text typed (B5-OPUS-05), and act only while the field
      // still holds it.
      const asked = text;
      const turn = menu.turn();
      void menu.pick().then((current) => {
        if (!alive.current || textRef.current !== asked) return;
        if (current?.kind === "page") choosePage(current.row, turn);
        else if (current?.kind === "create") makePage(current.type, current.title, turn);
      });
      return;
    }
    const problem = linkProblem(text);
    if (problem !== null) return setError(linkProblemWords(problem));
    const stored = outsideHref(text);
    if (stored === null) return setError(linkProblemWords("scheme"));
    // A page link excludes an outside link, so it goes first when its words take an address (B5-OPUS-04).
    const done =
      editor.state.selection.empty && !inLink(editor, "link") && !inLink(editor, "pageLink")
        ? insertLinkedAddress(editor, stored)
        : inLink(editor, "pageLink")
          ? onLink("pageLink", (chain) => chain.unsetMark("pageLink").setLink({ href: stored }))
          : onLink("link", (chain) => chain.setLink({ href: stored }));
    if (done) close();
  };

  return (
    <form
      style={{ ...row, ...edge(over), alignItems: "flex-end" }}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <label style={{ flex: "1 1 200px", minWidth: 0, display: "flex", flexDirection: "column", gap: gap.line, fontSize: font.small, color: color.textMuted }}>
        {links === null ? "Address" : LINK_WORDS.addressOrPage}
        <input
          type="text"
          inputMode={links === null ? "url" : undefined}
          autoComplete="off"
          autoFocus
          value={text}
          placeholder="https://"
          aria-describedby="link-hint"
          aria-invalid={error !== null || undefined}
          {...combobox}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              close();
              editor.commands.focus();
            } else if (pageMode && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              menu?.move(e.key === "ArrowDown" ? 1 : -1);
              // Over the icons the list scrolls in the bar, and the field keeps the focus, so the browser brings no row into view.
              if (over && menu) document.getElementById(`link-pages-${menu.get().index}`)?.scrollIntoView({ block: "nearest" });
            }
          }}
          {...fieldLook()}
        />
      </label>
      <Button kind="main" type="submit" aria-busy={waiting || undefined} doing={DOING.create}>
        Save link
      </Button>
      <p id="link-hint" role={error ? "status" : undefined} style={{ flexBasis: "100%", margin: 0, fontSize: font.small, lineHeight: wholeLine(font.small, leading.body), color: error ? color.dangerText : color.textMuted }}>
        {error ?? (links === null ? "An https:// or mailto: address." : LINK_WORDS.addressOrPageHint)}
      </p>
      {pageMode && menu !== null && links !== null && (
        <div style={{ flexBasis: "100%", minWidth: 0 }}>
          <PageMenuList menu={menu} audience={links.audience} label="Pages" id="link-pages" pick={choosePage} create={makePage} />
        </div>
      )}
    </form>
  );
}

/** The values of the link the cursor or the selection is in, right beside a name in it too, which holds no mark, or none outside one. */
function linkAttributes(editor: Editor, name: "link" | "pageLink"): Record<string, unknown> {
  const { selection } = editor.state;
  const around = selection.empty ? linkAround(selection) : null;
  return editor.isActive(name) ? editor.getAttributes(name) : around?.type.name === name ? around.attrs : {};
}

/** Whether the cursor or the selection is in a link. */
const inLink = (editor: Editor, name: "link" | "pageLink"): boolean => Object.keys(linkAttributes(editor, name)).length > 0;

const noSubscribe = () => () => undefined;

/** What a table's button does: the one its words name. */
type TableTool = { label: string; run: () => boolean; off?: string | undefined };

/**
 * The table's tools while the cursor is in one (Appendix G), each add
 * refused at the table's bounds, which says why on a press (`say`). A
 * laptop's bar has them all in sight, what deletes on a line of its own at
 * the right end, so no red button stands beside one that adds. A phone's
 * has one line over the icons, since more of them left little of the text
 * above the keyboard: a row under the cursor's, a column at its right, and
 * three dots at the right end that open the rest (D-261225-46).
 */
function TableRow({ editor, narrow, inset, inView, say }: { editor: Editor; narrow: boolean; inset: number; inView: number; say: (words: string) => void }) {
  const size = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const { $from } = e.state.selection;
      for (let d = $from.depth; d > 0; d--) {
        const node = $from.node(d);
        if (node.type.name !== "table") continue;
        let columns = 0;
        node.firstChild?.forEach((cell) => (columns += typeof cell.attrs.colspan === "number" ? cell.attrs.colspan : 1));
        return { rows: node.childCount, columns };
      }
      return { rows: 0, columns: 0 };
    },
  });
  const rowsFull = size.rows < TABLE_MAX_ROWS ? undefined : EDITOR_WORDS.tableRowsFull;
  const columnsFull = size.columns < TABLE_MAX_COLUMNS ? undefined : EDITOR_WORDS.tableColumnsFull;
  const above: TableTool = { label: "Add row above", run: () => editor.chain().focus().addRowBefore().run(), off: rowsFull };
  const below: TableTool = { label: "Add row below", run: () => editor.chain().focus().addRowAfter().run(), off: rowsFull };
  const left: TableTool = { label: "Add column left", run: () => editor.chain().focus().addColumnBefore().run(), off: columnsFull };
  const right: TableTool = { label: "Add column right", run: () => editor.chain().focus().addColumnAfter().run(), off: columnsFull };
  const deletes: TableTool[] = [
    { label: "Delete row", run: () => editor.chain().focus().deleteRow().run() },
    { label: "Delete column", run: () => editor.chain().focus().deleteColumn().run() },
    { label: "Delete table", run: () => editor.chain().focus().deleteTable().run() },
  ];
  const press = (tool: TableTool) => (tool.off === undefined ? tool.run() : say(tool.off));
  if (narrow) return <PhoneTableRow editor={editor} below={below} right={right} adds={[above, left]} deletes={deletes} press={press} inset={inset} inView={inView} />;
  const those = (kind: keyof typeof TABLE_SIGNS, tools: TableTool[]) => tools.map((tool) => <TableButton key={tool.label} label={tool.label} kind={kind} off={tool.off} onClick={() => press(tool)} />);
  return (
    <div role="group" aria-label="Table" style={{ display: "flex", flexDirection: "column", gap: space(1), padding: space(1), ...edge(false) }}>
      <div style={tableLine}>{those("add", [above, below, left, right])}</div>
      <div style={{ ...tableLine, justifyContent: "flex-end" }}>{those("remove", deletes)}</div>
    </div>
  );
}
