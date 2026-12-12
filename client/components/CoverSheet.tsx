import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { cleanDescription, COVER_POINT_START, COVER_POINT_STEPS, type Page } from "#shared/pages.ts";
import { avatarCorners, avatarImage, AVATAR, bodyPictures, headerCorners, headerFrame, headerImage, objectPosition, offCenter } from "../lib/coverView.ts";
import { COVER_WORDS, markerWords } from "../lib/coverWords.ts";
import { coverPaste } from "../lib/coverPaste.ts";
import type { Covers, CoversState } from "../lib/covers.ts";
import { imageAddress, previewQuery } from "../lib/imageAddress.ts";
import type { ImageSource } from "../lib/imageAdds.ts";
import { checkImageFile, PICKER_TYPES, PickError } from "../lib/imageUpload.ts";
import { descriptionCount, IMAGE_WORDS } from "../lib/imageWords.ts";
import { color, font, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { fieldStyle } from "./Field.tsx";

/*
 * **Add a cover**, **Change cover**, **Move** and **Description**
 * (docs/design/m4b-covers.md, sections 5.1 and 8, Appendix A), one sheet
 * from the bottom on a phone and a tablet and a dialog from 1,024 px, as
 * **Add an image** is. **Choose a picture** uploads a picture from the
 * device, "Or use one from this page" offers the body's images as 64 px
 * tiles, and a paste anywhere in the sheet takes an image file or Hoard's
 * own copy of one. A picture chosen opens **Move**: the whole picture with
 * a round marker on the part to center, which a drag or a tap puts and
 * the arrow keys move by 1%, or 10% with Shift, beside the header's frame
 * and a list's avatar, each drawn through `coverPosition()` in its real
 * mask, with the description and **Save**. The writes and uploads are
 * client/lib/covers.ts's.
 */

/** Where the sheet opens: picking a picture, for a page with no cover or one to change, moving the cover's part to center, or describing it. */
export type SheetStep = { step: "choose"; mode: "add" | "change" } | { step: "move" } | { step: "describe" };

/** Where the sheet stops being a sheet and stands in the window's middle, as **Add an image** does (docs/design/m4b-images.md, section 8). */
const DIALOG_FROM = "(width >= 1024px)";

function onDialogWidth(change: () => void): () => void {
  const list = matchMedia(DIALOG_FROM);
  list.addEventListener("change", change);
  return () => list.removeEventListener("change", change);
}

/** A picture on its way to being the cover, with the part to center and its description as the sheet holds them. */
type Picked = { id: string; width: number; height: number; phone: boolean; x: number; y: number; description: string };

/** One of the point's numbers, kept from 0 to 1 and to the route's 4 places. */
function point(n: number): number {
  return Math.round(Math.min(1, Math.max(0, n)) * COVER_POINT_STEPS) / COVER_POINT_STEPS;
}

/**
 * The size of an image of the page's budget the page answer does not list,
 * as one pasted by its ID, read from its full file, which only its readers
 * receive, so a picture this account cannot read answers null.
 */
function factsOf(campaignId: string, id: string): Promise<{ id: string; width: number; height: number; phone: boolean } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ id, width: img.naturalWidth, height: img.naturalHeight, phone: Math.max(img.naturalWidth, img.naturalHeight) > 1_024 });
    img.onerror = () => resolve(null);
    img.src = imageAddress(campaignId, id, "full", previewQuery(campaignId));
  });
}

