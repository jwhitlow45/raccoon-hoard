import type { CSSProperties, ReactNode } from "react";
import type { Campaign } from "#shared/campaigns.ts";
import { CAMPAIGN_WORDS, createdWords } from "../lib/campaignWords.ts";
import { inlineMarkdown } from "../lib/markdown.ts";
import { color, font, leading, radius, space, weight } from "../lib/theme.ts";
import { AudienceChip } from "./AudienceChip.tsx";
import { Button } from "./Button.tsx";
import { Field, fieldStyle } from "./Field.tsx";

/**
 * A DM's Home, "Day one" on the design canvas (docs/design/ux-pass.md,
 * section 1, and docs/design/m2-campaigns.md, section 8): the campaign's
 * name and when it was made, three numbered steps to the first session,
 * and a card that teaches the three audiences. The steps stay static
 * until the milestones that build invites, pages and sessions wire each.
 * An archived campaign takes no new members, so step 1 says to reopen it
 * instead (Appendix F), and nothing changes in it, so steps 2 and 3 are
 * read only.
 */
export function DayOne({ campaign, narrow }: { campaign: Pick<Campaign, "name" | "createdAt" | "archived">; narrow: boolean }) {
  const archived = campaign.archived;
  return (
    <div
      style={{
        boxSizing: "border-box",
        padding: narrow ? `${space(6)}px ${space(4)}px ${space(8)}px` : `${space(8)}px ${space(9)}px ${space(10)}px`,
        display: "flex",
        flexWrap: "wrap",
        gap: space(7),
        alignItems: "flex-start",
      }}
    >
      <div style={{ flex: "999 1 480px", minWidth: 0, maxWidth: 760, display: "flex", flexDirection: "column", gap: space(4) }}>
        <div style={{ display: "flex", flexDirection: "column", gap: space(1.5) }}>
          <h1 style={campaignHeading}>{campaign.name}</h1>
          <p style={{ margin: 0, color: color.textMuted }}>D&D 2024 rules · {createdWords(campaign.createdAt)}</p>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: space(3), marginTop: space(2) }}>
          <h2 style={{ margin: 0, fontSize: font.heading, fontWeight: weight.bold, minWidth: 0 }}>Three steps to your first session</h2>
          <span style={{ flex: "0 0 auto", fontFamily: font.mono, fontSize: 12, color: color.textMuted, whiteSpace: "nowrap" }}>0 of 3 done</span>
        </div>

        <Step n={1} title="Invite your players" current>
          {archived ? (
            <Hint>{CAMPAIGN_WORDS.inviteArchived}</Hint>
          ) : (
            <>
              <Field id="day-one-link" label="Invite link, good for 7 days">
                <input id="day-one-link" type="text" readOnly placeholder="Your link shows here" style={{ ...fieldStyle, fontFamily: font.mono }} />
              </Field>
              <Row>
                <Button kind="primary">Copy link</Button>
                <Button>Show QR code</Button>
              </Row>
              {/* A non-breaking hyphen, so a narrow card never ends a line on "co-". */}
              <Hint>Players sign up or sign in, then join as players. You can make someone a co&#8209;DM later.</Hint>
            </>
          )}
        </Step>

        <Step n={2} title="Add who and what they'll meet first">
          <Row align="flex-end">
            <Field id="day-one-name" label="Name" style={{ flex: "1 1 200px" }}>
              <input id="day-one-name" type="text" readOnly={archived} placeholder="Maren Vosk" style={fieldStyle} />
            </Field>
            <Field id="day-one-type" label="Type" style={{ flex: "0 1 140px" }}>
              <select id="day-one-type" disabled={archived} style={fieldStyle}>
                <option>Person</option>
                <option>Place</option>
                <option>Faction</option>
                <option>Item</option>
                <option>Quest</option>
              </select>
            </Field>
            <Button disabled={archived}>Add page</Button>
          </Row>
          <Hint>
            Only you see a new page until you share it with the party. During play you can also type{" "}
            <kbd style={{ fontFamily: font.mono, color: color.text }}>@</kbd> and a new name in the session log.
          </Hint>
        </Step>

        <Step n={3} title="Plan session 1">
          <Row align="flex-end">
            <Field id="day-one-when" label="When you play" style={{ flex: "1 1 200px", maxWidth: 280 }}>
              <input id="day-one-when" type="text" readOnly={archived} placeholder="Thu, Dec 3, 7:00 pm" style={fieldStyle} />
            </Field>
            <Button disabled={archived}>Plan session 1</Button>
          </Row>
          <Hint>The plan holds an opening scene, scenes, secrets and clues to reveal, encounters and spare names. Fill in as much or as little as you like.</Hint>
        </Step>
      </div>

      <aside aria-labelledby="who-sees-what" style={{ flex: "1 1 280px", minWidth: 0, maxWidth: 360, display: "flex", flexDirection: "column", gap: space(3.5) }}>
        <section style={card()}>
          <h2 id="who-sees-what" style={{ margin: 0, fontSize: font.input, fontWeight: weight.bold }}>
            Who sees what
          </h2>
          {/* One grid for the three, so their words start in one column whatever each chip's width. */}
          <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", justifyItems: "start", gap: `${space(3)}px ${space(2.5)}px`, alignItems: "start" }}>
            <Audience chip={<AudienceChip kind="only">Only you</AudienceChip>}>New pages, and secrets inside shared pages.</Audience>
            <Audience chip={<AudienceChip kind="party">The party</AudienceChip>}>What you share with everyone.</Audience>
            <Audience chip={<AudienceChip kind="chosen">One player</AudienceChip>}>What you reveal to someone alone.</Audience>
          </div>
          <p style={{ margin: 0, lineHeight: leading.body }}>{inlineMarkdown("Before you share, use **Preview as** on any page to see exactly what a player sees.")}</p>
        </section>
      </aside>
    </div>
  );
}

