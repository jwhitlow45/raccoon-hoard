import type { Editor } from "@tiptap/core";
import { DOMParser, type Node as ProseMirrorNode, type ParseOptions, type Schema, type TagParseRule } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { MentionNodeAttrs } from "@tiptap/extension-mention";
import type { SuggestionKeyDownProps, SuggestionOptions, SuggestionProps } from "@tiptap/suggestion";
import { PAGE_TRIGGERS, PageLink, PageMention } from "#shared/editor/extensions.ts";
import { unlinkHandles } from "#shared/editor/handles.ts";
import type { Audience, ListCover, MatchRow } from "#shared/pages.ts";
import type { PageType, StatusMark } from "#shared/pageTypes.ts";
import { DRAWN } from "../components/bodyElements.ts";
import { MENTION_COVER_CLASS, mentionCoverStyle } from "../components/coverAvatar.ts";
import { markIconNode } from "../components/markIcons.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { canHover, type LinkPreviews } from "../lib/linkPreview.ts";
import type { MenuLine } from "../lib/menuPlace.ts";
import { PageMenu, rememberType, type Current } from "../lib/pageMenu.ts";
import { markOf, pageRefusal } from "../lib/pageWords.ts";
import { LinkView, mentionText } from "./linkView.ts";
import { inOwnTurn, MAKES_PLACE, onceComposed } from "./composing.ts";
import { followRange, insertMention } from "./content.ts";
import { ShownLinks } from "./shownLinks.ts";

/*
 * Links in the editor (docs/design/m3-pages.md, section 5.7): mentions
 * made with `@` or `[[`, page links on typed text, and how each reads.
 * Every link holds a random handle, never a page's ID. The page's link
 * map, which the server sends with the page and each save, names the
 * targets its reader may read, so a mention shows its target's current
 * title with its Status mark and opens the page, and any other link reads
 * as its stored text with nothing to click. A link this editor made, from
 * the menu or a paste of Hoard's own copy, keeps its target here until a
 * save's link map has it, and each save carries those targets in
 * `newLinks`.
 */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The page a pasted copy of a Hoard link names, or null for a copy from anywhere else, or one whose target its copier could not read. */
function pastedTarget(element: HTMLElement): string | null {
  const id = element.getAttribute("data-hoard-page");
  return id !== null && UUID_V4.test(id) ? id.toLowerCase() : null;
}

/**
 * A Status mark's icon, which says the mark to a screen reader itself. The
 * read-only body says it in hidden words after the icon. In the editor
 * nothing hidden may end what the writer cannot type in: Chrome then drops
 * all but the first letter of a word an input method composes right after.
 */
function statusIcon(mark: StatusMark): SVGSVGElement {
  const icon = markIconNode(mark, 14);
  icon.removeAttribute("aria-hidden");
  icon.setAttribute("role", "img");
  icon.setAttribute("aria-label", `, ${mark}`);
  return icon;
}

/** A link's name with its Status mark. */
function appendName(parent: HTMLElement, title: string, mark: StatusMark | null): void {
  const name = document.createElement("span");
  name.className = "hoard-link-name";
  name.textContent = title;
  parent.append(name);
  if (mark !== null) parent.append(statusIcon(mark));
}

/** What a link's view needs beside the map: how to open a page, and the hover previews, when this device hovers. */
export type LinkActions = { open: (pageId: string) => void; previews: LinkPreviews | null };

/** Opens a link's page in the app, unless a modifier key or another button asks the browser to. */
function opener(actions: LinkActions, pageId: string): (event: MouseEvent) => void {
  return (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    actions.previews?.leave();
    actions.open(pageId);
  };
}

/** Shows a link's preview while the pointer rests on it or the keyboard focuses it. */
function previewOn(element: HTMLElement, pageId: string, actions: LinkActions): void {
  const previews = actions.previews;
  if (previews === null) return;
  const at = () => element.getBoundingClientRect();
  if (canHover()) {
    element.addEventListener("mouseenter", () => previews.enter(pageId, at()));
    element.addEventListener("mouseleave", () => previews.leave());
  }
  element.addEventListener("focus", () => previews.enter(pageId, at(), true));
  element.addEventListener("blur", () => previews.leave());
}

