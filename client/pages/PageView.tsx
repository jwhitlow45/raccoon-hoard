import { Component, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import type { Role } from "#shared/campaigns.ts";
import { keptFields, type LinkMap, type Page } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS, PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { AudienceChip } from "../components/AudienceChip.tsx";
import { Button } from "../components/Button.tsx";
import { CampaignLoadingColumn } from "../components/CampaignHome.tsx";
import { fieldStyle } from "../components/Field.tsx";
import { Icon } from "../components/Icon.tsx";
import { Link } from "../components/Link.tsx";
import { MARK_ICONS } from "../components/MarkedName.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { PropertiesPanel } from "../components/PropertiesPanel.tsx";
import type { StatusLine } from "../editor/PageEditor.tsx";
import { commonWords } from "../lib/accountWords.ts";
import { forgottenSeen, wasForgotten } from "../lib/device.ts";
import { dropKept, keepText, keptKey } from "../lib/keptText.ts";
import { makesPages } from "../lib/newPage.ts";
import { sessionGeneration } from "../lib/session.ts";
import { editable, shownPage, textOf, TITLE, typeChanging, type PageState } from "../lib/pageState.ts";
import { usePageStore, type PageStore } from "../lib/pageStore.ts";
import { changeTypeWords, chipWords, markOf, PAGE_WORDS, statusWords } from "../lib/pageWords.ts";
import { sectionOfType, sectionPath } from "../lib/sections.ts";
import { color, font, leading, radius, space, touch, weight } from "../lib/theme.ts";

/**
 * The editor, in a chunk of its own that loads when a page opens, so the
 * app's first load carries no TipTap (docs/design/m3-pages.md, section
 * 5.4). The body draws as plain paragraphs until it arrives.
 */
const PageEditor = lazy(() => import("../editor/PageEditor.tsx"));

/** The line over a page's text when the editor's code could not load (D-261202-35). */
const EDITOR_FAILED = "The editor couldn't load, so this page shows read only. Reload to edit it.";

/**
 * The page's text read only, with a line and **Reload**, when the editor's
 * chunk fails to load, as after a deploy removed the tab's old one or on a
 * flaky connection, rather than a blank app (M3C-OPUS-4, D-261202-35). It
 * never reloads by itself: a reload could loop on a broken deploy, and the
 * title's and the fields' unsaved typing would go without a word. Once the
 * chunk failed, only a reload brings the editor back: `lazy()` keeps its
 * failed load, so another page's boundary meets the same failure.
 */
class EditorBoundary extends Component<{ body: unknown; links: LinkMap; campaignId: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: space(3) }}>
        <div role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: space(3), padding: space(3), borderRadius: radius.md, border: `1px solid ${color.controlBorder}`, background: color.surfaceRaised }}>
          <p style={{ margin: 0, flex: "1 1 240px", lineHeight: leading.body, overflowWrap: "anywhere" }}>{EDITOR_FAILED}</p>
          <Button onClick={() => location.reload()}>Reload</Button>
        </div>
        <PageBody body={this.props.body} links={this.props.links} campaignId={this.props.campaignId} />
      </div>
    );
  }
}

/** The width from which the properties panel stands at the right of the body (docs/design/m3-pages.md, section 8). */
const WIDE = "(width >= 1024px)";

function useWide(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = matchMedia(WIDE);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    () => matchMedia(WIDE).matches,
  );
}

/**
 * A page (sections 5.1, 5.3 and 8, Appendix G): the title, the type's mark
 * and label with the Status, the audience chip, the body, and the
 * properties panel at the right from 1,024 px, else after the body. A
 * writer edits the title and the properties, and **Change type** in the
 * page's menu. `shown` tells the shell the page's type and title, for the
 * index and the breadcrumb. `retry` asks for the campaign again, for a
 * refusal that means its state changed, and for the index's counts after
 * **Change type**. Everything the screen knows of the page, its drafts and
 * its writes is one store (client/lib/pageStore.ts), told each change of
 * `role` and `archived`: a demotion hides the page at once until it is
 * read again, and a change that keeps the page writable keeps its drafts
 * (M3B-SEC-01, M3B-ASTRA-09). The editor's body saves and reads go through
 * the same store, in the same queue (section 5.5).
 */
