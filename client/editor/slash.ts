import { Extension, type Editor, type Range } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import { Suggestion, type SuggestionProps } from "@tiptap/suggestion";
import { makeBlock, matchingBlocks, type BlockItem } from "./blocks.ts";

/*
 * The `/` menu (docs/design/m3-pages.md, section 5.4): `/` at the start
 * of a line or after a space opens the formatting bar's blocks as a menu
 * at the cursor, the letters after it narrow them, arrows move through
 * them, Enter picks one and Escape closes it. TipTap's Suggestion finds
 * the slash, and SlashMenu.tsx draws the menu from the store below, as
 * React elements.
 */

/** What the menu shows: its blocks, the highlighted one, and where the slash is on the screen. */
export type SlashState = { open: false } | { open: true; items: BlockItem[]; index: number; rect: { left: number; top: number; bottom: number }; choose: (item: BlockItem) => void };

/** One menu's state for one editor, which the menu reads with useSyncExternalStore. */
export class SlashStore {
  private state: SlashState = { open: false };
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly get = (): SlashState => this.state;

  set(next: SlashState): void {
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  /** Moves the highlight by `by`, around the ends. */
  move(by: number): void {
    if (!this.state.open || this.state.items.length === 0) return;
    const n = this.state.items.length;
    this.set({ ...this.state, index: (this.state.index + by + n) % n });
  }
}

/** Where the slash is, from the suggestion's rectangle, or nowhere when it has none yet. */
function rectOf(props: SuggestionProps<BlockItem, BlockItem>): { left: number; top: number; bottom: number } {
  const rect = props.clientRect?.();
  return rect ? { left: rect.left, top: rect.top, bottom: rect.bottom } : { left: 0, top: 0, bottom: 0 };
}

/** Deletes the slash and what was typed after it, then makes the block, or for Image opens **Add an image**, and for Secret adds one. */
function choose(editor: Editor, range: Range, item: BlockItem, image: () => void, secret: () => void): void {
  editor.chain().focus().deleteRange(range).run();
  if (item.key === "image") image();
  else if (item.key === "secret") secret();
  else makeBlock(editor, item);
}

export const SlashMenu = Extension.create<{ store: SlashStore; image: () => void; secrets: () => boolean; secret: () => void }>({
  name: "hoardSlash",
  addOptions() {
    return { store: new SlashStore(), image: () => undefined, secrets: () => false, secret: () => undefined };
  },
  addProseMirrorPlugins() {
    const store = this.options.store;
    const image = () => this.options.image();
    const secret = () => this.options.secret();
    const secrets = () => this.options.secrets();
    return [
      Suggestion<BlockItem, BlockItem>({
        pluginKey: new PluginKey("hoardSlash"),
        editor: this.editor,
        char: "/",
        allowedPrefixes: [" ", " "],
        allow: ({ editor }) => editor.isEditable,
        items: ({ query }) => matchingBlocks(query, secrets()),
        command: ({ editor, range, props }) => choose(editor, range, props, image, secret),
        render: () => {
          const open = (props: SuggestionProps<BlockItem, BlockItem>, keep: boolean) => {
            const before = store.get();
            const index = keep && before.open ? Math.min(before.index, Math.max(0, props.items.length - 1)) : 0;
            store.set({ open: true, items: props.items, index, rect: rectOf(props), choose: (item) => props.command(item) });
          };
          return {
            onStart: (props) => open(props, false),
            onUpdate: (props) => open(props, true),
            onExit: () => store.set({ open: false }),
            onKeyDown: ({ event }) => {
              const state = store.get();
              if (!state.open) return false;
              if (event.key === "ArrowDown") {
                store.move(1);
                return true;
              }
              if (event.key === "ArrowUp") {
                store.move(-1);
                return true;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                const item = state.items[state.index];
                if (!item) return false;
                state.choose(item);
                return true;
              }
              if (event.key === "Escape") {
                store.set({ open: false });
                return true;
              }
              return false;
            },
          };
        },
      }),
    ];
  },
});