/**
 * A mention's avatar before its name, the element `MentionCover` draws in
 * the body without the editor (client/components/coverAvatar.ts), which
 * leaves the line once its picture cannot load
 * (docs/design/m4b-covers.md, section 5.3).
 */
function mentionCover(cover: ListCover, type: PageType, address: (imageId: string) => string): HTMLImageElement {
  const img = document.createElement("img");
  img.className = MENTION_COVER_CLASS;
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.src = address(cover.id);
  img.setAttribute("data-cover", cover.id);
  Object.assign(img.style, mentionCoverStyle(cover, type));
  img.addEventListener("error", () => img.remove());
  return img;
}

/** Draws a mention into its view: its target's title as a link with its cover and its Status mark, or its stored text. */
function drawMention(dom: HTMLElement, node: ProseMirrorNode, view: LinkView, shown: ShownLinks, actions: LinkActions): void {
  dom.replaceChildren();
  const handle = String(node.attrs.link);
  const target = shown.resolve(handle);
  // The stored text and the target, which a copy of a selection inside the drawn name carries in its place, as the
  // body drawn without the editor holds them, where the editor's own copy does not see it (`copyStored()`, B3-FABLE-22).
  dom.setAttribute("data-text", view.storedText(handle, String(node.attrs.text ?? "")));
  if (target === null) {
    dom.removeAttribute("data-hoard-page");
    dom.append(String(node.attrs.text ?? ""));
    return;
  }
  dom.setAttribute("data-hoard-page", target.pageId);
  const mark = markOf(target.type, target.status);
  const link = document.createElement("a");
  link.className = "hoard-mention-link";
  link.href = view.path(target.pageId);
  link.setAttribute("data-hoard-page", target.pageId);
  if (mark !== null) link.setAttribute("data-mark", mark);
  if (target.cover && view.coverAddress !== null) link.append(mentionCover(target.cover, target.type, view.coverAddress));
  appendName(link, target.title, mark);
  link.addEventListener("click", opener(actions, target.pageId));
  previewOn(link, target.pageId, actions);
  dom.append(link);
}

/**
 * Which link each element the editor drew stands for. A browser splits and
 * copies elements by itself, as to make half of a link bold, and a copy
 * keeps its attributes and nothing else, so an element carries a sign. It
 * is no handle: HTML from outside can say what it likes and names no link,
 * since a sign is random and lasts as long as the editor.
 */
export class DrawnLinks {
  readonly #signs = new Map<string, string>();
  readonly #handles = new Map<string, string>();

  /** Marks an element as drawn for a link. */
  sign(element: Pick<Element, "setAttribute">, handle: string): void {
    let sign = this.#signs.get(handle);
    if (sign === undefined) {
      sign = crypto.randomUUID();
      this.#signs.set(handle, sign);
      this.#handles.set(sign, handle);
    }
    element.setAttribute(DRAWN, sign);
  }

  /** The handle of the link an element was drawn for, or undefined for any other. */
  handleOf(element: Pick<Element, "getAttribute">): string | undefined {
    return this.#handles.get(element.getAttribute(DRAWN) ?? "");
  }
}

/** ProseMirror asks this first of each element it reads back from the page, a part of its own that its types leave out. */
type FromPage = ParseOptions & { ruleFromNode?: (node: Node) => Omit<TagParseRule, "tag"> | { skip: Node } | null };

/**
 * Reads what a browser typed or composed back from the page as the editor
 * drew it. ProseMirror knows most elements as its own and asks here about
 * the rest: those around a word an input method composes in a page link,
 * and those the browser split or copied by itself.
 *
 * It holds none of the rules a paste is read by (`clipboardParser()`),
 * each of which makes a new link, name or picture: whatever stands in the
 * editor already has its handle, which its sign finds (`DrawnLinks`). A
 * page link with no sign of this editor's is its words, and a name is its
 * stored text, never the title it is drawn with, which can be a name only
 * this reader reads (docs/design/m4-audiences.md, section 5.11,
 * M4C3-OPUS-1).
 */