/** A campaign's name at the top of its Home, whole, with its lines balanced, breaking anywhere rather than running off a phone (section 8). */
export const campaignHeading: CSSProperties = {
  margin: 0,
  fontSize: font.pageTitle,
  fontWeight: weight.bold,
  letterSpacing: "-0.015em",
  lineHeight: leading.tight,
  textWrap: "balance",
  overflowWrap: "anywhere",
  minWidth: 0,
};

function card(current = false): CSSProperties {
  return {
    padding: space(4.5),
    borderRadius: radius.lg,
    background: color.surface,
    border: `1px solid ${current ? color.crest : color.border}`,
    display: "flex",
    flexDirection: "column",
    gap: space(3),
    minWidth: 0,
  };
}

function Step({ n, title, current = false, children }: { n: number; title: string; current?: boolean; children: ReactNode }) {
  return (
    <section aria-label={`Step ${n}: ${title}`} style={card(current)}>
      <div style={{ display: "flex", alignItems: "center", gap: space(2.5) }}>
        <span
          aria-hidden="true"
          style={{
            flex: "0 0 auto",
            width: 26,
            height: 26,
            borderRadius: radius.round,
            background: current ? color.crest : color.surfaceRaised,
            color: current ? color.ink : color.text,
            fontWeight: weight.bold,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {n}
        </span>
        <h3 style={{ margin: 0, fontSize: font.input, fontWeight: weight.bold, minWidth: 0 }}>{title}</h3>
      </div>
      {children}
    </section>
  );
}

function Row({ align = "center", children }: { align?: CSSProperties["alignItems"]; children: ReactNode }) {
  return <div style={{ display: "flex", flexWrap: "wrap", gap: space(2), alignItems: align }}>{children}</div>;
}

function Hint({ children }: { children: ReactNode }) {
  return <p style={{ margin: 0, color: color.textMuted, lineHeight: leading.body }}>{children}</p>;
}

/** One row of the audience grid: the chip, then what it covers. */
function Audience({ chip, children }: { chip: ReactNode; children: ReactNode }) {
  return (
    <>
      {chip}
      <p style={{ margin: 0, lineHeight: leading.body, color: color.textMuted, minWidth: 0, paddingTop: 2 }}>{children}</p>
    </>
  );
}
