// The page's use of the queue's views: the keys that show them, where Tab
// goes in each, what each control counts, why an entry waits, and the saves
// Explore lists. Navigation here is modelled with the page's own functions
// and the real key reader; nothing is pressed in a browser.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ask } from "../src/asks/ask.ts";
import type { BriefMark } from "../src/briefs/review.ts";
import { KEY_MAP, KeyReader } from "../src/keys.ts";
import { withPlace } from "../src/place/place.ts";
import { type NoticeRef, type QueueModel, type Save, pageNotices, queueModel, viewKeys } from "../src/queue.ts";
import {
  activeEntry,
  addSave,
  disputeHidden,
  parseSaves,
  readSaves,
  reasonsOf,
  removeSave,
  saveOf,
  savesKey,
  tabTarget,
  threadOfEntry,
  viewCount,
  viewOfKey,
  writeSaves,
} from "../src/queue-page.ts";
import { type Activity, type OutsideFlag, type ThreadFacts, derive } from "../src/state.ts";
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
const brief = (more: Partial<BriefMark>): BriefMark =>
  ({ version: 1, state: "checked", contradicted: 0, notEstablished: 0, judgementCalls: 0, at: NOW - 40 * MINUTE, read: false, ...more }) as BriefMark;
const flag = (id: string): OutsideFlag => ({ id, text: "approved outside cow: run: make", at: NOW - 33 * MINUTE });

interface Spec {
  threads: ThreadFacts[];
  acts?: Record<string, Activity>;
  asks?: Record<string, Ask[]>;
  outside?: Record<string, OutsideFlag[]>;
  briefs?: Record<string, BriefMark>;
}

function overviewOf(spec: Spec) {
  return buildOverview(
    spec.threads,
    "main",
    (t) =>
      withPlace(
        derive(t, spec.acts?.[t.id], NOW, null, null, null, { project: false, main: t.id === "main", seenSeq: null }, { asks: spec.asks?.[t.id] ?? [], brief: spec.briefs?.[t.id] ?? null, outside: spec.outside?.[t.id] }),
        undefined,
        t.archivedAt !== null,
      ),
    NOW,
    { note: () => null, todos: () => [], marked: (id) => id === "main" },
  );
}

const base = (...ids: string[]): ThreadFacts[] => [thread({ id: "main" }), ...ids.map((id) => thread({ id, parentThreadId: "main" }))];

/**
 * One mixed queue, the same for every comparison: an ask, a reply, a dispute
 * behind an acknowledgement with a reply, an acknowledgement alone, two
 * notices that are decisions and two that are only to acknowledge.
 */
const MIXED: Spec = {
  threads: base("asker", "replier", "mixed", "ack"),
  acts: { replier: replied(8, 70), mixed: replied(10, 50) },
  asks: { asker: [ask("ask_1", "asker", 90), ask("ask_2", "asker", 20)] },
  outside: { mixed: [flag("flag_m")], ack: [flag("flag_a")] },
  briefs: { mixed: brief({ contradicted: 2 }) },
};
const MIXED_NOTICES: NoticeRef[] = pageNotices({
  usage: [{ id: "use_1" }],
  watch: [{ id: "watch_1", threadId: "asker" }],
  workspace: [{ folder: "/work/one" }],
  capability: [{ id: "note_1", threadId: null }],
});

function mixed(saves: readonly Save[] = []) {
  const overview = overviewOf(MIXED);
  return { overview, model: queueModel(overview, MIXED_NOTICES, saves) };
}

// Keys.

test("0, D, R and E show the views, S saves; they meant nothing before, and every other key means what it did", () => {
  const reader = new KeyReader();
  const read = (key: string, shift = false) => reader.read(key, shift, 0);
  assert.deepEqual(read("0"), { kind: "view", view: "all" });
  assert.deepEqual(read("D"), { kind: "view", view: "decide" });
  assert.deepEqual(read("R"), { kind: "view", view: "review" });
  assert.deepEqual(read("E"), { kind: "view", view: "explore" });
  assert.deepEqual(read("S"), { kind: "save" });
  assert.deepEqual(read("Tab"), { kind: "ask", by: 1 });
  assert.deepEqual(read("Tab", true), { kind: "ask", by: -1 });
  assert.deepEqual(read("1"), { kind: "ask-number", number: 1 });
  assert.deepEqual(read("9"), { kind: "ask-number", number: 9 });
  assert.deepEqual(read("d"), null);
  assert.deepEqual(read("s"), null);
  for (const [key, kind] of [["a", "verb"], ["b", "verb"], [" ", "seen"], ["Enter", "open"], ["Escape", "back"], ["e", "verb"], ["r", "verb"], ["u", "undo"], ["/", "filter"], ["C", "caps"], ["W", "workspaces"], ["L", "ledger"]] as const)
    assert.equal(read(key)?.kind, kind, key);
  assert.equal(viewOfKey("D"), "decide");
  assert.equal(viewOfKey("0"), "all");
  assert.equal(viewOfKey("x"), null);
  for (const key of ["0", "D", "R", "E", "S", "Tab in a view"]) assert.ok(KEY_MAP.some((entry) => entry.keys === key), key);
});

