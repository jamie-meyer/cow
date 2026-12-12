// What a key acts on in a narrower view of the queue when the entry Tab
// went to is selected past, or disappears on a refresh: the page's own
// functions, modelled; nothing is pressed in a browser.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ask } from "../src/asks/ask.ts";
import { withPlace } from "../src/place/place.ts";
import { type NoticeRef, pageNotices, queueModel } from "../src/queue.ts";
import { type ViewCursor, activeEntry, staleEntry, tabTarget } from "../src/queue-page.ts";
import { type Activity, type ThreadFacts, derive } from "../src/state.ts";
import { buildOverview } from "../src/tree.ts";
import { MINUTE, NOW, activity, thread } from "./fixtures.ts";

const ask = (id: string, threadId: string, minutesAgo: number): Ask =>
  ({ id, threadId, askedBy: threadId, question: "Which one?", status: "open", createdAt: NOW - minutesAgo * MINUTE, capability: null }) as unknown as Ask;
const replied = (seq: number, minutesAgo: number): Activity =>
  activity({
    output: "done, see above",
    turn: { phase: "completed", at: NOW - minutesAgo * MINUTE, failed: false },
    replies: { last: { seq, at: NOW - minutesAgo * MINUTE }, toPerson: { seq, at: NOW - minutesAgo * MINUTE }, personSpokeSeq: seq - 2 },
  });

function overviewOf(ids: string[], asks: Record<string, Ask[]>, acts: Record<string, Activity> = {}) {
  const threads: ThreadFacts[] = [thread({ id: "main" }), ...ids.map((id) => thread({ id, parentThreadId: "main" }))];
  return buildOverview(
    threads,
    "main",
    (t) => withPlace(derive(t, acts[t.id], NOW, null, null, null, { project: false, main: t.id === "main", seenSeq: null }, { asks: asks[t.id] ?? [], brief: null }), undefined, false),
    NOW,
    { note: () => null, todos: () => [], marked: (id) => id === "main" },
  );
}

const watch = (threadId: string): NoticeRef[] => pageNotices({ watch: [{ id: "w", threadId }] });
const W = "notice:watch:w";

test("a notice Tab went to is let go once a row is selected, even the row already behind it, and is not brought back", () => {
  const model = queueModel(overviewOf(["d1", "d2"], { d1: [ask("a1", "d1", 30)], d2: [ask("a2", "d2", 20)] }), watch("d1"));
  // D, then Tab four times from outside the queue: w, d1, d2, then w again, behind d2.
  let active: string | null = null;
  let selected: string | null = "elsewhere";
  let cursor: ViewCursor | null = null;
  for (let i = 0; i < 4; i++) {
    const target = tabTarget(model, "decide", active, 1)!;
    if (target.threadId !== null) {
      cursor = null;
      selected = target.threadId;
    } else cursor = { key: target.key, anchor: selected };
    active = activeEntry(model, "decide", selected, cursor);
  }
  assert.equal(active, W);
  assert.equal(selected, "d2");
  // A click on d2 selects it: the page's setCursor clears the cursor, whether or not the row changes.
  cursor = null;
  assert.equal(activeEntry(model, "decide", "d2", cursor), "line:d2");
  assert.equal(staleEntry(model, "decide", "d2", cursor), false);
  // Away and back: nothing brings the notice back.
  assert.equal(activeEntry(model, "decide", "d1", cursor), "line:d1");
  assert.equal(activeEntry(model, "decide", "d2", cursor), "line:d2");
});

test("a notice that disappears on a refresh leaves nothing current: Enter and Space do not fall through to the line behind it", () => {
  const overview = overviewOf(["r1", "d1"], { d1: [ask("a1", "d1", 30)] }, { r1: replied(8, 40) });
  const before = queueModel(overview, watch("d1"));
  const cursor: ViewCursor = { key: W, anchor: "r1" };
  assert.equal(activeEntry(before, "decide", "r1", cursor), W);
  assert.equal(staleEntry(before, "decide", "r1", cursor), false);
  const after = queueModel(overview, []);
  assert.equal(staleEntry(after, "decide", "r1", cursor), true);
  // The tree's cursor moving by itself, with the notice still listed, is stale too.
  assert.equal(staleEntry(before, "decide", "d1", cursor), true);
  // Deliberate navigation goes on: Tab from where the notice was, round the view.
  assert.deepEqual(tabTarget(after, "decide", null, 1, { key: W, model: before }), { key: "line:d1", threadId: "d1" });
  // In All, and with no cursor of the view, keys act as they always did.
  assert.equal(staleEntry(after, "all", "r1", cursor), false);
  assert.equal(staleEntry(after, "decide", "r1", null), false);
});

test("a save that is taken off is stale in Explore", () => {
  const overview = overviewOf(["s1"], {});
  const save = { id: "thread:s1", reason: "later", link: { kind: "thread" as const, threadId: "s1" }, savedAt: NOW };
  const cursor: ViewCursor = { key: "save:thread:s1", anchor: "elsewhere" };
  assert.equal(staleEntry(queueModel(overview, [], [save]), "explore", "elsewhere", cursor), false);
  assert.equal(staleEntry(queueModel(overview, [], []), "explore", "elsewhere", cursor), true);
});

test("Tab in an empty view goes nowhere; once decisions arrive, Tab finds the first", () => {
  const empty = queueModel(overviewOf(["d1", "d2", "d3"], {}), []);
  assert.equal(tabTarget(empty, "decide", null, 1), null);
  const arrived = queueModel(overviewOf(["d1", "d2", "d3"], { d1: [ask("a1", "d1", 30)], d2: [ask("a2", "d2", 20)], d3: [ask("a3", "d3", 10)] }), []);
  assert.equal(arrived.decide.length, 3);
  assert.deepEqual(tabTarget(arrived, "decide", null, 1), { key: "line:d1", threadId: "d1" });
  assert.deepEqual(tabTarget(arrived, "decide", null, -1), { key: "line:d3", threadId: "d3" });
});
