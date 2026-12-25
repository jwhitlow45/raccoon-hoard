import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { initProseMirrorDoc, prosemirrorJSONToYXmlFragment, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { holds } from "#core/testing/property.ts";
import { documents } from "#shared/editor/generated.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { checkPart, convertPart } from "./bounds.ts";
import { countUpdate } from "./preflight.ts";
import { collect, heldStructs, makeScratch } from "./scratch.ts";
import { walkPasses } from "./walk.ts";

/**
 * Every document the editor writes passes the walk, and so does every
 * change between two of them as the binding writes it, deleted structs
 * included, and the scratch converts to the document the tab holds
 * (docs/design/m5-coediting.md, Appendix L steps 3, 4 and 7). The scratch
 * holds no more structs than the preflight's bound: the room's, and 3 for
 * each incoming struct and 2 for each range (Appendix L step 2).
 */
test("the editor's documents and the changes between them pass the walk and convert to what the tab holds", () => {
  holds(
    fc.property(documents, fc.array(documents, { minLength: 1, maxLength: 3 }), (first, later) => {
      const room = new Y.Doc();
      room.clientID = 2 ** 29;
      prosemirrorJSONToYXmlFragment(editorSchema, first, room.getXmlFragment(BODY_FRAGMENT));
      assert.ok(walkPasses(room));
      const tab = new Y.Doc({ gc: false });
      tab.clientID = 41;
      Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
      const fragment = tab.getXmlFragment(BODY_FRAGMENT);
      const { meta } = initProseMirrorDoc(fragment, editorSchema);
      for (const json of later) {
        const next = editorSchema.nodeFromJSON(json);
        tab.transact(() => updateYFragment(tab, fragment, next, meta));
      }
      const update = Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room));
      const counted = countUpdate(update, Number.MAX_SAFE_INTEGER);
      assert.ok(counted.ok);
      const made = makeScratch(Y.encodeStateAsUpdate(room), update, 2 ** 30);
      assert.ok(made.ok);
      assert.ok(heldStructs(made.scratch.ydoc) <= heldStructs(room) + 3 * counted.structs + 2 * counted.ranges, "within the preflight's bound");
      assert.ok(walkPasses(made.scratch.ydoc), "before it is collected");
      collect(made.scratch);
      assert.ok(walkPasses(made.scratch.ydoc), "collected");
      const [converted, held] = [checkPart(convertPart(made.scratch)?.json, true), checkPart(later.at(-1), true)];
      assert.ok(converted.ok && held.ok);
      assert.deepEqual(converted.json, held.json);
    }),
    100,
  );
});
