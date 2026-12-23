import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { COVER_POINT_START, type Page } from "#shared/pages.ts";
import { avatarCorners, avatarImage, AVATAR, bodyPictures, hasPhone, headerCorners, headerFrame, headerImage, MOVE_PICTURE_TALLEST, movePictureSizes, movePreviewSizes, MOVE_PREVIEW, objectPosition, offCenter, pressedPoint } from "../lib/coverView.ts";
import { COVER_WORDS, markerWords } from "../lib/coverWords.ts";
import { coverPaste } from "../lib/coverPaste.ts";
import { useImageFetch } from "../lib/imageCalls.ts";
import type { Covers, CoversState } from "../lib/covers.ts";
import { CoverSheetFlow, point, type Picked, type SheetFacts, type SheetStep } from "../lib/coverSheet.ts";
import { imageAddress, previewQuery } from "../lib/imageAddress.ts";
import { PICKER_TYPES } from "../lib/imageUpload.ts";
import { descriptionCount, IMAGE_WORDS } from "../lib/imageWords.ts";
import { PressGuard } from "../lib/pressAgain.ts";
import { safeArea, screenHeight, screenWidth, steadyHeight, useLayoutFrom } from "../lib/scale.ts";
import { color, font, gap, leading, radius, space, touch, weight } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";
import { AddressField } from "./AddressField.tsx";
import { Button } from "./Button.tsx";
import { Foot } from "./Foot.tsx";
import { useHeldText } from "../live/reloadGate.ts";
import { fieldStyle } from "./Field.tsx";
import { useSheetGuard } from "./rowsInPlace.ts";

/*
 * **Add a cover**, **Change cover**, **Move** and **Description**
 * (docs/design/m4b-covers.md, sections 5.1 and 8, Appendix A), one sheet
 * from the bottom on a phone and a tablet and a dialog from 1,024 px, as
 * **Add an image** is. **Choose a picture** uploads a picture from the
 * device, "Or use one from this page" offers the body's images as 64 px
 * tiles, and a paste anywhere in the sheet takes an image file or Hoard's
 * own copy of one. While the server fetches images by address, "Or paste
 * its address" and a picture pasted from another site go to the server's
 * fetch. A picture chosen opens **Move**: the whole picture with
 * a round marker on the part to center, which a drag or a tap puts and
 * the arrow keys move by 1%, or 10% with Shift, beside the header's frame
 * and a list's avatar, each drawn through `coverPosition()` in its real
 * mask, with the description and **Save**. The writes and uploads are
 * client/lib/covers.ts's, and what each pick, paste, cancel and save does
 * to the sheet client/lib/coverSheet.ts's.
 */

export type { SheetStep } from "../lib/coverSheet.ts";

/** Where the sheet stops being a sheet and stands in the window's middle, as **Add an image** does (docs/design/m4b-images.md, section 8). */
const DIALOG_FROM = 1024;

/**
 * The size of an image of the page's budget the page answer does not list,
 * as one pasted by its ID, read from its full file, which only its readers
 * receive, so a picture this account cannot read answers null.
 */
function factsOf(campaignId: string, id: string): Promise<SheetFacts | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ id, width: img.naturalWidth, height: img.naturalHeight, phone: hasPhone({ width: img.naturalWidth, height: img.naturalHeight }) });
    img.onerror = () => resolve(null);
    img.src = imageAddress(campaignId, id, "full", previewQuery(campaignId));
  });
}

/** Whether a press on the dialog fell on its backdrop, outside its box, rather than on its border or anything in it. */
function onBackdrop(e: { target: unknown; currentTarget: HTMLDialogElement; clientX: number; clientY: number }): boolean {
  if (e.target !== e.currentTarget) return false;
  const box = e.currentTarget.getBoundingClientRect();
  return e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom;
}

