import { NodeViewWrapper, ReactNodeViewRenderer, useEditorState, type ReactNodeViewProps } from "@tiptap/react";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { HoardImage } from "#shared/editor/extensions.ts";
import { cleanDescription } from "#shared/pages.ts";
import { Add } from "../components/Add.tsx";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { fieldStyle } from "../components/Field.tsx";
import { imageAttributes } from "../lib/imageAddress.ts";
import { descriptionCount, IMAGE_WORDS } from "../lib/imageWords.ts";
import { outcomeReplacesControl, useOutcomeFocus } from "../lib/outcomeFocus.ts";
import { color, font, gap, leading, space } from "../lib/theme.ts";
import type { ImageFacts } from "./imageFacts.ts";
import type { PastedImages } from "./pastedImages.ts";

/*
 * The editor's image (docs/design/m4b-images.md, sections 5.3, 5.6 and 8):
 * the shared schema's node with the picture drawn from its facts, the
 * description, and Hoard's own copies on the clipboard.
 *
 * A writer's tap selects an image and shows its bar, **Description** and
 * **Remove image**, and an image without a description shows writers
 * **Add a description** under it, while a reader sees the picture alone
 * with its description as `alt`, an empty one read as decorative. An image
 * added from a file, a paste or a drop asks for its description at once,
 * under it, with a pasted picture's own filled in. A copy holds the
 * image's ID, its campaign and its budget, and no address, so pasted into
 * another app it shows nothing, and pasted into this one it keeps its ID
 * or is uploaded again (client/editor/pastedImages.ts).
 */

/** What an editor's images read: their facts, the page's campaign and budget, the preview's viewer, the paste's markers, and the images to ask a description of. */
export type ImageViewDeps = {
  facts: ImageFacts;
  campaignId: string;
  /** `dms` for a DM page, else the writer's own account, as a copy names the budget it came from. */
  budget: () => string;
  /** The viewer a tab previews, as the image route's `preview` query names it, or null. */
  preview: () => string | null;
  pasted: PastedImages;
  /** Images just added, by ID, whose description is asked at once, and whether its field takes the focus. */
  asks: Map<string, { focus: boolean }>;
};

/** Events from the image's own controls are theirs, not the editor's, an icon inside a button included. */
function fromControl(event: Event): boolean {
  return event.target instanceof Element && event.target.closest("button, input, label, form") !== null;
}

/** The client's image: the shared node with its view, its parse rule for pasted pictures and its copy for the clipboard. */
export function imageExtension(deps: ImageViewDeps) {
  return HoardImage.extend({
    parseHTML() {
      return [{ tag: "img", getAttrs: (element: HTMLElement) => deps.pasted.read(element) }];
    },
    renderHTML({ node }) {
      return ["img", { "data-hoard-image": String(node.attrs.asset ?? ""), "data-hoard-campaign": deps.campaignId, "data-hoard-owner": deps.budget(), alt: String(node.attrs.alt ?? "") }];
    },
    addNodeView() {
      return ReactNodeViewRenderer((props: ReactNodeViewProps) => <ImageView {...props} deps={deps} />, { stopEvent: ({ event }) => fromControl(event) });
    },
  });
}

