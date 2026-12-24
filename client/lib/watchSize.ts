/**
 * Tells of an element's size in the frame after it changed, for what lays
 * the page out by it. Never at once: a layout that changes while the
 * browser tells of sizes is an error that it logs, since it can't tell
 * again of a box around the one it has just told of. `changed` draws what
 * it changes itself, or the page would show the old layout for longer.
 */
export function watchSize(el: Element, changed: () => void): () => void {
  let frame = 0;
  const sizes = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(changed);
  });
  sizes.observe(el);
  return () => {
    sizes.disconnect();
    cancelAnimationFrame(frame);
  };
}