export function CoverSheet({ campaignId, page, budget, covers, state, open, wide, close }: { campaignId: string; page: Page; budget: string; covers: Covers; state: CoversState; open: SheetStep; wide: boolean; close: () => void }): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  /** The step's own control: **Choose a picture**, Move's marker or the description's field. */
  const first = useRef<HTMLElement | null>(null);
  const setFirst = (el: HTMLElement | null) => {
    first.current = el;
  };
  const popover = useLayoutFrom(DIALOG_FROM);
  const titleId = useId();
  const latest = useRef({ page, covers, close });
  latest.current = { page, covers, close };
  const [flow] = useState(
    () =>
      new CoverSheetFlow(
        {
          covers: () => latest.current.covers,
          close: () => latest.current.close(),
          known: (id) => latest.current.page.images.find((i) => i.id === id) ?? (latest.current.page.cover?.id === id ? latest.current.page.cover : null),
          factsOf: (id) => factsOf(campaignId, id),
          online: () => navigator.onLine,
          blobs: { make: (picture) => URL.createObjectURL(picture), revoke: (address) => URL.revokeObjectURL(address) },
        },
        open,
        page.cover,
        // What the screen shows as the sheet opens, which its save goes with (M4C3-ASTRA-09).
        page.values?.alias != null,
      ),
  );
  const { view, picked, blob, fetching, said } = useSyncExternalStore(flow.subscribe, flow.snapshot);
  // Whether the press that ends in a click began on the backdrop, so a selection dragged out of the sheet never closes it.
  const pressedBackdrop = useRef(false);
  const tiles = bodyPictures(page.body, page.images);
  // An address the server fetches for the cover, while it fetches images by address (docs/design/m4b-covers.md, section 11).
  const fetches = useImageFetch();

  useEffect(() => {
    const d = dialog.current;
    if (d !== null && !d.open) d.showModal();
    // The dialog's own first focus would be the heading, which the step's control takes over as the sheet opens.
    first.current?.focus({ preventScroll: true });
    return () => {
      flow.hide();
      d?.close();
    };
  }, [flow]);

  // Each later step takes the focus as it comes, since the control pressed for it has gone (D-261212-2): **Move**'s
  // marker, or the step's heading.
  const viewShown = useRef(view);
  useEffect(() => {
    if (viewShown.current === view) return;
    viewShown.current = view;
    (view === "move" ? first.current : heading.current)?.focus({ preventScroll: true });
  }, [view]);

  const title = view === "move" ? COVER_WORDS.move : view === "describe" ? COVER_WORDS.description : open.step === "choose" && open.mode === "add" ? COVER_WORDS.add : COVER_WORDS.change;
  const error = said ?? state.error;
  // A picture's step takes the sheet's place at once, on a phone with its **Save** where a picture was.
  const guard = useSheetGuard(true, [view, error ?? ""]);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      data-hoard-sheet=""
      {...guard}
      onCancel={(e) => {
        e.preventDefault();
        flow.leave();
      }}
      onPointerDown={(e) => {
        pressedBackdrop.current = onBackdrop(e);
      }}
      onClick={(e) => {
        const began = pressedBackdrop.current;
        pressedBackdrop.current = false;
        if (began && onBackdrop(e)) flow.leave();
      }}
      onPaste={(e) => {
        if (view !== "choose") return;
        // A paste into the description is its words. The address field is also a phone's paste target, so a picture pasted
        // there is the sheet's own paste, and only plain text goes in as an address (D-261212-1).
        const target = e.target;
        const field = target instanceof HTMLInputElement && target.type === "text";
        if (field && !target.hasAttribute("data-hoard-address")) return;
        const what = coverPaste({ files: [...e.clipboardData.files], html: e.clipboardData.getData("text/html") }, { campaign: campaignId, budget, fetches });
        if (field && what === null) return;
        e.preventDefault();
        flow.paste(what);
      }}
      style={popover ? dialogBox : sheetBox}
    >
      {/* The padding is the content's, so every press inside the sheet's box lands on its content, never on the dialog as the backdrop does. */}
      <div style={{ display: "flex", flexDirection: "column", gap: gap.between, padding: popover ? space(5) : `${space(4)}px ${space(4)}px calc(${space(4)}px + ${safeArea("bottom")})` }}>
        <h2 ref={heading} id={titleId} tabIndex={-1} style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, lineHeight: leading.tight, outline: "none" }}>
          {title}
        </h2>
        {(view === "choose" || view === "uploading") && (
          <Choose
            first={setFirst}
            uploading={view === "uploading"}
            fetching={fetching}
            blob={blob}
            tiles={tiles}
            campaignId={campaignId}
            choose={(file) => flow.choose(file)}
            address={
              fetches
                ? (address) => {
                    if (!navigator.onLine) return COVER_WORDS.offline;
                    flow.paste({ kind: "upload", source: { kind: "address", address }, alt: "" });
                    return null;
                  }
                : null
            }
            pick={(t) => flow.pick(t)}
            cancel={() => flow.leave()}
            cancelUpload={() => flow.cancelUpload()}
            error={error}
          />
        )}
        {view === "move" && picked !== null && <Move first={setFirst} campaignId={campaignId} page={page} picked={picked} wide={wide} busy={state.busy} error={state.error} change={(next) => flow.change(next)} save={() => void flow.save(picked)} cancel={() => flow.leave()} />}
        {view === "describe" && picked !== null && (
          <Describe first={setFirst} initial={picked.description} busy={state.busy} error={state.error} save={(description) => void flow.save({ ...picked, description })} cancel={() => flow.leave()} />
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
  maxHeight: screenHeight(92),
  overflowY: "auto",
  boxSizing: "border-box",
  padding: 0,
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
  width: `min(640px, calc(${screenWidth(100)} - 32px))`,
  maxWidth: "none",
  maxHeight: `calc(${screenHeight(100)} - 32px)`,
  overflowY: "auto",
  padding: 0,
  // The sheet's longhands, since the two looks swap on one element.
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: color.border,
  borderRadius: radius.lg,
  background: color.surfaceRaised,
  color: color.text,
};

const muted: CSSProperties = { margin: 0, fontSize: font.small, lineHeight: leading.body, color: color.textMuted };

/** Choosing a picture: **Choose a picture**, the kinds it takes, the page's own pictures, and the picture on its way with **Cancel**. */
function Choose({ first, uploading, fetching, blob, tiles, campaignId, choose, address, pick, cancel, cancelUpload, error }: { first: (el: HTMLElement | null) => void; uploading: boolean; fetching: boolean; blob: string | null; tiles: ReturnType<typeof bodyPictures>; campaignId: string; choose: (file: File) => void; address: ((address: string) => string | null) | null; pick: (tile: ReturnType<typeof bodyPictures>[number]) => void; cancel: () => void; cancelUpload: () => void; error: string | null }) {
  const input = useRef<HTMLInputElement>(null);
  const hint = useId();
  if (uploading) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: gap.between }}>
        <div style={{ position: "relative", alignSelf: "flex-start", minWidth: 160, minHeight: 96, maxWidth: "100%", borderRadius: radius.md, overflow: "hidden", background: color.bg }}>
          {blob !== null && <img src={blob} alt="" style={{ display: "block", maxWidth: "100%", maxHeight: 200, opacity: 0.45 }} />}
          <span role="status" style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", fontWeight: weight.strong }}>
            {fetching ? IMAGE_WORDS.fetching : IMAGE_WORDS.uploading}
          </span>
        </div>
        <Foot
          over
          leave={
            <Button kind="leave" onClick={cancelUpload}>
              {COVER_WORDS.cancel}
            </Button>
          }
        />
      </div>
    );
  }
  return (
    <>
      {address !== null && <AddressField add={address} />}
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
      <p id={hint} role={error !== null ? "status" : undefined} style={{ ...muted, color: error !== null ? color.dangerText : color.textMuted, overflowWrap: "anywhere" }}>
        {error ?? IMAGE_WORDS.kinds}
      </p>
      <Foot
        over
        leave={
          <Button kind="leave" onClick={cancel}>
            {COVER_WORDS.cancel}
          </Button>
        }
      >
        <Button ref={first} kind="main" onClick={() => input.current?.click()}>
          {IMAGE_WORDS.choose}
        </Button>
      </Foot>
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
 * it, each drawn as readers see it, the words when a frame cannot center
 * the part, the description, **Save** and **Cancel**. Enter in the
 * description saves, as in **Description**.
 */
function Move({ first, campaignId, page, picked, wide, busy, error, change, save, cancel }: { first: (el: HTMLElement | null) => void; campaignId: string; page: Page; picked: Picked; wide: boolean; busy: boolean; error: string | null; change: (next: Picked) => void; save: () => void; cancel: () => void }) {
  // A description typed for the cover and not yet saved is kept nowhere, so it holds the reload after `4005`
  // (client/live/reloadGate.ts). Where the picture sits is quickly set again, so it holds nothing.
  useHeldText(picked.description !== (page.cover?.description ?? ""));
  /** The picture's own box, which a press maps to, inside a frame at least a touch target on each side. */
  const drawn = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLButtonElement | null>(null);
  const dragging = useRef<number | null>(null);
  // The point goes where a finger lands, before any click that the sheet's guard takes, so the second tap of the one that
  // chose the picture would move it unasked.
  const [came] = useState(() => new PressGuard());
  useLayoutEffect(() => came.moved("move", performance.now()), [came]);
  const preview = previewQuery(campaignId);
  const place = (e: PointerEvent<HTMLDivElement>) => {
    const box = drawn.current?.getBoundingClientRect();
    if (!box) return;
    const at = pressedPoint(box, { x: e.clientX, y: e.clientY }, picked);
    change({ ...picked, x: point(at.x), y: point(at.y) });
  };
  const keys = (e: KeyboardEvent<HTMLButtonElement>) => {
    const by = e.shiftKey ? 0.1 : 0.01;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-by, 0], ArrowRight: [by, 0], ArrowUp: [0, -by], ArrowDown: [0, by] };
    const move = moves[e.key];
    if (move === undefined) return;
    e.preventDefault();
    change({ ...picked, x: point(picked.x + move[0]), y: point(picked.y + move[1]) });
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    // Only the pointer that put the point ends its drag, so a second finger lifted leaves the first one dragging.
    if (dragging.current === e.pointerId) dragging.current = null;
  };
  const header = headerFrame(page.type, wide);
  const off = offCenter(picked, 1) || (header.kind !== "whole" && offCenter(picked, header.aspect));
  // The picture whole, at most the sheet's width and about half the window's height, its shape kept. A picture thinner
  // than a touch target on a side sits in the middle of a frame that is not, so a finger still reaches the marker.
  const natural = `calc(min(${steadyHeight(45)}, ${MOVE_PICTURE_TALLEST}px) * ${picked.width} / ${picked.height})`;
  // The marker stands in the frame over its point of the picture, which the frame centers: half the frame across or
  // down, then the point's offset from the picture's middle times the picture's width or height. Down, the offset is a
  // margin, whose percentage is the frame's width and so gives the picture's height, where one in `top` would be the
  // frame's height. The container's own unit for that width, `cqw`, comes out too wide in Safari under the interface size.
  const drawnWidth = `min(100%, ${natural})`;
  const markerAt = { left: `calc(50% + ${(picked.x - 0.5).toFixed(4)} * ${drawnWidth})`, top: "50%", marginTop: `calc(${(picked.y - 0.5).toFixed(4)} * ${drawnWidth} * ${picked.height} / ${picked.width})` };
  const headerShown = headerImage(campaignId, { ...picked }, page.type, wide, preview);
  return (
    <form
      style={{ display: "flex", flexDirection: "column", gap: gap.between }}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <p style={muted}>{COVER_WORDS.moveHint}</p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: gap.between, alignItems: "flex-start" }}>
        <div
          data-cover-move=""
          onPointerDown={(e) => {
            // The primary pointer alone puts the point: a second finger, or a mouse's other buttons, leave it where it is.
            if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0) || came.refuses("move", e.timeStamp)) return;
            dragging.current = e.pointerId;
            e.currentTarget.setPointerCapture(e.pointerId);
            place(e);
            marker.current?.focus({ preventScroll: true });
          }}
          onPointerMove={(e) => {
            if (dragging.current === e.pointerId) place(e);
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          style={{ position: "relative", flex: "0 1 auto", display: "flex", alignItems: "center", justifyContent: "center", width: `min(100%, max(${touch}px, ${natural}))`, minWidth: 0, minHeight: touch, touchAction: "none", cursor: "crosshair", userSelect: "none", borderRadius: radius.md, overflow: "hidden", background: color.bg }}
        >
          {/* The picture's box has its exact shape, so the picture fills it: a thin picture's smaller files keep a side of
              at least 1 px, a shape of their own that `contain` would draw narrower than the box. */}
          <div ref={drawn} data-cover-picture="" style={{ flex: "0 0 auto", width: drawnWidth, aspectRatio: `${picked.width} / ${picked.height}` }}>
            <img src={headerShown.src} srcSet={headerShown.srcSet} sizes={movePictureSizes(picked)} alt="" draggable={false} style={{ display: "block", width: "100%", height: "100%", objectFit: "fill", pointerEvents: "none" }} />
          </div>
          <button
            ref={(el) => {
              marker.current = el;
              first(el);
            }}
            type="button"
            aria-label={markerWords(picked.x, picked.y)}
            onKeyDown={keys}
            style={{ position: "absolute", ...markerAt, transform: "translate(-50%, -50%)", width: touch, height: touch, padding: 0, border: 0, background: "transparent", cursor: "grab", display: "flex", alignItems: "center", justifyContent: "center" }}
          >
            {/* White with a dark edge inside and out, not the theme's colors or the system's, so the ring shows on any picture, light or dark. */}
            <span aria-hidden="true" style={{ width: 22, height: 22, boxSizing: "border-box", borderRadius: "50%", border: "3px solid #ffffff", forcedColorAdjust: "none", boxShadow: "0 0 0 2px rgb(0 0 0 / 0.65), inset 0 0 0 2px rgb(0 0 0 / 0.65)" }} />
          </button>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: gap.between, alignItems: "flex-start" }}>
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
      <Foot
        over
        leave={
          <Button kind="leave" onClick={cancel}>
            {COVER_WORDS.cancel}
          </Button>
        }
      >
        <Button kind="main" type="submit" aria-busy={busy || undefined} doing={DOING.save}>
          {COVER_WORDS.save}
        </Button>
      </Foot>
    </form>
  );
}