export function CoverSheet({ campaignId, page, budget, covers, state, open, wide, close }: { campaignId: string; page: Page; budget: string; covers: Covers; state: CoversState; open: SheetStep; wide: boolean; close: () => void }): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const popover = useSyncExternalStore(onDialogWidth, () => matchMedia(DIALOG_FROM).matches);
  const titleId = useId();
  const [step, setStep] = useState<"choose" | "uploading" | "move" | "describe">(open.step);
  const [picked, setPicked] = useState<Picked | null>(() => (open.step !== "choose" && page.cover !== null ? { ...page.cover } : null));
  /** The device's own copy of a picture on its way, dimmed under "Uploading…", revoked as its upload ends. */
  const [blob, setBlob] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const tiles = bodyPictures(page.body, page.images);

  useEffect(() => {
    const d = dialog.current;
    if (d !== null && !d.open) d.showModal();
    return () => d?.close();
  }, []);
  useEffect(() => () => {
    if (blob !== null) URL.revokeObjectURL(blob);
  }, [blob]);

  // Leaving takes the sheet's words with it, so the header's line never repeats a refusal the sheet already said.
  const leave = () => {
    if (step === "uploading") covers.cancelUpload();
    covers.dismiss();
    close();
  };

  /** A picture from the device or a paste: uploaded for the page, then moved. */
  const upload = async (source: ImageSource, description: string, preview: Blob | null) => {
    setSaid(null);
    covers.dismiss();
    setBlob(preview === null ? null : URL.createObjectURL(preview));
    setStep("uploading");
    const facts = await covers.upload(source);
    setBlob(null);
    if (facts === null) {
      setStep((s) => (s === "uploading" ? "choose" : s));
      return;
    }
    setPicked({ id: facts.id, width: facts.width, height: facts.height, phone: facts.phone, x: COVER_POINT_START, y: COVER_POINT_START, description: cleanDescription(description) });
    setStep("move");
  };

  const choose = (file: File) => {
    try {
      checkImageFile(file);
    } catch (err) {
      if (err instanceof PickError) return setSaid(err.message);
      throw err;
    }
    if (!navigator.onLine) return setSaid(COVER_WORDS.offline);
    void upload({ kind: "file", file }, "", file);
  };

  const paste = async (files: File[], html: string) => {
    const what = coverPaste({ files, html }, { campaign: campaignId, budget });
    if (what === null) return;
    if (what.kind === "refused") return setSaid(what.words);
    if (!navigator.onLine) return setSaid(COVER_WORDS.offline);
    if (what.kind === "upload") return void upload(what.source, what.alt, what.source.kind === "file" ? what.source.file : what.source.kind === "data" ? what.source.image : null);
    // An image of this page's budget by its ID: the page's own facts, else its file's.
    const known = page.images.find((i) => i.id === what.id) ?? (page.cover?.id === what.id ? page.cover : null) ?? (await factsOf(campaignId, what.id));
    if (known === null) return setSaid(COVER_WORDS.refused);
    setPicked({ id: what.id, width: known.width, height: known.height, phone: known.phone, x: COVER_POINT_START, y: COVER_POINT_START, description: cleanDescription(what.alt) });
    setStep("move");
  };

  const save = async (cover: Picked) => {
    const ok = await covers.save({ image: cover.id, x: point(cover.x), y: point(cover.y), description: cleanDescription(cover.description) });
    if (ok) close();
    // A picture the page can no longer use is chosen again (Appendix A's words).
    else if (covers.snapshot().error === COVER_WORDS.refused) setStep("choose");
  };

  const title = step === "move" ? COVER_WORDS.move : step === "describe" ? COVER_WORDS.description : open.step === "choose" && open.mode === "add" ? COVER_WORDS.add : COVER_WORDS.change;
  const error = said ?? state.error;

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      data-hoard-sheet=""
      onCancel={(e) => {
        e.preventDefault();
        leave();
      }}
      onClick={(e) => {
        // A click on the dialog's own box rather than its content is the backdrop.
        if (e.target === e.currentTarget) leave();
      }}
      onPaste={(e) => {
        // A paste into the description is its words.
        if (step !== "choose" || (e.target instanceof HTMLInputElement && e.target.type === "text")) return;
        e.preventDefault();
        void paste([...e.clipboardData.files], e.clipboardData.getData("text/html"));
      }}
      style={popover ? dialogBox : sheetBox}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
        <h2 id={titleId} style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, lineHeight: leading.tight }}>
          {title}
        </h2>
        {(step === "choose" || step === "uploading") && (
          <Choose uploading={step === "uploading"} blob={blob} tiles={tiles} campaignId={campaignId} choose={choose} pick={(t) => {
            setSaid(null);
            covers.dismiss();
            setPicked({ ...t, x: COVER_POINT_START, y: COVER_POINT_START, description: cleanDescription(t.alt) });
            setStep("move");
          }} cancel={leave} cancelUpload={() => {
            covers.cancelUpload();
            setStep("choose");
          }} error={error} />
        )}
        {step === "move" && picked !== null && <Move campaignId={campaignId} page={page} picked={picked} wide={wide} busy={state.busy} error={state.error} change={setPicked} save={() => void save(picked)} cancel={leave} />}
        {step === "describe" && picked !== null && (
          <Describe initial={picked.description} busy={state.busy} error={state.error} save={(description) => void save({ ...picked, description })} cancel={leave} />
        )}
      </div>
    </dialog>
  );
}

