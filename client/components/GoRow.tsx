import type { AnchorHTMLAttributes, CSSProperties, ReactNode } from "react";
import { drawn, kinds } from "../lib/kinds.ts";
import { color, gap, space } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";
import { Link } from "./Link.tsx";
import { Words } from "./Words.tsx";

/** The arrow of what goes elsewhere, the last thing in its row. */
export function GoArrow() {
  return (
    <span data-arrow="right" style={{ flex: "0 0 auto", display: "inline-flex", color: color.textMuted }}>
      <Icon name="chevron-right" size={18} />
    </span>
  );
}

/** A Go row's look, for a row that lays out its own parts. */
export function goRow(style: CSSProperties = {}): ReturnType<typeof drawn> {
  return drawn(kinds.goRow, "rest", { display: "flex", flex: "1 1 auto", justifyContent: "flex-start", gap: gap.within, minWidth: 0, paddingInlineEnd: space(3), whiteSpace: "normal", fontWeight: "inherit", fontSize: "inherit", ...style });
}

/**
 * A row that goes somewhere, as a whole: raised, with an arrow right at its
 * end. Nothing inside its fill is a target of its own, so what else a row
 * can do stands beside it.
 */
export function GoRow({ children, style, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; children: ReactNode; style?: CSSProperties }) {
  return (
    <Link {...rest} {...goRow(style)}>
      <Words style={{ flex: "1 1 0" }}>{children}</Words>
      <GoArrow />
    </Link>
  );
}
