/** WCAG 2's contrast ratio between two #rrggbb colors. */
export function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** A color as it shows over a solid #rrggbb one: `transparent`, #rrggbb or rgba(). */
export function over(top: string, ground: string): string {
  if (top === "transparent") return ground;
  if (top.startsWith("#")) return top;
  const [r, g, b, a] = top.match(/[\d.]+/g)!.map(Number) as [number, number, number, number];
  return `#${[r, g, b]
    .map((c, i) => Math.round(c * a + Number.parseInt(ground.slice(1 + 2 * i, 3 + 2 * i), 16) * (1 - a)))
    .map((c) => c.toString(16).padStart(2, "0"))
    .join("")}`;
}