export function PageView({ campaignId, pageId, role, archived, dmCount, narrow, shown, retry }: { campaignId: string; pageId: string; role: Role; archived: boolean; dmCount: number; narrow: boolean; shown: (page: { type: PageType; title: string } | null) => void; retry: () => void }) {
  const { store, state, calls } = usePageStore(campaignId, pageId, { role, archived }, retry);
  const [menuOpen, setMenuOpen] = useState(false);
  const [saveStatus, setSaveStatus] = useState<StatusLine | null>(null);
  const wide = useWide();
  const page = state === null ? null : shownPage(state);
  useEffect(() => shown(page ? { type: page.type, title: page.title } : null), [page?.type, page?.title]);
  // Text an editor kept unsaved goes with the page once it is no longer there. Another sign-in taking this one over
  // clears all of it from the takeover itself (client/lib/keptText.ts).
  const keepKey = keptKey(campaignId, pageId);
  const gone = state?.view === "gone";
  useEffect(() => {
    if (gone) dropKept(keepKey, sessionGeneration());
  }, [gone, keepKey]);
  // A page this account can no longer read takes its copy on this device with it, as the request that met the `404`
  // is answered, under that request's fence (client/lib/pageStore.ts), and says so when the copy held unsaved edits
  // (docs/design/m3-pages.md, section 5.6).
  const [copyDeleted, setCopyDeleted] = useState(false);
  useEffect(() => {
    if (!gone) return;
    // Said once: the note goes with these words, so a later 404 that finds no copy says only that the page isn't
    // available. Kept in state, so React's second run of an effect in development still shows them.
    setCopyDeleted((shown) => shown || wasForgotten(pageId));
    return () => forgottenSeen(pageId);
  }, [gone, pageId]);

  if (state?.sessionChanged) {
    return (
      <CampaignLoadingColumn narrow={narrow} words={PAGE_WORDS.sessionChanged}>
        <Button onClick={() => location.reload()} style={{ alignSelf: "flex-start" }}>
          Reload
        </Button>
      </CampaignLoadingColumn>
    );
  }
  if (store === null || state === null || calls === null || state.view === "loading" || state.view === "checking") return <CampaignLoadingColumn narrow={narrow} words={PAGE_WORDS.loading} />;
  if (state.view === "failed") {
    return (
      <CampaignLoadingColumn narrow={narrow} words={commonWords(state.error)}>
        <Button onClick={() => store.dispatch({ type: "read" })} style={{ alignSelf: "flex-start" }}>
          Try again
        </Button>
      </CampaignLoadingColumn>
    );
  }
  if (state.view === "gone" || !page) {
    return (
      <CampaignLoadingColumn narrow={narrow} words={state.view === "gone" && copyDeleted ? PAGE_WORDS.notAvailableCopyDeleted : PAGE_WORDS.notAvailable}>
        <Link href={`/c/${campaignId}`} style={{ alignSelf: "flex-start", display: "inline-flex", alignItems: "center", minHeight: touch }}>
          Back to the campaign
        </Link>
      </CampaignLoadingColumn>
    );
  }

  const canEdit = editable(state);
  const section = sectionOfType(page.type);
  const mark = markOf(page.type, typeof page.fields.status === "string" ? page.fields.status : null);
  const status = statusWords(page.type, typeof page.fields.status === "string" ? page.fields.status : null);
  const panel = <PropertiesPanel store={store} state={state} dmCount={dmCount} calls={calls} role={role} />;
  return (
    <div style={{ boxSizing: "border-box", padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px`, display: "flex", flexWrap: wide ? "nowrap" : "wrap", gap: space(7), alignItems: "flex-start" }}>
      <article style={{ flex: "1 1 0", minWidth: 0, maxWidth: 760, display: "flex", flexDirection: "column", gap: space(4) }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: space(2) }}>
          <div style={{ flex: 1, minWidth: 0 }}>{canEdit ? <TitleField store={store} state={state} /> : <h1 style={heading}>{page.title}</h1>}</div>
          {canEdit && (
            <button type="button" aria-label="Page actions" aria-expanded={menuOpen} aria-controls="page-actions" onClick={() => setMenuOpen(!menuOpen)} style={menuButton}>
              <Icon name="ellipsis" size={20} />
            </button>
          )}
        </div>
        {canEdit && menuOpen && (
          <PageActions page={page} store={store} state={state} changed={() => setMenuOpen(false)} />
        )}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: space(3), color: color.textMuted, fontSize: font.small }}>
          {/* At least a touch target wide, since "Map" and "Lore" alone are narrower. */}
          <Link href={sectionPath(campaignId, section)} style={{ display: "inline-flex", alignItems: "center", gap: space(1.5), minHeight: touch, minWidth: touch, color: color.textMuted, textDecoration: "none" }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: section.mark }} />
            {PAGE_TYPES[page.type].label}
          </Link>
          {status !== null && (
            // The Status word says it here, so it is neither struck nor read twice (D-261202-31). The struck name marks the page in lists, links and search.
            <span style={{ display: "inline-flex", alignItems: "center", gap: space(1.5) }}>
              {status}
              {mark !== null && <Icon name={MARK_ICONS[mark]} size={14} />}
            </span>
          )}
          <AudienceChip kind="only">{chipWords(page.audience)}</AudienceChip>
          {/* The save status (section 5.5), read out as it changes. Its name says what it is without "Status", the field's label. */}
          <span role="status" aria-label="Autosave" style={{ marginLeft: "auto", display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: space(2), color: saveStatus?.tone === "warning" ? color.dangerText : color.textMuted }}>
            {/* The words wrap: the line for a device that keeps no copy is longer than a phone is wide. As a flex item they
                move under the row's other words first, so short words keep to one line. */}
            {saveStatus && <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{saveStatus.words}</span>}
            {saveStatus?.detail && <span>{saveStatus.detail}</span>}
          </span>
        </div>
        <EditorBoundary key={page.id} body={page.body} links={page.links} campaignId={campaignId}>
          <Suspense fallback={<PageBody body={page.body} links={page.links} campaignId={campaignId} />}>
            <PageEditor
              key={page.id}
              page={page}
              campaignId={campaignId}
              canEdit={canEdit}
              readOnly={page.trashed ? "trashed" : archived ? "archived" : !page.canEdit ? "read_only" : null}
              narrow={narrow}
              store={store}
              read={() => store.readNow()}
              saveBody={(req, signal, after) => store.saveBody(req, signal, after)}
              beforeClose={(run) => store.beforeClose(run)}
              onStatus={setSaveStatus}
              campaignMoved={retry}
              keepKey={keepKey}
              calls={calls}
              canCreate={makesPages(role, archived)}
              audience={role === "dm" ? "dms" : "author"}
              keep={(entry, signIn) => {
                // Asked as the editor closes, once its last saves are answered: the store says then whether the page is still there.
                const now = store.snapshot();
                if (entry === null || now.sessionChanged || now.view === "gone") dropKept(keepKey, signIn);
                else keepText(keepKey, entry, signIn);
              }}
            />
          </Suspense>
        </EditorBoundary>
        {!wide && panel}
      </article>
      {wide && <div style={{ flex: "0 0 280px", minWidth: 0 }}>{panel}</div>}
    </div>
  );
}

/** A page's heading, whole, its lines balanced, breaking anywhere rather than running off a phone (section 8). */
const heading: CSSProperties = { margin: 0, fontSize: font.pageTitle, fontWeight: weight.bold, letterSpacing: "-0.015em", lineHeight: leading.tight, textWrap: "balance", overflowWrap: "anywhere" };

/**
 * The title as a writer's single-line field, which wraps to keep the title
 * whole: Enter and blur save it, and so does a pause of a second, which
 * the store keeps. A line break pasted in becomes a space. What it shows
 * is the store's title draft, else the page as last answered.
 */
function TitleField({ store, state }: { store: PageStore; state: PageState }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const value = textOf(state, TITLE);
  const error = state.drafts[TITLE]?.error ?? null;

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${box.scrollHeight}px`;
  }, [value]);

  return (
    <>
      <textarea
        ref={ref}
        aria-label="Title"
        rows={1}
        value={value}
        spellCheck
        aria-invalid={error !== null || undefined}
        onChange={(e) => store.dispatch({ type: "type", key: TITLE, value: e.target.value.replace(/[\r\n]+/g, " ") })}
        onBlur={() => store.dispatch({ type: "submit", key: TITLE })}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            store.dispatch({ type: "submit", key: TITLE });
          }
        }}
        style={{ ...heading, display: "block", width: "100%", boxSizing: "border-box", resize: "none", overflow: "hidden", minHeight: touch, padding: 0, margin: 0, border: 0, borderRadius: radius.md, background: "transparent", color: color.text, fontFamily: "inherit" }}
      />
      {error !== null && (
        <p role="status" style={{ margin: `${space(1.5)}px 0 0`, color: color.dangerText, lineHeight: leading.body }}>
          {error}
        </p>
      )}
    </>
  );
}

