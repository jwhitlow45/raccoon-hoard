import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type Ref } from "react";
import type { Page } from "#shared/pages.ts";
import { setPageCover } from "../lib/api.ts";
import { retryBusy } from "../lib/busyRetry.ts";
import { COVER_WIDE_FROM, headerCorners, headerFrame, headerImage, WHOLE_MAX_VH } from "../lib/coverView.ts";
import { COVER_WORDS } from "../lib/coverWords.ts";
import { Covers, storeCovers, type CoversState } from "../lib/covers.ts";
import { fenceNow, stands } from "../lib/fence.ts";
import { previewQuery } from "../lib/imageAddress.ts";
import { sendImage, type ImageCalls } from "../lib/imageCalls.ts";
import type { PageStore } from "../lib/pageStore.ts";
import type { ScreenSession } from "../lib/pageSession.ts";
import { steadyHeight, useLayoutFrom } from "../lib/scale.ts";
import { sectionOfType } from "../lib/sections.ts";
import { signedOut } from "../lib/session.ts";
import { color, font, gap, layout, leading, radius, space, touch } from "../lib/theme.ts";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";
import { usePressGuard } from "./rowsInPlace.ts";

/*
 * A page's cover in its header (docs/design/m4b-covers.md, sections 5.3
 * and 8, Appendix A): the picture in its type's shape, which a writer taps
 * for its menu, **Change cover**, **Move**, **Description** and **Remove
 * cover**, each off offline with words, and the line a removal leaves
 * with **Undo**, or a refusal's words. A reader, and a tab in **Preview
 * as**, sees the picture alone. client/lib/covers.ts holds what the
 * changes do, client/lib/coverView.ts how the picture draws, and
 * client/components/CoverSheet.tsx the sheet that picks and moves it.
 */

/** Whether the window lays out 768 px wide or more, where a portrait stands beside the title and a banner is 4:1. */
export function useCoverWide(): boolean {
  return useLayoutFrom(COVER_WIDE_FROM);
}

/**
 * One page screen's cover changes: made for a writer of the page whose tab
 * does not preview, and null for anyone else, who sees the picture alone.
 * Each write and upload names the screen's session, and an answer that
 * lands after the screen's sign-in moved on shows nothing.
 */
export function useCovers({ campaignId, page, store, session, uploads, moved, writes }: { campaignId: string; page: Page | null; store: PageStore | null; session: ScreenSession | null; uploads: ImageCalls | null; moved: () => void; writes: boolean }): { covers: Covers | null; state: CoversState | null } {
  const latest = useRef({ page, store, moved });
  latest.current = { page, store, moved };
  const [covers, setCovers] = useState<Covers | null>(null);
  const pageId = page?.id ?? null;

  useEffect(() => {
    if (!writes || session === null || store === null || uploads === null || pageId === null) return;
    const fence = fenceNow();
    const made = new Covers({
      transport: {
        // With what the screen showed when the change began, never what it shows as it goes, so the server refuses a
        // write meant for the other face (B3-FABLE-17, M4C3-ASTRA-09). In the page's queue, with its reads.
        write: storeCovers(store, (cover, sawAlias) => session.run((id) => setPageCover(id, campaignId, pageId, cover, sawAlias))),
        // A busy server is asked again as the editor's image adds ask it, so a slot an earlier upload or fetch still
        // holds for a moment refuses nothing (D-261218-13).
        upload: (source, signal) => retryBusy(() => sendImage(source, signal, uploads), signal),
      },
      cover: () => latest.current.page?.cover ?? null,
      sawAlias: () => latest.current.page?.values?.alias != null,
      changed: (answer) => latest.current.store?.dispatch({ type: "cover", cover: answer.cover, updatedAt: answer.updatedAt }),
      moved: () => {
        latest.current.store?.dispatch({ type: "read" });
        latest.current.moved();
      },
      stands: () => stands(fence),
      signedOut: () => signedOut(fence.since),
      online: () => navigator.onLine,
    });
    setCovers(made);
    return () => {
      made.end();
      setCovers(null);
    };
  }, [writes, session, store, uploads, campaignId, pageId]);

  const state = useSyncExternalStore(covers?.subscribe ?? noSubscribe, covers?.snapshot ?? noState);
  return { covers, state };
}

function noSubscribe(): () => void {
  return () => {};
}

function noState(): null {
  return null;
}

/**
 * The cover in the header, in its type's shape (section 5.3): a portrait
 * or a square at 72 px, or 112 px from 768 px, a banner across the column
 * at 3:1, or 4:1 from 768 px, and a Map's or a Handout's picture whole, at
 * most the column's width and 70% of the window's height, its height kept
 * from its facts before it loads. For a writer it is a button that opens
 * its menu, with a pencil on its corner and a light ring while open, named
 * "Cover" and described by the cover's description, and a
 * picture whole that is smaller than a touch target sits in the middle of
 * a button that is not, its pencil beside it when there is no room for both. A picture that cannot load shows the type's mark
 * in the frame and says so.
 */
