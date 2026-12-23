import { useId, useState } from "react";
import { checkImageUrl, PickError } from "../lib/imageUpload.ts";
import { IMAGE_WORDS } from "../lib/imageWords.ts";
import { color, font, gap, leading, space } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { useHeldText } from "../live/reloadGate.ts";
import { fieldStyle } from "./Field.tsx";

/**
 * **Paste a picture's address** with **Add** (docs/design/m4b-images.md,
 * section 5.5, Appendix C), in **Add an image** and in the cover's sheet.
 * `add` takes the address `checkImageUrl()` passed and answers the words
 * that refuse it before it is sent, or null when it went on its way. A
 * refusal before sending shows under the field. The field is marked
 * `data-hoard-address`, so the cover's sheet can take a picture pasted
 * into it as the sheet's own paste (D-261212-1).
 */
export function AddressField({ add }: { add: (address: string) => string | null }) {
  const id = useId();
  const words = useId();
  const [text, setText] = useState("");
  // An address typed and not yet added is kept nowhere, so it holds the reload after `4005` (client/live/reloadGate.ts).
  useHeldText(text.trim() !== "");
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    let address: string;
    try {
      address = checkImageUrl(text);
    } catch (err) {
      if (err instanceof PickError) return setError(err.message);
      throw err;
    }
    setError(add(address));
  };
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      style={{ display: "flex", flexDirection: "column", gap: gap.line, minWidth: 0 }}
    >
      <label htmlFor={id} style={{ fontSize: font.small, color: color.textMuted }}>
        {IMAGE_WORDS.addressLabel}
      </label>
      <div style={{ display: "flex", gap: space(2), alignItems: "center", minWidth: 0 }}>
        <input
          id={id}
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          placeholder={IMAGE_WORDS.addressPlaceholder}
          value={text}
          aria-describedby={error === null ? undefined : words}
          aria-invalid={error === null ? undefined : true}
          data-hoard-address=""
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          style={{ ...fieldStyle, flex: "1 1 auto" }}
        />
        <Button type="submit">{IMAGE_WORDS.add}</Button>
      </div>
      {error !== null && (
        <p id={words} role="status" style={{ margin: 0, fontSize: font.small, lineHeight: leading.body, color: color.dangerText, overflowWrap: "anywhere" }}>
          {error}
        </p>
      )}
    </form>
  );
}