// Tab in a view.

test("Tab in Decide visits only its entries, notices included, round both ends; a line's entry moves the tree's cursor, a notice's does not", () => {
  const { model } = mixed();
  const decide = viewKeys(model, "decide");
  assert.deepEqual(decide, ["notice:watch:watch_1", "notice:workspace:/work/one", "line:asker", "line:mixed"]);
  const first = tabTarget(model, "decide", null, 1)!;
  assert.deepEqual(first, { key: "notice:watch:watch_1", threadId: null });
  assert.deepEqual(tabTarget(model, "decide", null, -1), { key: "line:mixed", threadId: "mixed" });
  assert.deepEqual(tabTarget(model, "decide", "line:mixed", 1), { key: "notice:watch:watch_1", threadId: null });
  assert.deepEqual(tabTarget(model, "decide", "notice:workspace:/work/one", 1), { key: "line:asker", threadId: "asker" });
  assert.deepEqual(tabTarget(model, "decide", "line:asker", -1), { key: "notice:workspace:/work/one", threadId: null });
  assert.equal(threadOfEntry(model, "notice:watch:watch_1"), null);
});

test("the entry that is current: a notice while the tree's cursor stays where it was, else the selected thread's entry when the view lists it", () => {
  const { model } = mixed();
  assert.equal(activeEntry(model, "decide", "asker", null), "line:asker");
  assert.equal(activeEntry(model, "decide", "replier", null), null);
  assert.equal(activeEntry(model, "review", "replier", null), "line:replier");
  const onNotice = { key: "notice:workspace:/work/one", anchor: "replier" };
  assert.equal(activeEntry(model, "decide", "replier", onNotice), "notice:workspace:/work/one");
  // Moving the tree's cursor lets the notice go.
  assert.equal(activeEntry(model, "decide", "asker", onNotice), "line:asker");
  // A notice of another view is not current here.
  assert.equal(activeEntry(model, "review", "replier", onNotice), "line:replier");
});

test("after a refresh: the same entry while it is listed; when it was resolved, Tab goes to the one that took its place", () => {
  const before = mixed().model;
  // The ask is answered: asker leaves Decide.
  const answered = overviewOf({ ...MIXED, asks: {} });
  const after = queueModel(answered, MIXED_NOTICES);
  assert.ok(!viewKeys(after, "decide").includes("line:asker"));
  assert.equal(activeEntry(after, "decide", "asker", null), null);
  assert.deepEqual(tabTarget(after, "decide", null, 1, { key: "line:asker", model: before }), { key: "line:mixed", threadId: "mixed" });
  // Still listed, but the cursor moved off the view: Tab goes on from where it was.
  assert.deepEqual(tabTarget(before, "decide", null, 1, { key: "line:asker", model: before }), { key: "line:mixed", threadId: "mixed" });
  // A new entry added ahead does not move a selection held by identity.
  const more = queueModel(overviewOf(MIXED), [...MIXED_NOTICES, ...pageNotices({ key: [{ fingerprint: "fp_new" }] })]);
  assert.equal(activeEntry(more, "decide", "mixed", null), "line:mixed");
});

test("an empty view has nowhere for Tab to go", () => {
  const model = queueModel(overviewOf({ threads: base("quiet") }), []);
  assert.equal(tabTarget(model, "decide", null, 1), null);
  assert.equal(tabTarget(model, "explore", null, 1), null);
});

// Why an entry waits.