export function pageParser(schema: Schema, drawn: DrawnLinks): DOMParser {
  const pasted = (rule: { mark?: string; node?: string }) => rule.mark === "pageLink" || rule.node === "pageMention" || rule.node === "image";
  const parser = new DOMParser(
    schema,
    DOMParser.fromSchema(schema).rules.filter((rule) => !pasted(rule)),
  );
  const ours: NonNullable<FromPage["ruleFromNode"]> = (node) => {
    if (!(node instanceof HTMLElement)) return null;
    const type = node.getAttribute("data-type");
    const link = drawn.handleOf(node);
    if (type === "pageLink") return link === undefined ? null : { mark: "pageLink", attrs: { link } };
    if (type !== "pageMention") return null;
    // Every name drawn here says its stored text. One that says none came by the browser's own hand, and shows it.
    const text = node.getAttribute("data-text") ?? node.textContent ?? "";
    if (link !== undefined && text !== "") return { node: "pageMention", attrs: { link, text } };
    const words = document.createElement("span");
    words.textContent = text;
    return { skip: words };
  };
  const parse = parser.parse.bind(parser);
  parser.parse = (dom, options) => {
    const asked: FromPage = { ...options };
    const known = asked.ruleFromNode;
    asked.ruleFromNode = (node) => known?.(node) ?? ours(node);
    return parse(dom, asked);
  };
  return parser;
}

/** How the page links stand drawn: `moved` while they only moved along with the letters of a word being put together. */
type Drawing = { set: DecorationSet; moved: boolean };

const LINKS_KEY = new PluginKey<Drawing>("hoardPageLinks");

/** Whether a step puts in letters of a word an input method composes, or follows from one that does. What goes to make place for the word goes before its first letter, so the links are drawn anew for that. */
const composes = (tr: Transaction): boolean => [tr, tr.getMeta("appendedTransaction") as Transaction | undefined].some((step) => step?.getMeta("composition") !== undefined && step.getMeta(MAKES_PLACE) !== true);


/**
 * Each page link whose target the reader may read draws as a link to it,
 * with its Status mark after its words, which the writer keeps as typed.
 * Decorations, so the drawing follows the link map without touching the
 * body.
 */
export function decorate(doc: ProseMirrorNode, view: Pick<LinkView, "resolve" | "path">): DecorationSet {
  const decorations: Decoration[] = [];
  let run: { handle: string; end: number; mark: StatusMark | null } | null = null;
  const close = () => {
    if (run?.mark != null) {
      const mark = run.mark;
      decorations.push(
        Decoration.widget(
          run.end,
          () => {
            const after = document.createElement("span");
            after.className = "hoard-link-mark";
            after.append(statusIcon(mark));
            return after;
          },
          { side: -1, key: `mark-${run.handle}-${mark}`, ignoreSelection: true },
        ),
      );
    }
    run = null;
  };
  doc.descendants((node, pos) => {
    if (!node.isInline) {
      close();
      return true;
    }
    // A mention or a line break in a page link continues its run, as the body drawn without the editor reads it, so
    // the run's Status mark draws once, after its last words (B5-OPUS-09). It holds no mark (D-261225-27), so the run
    // goes on over it only to more text of the same link. Only text is a link itself.
    const handle = node.marks.find((m) => m.type.name === "pageLink")?.attrs.link;
    if (handle === undefined && !node.isText) return false;
    const target = typeof handle === "string" ? view.resolve(handle) : null;
    if (run !== null && handle !== run.handle) close();
    if (typeof handle !== "string" || target === null) return false;
    const mark = markOf(target.type, target.status);
    if (node.isText) {
      decorations.push(
        Decoration.inline(pos, pos + node.nodeSize, {
          nodeName: "a",
          class: "hoard-page-link",
          href: view.path(target.pageId),
          "data-hoard-page": target.pageId,
          ...(mark === null ? {} : { "data-mark": mark }),
        }),
      );
    }
    if (run === null) run = { handle, end: pos + node.nodeSize, mark };
    else run.end = pos + node.nodeSize;
    return false;
  });
  close();
  return DecorationSet.create(doc, decorations);
}