const figure: CSSProperties = { margin: 0, display: "flex", flexDirection: "column", gap: gap.within };

/** The header's frame for the type, in its real mask, as the header draws it at this window's width. */
function HeaderPreview({ campaignId, page, picked, wide }: { campaignId: string; page: Page; picked: Picked; wide: boolean }) {
  const frame = headerFrame(page.type, wide);
  const img = headerImage(campaignId, picked, page.type, wide, previewQuery(campaignId));
  const box: CSSProperties =
    frame.kind === "side"
      ? { width: frame.side, height: frame.side }
      : frame.kind === "across"
        ? { width: MOVE_PREVIEW.across, aspectRatio: String(frame.aspect) }
        : // A tall, thin picture stops at a square's height, drawn whole inside it.
          { width: MOVE_PREVIEW.whole, maxHeight: MOVE_PREVIEW.whole, aspectRatio: `${picked.width} / ${picked.height}` };
  return (
    <img
      data-cover-preview="header"
      src={img.src}
      srcSet={img.srcSet}
      sizes={movePreviewSizes(picked, page.type, wide)}
      alt=""
      style={{ ...box, display: "block", objectFit: frame.kind === "whole" ? "contain" : "cover", ...(img.objectPosition === null ? {} : { objectPosition: img.objectPosition }), borderRadius: headerCorners(page.type), background: color.bg }}
    />
  );
}