test("a dispute behind an acknowledgement and a reply: every reason, decisions first, and a route to the brief of its own", () => {
  const { model } = mixed();
  const item = model.decide.find((each) => each.key === "line:mixed")!;
  assert.ok(disputeHidden(item));
  const reasons = reasonsOf(item);
  assert.deepEqual(reasons.map((reason) => reason.text), ["its brief has disputes you have not read", "decided outside cow", "a reply waits behind the rest"]);
  assert.match(reasons[0]!.keys, /^b /);
  const asker = model.decide.find((each) => each.key === "line:asker")!;
  assert.deepEqual(reasonsOf(asker).map((reason) => reason.text), ["2 asks wait for your answer"]);
  assert.ok(!disputeHidden(asker));
  const workspace = model.decide.find((each) => each.key === "notice:workspace:/work/one")!;
  assert.match(reasonsOf(workspace)[0]!.keys, /reader/);
  // An acknowledgement alone is Review, and says Space acknowledges it.
  const ack = model.review.find((each) => each.key === "line:ack")!;
  assert.deepEqual(reasonsOf(ack), [{ text: "decided outside cow", keys: "␣ acknowledges" }]);
});

// Counts.

test("each control counts its view; Review's quiet unread lines are counted apart, so a Review with only those never reads 0", () => {
  const { model } = mixed();
  assert.equal(viewCount(model, "all").count, "8");
  assert.equal(viewCount(model, "decide").count, "4");
  assert.equal(viewCount(model, "review").count, "4");
  assert.equal(viewCount(model, "explore").count, "0");
  const quiet = (waiting: number, unread: number) =>
    ({ ...model, counts: { ...model.counts, review: waiting }, review: [...Array.from({ length: waiting }, () => ({ demands: true })), ...Array.from({ length: unread }, () => ({ demands: false }))] }) as unknown as QueueModel;
  assert.equal(viewCount(quiet(0, 3), "review").count, "3 unread");
  assert.equal(viewCount(quiet(2, 3), "review").count, "2 +3");
  assert.match(viewCount(quiet(2, 3), "review").title, /asking nothing/);
});

// Saves.

test("a save needs a reason; one per thread; taking it off leaves the rest", () => {
  assert.match(addSave([], "asker", "   ", NOW).error ?? "", /reason/);
  assert.deepEqual(addSave([], "asker", "   ", NOW).saves, []);
  const one = addSave([], "asker", "  compare with the other approach ", NOW);
  assert.equal(one.error, null);
  assert.deepEqual(one.saves, [{ id: "thread:asker", reason: "compare with the other approach", link: { kind: "thread", threadId: "asker" }, savedAt: NOW }]);
  const again = addSave(addSave(one.saves, "ack", "later", NOW).saves, "asker", "a new reason", NOW + 1).saves;
  assert.deepEqual(again.map((save) => [save.id, save.reason]), [["thread:ack", "later"], ["thread:asker", "a new reason"]]);
  assert.equal(saveOf(again, "asker")?.reason, "a new reason");
  assert.deepEqual(removeSave(again, "thread:asker").map((save) => save.id), ["thread:ack"]);
});

test("what is stored is read back only as saves of threads with a reason: a link elsewhere, a blank reason or anything malformed is dropped", () => {
  assert.deepEqual(parseSaves(null), []);
  assert.deepEqual(parseSaves("not json"), []);
  assert.deepEqual(parseSaves('{"id":1}'), []);
  const stored = JSON.stringify([
    { id: "thread:a", reason: "keep", link: { kind: "thread", threadId: "a" }, savedAt: 5 },
    { id: "u", reason: "elsewhere", link: { kind: "url", url: "https://example.com" }, savedAt: 5 },
    { id: "thread:b", reason: " ", link: { kind: "thread", threadId: "b" }, savedAt: 5 },
    { id: "thread:c", reason: "no link" },
    null,
  ]);
  assert.deepEqual(parseSaves(stored), [{ id: "thread:a", reason: "keep", link: { kind: "thread", threadId: "a" }, savedAt: 5 }]);
});

