import { useMemo } from "react";
import { encode } from "uqr";
import { color, radius } from "../lib/theme.ts";

/**
 * A QR code drawn as SVG from uqr's module matrix. Building the path in
 * React keeps it within the strict CSP: no innerHTML, no data: URL. Dark
 * modules on a white quiet zone, because phone cameras read that far more
 * reliably than an inverted code on a dark theme.
 *
 * Copied from raccoon-vtt's client/components/QrCode.tsx at commit
 * d2768be0258d, with Hoard's theme tokens: the page's own dark ground for
 * the modules and `paper` for the quiet zone.
 */
export function QrCode(props: { value: string; size?: number; label: string }) {
  const { path, modules } = useMemo(() => {
    const qr = encode(props.value, { ecc: "M", border: 2 });
    let d = "";
    qr.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { path: d, modules: qr.size };
  }, [props.value]);
  const size = props.size ?? 200;
  return (
    <svg role="img" aria-label={props.label} width={size} height={size} viewBox={`0 0 ${modules} ${modules}`} shapeRendering="crispEdges" style={{ display: "block", maxWidth: "100%", height: "auto", borderRadius: radius.sm }}>
      <rect width={modules} height={modules} fill={color.paper} />
      <path d={path} fill={color.bg} />
    </svg>
  );
}