/** Page links drawn from the link map, opened on a click while the page reads only, and previewed while the pointer rests on one or the keyboard focuses it. */
function pageLinksPlugin(shown: ShownLinks, actions: LinkActions, schema: Schema, drawn: DrawnLinks): Plugin {
  const linkAt = (pm: EditorView, target: EventTarget | null): HTMLElement | null => {
    const element = target instanceof Element ? target.closest<HTMLElement>("a.hoard-page-link") : null;
    return element !== null && pm.dom.contains(element) ? element : null;
  };
  return new Plugin<Drawing>({
    key: LINKS_KEY,
    state: {
      init: (_config, state: EditorState) => ({ set: decorate(state.doc, shown), moved: false }),
      // ProseMirror cuts a link's words off its element where the element would hold the word being composed and more, and
      // never wraps them again. So until the word is done its letters stand beside the element.
      apply: (tr, was, _old, state) =>
        tr.docChanged && composes(tr)
          ? { set: was.set.map(tr.mapping, tr.doc), moved: true }
          : tr.docChanged || tr.getMeta(LINKS_KEY) === true
            ? { set: decorate(state.doc, shown), moved: false }
            : was,
    },
    props: {
      decorations: (state) => LINKS_KEY.getState(state)?.set ?? DecorationSet.empty,
      domParser: pageParser(schema, drawn),
      handleClick(pm, _pos, event) {
        // While the page is written, a tap places the cursor, and the bar's link row offers Open.
        const link = linkAt(pm, event.target);
        const pageId = link?.getAttribute("data-hoard-page");
        if (pm.editable || !pageId) return false;
        opener(actions, pageId)(event);
        return event.defaultPrevented;
      },
      handleDOMEvents: {
        mouseover(pm, event) {
          const link = linkAt(pm, event.target);
          const pageId = link?.getAttribute("data-hoard-page");
          if (link && pageId && actions.previews && canHover() && !link.contains(event.relatedTarget as Node | null)) actions.previews.enter(pageId, link.getBoundingClientRect());
          return false;
        },
        mouseout(pm, event) {
          const link = linkAt(pm, event.target);
          if (link && !link.contains(event.relatedTarget as Node | null)) actions.previews?.leave();
          return false;
        },
        // A link takes the keyboard's focus only while the page reads only, and its card shows at once.
        focusin(pm, event) {
          const link = linkAt(pm, event.target);
          const pageId = link?.getAttribute("data-hoard-page");
          if (link && pageId && actions.previews) actions.previews.enter(pageId, link.getBoundingClientRect(), true);
          return false;
        },
        focusout(pm, event) {
          if (linkAt(pm, event.target)) actions.previews?.leave();
          return false;
        },
      },
    },
    view(pm) {
      const draw = () => pm.dispatch(pm.state.tr.setMeta(LINKS_KEY, true));
      const undraw = shown.subscribe(draw);
      const unfollow = shown.follow(pm);
      let giveUp: (() => void) | null = null;
      return {
        update() {
          if (LINKS_KEY.getState(pm.state)?.moved !== true) return;
          giveUp ??= inOwnTurn(pm, () => {
            giveUp = null;
            draw();
          });
        },
        destroy() {
          giveUp?.();
          unfollow();
          undraw();
        },
      };
    },
  });
}

/** The `@` menu at the cursor, which client/editor/MentionMenuView.tsx draws. */
export type MentionMenuState =
  | { open: false }
  | { open: true; menu: PageMenu; line: () => MenuLine | null; choose: (row: MatchRow) => void; create: (type: PageType, title: string) => void; error: string | null; busy: boolean };

export class MentionMenuStore {
  #state: MentionMenuState = { open: false };
  readonly #listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly get = (): MentionMenuState => this.#state;