test("saves are kept per project, and unavailable storage is said, not thrown", () => {
  const items = new Map<string, string>();
  const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
  const saves = addSave([], "asker", "later", NOW).saves;
  assert.equal(writeSaves(storage, "proj_a", saves), null);
  assert.deepEqual(readSaves(storage, "proj_a"), { saves, error: null });
  assert.deepEqual(readSaves(storage, "proj_b"), { saves: [], error: null });
  assert.notEqual(savesKey("proj_a"), savesKey("proj_b"));
  assert.match(readSaves(null, "proj_a").error ?? "", /reloaded/);
  assert.match(writeSaves(null, "proj_a", saves) ?? "", /reloaded/);
  const broken = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("full");
    },
  };
  assert.deepEqual(readSaves(broken, "proj_a").saves, []);
  assert.match(readSaves(broken, "proj_a").error ?? "", /could not be read/);
  assert.match(writeSaves(broken, "proj_a", saves) ?? "", /could not be stored/);
});

test("Explore is empty until a save; a save changes nothing in the other views, and a save of a missing thread is still listed to take off", () => {
  const plain = mixed().model;
  assert.deepEqual(plain.explore, []);
  const saves = addSave(addSave([], "replier", "read the long reply properly", NOW).saves, "gone", "it was interesting", NOW).saves;
  const saved = mixed(saves).model;
  assert.deepEqual(viewKeys(saved, "explore"), ["save:thread:replier", "save:thread:gone"]);
  for (const view of ["all", "decide", "review"] as const) assert.deepEqual(viewKeys(saved, view), viewKeys(plain, view), view);
  assert.deepEqual(saved.counts.decide, plain.counts.decide);
  assert.equal(saved.explore[0]!.queued, "line:replier");
  const listed = (id: string) => id !== "gone";
  assert.deepEqual(tabTarget(saved, "explore", null, 1, null, listed), { key: "save:thread:replier", threadId: "replier" });
  assert.deepEqual(tabTarget(saved, "explore", "save:thread:replier", 1, null, listed), { key: "save:thread:gone", threadId: null });
  assert.equal(activeEntry(saved, "explore", "replier", null), "save:thread:replier");
});

// The original queue against the views, on the same mixed input.

/** The original Tab, as the page still does it in All: round the numbered lines, notices never. */
function originalTab(queue: readonly string[], at: string | null, by: 1 | -1): string | null {
  const count = queue.length;
  if (count === 0) return null;
  const index = at === null ? -1 : queue.indexOf(at);
  return index < 0 ? queue[by > 0 ? 0 : count - 1]! : queue[(index + by + count) % count]!;
}

test("modelled: visiting every decision by keyboard, from no selection, in the original queue and in Decide", () => {
  const { overview, model } = mixed();
  const reader = new KeyReader();
  const decisions = viewKeys(model, "decide");

  // Original: Tab goes round the numbered lines; notices are reached only by f or a click.
  const queue = overview.queue.map((line) => `line:${line.thread.id}`);
  const seenOriginal = new Set<string>();
  let at: string | null = null;
  let originalKeys = 0;
  while (decisions.some((key) => key.startsWith("line:") && !seenOriginal.has(key))) {
    const command = reader.read("Tab", false, 0);
    assert.deepEqual(command, { kind: "ask", by: 1 });
    originalKeys++;
    at = originalTab(queue, at, 1);
    seenOriginal.add(at!);
  }
  const missedOriginal = decisions.filter((key) => !seenOriginal.has(key));

  // Views: D, then Tab through Decide.
  assert.deepEqual(reader.read("D", false, 0), { kind: "view", view: "decide" });
  let newKeys = 1;
  let active: string | null = null;
  const seenNew = new Set<string>();
  for (let i = 0; i < decisions.length; i++) {
    const command = reader.read("Tab", false, 0)!;
    assert.equal(command.kind, "ask");
    newKeys++;
    active = tabTarget(model, "decide", active, 1)!.key;
    seenNew.add(active);
  }
  const missedNew = decisions.filter((key) => !seenNew.has(key));

  // Same input: 4 decisions. The original passes a line that is only a reply on the way and never reaches the notices.
  assert.deepEqual({ decisions: decisions.length, originalKeys, missedOriginal, newKeys, missedNew }, {
    decisions: 4,
    originalKeys: queue.indexOf("line:mixed") + 1,
    missedOriginal: ["notice:watch:watch_1", "notice:workspace:/work/one"],
    newKeys: 5,
    missedNew: [],
  });
  // Every Tab in Decide landed on a decision; nothing in Review was passed.
  assert.ok([...seenNew].every((key) => decisions.includes(key)));
  // All still goes round exactly the numbered queue, in its order.
  assert.deepEqual(viewKeys(model, "all").filter((key) => key.startsWith("line:")), queue);
});
