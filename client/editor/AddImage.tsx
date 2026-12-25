import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { AddressField } from "../components/AddressField.tsx";
import { Button } from "../components/Button.tsx";
import { Foot } from "../components/Foot.tsx";
import { useSheetGuard } from "../components/rowsInPlace.ts";
import { showSheet } from "../components/showSheet.ts";
import { PICKER_TYPES } from "../lib/imageUpload.ts";
import { IMAGE_WORDS } from "../lib/imageWords.ts";
import { useBackShuts } from "../lib/navigation.ts";
import { safeArea, useLayoutFrom } from "../lib/scale.ts";
import { color, font, gap, leading, radius, space, weight, wholeLine } from "../lib/theme.ts";

/*
 * **Add an image** (docs/design/m4b-images.md, sections 5.5, 5.6 and 8,
 * Appendix C): **Choose a picture**, which opens the device's picker, the
 * types and the size it takes, **Paste a picture's address** with **Add**
 * while the server fetches images by address, and **Cancel**. A sheet from
 * the bottom on a phone and a tablet, and a row under the formatting bar
 * from 1,024 px, as the link field is. Words that refuse a file or an
 * address before it is sent show here.
 */

/** Where Add an image stops being a sheet and sits under the bar (section 8). */
const POPOVER_FROM = 1024;

/** Whether the window is wide enough for Add an image under the bar. */
export function usePopover(): boolean {
  return useLayoutFrom(POPOVER_FROM);
}

/**
 * Add an image's content. `choose` takes the file picked and answers the
 * words that refuse it before it is sent, or null when it went on its way,
 * and Add an image closes. `address` does the same for an address, and is
 * null while the server fetches none, which hides the field.
 */
export function AddImage({ close, choose, address = null }: { close: () => void; choose: (file: File) => string | null; address?: ((address: string) => string | null) | null }) {
  const popover = usePopover();
  const input = useRef<HTMLInputElement>(null);
  const main = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const content = (
    <>
      <p style={{ margin: 0, fontWeight: weight.strong, fontSize: font.body14 }}>{IMAGE_WORDS.addTitle}</p>
      {address !== null && (
        <AddressField
          add={(url) => {
            const words = address(url);
            if (words === null) close();
            return words;
          }}
        />
      )}
      <p id="add-image-hint" role={error ? "status" : undefined} style={{ margin: 0, fontSize: font.small, lineHeight: wholeLine(font.small, leading.body), color: error ? color.dangerText : color.textMuted }}>
        {error ?? IMAGE_WORDS.kinds}
      </p>
      <Foot
        over={!popover}
        leave={
          <Button kind="leave" onClick={close}>
            {IMAGE_WORDS.cancel}
          </Button>
        }
      >
        <Button ref={main} kind="main" onClick={() => input.current?.click()}>
          {IMAGE_WORDS.choose}
        </Button>
      </Foot>
      <input
        ref={input}
        type="file"
        accept={PICKER_TYPES}
        hidden
        aria-describedby="add-image-hint"
        onChange={(e) => {
          const file = e.target.files?.[0];
          // The same file picked again after a refusal is a change too.
          e.target.value = "";
          if (file === undefined) return;
          const words = choose(file);
          if (words === null) close();
          else setError(words);
        }}
      />
    </>
  );
  if (popover) {
    return (
      <div role="group" aria-label={IMAGE_WORDS.addTitle} style={row}>
        {content}
      </div>
    );
  }
  return (
    <Sheet close={close} first={main}>
      {content}
    </Sheet>
  );
}

const row: CSSProperties = { display: "flex", flexDirection: "column", gap: space(2), padding: `${space(2)}px ${space(3)}px`, borderTop: `1px solid ${color.border}` };

/**
 * A modal sheet from the window's bottom: showModal gives it the browser's
 * focus trap, Escape and top layer, its backdrop is styled in editor.css,
 * which an inline style cannot reach, and a tap on the backdrop closes it.
 * `first` takes the focus as it opens. The browser would give it to the
 * address field, which opens a phone's keyboard over the sheet.
 */
function Sheet({ close, first, children }: { close: () => void; first: RefObject<HTMLElement | null>; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog !== null && !dialog.open) showSheet(dialog);
    first.current?.focus({ preventScroll: true });
    return () => dialog?.close();
  }, [first]);
  const guard = useSheetGuard(true);
  useBackShuts(true, close);
  return (
    <dialog
      ref={ref}
      {...guard}
      className="hoard-image-sheet"
      aria-label={IMAGE_WORDS.addTitle}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        // A click on the backdrop lands on the dialog itself, outside its box.
        const box = e.currentTarget.getBoundingClientRect();
        if (e.target === e.currentTarget && (e.clientY < box.top || e.clientY > box.bottom || e.clientX < box.left || e.clientX > box.right)) close();
      }}
      style={{
        position: "fixed",
        inset: "auto 0 0 0",
        margin: 0,
        width: "100%",
        maxWidth: "100%",
        boxSizing: "border-box",
        padding: `${space(4)}px ${space(4)}px calc(${space(4)}px + ${safeArea("bottom")})`,
        borderWidth: "1px 0 0",
        borderStyle: "solid",
        borderColor: color.border,
        borderRadius: `${radius.lg}px ${radius.lg}px 0 0`,
        background: color.surfaceRaised,
        color: color.text,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: gap.between }}>{children}</div>
    </dialog>
  );
}
