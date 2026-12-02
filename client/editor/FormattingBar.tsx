import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import { useEffect, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from "#shared/editor/extensions.ts";
import { linkProblem, outsideHref } from "#shared/editor/links.ts";
import { Button } from "../components/Button.tsx";
import { fieldStyle } from "../components/Field.tsx";
import { linkProblemWords } from "../lib/editorWords.ts";
import { color, font, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { BLOCKS, makeBlock, TEXT_STYLES, type BlockKey } from "./blocks.ts";
import { insertLinkedAddress } from "./content.ts";

/*
 * The formatting bar (docs/design/m3-pages.md, sections 5.4 and 8,
 * Appendix G): **Undo**, **Redo**, the text style, bold, italic, the three
 * lists, quote, link, table and divider, each by its words. It sits above
 * the body on a laptop and above the keyboard on a phone, following the
 * visual viewport, and scrolls sideways when it does not fit. Under it, a
 * link's address with **Open**, **Edit** and **Remove**, the link field,
 * and the table's menu while the cursor is in a table.
 */

/** How far the on-screen keyboard reaches up from the bottom of the layout viewport, so a bar fixed to the bottom sits above it. */
function keyboardInset(): number {
  const vv = typeof visualViewport === "undefined" ? null : visualViewport;
  if (!vv) return 0;
  return Math.max(0, Math.round(innerHeight - (vv.height + vv.offsetTop)));
}

function useKeyboardInset(): number {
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
    keyboardInset,
  );
}

/** The bar's height on a phone, which the body keeps clear below the cursor. */
export const PHONE_BAR_SPACE = 2 * touch + space(3);

export function FormattingBar({ editor, narrow, focused }: { editor: Editor; narrow: boolean; focused: boolean }) {
  const inset = useKeyboardInset();
  const [linkOpen, setLinkOpen] = useState(false);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      link: e.isActive("link"),
      href: e.isActive("link") ? String(e.getAttributes("link").href ?? "") : "",
      empty: e.state.selection.empty,
      table: e.isActive("table"),
      style: (TEXT_STYLES.find((b) => b.active(e))?.key ?? "text") as BlockKey,
      active: Object.fromEntries(BLOCKS.map((b) => [b.key, b.active(e)])) as Record<BlockKey, boolean>,
    }),
  });
  // A phone's bar rides above the keyboard while the body has the cursor, and otherwise stays above the body.
  const floating = narrow && focused;
  const showLink = linkOpen || (state.link && state.empty);
  const keep = (e: { preventDefault: () => void }) => e.preventDefault();

  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      style={{
        ...(floating ? { position: "fixed", left: 0, right: 0, bottom: inset, zIndex: 20, paddingBottom: "env(safe-area-inset-bottom)" } : { position: "sticky", top: 0, zIndex: 5 }),
        background: color.surface,
        borderBlock: `1px solid ${color.border}`,
        display: "flex",
        flexDirection: "column",
      }}
    >
      {showLink && <LinkRow editor={editor} href={state.link ? state.href : ""} editing={linkOpen} close={() => setLinkOpen(false)} edit={() => setLinkOpen(true)} />}
      {state.table && <TableRow editor={editor} />}
      <div data-scrolls-sideways style={{ display: "flex", gap: space(1), overflowX: "auto", padding: space(1), scrollbarWidth: "thin" }}>
        <BarButton label="Undo" disabled={!state.canUndo} onMouseDown={keep} onClick={() => editor.chain().focus().undo().run()} />
        <BarButton label="Redo" disabled={!state.canRedo} onMouseDown={keep} onClick={() => editor.chain().focus().redo().run()} />
        <select
          aria-label="Text style"
          value={state.style}
          onChange={(e) => {
            const item = TEXT_STYLES.find((b) => b.key === e.target.value);
            if (item) makeBlock(editor, item);
          }}
          style={{ ...fieldStyle, width: "auto", flex: "0 0 auto", minHeight: touch }}
        >
          {TEXT_STYLES.map((b) => (
            <option key={b.key} value={b.key}>
              {b.label}
            </option>
          ))}
        </select>
        <BarButton label="Bold" pressed={state.bold} onMouseDown={keep} onClick={() => editor.chain().focus().toggleBold().run()} style={{ fontWeight: weight.bold }} />
        <BarButton label="Italic" pressed={state.italic} onMouseDown={keep} onClick={() => editor.chain().focus().toggleItalic().run()} style={{ fontStyle: "italic" }} />
        {BLOCKS.filter((b) => !TEXT_STYLES.includes(b) && b.key !== "table" && b.key !== "divider").map((b) => (
          <BarButton key={b.key} label={b.label} pressed={state.active[b.key]} onMouseDown={keep} onClick={() => makeBlock(editor, b)} />
        ))}
        <BarButton label="Link" pressed={state.link || linkOpen} onMouseDown={keep} onClick={() => setLinkOpen(!linkOpen)} />
        {BLOCKS.filter((b) => b.key === "table" || b.key === "divider").map((b) => (
          <BarButton key={b.key} label={b.label} onMouseDown={keep} onClick={() => makeBlock(editor, b)} />
        ))}
      </div>
    </div>
  );
}