function ImageView({ node, editor, selected, updateAttributes, deleteNode, deps }: ReactNodeViewProps & { deps: ImageViewDeps }) {
  const id = String(node.attrs.asset ?? "");
  const alt = String(node.attrs.alt ?? "");
  const facts = useSyncExternalStore(deps.facts.subscribe, () => deps.facts.get(id));
  const editable = useEditorState({ editor, selector: ({ editor: e }) => e.isEditable });
  const [failed, setFailed] = useState(false);
  const [describing, setDescribing] = useState<{ focus: boolean } | null>(null);
  useEffect(() => setFailed(false), [id]);
  // An image just added asks for its description once, as its view first shows.
  useEffect(() => {
    const ask = deps.asks.get(id);
    if (ask === undefined) return;
    deps.asks.delete(id);
    if (editor.isEditable) setDescribing(ask);
  }, []);
  const shown = imageAttributes(deps.campaignId, id, facts, deps.preview());
  const save = (text: string) => {
    updateAttributes({ alt: cleanDescription(text) });
    setDescribing(null);
    editor.commands.focus();
  };
  // Backing out gives the focus back to what opened the field, or to the text where nothing there would open it again.
  const opener = useRef<HTMLButtonElement>(null);
  useOutcomeFocus(() => opener.current ?? editor.view.dom, describing === null);
  const cancel = () => {
    outcomeReplacesControl();
    setDescribing(null);
  };
  return (
    <NodeViewWrapper className="hoard-image" data-hoard-image={id}>
      {failed ? (
        <div className="hoard-image-missing" role="img" aria-label={alt || IMAGE_WORDS.image}>
          <span className="hoard-image-missing-name">{alt || IMAGE_WORDS.image}</span>
          <span>{IMAGE_WORDS.unavailable}</span>
        </div>
      ) : (
        <img className="hoard-image-picture" alt={alt} {...shown} loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} />
      )}
      {editable && describing === null && (selected || alt === "") && (
        // An Add's words stand 16 px under the picture, whose own target they keep clear of, selected or not.
        <div role="group" aria-label={IMAGE_WORDS.image} style={alt === "" ? { ...row, marginTop: gap.line } : row}>
          {alt === "" ? (
            <Add ref={opener} onClick={() => setDescribing({ focus: true })}>{IMAGE_WORDS.addDescription}</Add>
          ) : (
            <Button ref={opener} onClick={() => setDescribing({ focus: true })}>{IMAGE_WORDS.description}</Button>
          )}
          {selected && (
            <Button
              kind="remove"
              sign="trash-2"
              style={{ marginLeft: "auto" }}
              onClick={() => {
                deleteNode();
                editor.commands.focus();
              }}
            >
              {IMAGE_WORDS.remove}
            </Button>
          )}
        </div>
      )}
      {editable && describing !== null && <DescriptionField initial={alt} focus={describing.focus} save={save} cancel={cancel} />}
    </NodeViewWrapper>
  );
}

/** The description's field under its image: its words, the placeholder, a count from 250 code points, **Save** and **Cancel** (Appendix C). */
function DescriptionField({ initial, focus, save, cancel }: { initial: string; focus: boolean; save: (text: string) => void; cancel: () => void }) {
  const [text, setText] = useState(initial);
  const field = useId();
  const counted = useId();
  const count = descriptionCount(text);
  return (
    <form
      style={describe}
      onSubmit={(e) => {
        e.preventDefault();
        save(text);
      }}
    >
      <label htmlFor={field} style={muted}>
        {IMAGE_WORDS.describe}
      </label>
      <input
        id={field}
        type="text"
        value={text}
        autoComplete="off"
        autoFocus={focus}
        placeholder={IMAGE_WORDS.placeholder}
        aria-describedby={count === null ? undefined : counted}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            cancel();
          }
        }}
        style={fieldStyle}
      />
      {count !== null && (
        <span id={counted} aria-live="polite" style={muted}>
          {count}
        </span>
      )}
      <Foot
        leave={
          <Button kind="leave" onClick={cancel}>
            {IMAGE_WORDS.cancel}
          </Button>
        }
      >
        <Button kind="main" type="submit">
          {IMAGE_WORDS.save}
        </Button>
      </Foot>
    </form>
  );
}

/** The image's bar and its description's actions: a row that wraps under the picture. */
const row: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space(2), marginTop: space(2) };

const describe: CSSProperties = { display: "flex", flexDirection: "column", gap: gap.line, marginTop: gap.within, whiteSpace: "normal" };

const muted: CSSProperties = { fontSize: font.body14, lineHeight: leading.body, color: color.textMuted };