/** A sheet from the window's bottom on a phone and a tablet. */
const sheetBox: CSSProperties = {
  position: "fixed",
  inset: "auto 0 0 0",
  margin: 0,
  width: "100%",
  maxWidth: "100%",
  maxHeight: "92vh",
  overflowY: "auto",
  boxSizing: "border-box",
  padding: `${space(4)}px ${space(4)}px calc(${space(4)}px + env(safe-area-inset-bottom))`,
  borderWidth: "1px 0 0",
  borderStyle: "solid",
  borderColor: color.border,
  borderRadius: `${radius.lg}px ${radius.lg}px 0 0`,
  background: color.surfaceRaised,
  color: color.text,
};

/** A dialog in the window's middle from 1,024 px. */
const dialogBox: CSSProperties = {
  boxSizing: "border-box",
  width: "min(640px, calc(100vw - 32px))",
  maxWidth: "none",
  maxHeight: "calc(100vh - 32px)",
  overflowY: "auto",
  padding: space(5),
  // The sheet's longhands, since the two looks swap on one element.
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: color.border,
  borderRadius: radius.lg,
  background: color.surfaceRaised,
  color: color.text,
};

const muted: CSSProperties = { margin: 0, fontSize: font.small, lineHeight: leading.body, color: color.textMuted };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space(2) };

