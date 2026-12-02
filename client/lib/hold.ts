/*
 * A hold (docs/design/m3-pages.md, section 5.6): one acquisition of a
 * page's lock, or one run of a flow, as an effect's, which a fence
 * (fence.ts) joins. Apart from the fence, so the page's lock takes it with
 * nothing of the device's.
 */

/**
 * One acquisition of a page's lock, or one run of a flow, as an effect's:
 * it holds until it ends, and never again after, and one made `within`
 * others holds only while they all do.
 */
export class Hold {
  #ended = false;
  readonly #within: readonly Hold[];

  constructor(...within: Hold[]) {
    this.#within = within;
  }

  holds(): boolean {
    return !this.#ended && this.#within.every((hold) => hold.holds());
  }

  end(): void {
    this.#ended = true;
  }
}
