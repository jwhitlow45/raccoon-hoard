import { useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import type { Campaign } from "#shared/campaigns.ts";
import { PAGE_TYPE_KEYS, PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { makeInvite } from "../lib/api.ts";
import { onlyDmsLabel } from "../lib/audienceWords.ts";
import { CAMPAIGN_WORDS, createdWords, joinedWords } from "../lib/campaignWords.ts";
import { DOT } from "../lib/dot.ts";
import { codeLine, INVITE_WORDS, inviteLinkLabel, inviteRefusal } from "../lib/inviteWords.ts";
import { rememberMadeInvite, useInvitesOnScreen, useMadeInvites } from "../lib/madeInvites.ts";
import { inlineMarkdown } from "../lib/markdown.ts";
import { outcomeReplacesControl } from "../lib/outcomeFocus.ts";
import { makePage } from "../lib/newPage.ts";
import { screenSession, useBoundScreen, type ScreenSession } from "../lib/pageSession.ts";
import { dayOneHint, PAGE_WORDS, pageCountWords, pageReadWords } from "../lib/pageWords.ts";
import { pagePath } from "../lib/router.ts";
import { INVITE_LINE, MEMBERS, sectionPath } from "../lib/sections.ts";
import { useLayoutFrom } from "../lib/scale.ts";
import { sessionGeneration } from "../lib/session.ts";
import { color, font, gap, layout, leading, radius, space, weight } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";
import { ARCHIVED_ID } from "./ArchivedBanner.tsx";
import { AudienceWord } from "./Audience.tsx";
import { Button } from "./Button.tsx";
import { Field, selectLook } from "./Field.tsx";
import { Foot } from "./Foot.tsx";
import { breaksAnywhere, card, type FormError, formFields, linkAlone, StatusLine, TextField } from "./Form.tsx";
import { Fold, FoldCard } from "./Folds.tsx";
import { visuallyHidden } from "./Index.tsx";
import { InviteLink } from "./InviteLink.tsx";
import { LastChanged } from "./LastChanged.tsx";
import { Link } from "./Link.tsx";
import { PageColumn, PageTitle } from "./PageColumn.tsx";
import { TryAgain } from "./TryAgain.tsx";
import { usePressGuard } from "./rowsInPlace.ts";

/**
 * A DM's Home, "Day one" on the design canvas (docs/design/ux-pass.md,
 * section 1, and docs/design/m2-campaigns.md, section 8): the campaign's
 * name and when it was made, two numbered steps to the first session in one
 * card, and a card that teaches the three audiences. Step 1 makes a Player
 * invite for 6 people and 7 days, and counts as done once the campaign has
 * another member. Step 2 makes a page of a name and a type, and counts as
 * done once the campaign has a page outside the trash the DM can read
 * (docs/design/m3-pages.md, section 5.2). The third step of the design,
 * planning session 1, comes with the milestone that builds sessions. Only
 * the step to do next is open and has a yellow button, and a finished one
 * folds to a line that says what came of it. An archived campaign takes no
 * new members, so step 1 says to reopen it instead (Appendix F), and
 * nothing changes in it, so step 2 is read only.
 *
 * Once both were done as the Home opened, their card is gone, and the
 * pages changed last stand in its place (D-261225-23). A step that gets
 * done while the Home is open leaves the card there until the next visit.
 */
export function DayOne({ campaign, pages, dmCount, narrow, retry }: { campaign: Pick<Campaign, "id" | "name" | "createdAt" | "archived" | "memberCount">; pages: number; dmCount: number; narrow: boolean; retry: () => void }) {
  const archived = campaign.archived;
  // A step that is opened later is still of this screen.
  const [session] = useState(screenSession);
  // Asked for here and not in the step, since the link is a tap away while its step is folded, and a reload drops it all the same.
  useInvitesOnScreen(campaign.id, (now) => !archived && now.made?.invite.role === "player");
  const invited = campaign.memberCount > 1;
  const paged = pages > 0;
  const roomy = useLayoutFrom(layout.smallestPhone);
  const next = !invited ? 1 : !paged ? 2 : null;
  // The last step done keeps its yellow button while the page is open. On a phone that one fills the line, and any other is as wide as its words.
  const [last, setLast] = useState(next);
  if (next !== null && next !== last) setLast(next);
  const main = next ?? last;
  const [open, setOpen] = useState({ 1: next === 1, 2: next === 2 });
  // A step that gets done while the page is open neither folds nor grows a second line, so nothing moves under the finger that did it.
  const [doneAtFirst] = useState({ 1: invited, 2: paged });
  const step = (n: 1 | 2, done: boolean, under: string) => ({
    id: `step-${n}`,
    mark: <StepNumber n={n} next={next === n} />,
    under: doneAtFirst[n] && done ? under : undefined,
    value: done ? DONE : undefined,
    holds: DONE,
    open: open[n],
    toggle: () => setOpen((was) => ({ ...was, [n]: !was[n] })),
  });
  return (
    <PageColumn
      narrow={narrow}
      asideFrom={layout.homeBesideCard}
      aside={
        <aside aria-labelledby="who-sees-what">
          <section style={card()}>
            <h2 id="who-sees-what" style={{ margin: `0 0 ${gap.within - gap.between}px`, fontSize: font.input, fontWeight: weight.bold }}>
              Who sees what
            </h2>
            {/* One grid for the three, so their words start in one column however long each audience's name is. Under each where a larger interface size leaves too little beside them. */}
            <div style={{ display: "grid", gridTemplateColumns: roomy ? "auto minmax(0, 1fr)" : "minmax(0, 1fr)", justifyItems: "start", gap: `${roomy ? gap.between : gap.line}px ${gap.within}px`, alignItems: "start" }}>
              <Audience beside={roomy} who={<AudienceWord kind="only">{onlyDmsLabel(dmCount)}</AudienceWord>}>New pages, and secrets inside shared pages.</Audience>
              <Audience beside={roomy} who={<AudienceWord kind="party">The party</AudienceWord>}>What you share with everyone.</Audience>
              <Audience beside={roomy} who={<AudienceWord kind="chosen">One player</AudienceWord>}>What you reveal to someone alone.</Audience>
            </div>
            <p style={{ margin: 0, lineHeight: leading.body }}>{inlineMarkdown("Before you share, use **Preview as** on any page to see exactly what a player sees.")}</p>
          </section>
        </aside>
      }
    >
      <PageTitle line={<>D&D 2024 rules{DOT}{createdWords(campaign.createdAt)}</>}>{campaign.name}</PageTitle>
      {doneAtFirst[1] && doneAtFirst[2] ? (
        <LastChanged campaign={campaign} pages={pages} dmCount={dmCount} narrow={narrow} retry={retry} />
      ) : (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: gap.within, marginBottom: gap.within - gap.between }}>
            <h2 style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, minWidth: 0 }}>Two steps to your first session</h2>
            <span style={{ flex: "0 0 auto", fontFamily: font.mono, fontSize: 12, color: color.textMuted, whiteSpace: "nowrap" }}>{(invited ? 1 : 0) + (paged ? 1 : 0)} of 2 done</span>
          </div>

          <FoldCard>
            <Fold label="Step 1: Invite your players" title="Invite your players" {...step(1, invited, joinedWords(campaign.memberCount - 1))}>
              {archived ? <Hint>{CAMPAIGN_WORDS.inviteArchived}</Hint> : <InviteStep campaign={campaign} session={session} current={main === 1} narrow={narrow} retry={retry} />}
            </Fold>
            <Fold label="Step 2: Add who and what they'll meet first" title="Add who and what they'll meet first" {...step(2, paged, pageCountWords(pages))}>
              <AddPageStep campaign={campaign} began={session} dmCount={dmCount} current={main === 2} retry={retry} />
            </Fold>
          </FoldCard>
        </>
      )}
    </PageColumn>
  );
}