/** Choosing a picture: **Choose a picture**, the kinds it takes, the page's own pictures, and the picture on its way with **Cancel**. */
function Choose({ uploading, blob, tiles, campaignId, choose, pick, cancel, cancelUpload, error }: { uploading: boolean; blob: string | null; tiles: ReturnType<typeof bodyPictures>; campaignId: string; choose: (file: File) => void; pick: (tile: ReturnType<typeof bodyPictures>[number]) => void; cancel: () => void; cancelUpload: () => void; error: string | null }) {
  const input = useRef<HTMLInputElement>(null);
  const hint = useId();
  if (uploading) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
        <div style={{ position: "relative", alignSelf: "flex-start", minWidth: 160, minHeight: 96, maxWidth: "100%", borderRadius: radius.md, overflow: "hidden", background: color.bg }}>
          {blob !== null && <img src={blob} alt="" style={{ display: "block", maxWidth: "100%", maxHeight: 200, opacity: 0.45 }} />}
          <span role="status" style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", fontWeight: weight.strong }}>
            {IMAGE_WORDS.uploading}
          </span>
        </div>
        <Button onClick={cancelUpload} style={{ alignSelf: "flex-start" }}>
          {COVER_WORDS.cancel}
        </Button>
      </div>
    );
  }
  return (
    <>
      <div style={row}>
        <Button kind="primary" onClick={() => input.current?.click()}>
          {IMAGE_WORDS.choose}
        </Button>
        <Button onClick={cancel}>{COVER_WORDS.cancel}</Button>
      </div>
      <p id={hint} role={error !== null ? "status" : undefined} style={{ ...muted, color: error !== null ? color.dangerText : color.textMuted, overflowWrap: "anywhere" }}>
        {error ?? IMAGE_WORDS.kinds}
      </p>
      {tiles.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: space(2) }}>
          <p style={{ ...muted, fontWeight: weight.strong }}>{COVER_WORDS.fromPage}</p>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexWrap: "wrap", gap: space(2) }}>
            {tiles.map((t, i) => (
              <li key={t.id}>
                <button type="button" aria-label={t.alt === "" ? `${IMAGE_WORDS.image} ${i + 1}` : t.alt} onClick={() => pick(t)} style={tile}>
                  <img src={avatarImage(campaignId, { ...t, x: COVER_POINT_START, y: COVER_POINT_START }, previewQuery(campaignId)).src} alt="" width={AVATAR.tile} height={AVATAR.tile} loading="lazy" decoding="async" style={{ display: "block", width: "100%", height: "100%", objectFit: "cover" }} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <input
        ref={input}
        type="file"
        accept={PICKER_TYPES}
        hidden
        aria-describedby={hint}
        onChange={(e) => {
          const file = e.target.files?.[0];
          // The same file picked again after a refusal is a change too.
          e.target.value = "";
          if (file !== undefined) choose(file);
        }}
      />
    </>
  );
}

const tile: CSSProperties = { cursor: "pointer", display: "block", width: AVATAR.tile, height: AVATAR.tile, padding: 0, border: `1px solid ${color.border}`, borderRadius: radius.md, overflow: "hidden", background: color.bg };

/**
 * **Move** (section 8, Appendix A): the whole picture with a round marker
 * on the part to center, the header's frame and a list's avatar beside
 * it, each drawn as readers see it, the words when the picture stops at
 * its edge first, the description, **Save** and **Cancel**.
 */
function Move({ campaignId, page, picked, wide, busy, error, change, save, cancel }: { campaignId: string; page: Page; picked: Picked; wide: boolean; busy: boolean; error: string | null; change: (next: Picked) => void; save: () => void; cancel: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLButtonElement>(null);
  const dragging = useRef<number | null>(null);
  const preview = previewQuery(campaignId);
  const place = (e: PointerEvent<HTMLDivElement>) => {
    const box = frame.current?.getBoundingClientRect();
    if (!box || box.width === 0 || box.height === 0) return;
    change({ ...picked, x: point((e.clientX - box.left) / box.width), y: point((e.clientY - box.top) / box.height) });
  };
  const keys = (e: KeyboardEvent<HTMLButtonElement>) => {
    const by = e.shiftKey ? 0.1 : 0.01;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-by, 0], ArrowRight: [by, 0], ArrowUp: [0, -by], ArrowDown: [0, by] };
    const move = moves[e.key];
    if (move === undefined) return;
    e.preventDefault();
    change({ ...picked, x: point(picked.x + move[0]), y: point(picked.y + move[1]) });
  };
  const header = headerFrame(page.type, wide);
  const off = offCenter(picked, 1) || (header.kind !== "whole" && offCenter(picked, header.aspect));
  // The picture whole, at most the sheet's width and about half the window's height, its shape kept.
  const tall = "min(45vh, 360px)";
  const headerShown = headerImage(campaignId, { ...picked }, page.type, wide, preview);
  return (
    <>
      <p style={muted}>{COVER_WORDS.moveHint}</p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: space(4), alignItems: "flex-start" }}>
        <div
          ref={frame}
          data-cover-move=""
          onPointerDown={(e) => {
            dragging.current = e.pointerId;
            e.currentTarget.setPointerCapture(e.pointerId);
            place(e);
            marker.current?.focus({ preventScroll: true });
          }}
          onPointerMove={(e) => {
            if (dragging.current === e.pointerId) place(e);
          }}
          onPointerUp={() => (dragging.current = null)}
          onPointerCancel={() => (dragging.current = null)}
          style={{ position: "relative", flex: "0 1 auto", width: `min(100%, calc(${tall} * ${picked.width} / ${picked.height}))`, aspectRatio: `${picked.width} / ${picked.height}`, touchAction: "none", cursor: "crosshair", userSelect: "none", borderRadius: radius.md, overflow: "hidden", background: color.bg }}
        >
          <img src={headerShown.src} srcSet={headerShown.srcSet} sizes="(max-width: 639px) 100vw, 560px" alt="" draggable={false} style={{ display: "block", width: "100%", height: "100%", objectFit: "contain", pointerEvents: "none" }} />
          <button
            ref={marker}
            type="button"
            aria-label={markerWords(picked.x, picked.y)}
            onKeyDown={keys}
            style={{ position: "absolute", left: `${picked.x * 100}%`, top: `${picked.y * 100}%`, transform: "translate(-50%, -50%)", width: touch, height: touch, padding: 0, border: 0, background: "transparent", cursor: "grab", display: "flex", alignItems: "center", justifyContent: "center" }}
          >
            <span aria-hidden="true" style={{ width: 22, height: 22, boxSizing: "border-box", borderRadius: "50%", border: "3px solid #ffffff", boxShadow: "0 0 0 2px rgb(0 0 0 / 0.65), inset 0 0 0 2px rgb(0 0 0 / 0.65)" }} />
          </button>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: space(4), alignItems: "flex-start" }}>
          <figure style={figure}>
            <figcaption style={muted}>{COVER_WORDS.inHeader}</figcaption>
            <HeaderPreview campaignId={campaignId} page={page} picked={picked} wide={wide} />
          </figure>
          <figure style={figure}>
            <figcaption style={muted}>{COVER_WORDS.inLists}</figcaption>
            <img data-cover-preview="list" src={avatarImage(campaignId, picked, preview).src} alt="" width={AVATAR.moveList} height={AVATAR.moveList} style={{ display: "block", width: AVATAR.moveList, height: AVATAR.moveList, objectFit: "cover", objectPosition: objectPosition(picked, 1), borderRadius: avatarCorners(page.type), background: color.bg }} />
          </figure>
        </div>
      </div>
      {/* Its room is kept while hidden, so the sheet never grows, and the picture never shifts, under a finger mid-drag. */}
      <p aria-hidden={!off || undefined} style={{ ...muted, visibility: off ? "visible" : "hidden" }}>
        {COVER_WORDS.offCenter}
      </p>
      <DescriptionField value={picked.description} change={(description) => change({ ...picked, description })} />
      {error !== null && (
        <p role="status" style={{ ...muted, color: color.dangerText, overflowWrap: "anywhere" }}>
          {error}
        </p>
      )}
      <div style={row}>
        <Button kind="primary" aria-busy={busy || undefined} onClick={save}>
          {COVER_WORDS.save}
        </Button>
        <Button onClick={cancel}>{COVER_WORDS.cancel}</Button>
      </div>
    </>
  );
}

