import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, useEditorState, type ReactNodeViewProps } from "@tiptap/react";
import { useState, useSyncExternalStore, type CSSProperties } from "react";
import { SecretBlock } from "#shared/editor/extensions.ts";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { Icon } from "../components/Icon.tsx";
import { secretBox } from "../components/secretBox.ts";
import { SecretHead, SecretLine } from "../components/SecretFrame.tsx";
import { pastPageWords, SECRET_WORDS, secretLabel } from "../lib/secretWords.ts";
import { color, font, gap, leading, radius, touch } from "../lib/theme.ts";
import type { SecretFacts } from "./secretFacts.ts";

/*
 * The editor's secret (docs/design/m4-audiences.md, sections 5.9 and 8,
 * Appendix C): the shared schema's node in its frame, its label from the
 * page's answer (client/editor/secretFacts.ts), and for a DM who edits the
 * page the secret's menu, which holds **Reveal…**, which opens the page's
 * audience picker for the secret (section 5.12), and **Delete secret**
 * with its step. A reader's secret shows its frame and label only where
 * it is shared with them by name, and one they read as the party does
 * reads as ordinary text.
 */

/**
 * What an editor's secrets read and do: their facts, **Delete secret**,
 * which the editor runs with its own steps, and **Reveal…**, which the
 * page screen runs, or null where the page reveals nothing, as a secret
 * the server does not store yet.
 */
export type SecretViewDeps = { facts: SecretFacts; remove: (id: string) => void; reveal: () => ((id: string) => void) | null };

/** Events from the secret's own controls are theirs, not the editor's. */
function fromControl(event: Event): boolean {
  return event.target instanceof Element && event.target.closest("button, [data-secret-control]") !== null;
}

/**
 * A press on a control keeps the editor's focus. On a phone the editor
 * losing it moves the formatting bar from above the keyboard into the
 * page, and the page's text with it, so the press's click would land
 * where the control no longer is.
 */
const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();

/** The client's secret: the shared node with its frame, its label and its menu. */
export function secretExtension(deps: SecretViewDeps) {
  return SecretBlock.extend({
    addNodeView() {
      return ReactNodeViewRenderer((props: ReactNodeViewProps) => <SecretView {...props} deps={deps} />, { stopEvent: ({ event }) => fromControl(event) });
    },
  });
}

function SecretView({ node, editor, deps }: ReactNodeViewProps & { deps: SecretViewDeps }) {
  const id = String(node.attrs.id ?? "");
  useSyncExternalStore(deps.facts.subscribe, deps.facts.version);
  const secret = deps.facts.get(id);
  const label = secretLabel(secret);
  const editable = useEditorState({ editor, selector: ({ editor: e }) => e.isEditable });
  const [menu, setMenu] = useState<"closed" | "open" | "step">("closed");
  if (label === null) {
    return (
      <NodeViewWrapper className="hoard-secret hoard-secret-plain" data-hoard-secret={id}>
        <NodeViewContent />
      </NodeViewWrapper>
    );
  }
  const past = pastPageWords(deps.facts.page(), secret);
  const reveal = deps.reveal();
  return (
    <NodeViewWrapper className="hoard-secret" data-hoard-secret={id} role="group" aria-label={`${SECRET_WORDS.secret}: ${label.words}`} style={secretBox(label)}>
      <SecretHead label={label}>
        {editable && (
          <button type="button" aria-label={SECRET_WORDS.menu} aria-expanded={menu !== "closed"} data-secret-control onMouseDown={keepFocus} onClick={() => setMenu(menu === "closed" ? "open" : "closed")} style={menuButton}>
            <Icon name="ellipsis" size={18} />
          </button>
        )}
      </SecretHead>
      {past !== null && <SecretLine>{past}</SecretLine>}
      {editable && menu === "open" && (
        <div contentEditable={false} suppressContentEditableWarning data-secret-control role="group" aria-label={SECRET_WORDS.menu} onMouseDown={keepFocus} style={row}>
          {/* Only a secret the page's answer carries is stored, so only it has an audience to change. */}
          {reveal !== null && secret !== undefined && (
            <Button
              onClick={() => {
                setMenu("closed");
                reveal(id);
              }}
            >
              {SECRET_WORDS.reveal}
            </Button>
          )}
          <Button kind="remove" sign="trash-2" onClick={() => setMenu("step")} style={{ marginLeft: "auto" }}>
            {SECRET_WORDS.deleteSecret}
          </Button>
        </div>
      )}
      {editable && menu === "step" && (
        <div contentEditable={false} suppressContentEditableWarning data-secret-control role="group" aria-label={SECRET_WORDS.deleteSecret} onMouseDown={keepFocus} style={step}>
          <p style={{ margin: 0, flex: "1 1 200px", lineHeight: leading.body, overflowWrap: "anywhere" }}>{SECRET_WORDS.deleteStep}</p>
          <Foot
            leave={
              <Button kind="leave" onClick={() => setMenu("closed")}>
                {SECRET_WORDS.cancel}
              </Button>
            }
          >
            <Button kind="remove" armed sign="trash-2" onClick={() => deps.remove(id)}>
              {SECRET_WORDS.deleteSecret}
            </Button>
          </Foot>
        </div>
      )}
      <NodeViewContent className="hoard-secret-content" />
    </NodeViewWrapper>
  );
}

/** The secret's menu button: its icon alone, named for a screen reader, at the label's end. */
const menuButton: CSSProperties = {
  flex: "0 0 auto",
  marginInlineStart: "auto",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  minWidth: touch,
  minHeight: touch,
  padding: 0,
  border: 0,
  borderRadius: radius.md,
  background: "transparent",
  color: color.text,
  cursor: "pointer",
};

const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: gap.within, marginTop: gap.within };

const step: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: gap.between,
  marginTop: gap.within,
  padding: gap.between,
  borderRadius: radius.md,
  border: `1px solid ${color.controlBorder}`,
  background: color.surfaceRaised,
  fontSize: font.body14,
};
