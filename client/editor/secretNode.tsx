import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, useEditorState, type ReactNodeViewProps } from "@tiptap/react";
import { useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { SecretBlock } from "#shared/editor/extensions.ts";
import { AskStep } from "../components/AskStep.tsx";
import { Button } from "../components/Button.tsx";
import { useDmCount } from "../components/dmCount.ts";
import { IconButton } from "../components/IconButton.tsx";
import { ItemAudience, useItemRefused } from "../components/Reveals.tsx";
import { secretBox } from "../components/secretBox.ts";
import { SecretHead, SecretLine } from "../components/SecretFrame.tsx";
import { pastPageWords, SECRET_WORDS, secretLabel } from "../lib/secretWords.ts";
import { font, gap, leading } from "../lib/theme.ts";
import type { SecretFacts } from "./secretFacts.ts";

/*
 * The editor's secret (docs/design/m4-audiences.md, sections 5.9 and 8,
 * Appendix C): the shared schema's node in its frame, its label from the
 * page's answer (client/editor/secretFacts.ts), and for a DM who edits the
 * page what changes it: the label itself opens the page's audience picker
 * for the secret (section 5.12), and the bin at the end of its line the
 * step that asks before **Delete secret**. A reader's secret shows its
 * frame and label only where it is shared with them by name, and one they
 * read as the party does reads as ordinary text.
 */

/** What an editor's secrets read and do: their facts, and **Delete secret**, which the editor runs with its own steps. */
export type SecretViewDeps = { facts: SecretFacts; remove: (id: string) => void };

/** Events from the secret's own controls are theirs, not the editor's. */
function fromControl(event: Event): boolean {
  return event.target instanceof Element && event.target.closest("button, [data-secret-control]") !== null;
}

/**
 * A press on a control keeps the editor's focus. On a phone the keyboard
 * goes as the editor loses it, and the formatting bar with it, so the page
 * may scroll and the press's click land where the control no longer is.
 */
const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();

/** The client's secret: the shared node with its frame, its label and its bin. */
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
  const label = secretLabel(secret, useDmCount());
  const editable = useEditorState({ editor, selector: ({ editor: e }) => e.isEditable });
  const [asking, setAsking] = useState(false);
  const refused = useItemRefused({ kind: "secret", id });
  const opener = useRef<HTMLButtonElement>(null);
  if (label === null) {
    return (
      <NodeViewWrapper className="hoard-secret hoard-secret-plain" data-hoard-secret={id}>
        <NodeViewContent />
      </NodeViewWrapper>
    );
  }
  const past = pastPageWords(deps.facts.page(), secret);
  return (
    <NodeViewWrapper className="hoard-secret" data-hoard-secret={id} role="group" aria-label={`${SECRET_WORDS.secret}: ${label.words}`} style={secretBox(label)}>
      <SecretHead label={label}>
        {editable ? (
          <>
            <div data-secret-control="" onMouseDown={keepFocus} style={{ minWidth: 0 }}>
              <ItemAudience item={{ kind: "secret", id }} label={label} text={() => node.textBetween(0, node.content.size, " ", (leaf) => String(leaf.attrs.text ?? ""))} />
            </div>
            <IconButton ref={opener} kind="remove" icon="trash-2" label={SECRET_WORDS.deleteSecret} aria-expanded={asking} data-secret-control="" onMouseDown={keepFocus} onClick={() => setAsking(!asking)} style={{ marginInlineStart: "auto" }} />
          </>
        ) : undefined}
      </SecretHead>
      {past !== null && <SecretLine>{past}</SecretLine>}
      {editable && refused !== null && <SecretLine refused>{refused}</SecretLine>}
      {editable && asking && (
        <div contentEditable={false} suppressContentEditableWarning data-secret-control style={step}>
          <AskStep
            question={SECRET_WORDS.deleteStep}
            opener={opener}
            leave={SECRET_WORDS.cancel}
            onLeave={() => setAsking(false)}
            act={
              <Button
                kind="remove"
                armed
                sign="trash-2"
                onClick={() => {
                  deps.remove(id);
                  // The step goes with the secret, so the writing goes on from where it stood.
                  editor.view.focus();
                }}
              >
                {SECRET_WORDS.deleteSecret}
              </Button>
            }
          />
        </div>
      )}
      <NodeViewContent className="hoard-secret-content" />
    </NodeViewWrapper>
  );
}

/** Holds the step's margins inside it, or the room under the step that keeps the text from the finger would fall together with the text's own space. */
const step: CSSProperties = { display: "flow-root", marginTop: gap.within, fontSize: font.body14, lineHeight: leading.body };