export function HeaderCover({ campaignId, page, wide, menu }: { campaignId: string; page: Page; wide: boolean; menu: { open: boolean; toggle: () => void; button: Ref<HTMLButtonElement> } | null }): ReactNode {
  const cover = page.cover;
  const [failed, setFailed] = useState<string | null>(null);
  const described = useId();
  if (cover === null) return null;
  const frame = headerFrame(page.type, wide);
  const corners = headerCorners(page.type);
  const wholeWidth = `min(100%, ${cover.width}px, calc(${steadyHeight(WHOLE_MAX_VH)} * ${cover.width} / ${cover.height}))`;
  const box: CSSProperties =
    frame.kind === "side"
      ? { width: frame.side, height: frame.side, flex: "0 0 auto" }
      : frame.kind === "across"
        ? { width: "100%", aspectRatio: String(frame.aspect) }
        : { maxWidth: "100%", maxHeight: steadyHeight(WHOLE_MAX_VH), aspectRatio: `${cover.width} / ${cover.height}`, width: wholeWidth };
  // `minHeight` or a banner grows to its picture's own shape, since a box of a set aspect is never smaller than what it holds.
  const frameStyle: CSSProperties = { ...box, minHeight: 0, boxSizing: "border-box", position: "relative", borderRadius: corners, background: color.surfaceRaised, display: "block" };
  const img = headerImage(campaignId, cover, page.type, wide, previewQuery(campaignId));
  const lost = failed === cover.id;
  const picture = lost ? (
    <span aria-hidden="true" data-cover-lost="" style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <span style={{ width: 12, height: 12, borderRadius: 3, background: sectionOfType(page.type).mark }} />
    </span>
  ) : (
    <img
      src={img.src}
      srcSet={img.srcSet}
      sizes={img.sizes}
      alt={img.alt}
      width={img.width}
      height={img.height}
      decoding="async"
      data-cover={cover.id}
      onError={() => setFailed(cover.id)}
      style={{ display: "block", width: "100%", height: "100%", borderRadius: corners, objectFit: frame.kind === "whole" ? "contain" : "cover", ...(img.objectPosition === null ? {} : { objectPosition: img.objectPosition }) }}
    />
  );
  const ring: CSSProperties = menu?.open ? { boxShadow: `0 0 0 2px ${color.text}` } : {};
  const button: CSSProperties = { padding: 0, border: 0, cursor: "pointer", font: "inherit", color: "inherit" };
  // A picture whole is its own size, so the button around it is at least a touch target on each side, and as wide as
  // the picture when it is wider, the picture kept whole in its middle.
  const beside = cover.width < touch;
  const touchFrame: CSSProperties = { ...button, boxSizing: "border-box", position: "relative", display: "flex", alignItems: "center", justifyContent: "center", gap: space(1), width: `max(${touch}px, ${beside ? `calc(${wholeWidth} + ${space(1) + PENCIL}px)` : wholeWidth})`, maxWidth: "100%", minHeight: touch, borderRadius: corners, background: "transparent" };
  // Hidden, so browse mode reads it once, as the button's description, and not again as words beside the button (COV2-OPUS-14).
  const description = cover.description === "" ? null : (
    <span id={described} hidden>
      {cover.description}
    </span>
  );
  const shown =
    menu === null ? (
      <span data-cover-frame={frame.kind} style={frameStyle}>
        {picture}
      </span>
    ) : (
      <>
        {/* The name says what the button opens. The picture inside a button is not read, so the description describes it. */}
        <button ref={menu.button} type="button" aria-label={COVER_WORDS.cover} aria-describedby={description === null ? undefined : described} aria-expanded={menu.open} aria-controls="cover-actions" data-cover-frame={frame.kind} onClick={menu.toggle} style={frame.kind === "whole" ? touchFrame : { ...frameStyle, ...button, ...ring }}>
          {frame.kind === "whole" ? (
            <>
              <span style={{ ...frameStyle, ...ring, flex: "0 0 auto" }}>{picture}</span>
              <PencilBadge inset={beside ? null : space(1)} />
            </>
          ) : (
            <>
              {picture}
              {/* On a round cover the corner lies outside the picture, so the pencil goes as far out as the picture is wide. */}
              <PencilBadge inset={frame.kind === "side" ? 0 : space(1)} />
            </>
          )}
        </button>
        {description}
      </>
    );
  if (!lost) return shown;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.within, ...(frame.kind === "side" ? { flex: "0 0 auto", maxWidth: Math.max(frame.side, 160) } : {}) }}>
      {shown}
      <span role="status" style={{ fontSize: font.small, color: color.textMuted, lineHeight: leading.body }}>
        {COVER_WORDS.unavailable}
      </span>
    </div>
  );
}

