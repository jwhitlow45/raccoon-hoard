import type { PageAudience, PageSecret } from "#shared/pages.ts";

/*
 * What an editor knows of a page's secrets beyond its document
 * (docs/design/m4-audiences.md, sections 5.3 and 5.9): each secret's
 * audience as the page's answer names it to its reader, by ID, and the
 * page's own audience, for a secret that reaches past it. A secret's node
 * holds its ID alone, so its view reads its label here, as a link reads the
 * page's link map (client/editor/linkView.ts).
 */
export class SecretFacts {
  #byId = new Map<string, PageSecret>();
  #page: PageAudience;
  #version = 0;
  readonly #listeners = new Set<() => void>();

  constructor(secrets: readonly PageSecret[] = [], page: PageAudience = { kind: "dms" }) {
    this.#page = page;
    this.set(secrets, page);
  }

  /** The page's answer's secrets and audience, as the latest read gave them. A secret it no longer lists has no facts. */
  set(secrets: readonly PageSecret[], page: PageAudience): void {
    const next = new Map(secrets.map((s) => [s.id, s]));
    if (JSON.stringify([...next.values()].map(facts)) === JSON.stringify([...this.#byId.values()].map(facts)) && JSON.stringify(page) === JSON.stringify(this.#page)) return;
    this.#byId = next;
    this.#page = page;
    this.#version++;
    for (const listener of [...this.#listeners]) listener();
  }

  /** A secret's facts, or undefined for one the answer does not carry, as one the DM just made. */
  get(id: string): PageSecret | undefined {
    return this.#byId.get(id);
  }

  /** The page's audience as its reader receives it. */
  page(): PageAudience {
    return this.#page;
  }

  /** Raised by each change, for a view that reads these as one. */
  readonly version = (): number => this.#version;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
}

/** A secret's facts that its label reads: never its body, which the document holds. */
function facts(secret: PageSecret): unknown {
  return [secret.id, secret.audience ?? null, secret.readers ?? null, secret.you ?? null];
}
