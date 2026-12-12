// One selection model for the queue's narrower views: an entry selected by
// Tab or a click is held by its identity, and a command aimed at the
// selected row reaches that entry's own thread or nothing. Modelled with the
// page's own functions and the real key reader; nothing is pressed in a browser.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ask } from "../src/asks/ask.ts";
import { type Command, KeyReader } from "../src/keys.ts";
import { withPlace } from "../src/place/place.ts";
import { type NoticeRef, type QueueModel, type QueueView, pageNotices, queueModel } from "../src/queue.ts";
import { type ViewCursor, actsOnRow, activeEntry, addSave, entryTarget, rowReachable, rowRefusal, tabTarget } from "../src/queue-page.ts";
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

const reader = new KeyReader();
const key = (name: string): Command => reader.read(name, false, 0)!;
/** Whether a key, as read, would reach the tree's selected row: what the page's single gate decides. */
const reaches = (model: QueueModel, view: QueueView, selected: string | null, cursor: ViewCursor | null, name: string): boolean => {
  const command = key(name);
  return !actsOnRow(command) || rowReachable(entryTarget(model, view, selected, cursor));
};
const ROW_KEYS = ["Enter", " ", "a", "b", "p", "r", "x", "e", "z", "w", "P", "o", "A", "B", ".", "c", "I", "J", "S"];

test("every key that acts on the selected row goes through the gate; moving, showing, undo and help never do", () => {
  for (const name of ROW_KEYS) assert.ok(actsOnRow(key(name)), name);
  for (const name of ["j", "k", "G", "h", "l", "Tab", "1", "/", "?", "u", "0", "D", "R", "E", "Escape", "i", "m", "C", "L", "W", "M", "v", ";", "q"]) assert.ok(!actsOnRow(key(name)), name);
});

test("Review: Tab to a reply, then it is removed by a live update and the tree falls to another line: no row key reaches that line", () => {
  const acts = { r1: replied(6, 60), r2: replied(8, 40), d2: replied(9, 30) };
  const before = queueModel(overviewOf(["r1", "r2", "d2"], { d2: [ask("a", "d2", 30)] }, acts), []);
  const fromR1 = activeEntry(before, "review", "r1", null);
  const target = tabTarget(before, "review", fromR1, 1)!;
  assert.deepEqual(target, { key: "line:r2", threadId: "r2" });
  const cursor: ViewCursor = { key: target.key, anchor: target.threadId };
  assert.deepEqual(entryTarget(before, "review", "r2", cursor), { kind: "line", key: "line:r2", threadId: "r2" });
  for (const name of ROW_KEYS) assert.ok(reaches(before, "review", "r2", cursor, name), name);
  // r2 goes: the tree's cursor lands on d2 by itself.
  const after = queueModel(overviewOf(["r1", "d2"], { d2: [ask("a", "d2", 30)] }, acts), []);
  assert.equal(entryTarget(after, "review", "d2", cursor).kind, "stale");
  for (const name of ROW_KEYS) assert.ok(!reaches(after, "review", "d2", cursor, name), name);
  assert.match(rowRefusal(entryTarget(after, "review", "d2", cursor)), /no longer listed.*j or k.*Tab/);
  assert.equal(activeEntry(after, "review", "d2", null), null);
  // Tab gives a usable target back: the entry that took its place; a selection of a row (cursor cleared) does too.
  const next = tabTarget(after, "review", null, 1, { key: "line:r2", model: before })!;
  assert.equal(next.threadId !== null, true);
  assert.equal(entryTarget(after, "review", next.threadId, { key: next.key, anchor: next.threadId }).kind, "line");
  assert.equal(entryTarget(after, "review", "d2", null).kind, "tree");
});

test("an entry that leaves the view while its line stays in the tree is stale too", () => {
  const before = queueModel(overviewOf(["r2"], {}, { r2: replied(8, 40) }), []);
  const cursor: ViewCursor = { key: "line:r2", anchor: "r2" };
  assert.equal(entryTarget(before, "review", "r2", cursor).kind, "line");
  const seen = queueModel(overviewOf(["r2"], {}), []);
  assert.ok(seen.all.length === 0);
  assert.equal(entryTarget(seen, "review", "r2", cursor).kind, "stale");
  assert.ok(!reaches(seen, "review", "r2", cursor, " "));
  assert.ok(!reaches(seen, "review", "r2", cursor, "Enter"));
});

