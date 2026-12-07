import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HttpError } from "../auth/http.ts";
import { readerList, retryIfLockedOut } from "./audiences.ts";

/** The audience writer's pure parts (docs/design/m4-audiences.md, section 5.2, D-261207-2). */

describe("reader lists", () => {
  test("are sorted, in lower case and each once, as pages.readers keeps them", () => {
    const [a, b] = ["0f8fad5b-d9cb-469f-a165-70867728950e", "7c9e6679-7425-40de-944b-e07fc1f90ae7"];
    assert.deepEqual(readerList([b, a.toUpperCase(), b, a]), [a, b]);
    assert.deepEqual(readerList([]), []);
  });
});

describe("a membership change holding the campaign's lock", () => {
  const locked = () => Object.assign(new Error("lock_not_available"), { code: "55P03" });

  test("is tried once more, and a second meeting answers 429 busy", async () => {
    let n = 0;
    assert.equal(
      await retryIfLockedOut(async () => {
        n++;
        if (n === 1) throw locked();
        return "done";
      }),
      "done",
    );
    assert.equal(n, 2);
    n = 0;
    await assert.rejects(
      retryIfLockedOut(async () => {
        n++;
        throw locked();
      }),
      (err: unknown) => err instanceof HttpError && err.status === 429 && err.code === "busy" && err.retryAfter === 2,
    );
    assert.equal(n, 2);
  });

  test("is the only failure tried again", async () => {
    let n = 0;
    const refusal = new HttpError(409, "readers_changed");
    await assert.rejects(
      retryIfLockedOut(async () => {
        n++;
        throw refusal;
      }),
      (err: unknown) => err === refusal,
    );
    assert.equal(n, 1);
    n = 0;
    const other = Object.assign(new Error("check"), { code: "23514" });
    await assert.rejects(
      retryIfLockedOut(async () => {
        n++;
        if (n === 1) throw locked();
        throw other;
      }),
      (err: unknown) => err === other,
    );
    assert.equal(n, 2);
  });
});