/**
 * The page's menu (⋯, "Page actions"), opened under the title: **Change
 * type**, which asks first when fields would go (section 5.3,
 * D-261202-17). **Delete page** joins it with the trash.
 */
function PageActions({ page, store, state, changed }: { page: Page; store: PageStore; state: PageState; changed: () => void }) {
  const [to, setTo] = useState<PageType | null>(null);
  const busy = typeChanging(state);
  const error = state.typeError;
  const dropped = to === null ? [] : keptFields(page.type, to, page.fields).dropped;

  const change = async (type: PageType) => {
    if (busy) return;
    if (await store.changeType(type)) {
      setTo(null);
      changed();
    }
  };

  return (
    <div id="page-actions" role="group" aria-label="Page actions" style={{ maxWidth: 400, boxSizing: "border-box", padding: space(3), borderRadius: radius.lg, background: color.surfaceRaised, border: `1px solid ${color.border}`, display: "flex", flexDirection: "column", gap: space(3) }}>
          <label htmlFor="change-type" style={{ fontSize: font.small, color: color.textMuted }}>
            Change type
          </label>
          <select
            id="change-type"
            value={to ?? page.type}
            onChange={(e) => {
              const next = e.target.value as PageType;
              setTo(next === page.type ? null : next);
            }}
            style={fieldStyle}
          >
            {PAGE_TYPE_KEYS.map((t) => (
              <option key={t} value={t}>
                {PAGE_TYPES[t].label}
              </option>
            ))}
          </select>
          {to !== null && dropped.length > 0 && <p style={{ margin: 0, lineHeight: leading.body, overflowWrap: "anywhere" }}>{changeTypeWords(page.title, to, dropped, page.type)}</p>}
          {error !== null && (
            <p role="status" style={{ margin: 0, color: color.dangerText, lineHeight: leading.body }}>
              {error}
            </p>
          )}
      <Button kind="primary" disabled={to === null} aria-busy={busy || undefined} onClick={() => to !== null && void change(to)} style={{ alignSelf: "flex-start" }}>
        Change type
      </Button>
    </div>
  );
}

const menuButton: CSSProperties = {
  cursor: "pointer",
  flex: "0 0 auto",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: touch,
  height: touch,
  borderRadius: radius.md,
  border: `1px solid ${color.border}`,
  background: color.surfaceRaised,
  color: color.text,
};