/** The description's field (m4b's words, Appendix C there): cleaned as it is saved, with a count from 250 code points. */
function DescriptionField({ value, change, field }: { value: string; change: (next: string) => void; field?: (el: HTMLElement | null) => void }) {
  const id = useId();
  const counted = useId();
  const count = descriptionCount(value);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.line }}>
      <label htmlFor={id} style={{ fontSize: font.body14, color: color.textMuted }}>
        {IMAGE_WORDS.describe}
      </label>
      <input ref={field} id={id} type="text" value={value} autoComplete="off" placeholder={IMAGE_WORDS.placeholder} aria-describedby={count === null ? undefined : counted} onChange={(e) => change(e.target.value)} style={fieldStyle} />
      {count !== null && (
        <span id={counted} aria-live="polite" style={muted}>
          {count}
        </span>
      )}
    </div>
  );
}

/** **Description** alone, from the cover's menu: the field, **Save** and **Cancel**. */
function Describe({ first, initial, busy, error, save, cancel }: { first: (el: HTMLElement | null) => void; initial: string; busy: boolean; error: string | null; save: (description: string) => void; cancel: () => void }) {
  const [text, setText] = useState(initial);
  // A description typed and not yet saved is kept nowhere, so it holds the reload after `4005` (client/live/reloadGate.ts).
  useHeldText(text !== initial);
  return (
    <form
      style={{ display: "flex", flexDirection: "column", gap: gap.between }}
      onSubmit={(e) => {
        e.preventDefault();
        save(text);
      }}
    >
      <DescriptionField value={text} change={setText} field={first} />
      {error !== null && (
        <p role="status" style={{ ...muted, color: color.dangerText, overflowWrap: "anywhere" }}>
          {error}
        </p>
      )}
      <Foot
        over
        leave={
          <Button kind="leave" onClick={cancel}>
            {COVER_WORDS.cancel}
          </Button>
        }
      >
        <Button kind="main" type="submit" aria-busy={busy || undefined} doing={DOING.save}>
          {COVER_WORDS.save}
        </Button>
      </Foot>
    </form>
  );
}