const PENCIL = 28;

/** The pencil on a cover's corner, `inset` px from the edges of its button, or beside a picture too small to carry it. It says that the picture opens its menu, and is drawn whole, over the picture's edge. */
function PencilBadge({ inset }: { inset: number | null }) {
  return (
    <span style={{ ...(inset === null ? {} : { position: "absolute", right: inset, bottom: inset }), flex: "0 0 auto", width: PENCIL, height: PENCIL, boxSizing: "border-box", display: "flex", alignItems: "center", justifyContent: "center", borderRadius: radius.pill, border: `1px solid ${color.controlBorder}`, background: color.surfaceRaised, color: color.text }}>
      <Icon name="pencil" size={14} />
    </span>
  );
}

/** The actions a writer's cover offers, each of which opens the sheet at its step or removes the cover. */
export type CoverAction = "change" | "move" | "description" | "remove";

/**
 * The cover's menu (section 8, Appendix A): **Change cover**, **Move**,
 * **Description** and **Remove cover**, no primary among them. Offline
 * each is off, though not `disabled`, so a tap still says why.
 */
export function CoverActions({ act, online, busy }: { act: (action: CoverAction) => void; online: boolean; busy: boolean }): ReactNode {
  const [said, setSaid] = useState(false);
  useEffect(() => {
    if (online) setSaid(false);
  }, [online]);
  const press = (action: CoverAction) => () => {
    if (!online) {
      setSaid(true);
      return;
    }
    if (!busy) act(action);
  };
  const off = !online || undefined;
  return (
    <div id="cover-actions" role="group" aria-label={COVER_WORDS.cover} style={panel}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: space(2) }}>
        <Button aria-disabled={off} onClick={press("change")}>
          {COVER_WORDS.change}
        </Button>
        <Button aria-disabled={off} onClick={press("move")}>
          {COVER_WORDS.move}
        </Button>
        <Button aria-disabled={off} onClick={press("description")}>
          {COVER_WORDS.description}
        </Button>
        <Button kind="remove" sign="trash-2" aria-disabled={off} aria-busy={busy || undefined} onClick={press("remove")} style={{ marginLeft: "auto" }}>
          {COVER_WORDS.remove}
        </Button>
      </div>
      {said && !online && (
        <p role="status" style={{ margin: 0, lineHeight: leading.body, color: color.textMuted, overflowWrap: "anywhere" }}>
          {COVER_WORDS.offline}
        </p>
      )}
    </div>
  );
}

/** The cover's menu, opened under the header, as the page's own menu is. */
const panel: CSSProperties = { maxWidth: layout.formWidth, boxSizing: "border-box", padding: gap.between, borderRadius: radius.lg, background: color.surfaceRaised, border: `1px solid ${color.border}`, display: "flex", flexDirection: "column", gap: gap.between };

/**
 * The header's line for the cover (Appendix A): "Cover removed." with
 * **Undo**, then "Cover is back.", or why a write was refused, in the
 * header's status line as milestone 3's refusals are. `sheetOpen` is
 * whether the sheet shows, which says its own refusals.
 */
export function CoverLine({ covers, state, sheetOpen, refocus }: { covers: Covers | null; state: CoversState | null; sheetOpen: boolean; refocus: () => void }): ReactNode {
  const undoButton = useRef<HTMLButtonElement>(null);
  const notice = state?.notice ?? null;
  // **Undo** comes up near where **Remove cover** was pressed.
  const guard = usePressGuard([notice?.words ?? ""]);
  const latest = useRef(refocus);
  latest.current = refocus;
  useEffect(() => {
    // **Remove cover** closed its menu, and **Undo** then left its line, each taking the focus with it, so a line that
    // comes takes the focus as long as it still has nowhere else to be (D-261212-2): **Undo**, else the cover again.
    if (notice === null || (document.activeElement !== null && document.activeElement !== document.body)) return;
    if (notice.undo !== null) undoButton.current?.focus();
    else latest.current();
  }, [notice]);
  if (covers === null || state === null) return null;
  if (state.error !== null && !sheetOpen) {
    return (
      <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body, overflowWrap: "anywhere" }}>
        {state.error}
      </p>
    );
  }
  if (notice === null) return null;
  const undo = notice.undo;
  return (
    <div {...guard} role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, padding: gap.between, borderRadius: radius.md, border: `1px solid ${color.border}`, background: color.surfaceRaised }}>
      <p style={{ margin: 0, flex: "1 1 200px", lineHeight: leading.body, overflowWrap: "anywhere" }}>{notice.words}</p>
      {undo !== null && (
        <Button ref={undoButton} aria-busy={state.busy || undefined} onClick={() => void covers.undo()}>
          {COVER_WORDS.undo}
        </Button>
      )}
    </div>
  );
}