  set(next: MentionMenuState): void {
    this.#state = next;
    for (const listener of this.#listeners) listener();
  }
}

/** The `@` menu's list, which the text names while the menu is open. */
export const MENU_ID = "page-menu";

/** What the menu needs of the page screen. */
export type MenuDeps = { store: MentionMenuStore; view: LinkView; calls: LinkCalls; canCreate: boolean; audience: Audience };

/** A mention's attributes as the menu inserts them. TipTap types a mention's by its own, which PageMention replaces. */
type MentionAttrs = { link: string; text: string };

/** The menu's half of each trigger: the page menu at the cursor, and what choosing a row or the create row does. */
function menuSuggestion(deps: MenuDeps): Omit<SuggestionOptions<MatchRow, MentionNodeAttrs>, "editor" | "char"> {
  return {
    allow: ({ editor }) => editor.isEditable,
    items: () => [],
    command: ({ editor, range, props }) => {
      insertMention(editor, range, props as unknown as MentionAttrs);
    },
    render: () => {
      let menu: PageMenu | null = null;
      let latest: SuggestionProps<MatchRow, MentionNodeAttrs> | null = null;
      let error: string | null = null;
      let busy = false;
      const show = () => {
        if (menu === null || latest === null) return;
        const props = latest;
        deps.store.set({ open: true, menu, line: () => props.clientRect?.() ?? null, choose, create, error, busy });
        // The cursor stays in the text, so the text names the menu and its highlighted row, as a combobox's field would (B5-OPUS-10).
        const dom = latest.editor.view.dom;
        dom.setAttribute("aria-controls", MENU_ID);
        const index = menu.get().index;
        if (menu.size() > 0) dom.setAttribute("aria-activedescendant", `${MENU_ID}-${index}`);
        else dom.removeAttribute("aria-activedescendant");
      };
      const mention = (row: MatchRow): MentionAttrs | null => {
        // The name the mention stores is the server's, a page-wide one (docs/design/m4-audiences.md, section 5.11), so the
        // text sent is the row's `text`, which the save keeps when it is the page-wide Other name picked, while the editor
        // shows the title the DM reads from the link map.
        const text = mentionText(row.text);
        if (text === null) return null;
        const link = crypto.randomUUID();
        deps.view.made(link, row.id, { pageId: row.id, title: row.title, type: row.type, status: row.status, cover: row.cover });
        return { link, text };
      };
      const choose = (row: MatchRow) => {
        if (latest === null) return;
        const attrs = mention(row);
        if (attrs !== null) latest.command(attrs as unknown as MentionNodeAttrs);
      };
      const create = (type: PageType, title: string) => {
        if (busy || menu === null || latest === null) return;
        const asked = menu;
        const editor = latest.editor;
        // The page is made while the writer may type on, so its mention goes over the trigger as it was when asked.
        const trigger = followRange(editor, latest.range);
        busy = true;
        error = null;
        show();
        deps.calls.create(type, title).then(
          (page) => {
            rememberType(type);
            onceComposed(editor.view, () => {
              busy = false;
              const range = trigger.now();
              trigger.stop();
              if (menu !== asked || range === null) return;
              const attrs = mention({ id: page.id, title: page.title, type: page.type, status: null, name: null, text: page.title, cover: null });
              if (attrs !== null) insertMention(editor, range, attrs, { late: true });
            });
          },
          (err: unknown) => {
            busy = false;
            trigger.stop();
            if (menu !== asked) return;
            error = pageRefusal(err, { change: false });
            show();
          },
        );
      };
      const act = (row: Current | null) => {
        if (row === null) return;
        if (row.kind === "page") choose(row.row);
        else create(row.type, row.title);
      };
      return {
        onStart: (props) => {
          latest = props;
          error = null;
          menu = new PageMenu({
            campaignId: deps.calls.campaignId,
            match: deps.calls.match,
            canCreate: deps.canCreate,
            online: () => navigator.onLine,
            schedule: (run, ms) => {
              const timer = setTimeout(run, ms);
              return () => clearTimeout(timer);
            },
          });
          menu.subscribe(show);
          menu.ask(props.query);
          show();
        },
        onUpdate: (props) => {
          latest = props;
          error = null;
          menu?.ask(props.query);
          show();
        },
        onExit: () => {
          menu?.end();
          menu = null;
          latest?.editor.view.dom.removeAttribute("aria-controls");
          latest?.editor.view.dom.removeAttribute("aria-activedescendant");
          latest = null;
          deps.store.set({ open: false });
        },
        onKeyDown: ({ event }: SuggestionKeyDownProps) => {
          if (menu === null || !deps.store.get().open) return false;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            menu.move(event.key === "ArrowDown" ? 1 : -1);
            return true;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            const now = menu.current();
            if (now !== null) {
              act(now);
              return true;
            }
            if (!menu.stale()) return false;
            // Rows that answer older text wait for the answer to this text, and act only if it is still the text then.
            const asked = menu;
            void asked.pick().then((row) => menu === asked && act(row));
            return true;
          }
          if (event.key === "Escape") {
            // As in the `/` list: the key shuts this one alone.
            event.stopPropagation();
            deps.store.set({ open: false });
            return true;
          }
          return false;
        },
      };
    },
  };
}