test("Explore: a listed save reaches its own thread; once another window takes it off, nothing does", () => {
  const overview = overviewOf(["r1"], {}, { r1: replied(6, 60) });
  const saves = addSave([], "r1", "compare later", NOW).saves;
  const saved = queueModel(overview, [], saves);
  const target = tabTarget(saved, "explore", null, 1)!;
  assert.deepEqual(target, { key: "save:thread:r1", threadId: "r1" });
  const cursor: ViewCursor = { key: target.key, anchor: "r1" };
  assert.equal(entryTarget(saved, "explore", "r1", cursor).kind, "save");
  assert.ok(reaches(saved, "explore", "r1", cursor, "Enter"));
  const gone = queueModel(overview, [], []);
  assert.equal(entryTarget(gone, "explore", "r1", cursor).kind, "stale");
  for (const name of ROW_KEYS) assert.ok(!reaches(gone, "explore", "r1", cursor, name), name);
  // A save whose thread is not listed reaches no row: only its own Enter and S, handled apart.
  const unlisted: ViewCursor = { key: "save:thread:r1", anchor: "elsewhere" };
  const kind = entryTarget(saved, "explore", "elsewhere", unlisted);
  assert.deepEqual([kind.kind, rowReachable(kind)], ["save", false]);
  for (const name of ["a", "p", " "]) assert.ok(!reaches(saved, "explore", "elsewhere", unlisted, name), name);
  const away = queueModel(overview, [], addSave([], "lost", "it was interesting", NOW).saves);
  const lost = entryTarget(away, "explore", "r1", { key: "save:thread:lost", anchor: "r1" });
  assert.deepEqual([lost.kind, rowReachable(lost)], ["save", false]);
});

test("All, a number on d2, then D and Tab round to a notice about d1: a and p reach nothing, before and after the notice goes", () => {
  const overview = overviewOf(["d1", "d2"], { d1: [ask("a1", "d1", 30)], d2: [ask("a2", "d2", 20)] });
  const notices: NoticeRef[] = pageNotices({ watch: [{ id: "w", threadId: "d1" }] });
  const model = queueModel(overview, notices);
  // In All every key acts on the tree's row as before.
  for (const name of ROW_KEYS) assert.ok(reaches(model, "all", "d2", null, name), name);
  const active = activeEntry(model, "decide", "d2", null);
  assert.equal(active, "line:d2");
  const target = tabTarget(model, "decide", active, 1)!;
  assert.deepEqual(target, { key: "notice:watch:w", threadId: null });
  const cursor: ViewCursor = { key: target.key, anchor: "d2" };
  assert.equal(entryTarget(model, "decide", "d2", cursor).kind, "notice");
  for (const name of ["a", "p", "e", "x", "b", "I", "S"]) assert.ok(!reaches(model, "decide", "d2", cursor, name), name);
  assert.match(rowRefusal(entryTarget(model, "decide", "d2", cursor)), /notice is selected/);
  const without = queueModel(overview, []);
  for (const name of ["a", "p", "Enter", " "]) assert.ok(!reaches(without, "decide", "d2", cursor, name), name);
  // Selecting a line again, by a click on its entry or in the tree, gives the keys back.
  assert.ok(reaches(without, "decide", "d2", { key: "line:d2", anchor: "d2" }, "a"));
  assert.ok(reaches(without, "decide", "d2", null, "p"));
});

test("a line selected by identity survives reordering and a line inserted ahead of it", () => {
  const acts = { r1: replied(6, 60), r2: replied(8, 40) };
  const cursor: ViewCursor = { key: "line:r2", anchor: "r2" };
  const before = queueModel(overviewOf(["r1", "r2"], {}, acts), []);
  const after = queueModel(overviewOf(["r0", "r2", "r1"], {}, { ...acts, r0: replied(5, 90) }), []);
  assert.notDeepEqual(after.review.map((item) => item.key), before.review.map((item) => item.key));
  assert.deepEqual(entryTarget(after, "review", "r2", cursor), { kind: "line", key: "line:r2", threadId: "r2" });
  assert.equal(activeEntry(after, "review", "r2", cursor), "line:r2");
});