/**
 * Step 1's invite: **Make invite link** makes a Player invite for 6
 * people and 7 days (D-261201-9), and its link, shown once, takes the
 * button's place with **Copy link**, **Share** where the browser offers
 * it, **Show QR code** and the code, kept in the tab's memory as Members
 * keeps it (lib/madeInvites.ts). "More invite choices" opens Members. A
 * refusal that means the campaign moved on, archived by another DM or
 * this account no longer a DM, makes the shell ask again. The button shows
 * whatever the tab knows of the address, which can be older than a
 * confirmation made in another tab, and the server's refusal of an
 * unconfirmed one gives the words, as New campaign's does.
 */
function InviteStep({ campaign, session, current, narrow, retry }: { campaign: Pick<Campaign, "id" | "name">; session: ScreenSession; current: boolean; narrow: boolean; retry: () => void }) {
  const held = useMadeInvites(campaign.id);
  // Day one shows the tab's last invite only when it is the kind Day one makes.
  const shown = held.made?.invite.role === "player" ? held.made : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);

  async function makeLink() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const since = sessionGeneration();
    try {
      const fresh = await session.run((id) => makeInvite(id, campaign.id, { role: "player", uses: 6, days: 7 }));
      if (since !== sessionGeneration()) return;
      outcomeReplacesControl();
      rememberMadeInvite(campaign.id, fresh, since);
    } catch (err) {
      const words = inviteRefusal(err, since, retry);
      if (words !== null) {
        setError(words);
        statusRef.current?.focus();
      }
    } finally {
      setBusy(false);
    }
  }

  // The link's own buttons come up where **Make invite link** was.
  const guard = usePressGuard([shown?.invite.id ?? ""]);
  return (
    <div {...guard} style={{ ...stepParts, gap: gap.between }}>
      {/* A non-breaking hyphen, so a narrow card never ends a line on "co-". */}
      <Hint>Players sign up or sign in, then join as players. You can make someone a co&#8209;DM later.</Hint>
      {/* The button and the other choices share a line where it has the room for both, on a phone with the button as wide as the choices leave. */}
      <div style={{ display: "flex", flexDirection: shown ? "column" : "row", flexWrap: shown ? "nowrap" : "wrap", alignItems: shown ? "stretch" : "center", gap: gap.between, minWidth: 0 }}>
        <div style={{ flex: narrow && current ? "1 1 auto" : "0 1 auto", minWidth: 0 }}>
          {shown ? (
            <InviteLink
              made={shown}
              code={held.code}
              label={inviteLinkLabel(shown.invite.expiresAt)}
              campaignName={campaign.name}
              primaryCopy={current}
              below={held.code !== null && <p style={{ margin: 0, lineHeight: leading.body, ...breaksAnywhere }}>{codeLine(held.code)}</p>}
            />
          ) : (
            <Foot>
              <Button kind={current ? "main" : "act"} aria-busy={busy || undefined} onClick={() => void makeLink()}>
                Make invite link
              </Button>
            </Foot>
          )}
        </div>
        <Link href={sectionPath(campaign.id, MEMBERS)} line={INVITE_LINE} style={shown ? linkAlone : { ...linkAlone, alignSelf: "center" }}>
          {INVITE_WORDS.moreChoices}
        </Link>
      </div>
      <StatusLine message={error} drawn={error !== null} statusRef={statusRef} />
    </div>
  );
}