/**
 * The client's mention and page link: the shared schema's, with the menu
 * on both triggers, their views, and Hoard's own copies read from the
 * clipboard, each as a new handle whose target the next save names in
 * `newLinks`. A copy names its target's page ID only where its copier may
 * read it, so one with no readable target pastes as its text. A mention's
 * view draws its live target's title from the link map, while every copy
 * of it, as HTML or as plain text, holds its stored text, a name every
 * reader of the page may read: the map's title can be a real name only
 * this reader reads, which a paste that cannot name the target would turn
 * into text every reader reads (docs/design/m4-audiences.md, section 5.11,
 * M4C3-OPUS-1, M4C3-OPUS-8).
 */
export function linkExtensions(deps: MenuDeps & { actions: LinkActions }) {
  const { view, actions } = deps;
  const shown = new ShownLinks(view);
  const drawn = new DrawnLinks();
  const mention = PageMention.extend({
    parseHTML() {
      return [
        {
          tag: 'span[data-type="pageMention"]',
          getAttrs: (element: HTMLElement) => {
            const pageId = pastedTarget(element);
            // The stored text the span names first, as every copy Hoard makes holds, so a name drawn inside it that a
            // copy missed never becomes the mention's text (M4C3-OPUS-12).
            const text = mentionText(element.getAttribute("data-text") ?? element.textContent ?? "");
            if (pageId === null || text === null) return false;
            const link = crypto.randomUUID();
            view.made(link, pageId, null);
            return { link, text };
          },
        },
      ];
    },
    renderHTML({ node }) {
      const handle = String(node.attrs.link);
      const pageId = view.pageOf(handle);
      return ["span", { "data-type": "pageMention", ...(pageId === null ? {} : { "data-hoard-page": pageId }) }, view.storedText(handle, String(node.attrs.text ?? ""))];
    },
    renderText({ node }) {
      return view.storedText(String(node.attrs.link), String(node.attrs.text ?? ""));
    },
    addNodeView() {
      return ({ node }) => {
        const dom = document.createElement("span");
        dom.className = "hoard-mention";
        dom.setAttribute("data-type", "pageMention");
        let current = node;
        const draw = () => {
          drawMention(dom, current, view, shown, actions);
          drawn.sign(dom, String(current.attrs.link));
        };
        draw();
        const stop = shown.subscribe(draw);
        return {
          dom,
          update: (next) => {
            if (next.type !== current.type) return false;
            current = next;
            draw();
            return true;
          },
          destroy: stop,
          ignoreMutation: () => true,
        };
      };
    },
  }).configure({ suggestions: PAGE_TRIGGERS.map((trigger) => ({ ...trigger, ...menuSuggestion(deps) })) });

  const link = PageLink.extend({
    parseHTML() {
      return [
        {
          tag: 'span[data-type="pageLink"]',
          getAttrs: (element: HTMLElement) => {
            const pageId = pastedTarget(element);
            if (pageId === null) return false;
            const handle = crypto.randomUUID();
            view.made(handle, pageId, null);
            return { link: handle };
          },
        },
      ];
    },
    renderHTML({ mark }) {
      const pageId = view.pageOf(String(mark.attrs.link));
      return ["span", { "data-type": "pageLink", ...(pageId === null ? {} : { "data-hoard-page": pageId }) }, 0];
    },
    addMarkView() {
      return ({ mark }) => {
        const handle = String(mark.attrs.link);
        const dom = document.createElement("span");
        dom.setAttribute("data-type", "pageLink");
        const pageId = view.pageOf(handle);
        if (pageId !== null) dom.setAttribute("data-hoard-page", pageId);
        drawn.sign(dom, handle);
        return { dom, contentDOM: dom };
      };
    },
    addProseMirrorPlugins() {
      return [pageLinksPlugin(shown, actions, this.editor.schema, drawn)];
    },
  });

  return [mention, link];
}