function BarButton({ label, pressed, style, ...rest }: { label: string; pressed?: boolean; disabled?: boolean; style?: CSSProperties; onClick: () => void; onMouseDown?: (e: { preventDefault: () => void }) => void }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      {...rest}
      style={{
        cursor: rest.disabled ? "default" : "pointer",
        flex: "0 0 auto",
        minHeight: touch,
        minWidth: touch,
        padding: `0 ${space(2.5)}px`,
        borderRadius: radius.md,
        border: `1px solid ${pressed ? color.controlBorder : "transparent"}`,
        background: pressed ? color.surfaceRaised : "transparent",
        color: rest.disabled ? color.textMuted : color.text,
        fontSize: font.small,
        fontWeight: weight.strong,
        whiteSpace: "nowrap",
        ...style,
      }}
    >
      {label}
    </button>
  );
}

const row: CSSProperties = { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space(2), padding: `${space(1.5)}px ${space(2)}px`, borderBottom: `1px solid ${color.border}` };

/** A link at the cursor: its address with **Open**, **Edit** and **Remove**, or the field to make or change one (Appendix G). */
function LinkRow({ editor, href, editing, close, edit }: { editor: Editor; href: string; editing: boolean; close: () => void; edit: () => void }) {
  const [text, setText] = useState(href);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(href);
    setError(null);
  }, [href, editing]);

  if (!editing) {
    // Each keeps the body's focus as the bar's buttons do, since on a phone the bar moves when the body loses it,
    // and the tap's click would land wherever the bar went.
    const keep = (e: { preventDefault: () => void }) => e.preventDefault();
    return (
      <div style={row}>
        <span style={{ flex: "1 1 160px", minWidth: 0, overflowWrap: "anywhere", color: color.textMuted, fontSize: font.small }}>{href}</span>
        <Button onMouseDown={keep} onClick={() => outsideHref(href) !== null && window.open(href, "_blank", "noopener,noreferrer")}>
          Open
        </Button>
        <Button onMouseDown={keep} onClick={edit}>
          Edit
        </Button>
        <Button onMouseDown={keep} onClick={() => editor.chain().focus().extendMarkRange("link").unsetLink().run()}>
          Remove
        </Button>
      </div>
    );
  }

  const save = () => {
    const problem = linkProblem(text);
    if (problem !== null) return setError(linkProblemWords(problem));
    const stored = outsideHref(text);
    if (stored === null) return setError(linkProblemWords("scheme"));
    const done = editor.state.selection.empty && !editor.isActive("link") ? insertLinkedAddress(editor, stored) : editor.chain().focus().extendMarkRange("link").setLink({ href: stored }).run();
    if (done) close();
  };

  return (
    <form
      style={{ ...row, alignItems: "flex-end" }}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <label style={{ flex: "1 1 200px", minWidth: 0, display: "flex", flexDirection: "column", gap: space(1), fontSize: font.small, color: color.textMuted }}>
        Address
        <input
          type="url"
          inputMode="url"
          autoFocus
          value={text}
          placeholder="https://"
          aria-describedby="link-hint"
          aria-invalid={error !== null || undefined}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              close();
              editor.commands.focus();
            }
          }}
          style={fieldStyle}
        />
      </label>
      <Button kind="primary" type="submit">
        Save link
      </Button>
      <p id="link-hint" role={error ? "status" : undefined} style={{ flexBasis: "100%", margin: 0, fontSize: font.small, lineHeight: leading.body, color: error ? color.dangerText : color.textMuted }}>
        {error ?? "An https:// or mailto: address."}
      </p>
    </form>
  );
}

/** The table's menu while the cursor is in one (Appendix G), each add refused at the table's bounds. */
function TableRow({ editor }: { editor: Editor }) {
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
  const items: Array<[string, () => boolean, boolean]> = [
    ["Add row above", () => editor.chain().focus().addRowBefore().run(), size.rows < TABLE_MAX_ROWS],
    ["Add row below", () => editor.chain().focus().addRowAfter().run(), size.rows < TABLE_MAX_ROWS],
    ["Add column left", () => editor.chain().focus().addColumnBefore().run(), size.columns < TABLE_MAX_COLUMNS],
    ["Add column right", () => editor.chain().focus().addColumnAfter().run(), size.columns < TABLE_MAX_COLUMNS],
    ["Delete row", () => editor.chain().focus().deleteRow().run(), true],
    ["Delete column", () => editor.chain().focus().deleteColumn().run(), true],
    ["Delete table", () => editor.chain().focus().deleteTable().run(), true],
  ];
  const children: ReactNode[] = items.map(([label, run, allowed]) => (
    <BarButton key={label} label={label} disabled={!allowed} onMouseDown={(e) => e.preventDefault()} onClick={() => allowed && run()} />
  ));
  return (
    <div role="group" aria-label="Table" data-scrolls-sideways style={{ display: "flex", gap: space(1), overflowX: "auto", padding: space(1), borderBottom: `1px solid ${color.border}` }}>
      {children}
    </div>
  );
}
