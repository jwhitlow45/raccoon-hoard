import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AskTwiceIcon } from "./AskTwice.tsx";
import { Add } from "./Add.tsx";
import { AudienceBox, AudienceOpen, AudienceWord } from "./Audience.tsx";
import { Button, ButtonLink } from "./Button.tsx";
import { Choose } from "./Choose.tsx";
import { Fold } from "./Folds.tsx";
import { Checkbox, TextField } from "./Form.tsx";
import { GoArrow, GoRow, goRow } from "./GoRow.tsx";
import { IconButton } from "./IconButton.tsx";
import { Crest } from "./Index.tsx";
import { Link } from "./Link.tsx";
import { MarkedName } from "./MarkedName.tsx";
import { OpenButton, ShowMore } from "./OpenButton.tsx";
import { PageEntry } from "./PageEntry.tsx";
import { Words } from "./Words.tsx";

/*
 * Every part a control is drawn from, once in each state that can move its
 * words or its sign, for e2e/middleLine.e2e.ts to read as painted. No page
 * of the app shows them.
 */

const nothing = () => {};

const SAMPLES: ReactNode[] = [
  ...(["main", "act", "remove", "leave", "fillIn"] as const).flatMap((kind) => [
    <Button kind={kind}>{kind}</Button>,
    <Button kind={kind} disabled>{`${kind}, off`}</Button>,
    <Button kind={kind} aria-busy>{`${kind}, busy`}</Button>,
  ]),
  ...(["trash-2", "log-out", "venetian-mask", "lock"] as const).flatMap((sign) => [
    <Button kind="remove" sign={sign}>{sign}</Button>,
    <Button kind="remove" sign={sign} armed widest={`${sign}, armed?`}>{`${sign}, armed?`}</Button>,
    <Button kind="remove" sign={sign} aria-busy widest={`${sign}, busy?`}>{`${sign}, busy`}</Button>,
  ]),
  <Button kind="main" cuts>
    Share with Bree
  </Button>,
  <ButtonLink href="/" kind="main">
    A link as a button
  </ButtonLink>,
  <Add>Add</Add>,
  <Add sign="lock">Only you see</Add>,
  <OpenButton open={false}>Open</OpenButton>,
  <OpenButton open>Open, shown</OpenButton>,
  <OpenButton open={false} words>
    Open, words
  </OpenButton>,
  <ShowMore onClick={nothing} />,
  <ShowMore busy onClick={nothing}>
    Show more, busy
  </ShowMore>,
  <GoRow href="/">A row that goes</GoRow>,
  // As the list of campaigns lays one out (pages/Campaigns.tsx): the crest is no part of the words, which hold no box of words themselves (Words.tsx).
  <Link href="/" {...goRow()}>
    <Crest name="Lanterns of Vel" />
    <Words style={{ flex: 1 }}>Lanterns of Vel</Words>
    <GoArrow />
  </Link>,
  ...([null, "One line under it"] as const).map((lines) => (
    <PageEntry campaignId="c" pageId="p" type="person" cover={null} size={40} title="A name in a list" mark="dead" lines={lines} go="row" covers={false} />
  )),
  <PageEntry campaignId="c" pageId="p" type="person" cover={null} size={40} title="Marrow, who keeps the ferry" lines={null} covers={false} />,
  <Fold id="part" title="A part that opens" under="One line under its title" open={false} toggle={nothing}>
    {null}
  </Fold>,
  <MarkedName title="Old Marrow" mark="missing" />,
  <Choose label="Choose" value="one" choices={[{ value: "one", label: "Picked" }, { value: "two", label: "Not picked" }]} onPick={nothing} />,
  ...(["only", "party", "chosen"] as const).flatMap((kind) => [
    <AudienceWord kind={kind}>{`${kind}, told`}</AudienceWord>,
    <AudienceWord kind={kind} body>{`${kind}, told by itself`}</AudienceWord>,
    <AudienceBox kind={kind} open={false}>{`${kind}, changed here`}</AudienceBox>,
    <AudienceBox kind={kind} open>{`${kind}, open`}</AudienceBox>,
    <AudienceOpen kind={kind} open={false}>{`${kind}, a part's label`}</AudienceOpen>,
  ]),
  <TextField id="typed" label="Type" error={null} defaultValue="Typed" />,
  <Checkbox id="ticked" checked onChange={nothing}>
    Ticked
  </Checkbox>,
  ...(["trash-2", "close", "ellipsis"] as const).map((icon) => <IconButton icon={icon} label={`${icon} alone`} hangs={false} />),
  <AskTwiceIcon label="A bin that asks" of="this" onAct={nothing} />,
  <AskTwiceIcon label="A cross that asks" of="this" onAct={nothing} staysOn />,
  <IconButton icon="trash-2" label="A bin, asking" kind="remove" hangs={false} asks="Remove?" style={{ width: "auto" }} />,
  <IconButton icon="close" label="A cross, asking" kind="leave" hangs={false} asks="Remove?" style={{ width: "auto" }} />,
];

/** Their HTML, each in a line of its own, as most stand on a page. */
export function controlSamples(): string {
  return renderToStaticMarkup(
    SAMPLES.map((sample, i) => (
      <div key={i} style={{ display: "flex" }}>
        {sample}
      </div>
    )),
  );
}
