import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Campaign, Role } from "#shared/campaigns.ts";
import { PAGE_TYPE_KEYS, PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { Button } from "../components/Button.tsx";
import { Field, selectStyle } from "../components/Field.tsx";
import { Foot } from "../components/Foot.tsx";
import { card, StatusLine, TextField, type FormError } from "../components/Form.tsx";
import { backAfterPress, openAfterPress } from "../components/openAfterPress.ts";
import { PageColumn, PageTitle } from "../components/PageColumn.tsx";
import { TryAgain } from "../components/TryAgain.tsx";
import { makePage, makesPages } from "../lib/newPage.ts";
import { pageMade } from "../lib/pageMade.ts";
import { useBoundScreen } from "../lib/pageSession.ts";
import { newPageAudienceWords, PAGE_WORDS, pageReadWords } from "../lib/pageWords.ts";
import { pagePath } from "../lib/router.ts";
import { HOME, sectionOfType, sectionPath } from "../lib/sections.ts";
import { color, leading } from "../lib/theme.ts";
import { DOING } from "../lib/working.ts";

/**
 * **New page** (section 8, Appendix G): **Name** and **Type**, the type
 * starting at the list's own or at Person, the audience line, and
 * **Create page**, which opens the new page, with **Cancel**, which goes
 * back to where the person came from and drops the name. It takes its session as it
 * mounts and opens its form only once that is bound, with **Try again**
 * when asking failed, and stops for good when another sign-in took over
 * (D-261202-34, M3B-SEC-13).
 */
export function NewPage({ campaign, role, dmCount, startType, narrow, retry }: { campaign: Pick<Campaign, "id" | "archived">; role: Role; dmCount: number; startType: PageType | null; narrow: boolean; retry: () => void }) {
  const [title, setTitle] = useState("");
  const [type, setType] = useState<PageType>(startType ?? "person");
  const [error, setError] = useState<FormError | null>(null);
  const [busy, setBusy] = useState(false);
  const { session, binding, again } = useBoundScreen();
  const [stopped, setStopped] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // As on New campaign: once the person left the form it sends nothing more, and an answer neither takes them to the page nor says anything.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || stopped || !shown.current || binding.status !== "bound") return;
    setBusy(true);
    setError(null);
    const page = await makePage(
      session,
      campaign.id,
      title,
      type,
      (fail) => {
        if (!shown.current) return;
        setError(fail);
        (fail.field === "title" ? titleRef : statusRef).current?.focus();
      },
      retry,
    );
    if (!shown.current) return;
    setBusy(false);
    if (page === "stopped") setStopped(true);
    else if (page) {
      pageMade(page.id);
      openAfterPress(pagePath(campaign.id, page.id));
    }
  }

  /** Leaves the form at once, since the browser's step back takes a moment, in which an answer or another press may come. */
  function leave() {
    shown.current = false;
    backAfterPress(sectionPath(campaign.id, startType === null ? HOME : sectionOfType(startType)));
  }

  const writer = makesPages(role, campaign.archived);
  return (
    <PageColumn narrow={narrow} width="form">
      <PageTitle>{PAGE_WORDS.newPage}</PageTitle>
      <form onSubmit={(e) => void submit(e)} noValidate style={card()}>
        {writer && (stopped || binding.status === "stopped") ? (
          <>
            <p role="status" style={{ margin: 0, color: color.textMuted, lineHeight: leading.body }}>
              {PAGE_WORDS.sessionChanged}
            </p>
            <Button type="button" onClick={() => location.reload()} style={{ alignSelf: "flex-start" }}>
              Reload
            </Button>
          </>
        ) : writer && binding.status === "asking" ? (
          <p role="status" style={{ margin: 0, color: color.textMuted, lineHeight: leading.body }}>
            {PAGE_WORDS.loadingForm}
          </p>
        ) : writer && binding.status === "failed" ? (
          <>
            <p role="status" style={{ margin: 0, color: color.textMuted, lineHeight: leading.body }}>
              {pageReadWords(binding.error)}
            </p>
            <TryAgain error={binding.error} again={again} />
          </>
        ) : writer ? (
          <>
            <TextField id="title" label="Name" placeholder="Mira Vell" autoComplete="off" value={title} onChange={(e) => setTitle(e.target.value)} error={error} inputRef={titleRef} />
            <Field id="type" label="Type">
              <select id="type" value={type} onChange={(e) => setType(e.target.value as PageType)} style={selectStyle}>
                {PAGE_TYPE_KEYS.map((t) => (
                  <option key={t} value={t}>
                    {PAGE_TYPES[t].label}
                  </option>
                ))}
              </select>
            </Field>
            <p style={{ margin: 0, color: color.textMuted, lineHeight: leading.body }}>{newPageAudienceWords(role === "dm" ? "dm" : "player", dmCount)}</p>
            <StatusLine message={error?.text ?? null} drawn={error !== null && error.field === null} statusRef={statusRef} />
            <Foot
              leave={
                <Button kind="leave" onClick={leave}>
                  Cancel
                </Button>
              }
            >
              <Button kind="main" type="submit" aria-busy={busy || undefined} doing={DOING.create}>
                Create page
              </Button>
            </Foot>
          </>
        ) : (
          <p style={{ margin: 0, color: color.textMuted, lineHeight: leading.body }}>{campaign.archived ? "Reopen the campaign to add pages." : "A Viewer reads pages and makes none."}</p>
        )}
      </form>
    </PageColumn>
  );
}
