// Space on a saved reference highlighted in Explore: one decision, whether
// the save was matched when Explore was shown or selected there by Tab or a
// click. Modelled with the page's own functions and the real key reader.

import assert from "node:assert/strict";
import { test } from "node:test";
import { KeyReader } from "../src/keys.ts";
import { withPlace } from "../src/place/place.ts";
import { queueModel } from "../src/queue.ts";
import { type ViewCursor, actsOnRow, activeEntry, addSave, entryTarget, rowReachable, saveHighlighted, tabTarget } from "../src/queue-page.ts";
import { type Activity, type ThreadFacts, derive } from "../src/state.ts";
import { buildOverview } from "../src/tree.ts";
import { MINUTE, NOW, activity, thread } from "./fixtures.ts";

const replied = (seq: number, minutesAgo: number): Activity =>
  activity({
    output: "done, see above",
    turn: { phase: "completed", at: NOW - minutesAgo * MINUTE, failed: false },
    replies: { last: { seq, at: NOW - minutesAgo * MINUTE }, toPerson: { seq, at: NOW - minutesAgo * MINUTE }, personSpokeSeq: seq - 2 },
  });

function overviewOf(ids: string[], acts: Record<string, Activity>) {
  const threads: ThreadFacts[] = [thread({ id: "main" }), ...ids.map((id) => thread({ id, parentThreadId: "main" }))];
  return buildOverview(
    threads,
    "main",
    (t) => withPlace(derive(t, acts[t.id], NOW, null, null, null, { project: false, main: t.id === "main", seenSeq: null }, { asks: [], brief: null }), undefined, false),
    NOW,
    { note: () => null, todos: () => [], marked: (id) => id === "main" },
  );
}

const overview = overviewOf(["r1", "r2"], { r1: replied(6, 60), r2: replied(8, 40) });
const saved = queueModel(overview, [], addSave([], "r1", "read it properly", NOW).saves);
const space = new KeyReader().read(" ", false, 0)!;

test("a save highlighted in Explore takes no Space, matched on showing Explore or selected by Tab", () => {
  assert.equal(space.kind, "seen");
  // E with the reply's line selected: its save is highlighted at once.
  assert.equal(activeEntry(saved, "explore", "r1", null), "save:thread:r1");
  assert.equal(saveHighlighted(saved, "explore", "r1", null), true);
  // Tab selects the same save: the same decision.
  const target = tabTarget(saved, "explore", null, 1)!;
  const cursor: ViewCursor = { key: target.key, anchor: target.threadId };
  assert.equal(activeEntry(saved, "explore", "r1", cursor), "save:thread:r1");
  assert.equal(saveHighlighted(saved, "explore", "r1", cursor), true);
  // Enter still opens the source: the save's thread is the row it reaches.
  assert.ok(rowReachable(entryTarget(saved, "explore", "r1", cursor)));
});

test("Seen stays as it was where no save is highlighted: All, Review, and Explore with an unsaved line selected", () => {
  for (const view of ["all", "review", "decide"] as const) assert.equal(saveHighlighted(saved, view, "r1", null), false, view);
  assert.equal(saveHighlighted(saved, "explore", "r2", null), false);
  assert.equal(entryTarget(saved, "explore", "r2", null).kind, "tree");
});

test("a save taken off is stale: Space still reaches nothing, by the stale guard", () => {
  const cursor: ViewCursor = { key: "save:thread:r1", anchor: "r1" };
  const gone = queueModel(overview, [], []);
  assert.equal(saveHighlighted(gone, "explore", "r1", cursor), false);
  assert.ok(actsOnRow(space));
  assert.equal(rowReachable(entryTarget(gone, "explore", "r1", cursor)), false);
});