/**
 * Step 2's **Add page**: a name and a type, made as New page makes them,
 * with "Maren Vosk is added." and **Open** after it, and the campaign asked
 * for again, so the index counts the page and the step reads as done. Like
 * New page, it opens its form only once its session is bound, the one that
 * Home began under, and stops for good when another sign-in took over
 * (D-261202-34, M3B-SEC-13).
 */
function AddPageStep({ campaign, began, dmCount, current, retry }: { campaign: Pick<Campaign, "id" | "archived">; began: ScreenSession; dmCount: number; current: boolean; retry: () => void }) {
  const [title, setTitle] = useState("");
  const [type, setType] = useState<PageType>("person");
  const [error, setError] = useState<FormError | null>(null);
  const [added, setAdded] = useState<{ id: string; title: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const { session, binding, again } = useBoundScreen(began);
  const [stopped, setStopped] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const archived = campaign.archived;
  // Once a page is added the name's field is empty, and a second tap would only say that it is.
  const guard = usePressGuard([added?.id ?? ""]);

  async function add(e: FormEvent) {
    e.preventDefault();
    if (busy || archived || stopped || binding.status !== "bound") return;
    setBusy(true);
    setError(null);
    setAdded(null);
    const page = await makePage(
      session,
      campaign.id,
      title,
      type,
      (fail) => {
        // The name's field here is Day one's own.
        setError(fail.field === "title" ? { ...fail, field: "day-one-name" } : fail);
        (fail.field === "title" ? titleRef : statusRef).current?.focus();
      },
      retry,
    );
    setBusy(false);
    if (page === "stopped") setStopped(true);
    if (!page || page === "stopped") return;
    setTitle("");
    setAdded({ id: page.id, title: page.title });
    retry();
    statusRef.current?.focus();
  }

  if (stopped || binding.status === "stopped") {
    return (
      <div style={formFields}>
        <p role="status" style={{ margin: 0, lineHeight: leading.body }}>
          {PAGE_WORDS.sessionChanged}
        </p>
        <Button onClick={() => location.reload()} style={{ alignSelf: "flex-start" }}>
          Reload
        </Button>
      </div>
    );
  }
  // An archived campaign's form is read only, so it needs no session.
  if (!archived && binding.status !== "bound") {
    return (
      <div style={formFields}>
        <p role="status" style={{ margin: 0, lineHeight: leading.body }}>
          {binding.status === "failed" ? pageReadWords(binding.error) : PAGE_WORDS.loadingForm}
        </p>
        {binding.status === "failed" && <TryAgain error={binding.error} again={again} />}
      </div>
    );
  }
  return (
    <form {...guard} onSubmit={(e) => void add(e)} noValidate style={{ ...stepParts, gap: gap.between }}>
      <Row align="flex-end">
        <div style={{ flex: "1 1 200px", minWidth: 0 }}>
          <TextField id="day-one-name" label="Name" placeholder="Maren Vosk" autoComplete="off" readOnly={archived} off={archived} value={title} onChange={(e) => setTitle(e.target.value)} error={error} inputRef={titleRef} />
        </div>
        <Field id="day-one-type" label="Type" style={{ flex: "0 1 160px" }}>
          <select id="day-one-type" disabled={archived} value={type} onChange={(e) => setType(e.target.value as PageType)} {...selectLook({ off: archived })}>
            {PAGE_TYPE_KEYS.map((t) => (
              <option key={t} value={t}>
                {PAGE_TYPES[t].label}
              </option>
            ))}
          </select>
        </Field>
      </Row>
      <Foot>
        <Button kind={current ? "main" : "act"} type="submit" disabled={archived} aria-describedby={archived ? ARCHIVED_ID : undefined} aria-busy={busy || undefined} doing={DOING.create}>
          Add page
        </Button>
      </Foot>
      {/* Under the button, which stays under the finger that adds a page. */}
      <div style={stepParts}>
        <p ref={statusRef} role="status" tabIndex={-1} style={{ margin: 0, lineHeight: leading.body, outline: "none", ...breaksAnywhere, ...(error !== null && error.field === null ? { color: color.dangerText } : added === null ? visuallyHidden : {}) }}>
          {error !== null && error.field === null ? error.text : added !== null ? `${added.title} is added.` : ""}
        </p>
        {added !== null && error === null && (
          <Link href={pagePath(campaign.id, added.id)} style={linkAlone}>
            Open
          </Link>
        )}
        <Hint>{dayOneHint(dmCount)}</Hint>
      </div>
    </form>
  );
}

/** A step's number, with a ring on the step to do next. The section's name says the number to a screen reader. */
function StepNumber({ n, next }: { n: number; next: boolean }) {
  return (
    <span
      aria-hidden="true"
      style={{
        flex: "0 0 auto",
        boxSizing: "border-box",
        width: 28,
        height: 28,
        borderRadius: radius.round,
        border: `2px solid ${next ? color.text : "transparent"}`,
        background: next ? "transparent" : color.surfaceRaised,
        color: color.text,
        fontSize: font.body,
        fontWeight: weight.bold,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {n}
    </span>
  );
}

/** What the line of a finished step says, with the room it takes before that. */
const DONE = <strong style={{ fontWeight: weight.strong }}>Done</strong>;

/** What a step asks for and the words about it, one group under the step's name. */
const stepParts: CSSProperties = { display: "flex", flexDirection: "column", gap: gap.within, minWidth: 0 };

function Row({ align = "center", children }: { align?: CSSProperties["alignItems"]; children: ReactNode }) {
  return <div style={{ display: "flex", flexWrap: "wrap", gap: `${gap.between}px ${gap.within}px`, alignItems: align }}>{children}</div>;
}

function Hint({ children }: { children: ReactNode }) {
  return <p style={{ margin: 0, color: color.textMuted, lineHeight: leading.body }}>{children}</p>;
}

/** One row of the audience grid: who it is, then what it covers. */
function Audience({ who, beside, children }: { who: ReactNode; beside: boolean; children: ReactNode }) {
  return (
    <>
      {who}
      <p style={{ margin: 0, lineHeight: leading.body, color: color.textMuted, minWidth: 0, ...(beside ? {} : { paddingBottom: gap.within }) }}>{children}</p>
    </>
  );
}