/**
 * Sets each mention's text to its row's stored label, where the page's
 * labels name one that differs, in one step outside the editor's history
 * (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-8): an editor
 * opened before another DM hid a name holds that name as the text of each
 * mention that linked the page, which a copy or a paste that cannot name
 * the target would turn into words every reader reads. The labels come
 * with each of a writer's reads and saves, and `view` holds the newest of
 * them. The step waits for a word an input method is putting together.
 */
export function storeLabels(editor: Editor, view: Pick<LinkView, "labels">): void {
  if (editor.isDestroyed) return;
  onceComposed(editor.view, () => {
    const tr = labelStep(editor.state, view.labels());
    if (tr !== null) editor.view.dispatch(tr);
  });
}

/** `storeLabels()`'s step on a state, outside the history, or null when every mention holds its label already. */
export function labelStep(state: EditorState, labels: Readonly<Record<string, string>>): Transaction | null {
  const tr = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type.name !== "pageMention") return true;
    const handle = String(node.attrs.link);
    const label = Object.hasOwn(labels, handle) ? labels[handle] : undefined;
    if (label !== undefined && label !== node.attrs.text) tr.setNodeMarkup(pos, undefined, { ...node.attrs, text: label }, node.marks);
    return false;
  });
  return tr.docChanged ? tr.setMeta("addToHistory", false) : null;
}

/**
 * Turns the links the server refused into plain text in one change of the
 * editor's own (section 5.7): each mention becomes its stored text and each
 * page link loses its mark. It answers the words of each link turned, for
 * the line that says so, and the change goes in the editor's history, so
 * the next save carries it.
 */
export function unlinkInEditor(editor: Editor, handles: ReadonlySet<string>): string[] {
  const { words } = unlinkHandles(editor.getJSON(), handles);
  const { state } = editor;
  const tr = state.tr;
  const fixes: Array<{ from: number; to: number; node: ProseMirrorNode }> = [];
  state.doc.descendants((node, pos) => {
    if (node.type.name === "pageMention" && handles.has(String(node.attrs.link))) {
      const text = String(node.attrs.text ?? "");
      if (text !== "") fixes.push({ from: pos, to: pos + node.nodeSize, node: state.schema.text(text, node.marks.filter((m) => !(m.type.name === "pageLink" && handles.has(String(m.attrs.link))))) });
      return false;
    }
    return true;
  });
  for (const fix of fixes.sort((a, b) => b.from - a.from)) tr.replaceWith(fix.from, fix.to, fix.node);
  const pageLink = state.schema.marks.pageLink;
  if (pageLink) {
    tr.doc.descendants((node, pos) => {
      for (const mark of node.marks) if (mark.type === pageLink && handles.has(String(mark.attrs.link))) tr.removeMark(pos, pos + node.nodeSize, mark);
      return true;
    });
  }
  if (tr.docChanged) editor.view.dispatch(tr);
  return words;
}