const figure: CSSProperties = { margin: 0, display: "flex", flexDirection: "column", gap: space(1.5) };

/** The header's frame for the type, in its real mask, as the header draws it at this window's width. */
function HeaderPreview({ campaignId, page, picked, wide }: { campaignId: string; page: Page; picked: Picked; wide: boolean }) {
  const frame = headerFrame(page.type, wide);
  const img = headerImage(campaignId, picked, page.type, wide, previewQuery(campaignId));
  const box: CSSProperties =
    frame.kind === "side"
      ? { width: frame.side, height: frame.side }
      : frame.kind === "across"
        ? { width: 200, aspectRatio: String(frame.aspect) }
        : { width: 160, aspectRatio: `${picked.width} / ${picked.height}` };
  return (
    <img
      data-cover-preview="header"
      src={img.src}
      srcSet={img.srcSet}
      sizes={frame.kind === "side" ? `${frame.side}px` : "200px"}
      alt=""
      style={{ ...box, display: "block", objectFit: frame.kind === "whole" ? "contain" : "cover", ...(img.objectPosition === null ? {} : { objectPosition: img.objectPosition }), borderRadius: headerCorners(page.type), background: color.bg }}
    />
  );
}

/** The description's field (m4b's words, Appendix C there): cleaned as it is saved, with a count from 250 code points. */
function DescriptionField({ value, change, autoFocus = false }: { value: string; change: (next: string) => void; autoFocus?: boolean }) {
  const id = useId();
  const counted = useId();
  const count = descriptionCount(value);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space(1.5) }}>
      <label htmlFor={id} style={{ fontSize: font.body14, color: color.textMuted }}>
        {IMAGE_WORDS.describe}
      </label>
      <input id={id} type="text" value={value} autoComplete="off" autoFocus={autoFocus} placeholder={IMAGE_WORDS.placeholder} aria-describedby={count === null ? undefined : counted} onChange={(e) => change(e.target.value)} style={fieldStyle} />
      {count !== null && (
        <span id={counted} aria-live="polite" style={muted}>
          {count}
        </span>
      )}
    </div>
  );
}

/** **Description** alone, from the cover's menu: the field, **Save** and **Cancel**. */
function Describe({ initial, busy, error, save, cancel }: { initial: string; busy: boolean; error: string | null; save: (description: string) => void; cancel: () => void }) {
  const [text, setText] = useState(initial);
  return (
    <form
      style={{ display: "flex", flexDirection: "column", gap: space(3) }}
      onSubmit={(e) => {
        e.preventDefault();
        save(text);
      }}
    >
      <DescriptionField value={text} change={setText} autoFocus />
      {error !== null && (
        <p role="status" style={{ ...muted, color: color.dangerText, overflowWrap: "anywhere" }}>
          {error}
        </p>
      )}
      <div style={row}>
        <Button kind="primary" type="submit" aria-busy={busy || undefined}>
          {COVER_WORDS.save}
        </Button>
        <Button onClick={cancel}>{COVER_WORDS.cancel}</Button>
      </div>
    </form>
  );
}

