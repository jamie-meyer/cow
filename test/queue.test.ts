// The queue's views, Decide, Review and Explore beside All, replayed on
// overviews built the way the page builds them: derive, then withPlace, then
// buildOverview. What is modelled here is the data the page will call; the
// keys that move a selection are modelled by `step`, not pressed.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ask } from "../src/asks/ask.ts";
import type { AutomationRecord, AutomationsRead } from "../src/automations.ts";
import type { BriefMark } from "../src/briefs/review.ts";
import { parkNow } from "../src/park.ts";
import { type PlaceMark, type PlaceOffer, type PlaceRecord, withPlace } from "../src/place/place.ts";
import {
  type NoticeRef,
  type QueueItem,
  type Save,
  coverage,
  itemOf,
  lineCauses,
  pageNotices,
  queueModel,
  reselect,
  step,
  viewKeys,
} from "../src/queue.ts";
import type { Refusal } from "../src/refusal.ts";
import type { KeepNote, ParkRecord, WaitNote } from "../src/shared.ts";
import { type Activity, type Derived, type OutsideFlag, type ThreadFacts, derive } from "../src/state.ts";
import { buildOverview } from "../src/tree.ts";
import { DAY, HOUR, MINUTE, NOW, activity, thread } from "./fixtures.ts";

const ask = (id: string, threadId: string, minutesAgo: number, capability: Ask["capability"] = null): Ask =>
  ({ id, threadId, askedBy: threadId, question: "Which one?", status: "open", createdAt: NOW - minutesAgo * MINUTE, capability }) as unknown as Ask;
/** A finished turn the person started, ending in a reply at `seq`, not seen. */
const replied = (seq: number, minutesAgo: number, more: Partial<Activity> = {}): Activity =>
  activity({
    output: "done, see above",
    turn: { phase: "completed", at: NOW - minutesAgo * MINUTE, failed: false },
    replies: { last: { seq, at: NOW - minutesAgo * MINUTE }, toPerson: { seq, at: NOW - minutesAgo * MINUTE }, personSpokeSeq: seq - 2 },
    ...more,
  });
const refusal = (id: string): Refusal => ({ id, kind: "command", what: "git push", cwd: null, change: null, diff: null, why: "not allowed", at: NOW - 30 * MINUTE, seq: 4 });
const record = (threadId: string, beforeId: string, state: PlaceRecord["state"]): PlaceRecord =>
  ({ threadId, beforeId, projectId: "proj_test", role: "main", at: NOW - HOUR, by: "key", done: [], moved: [], marked: false, failed: state === "partial" ? { step: "children", error: "bb refused" } : null, state, notes: [], was: {} }) as unknown as PlaceRecord;
const offer = (threadId: string, beforeId: string): PlaceOffer => ({ threadId, beforeId, beforeTitle: "the old main", projectId: "proj_test", role: "main", byPerson: true, at: NOW - 20 * MINUTE, answer: null });
const disputed: BriefMark = { version: 1, state: "checked", contradicted: 2, notEstablished: 0, judgementCalls: 0, at: NOW - 40 * MINUTE, read: false } as BriefMark;

interface Spec {
  threads: ThreadFacts[];
  acts?: Record<string, Activity>;
  asks?: Record<string, Ask[]>;
  parks?: Record<string, ParkRecord>;
  keeps?: Record<string, KeepNote>;
  waits?: Record<string, WaitNote>;
  outside?: Record<string, OutsideFlag[]>;
  briefs?: Record<string, BriefMark>;
  marks?: Record<string, PlaceMark>;
  projects?: string[];
  seen?: Record<string, number>;
  beside?: string[];
  automations?: AutomationsRead;
  /** Replaces what derive says, for a line no rule here knows. */
  override?: Record<string, Derived>;
}

/** An overview built as the page builds it. */
function overviewOf(spec: Spec) {
  const projects = new Set(["main", ...(spec.projects ?? [])]);
  return buildOverview(
    spec.threads,
    "main",
    (t) =>
      spec.override?.[t.id] ??
      withPlace(
        derive(
          t,
          spec.acts?.[t.id],
          NOW,
          t.id === "main" ? null : spec.parks?.[t.id],
          null,
          null,
          { project: projects.has(t.id), main: t.id === "main", seenSeq: spec.seen?.[t.id] ?? null },
          { asks: spec.asks?.[t.id] ?? [], brief: spec.briefs?.[t.id] ?? null, outside: spec.outside?.[t.id] },
          spec.waits?.[t.id],
          t.id === "main" ? null : spec.keeps?.[t.id],
        ),
        spec.marks?.[t.id],
        t.archivedAt !== null,
      ),
    NOW,
    { note: () => null, todos: () => [], marked: (id) => projects.has(id), beside: spec.beside, automations: spec.automations },
  );
}

const keys = (items: readonly { key: string }[]) => items.map((item) => item.key);
const find = (items: readonly QueueItem[], id: string): QueueItem => {
  const item = items.find((each) => each.threadId === id && each.line !== null);
  assert.ok(item, `no item for ${id}`);
  return item;
};
const kinds = (item: QueueItem) => item.causes.map((cause) => cause.kind);

function automation(id: string): AutomationRecord {
  return {
    id, projectId: "proj_test", projectName: "test", name: id, enabled: true, trigger: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" }, mode: "agent",
    targetThreadId: null, nextRunAt: NOW + HOUR, lastRunAt: NOW - HOUR, runCount: 1, lastRunStatus: "succeeded", lastRunThreadId: "run1", lastError: null,
  } as AutomationRecord;
}

/** One page with a bit of everything: the replay most tests read. */
function busyPage(): Spec {
  return {
    threads: [
      thread({ id: "main", createdAt: 1 }),
      // One decision thread with two asks, and a reply to the person under them.
      thread({ id: "decider", parentThreadId: "main", createdAt: 2 }),
      // Two routine replies on other threads.
      thread({ id: "rev1", parentThreadId: "main", createdAt: 3 }),
      thread({ id: "rev2", parentThreadId: "main", createdAt: 4 }),
      thread({ id: "blocked", parentThreadId: "main", createdAt: 5 }),
      thread({ id: "disputed", parentThreadId: "main", createdAt: 6 }),
      thread({ id: "broken", parentThreadId: "main", createdAt: 7 }),
      thread({ id: "bbask", parentThreadId: "main", hasPendingInteraction: true, createdAt: 8 }),
      thread({ id: "acked", parentThreadId: "main", createdAt: 9 }),
      // Parked with an ask two levels under it; kept with an ask under it.
      thread({ id: "shelf", parentThreadId: "main", createdAt: 10 }),
      thread({ id: "shelfkid", parentThreadId: "shelf", createdAt: 11 }),
      thread({ id: "shelfgrandkid", parentThreadId: "shelfkid", createdAt: 12 }),
      thread({ id: "keeper", parentThreadId: "main", createdAt: 13 }),
      thread({ id: "keepkid", parentThreadId: "keeper", createdAt: 14 }),
      // A project at rest with an unread reply, and a finished worker with one: outside the queue.
      thread({ id: "quietproj", parentThreadId: "main", createdAt: 15 }),
      thread({ id: "quietkid", parentThreadId: "quietproj", status: "active", createdAt: 16 }),
      thread({ id: "settled", parentThreadId: "main", createdAt: 17 }),
      // A Main replaced by a handoff, with an unread reply of bb's own record; its successor's move stopped part-way.
      thread({ id: "prev", title: "the old main (previous)", lastReadAt: NOW - 3 * HOUR, latestAttentionAt: NOW - 25 * MINUTE, createdAt: 18 }),
      thread({ id: "succ", parentThreadId: "main", createdAt: 19 }),
      // A new thread offered to take a place.
      thread({ id: "offered", createdAt: 20 }),
      // Parked so long ago that it is back.
      thread({ id: "stale", parentThreadId: "main", createdAt: 21 }),
      // A run of an automation that asks.
      thread({ id: "run1", originPluginId: "automations", createdAt: 22 }),
    ],
    acts: {
      decider: replied(10, 50),
      rev1: replied(5, 45),
      rev2: replied(7, 35),
      blocked: activity({ output: "tried", refusals: [refusal("call_1")] }),
      disputed: activity({ output: "finished", turn: { phase: "completed", at: NOW - 40 * MINUTE, failed: false } }),
      broken: activity({ turn: { phase: "completed", at: NOW - 55 * MINUTE, failed: true } }),
      bbask: activity({ ask: { kind: "permission", text: "may it run the build?", at: NOW - 15 * MINUTE } }),
      acked: activity({ output: "carried on", turn: { phase: "completed", at: NOW - 3 * HOUR, failed: false } }),
      quietproj: replied(3, 90, { replies: { last: { seq: 3, at: NOW - 90 * MINUTE }, toPerson: null, personSpokeSeq: null } }),
      settled: replied(8, 70, { replies: { last: { seq: 8, at: NOW - 70 * MINUTE }, toPerson: null, personSpokeSeq: null } }),
    },
    asks: {
      decider: [ask("ask_d1", "decider", 60), ask("ask_d2", "decider", 30)],
      shelfgrandkid: [ask("ask_nested", "shelfgrandkid", 25)],
      keepkid: [ask("ask_kept", "keepkid", 22, { kind: "dir", rule: "/srv/data" })],
      run1: [ask("ask_run", "run1", 12)],
    },
    parks: { shelf: parkNow("later", { kind: "none" }, NOW - HOUR), stale: parkNow("someday", { kind: "none" }, NOW - 29 * DAY) },
    keeps: { keeper: { at: NOW - 2 * HOUR, words: "keep for reference" } as KeepNote },
    outside: { acked: [{ id: "flag_1", text: "approved outside cow: run: make", at: NOW - 33 * MINUTE }] },
    briefs: { disputed },
    marks: { prev: { kind: "taken", record: record("main", "prev", "done") }, succ: { kind: "took", record: record("succ", "x", "partial") }, offered: { kind: "offer", offer: offer("offered", "main") } },
    projects: ["quietproj"],
    beside: ["prev", "offered"],
    automations: { available: true, automations: [{ automation: automation("auto_a"), runs: [{ id: "arun_1", threadId: "run1", status: "succeeded", skipReason: null, error: null, output: null, exitCode: 0, scheduledFor: NOW - HOUR, startedAt: NOW - HOUR, finishedAt: NOW - HOUR + MINUTE }], moreRuns: false }] } as unknown as AutomationsRead,
  };
}

const NOTICES: NoticeRef[] = pageNotices({
  usage: [{ id: "usage_week" }],
  watch: [{ id: "watch_1", threadId: "rev1" }],
  workspace: [{ folder: "/work/app" }],
  held: [{ id: "held_1" }],
  trace: [{ id: "trace_1", threadId: "rev2" }],
  key: [{ fingerprint: "SHA256:abc" }],
  capability: [{ id: "cap_1", threadId: null }],
});

test("an empty queue: every view is empty, and a selection has nowhere to go", () => {
  const overview = overviewOf({ threads: [thread({ id: "main" })] });
  const model = queueModel(overview);
  assert.deepEqual([model.all.length, model.decide.length, model.review.length, model.explore.length], [0, 0, 0, 0]);
  assert.deepEqual(model.counts, { all: 0, decide: 0, review: 0, explore: 0 });
  assert.equal(step(model, "decide", null, 1), null);
  assert.equal(reselect(null, model, "all", "line:gone"), null);
});

test("All is the original queue, notices first as the page lists them, then every numbered line in its order", () => {
  const overview = overviewOf(busyPage());
  const model = queueModel(overview, NOTICES);
  assert.deepEqual(keys(model.all), [...NOTICES.map((n) => `notice:${n.source}:${n.id}`), ...overview.queue.map((line) => `line:${line.thread.id}`)]);
  // The lines are the overview's own objects, numbered as the original numbers them.
  model.all.filter((item) => item.line).forEach((item, index) => {
    assert.equal(item.line, overview.queue[index]);
    assert.equal(item.queueNumber, index + 1);
  });
  assert.equal(model.counts.all, NOTICES.length + overview.queue.length);
});

test("each item of the queue is in exactly one of Decide and Review, each keeps queue order, and nothing else is listed in Decide", () => {
  const overview = overviewOf(busyPage());
  const model = queueModel(overview, NOTICES);
  const demanded = model.review.filter((item) => item.demands);
  assert.deepEqual(new Set([...keys(model.decide), ...keys(demanded)]), new Set(keys(model.all)));
  assert.equal(model.decide.length + demanded.length, model.all.length);
  const order = keys(model.all);
  for (const view of [model.decide, demanded]) {
    const at = keys(view).map((key) => order.indexOf(key));
    assert.deepEqual(at, [...at].sort((a, b) => a - b));
  }
});

test("one decision thread with two asks, and two routine replies on others: one Decide item, two Review items", () => {
  const model = queueModel(overviewOf(busyPage()));
  const decider = find(model.decide, "decider");
  assert.deepEqual(decider.askIds, ["ask_d1", "ask_d2"]);
  assert.deepEqual(kinds(decider), ["ask", "ask", "reply"]);
  // The reply under the asks is offered while they wait, and marked as held behind them.
  assert.deepEqual(decider.reply, { seq: 10, held: true });
  assert.deepEqual(find(model.review, "rev1").reply, { seq: 5, held: false });
  assert.deepEqual(find(model.review, "rev2").reply, { seq: 7, held: false });
  assert.deepEqual(kinds(find(model.review, "rev1")), ["reply"]);
  assert.ok(!model.review.some((item) => item.threadId === "decider"), "a mixed thread is not listed twice");
});

test("the line itself is unchanged by the held reply: it still shows its oldest ask, and its reply waits behind it", () => {
  const overview = overviewOf(busyPage());
  const line = overview.queue.find((each) => each.thread.id === "decider")!;
  assert.equal(line.derived.state, "wants");
  assert.equal(line.derived.reply, undefined);
  assert.deepEqual(line.derived.replyHeld, { seq: 10 });
  assert.match(line.derived.doing, /^asks you: Which one\? \(and 1 more\)/);
});

test("every kind of cause is sorted by its structured fact", () => {
  const model = queueModel(overviewOf(busyPage()), NOTICES);
  const expect: Record<string, [string, string[]]> = {
    blocked: ["decide", ["blocked"]],
    disputed: ["decide", ["brief"]],
    broken: ["decide", ["failed"]],
    bbask: ["decide", ["request"]],
    acked: ["review", ["outside"]],
    shelfgrandkid: ["decide", ["ask"]],
    keepkid: ["decide", ["capability"]],
    succ: ["decide", ["partial-move"]],
    offered: ["decide", ["offer"]],
    stale: ["decide", ["park-due"]],
    run1: ["decide", ["ask"]],
    prev: ["review", ["unread"]],
  };
  for (const [id, [view, causes]] of Object.entries(expect)) {
    const item = find(model.all, id);
    assert.equal(item.view, view, id);
    assert.deepEqual(kinds(item), causes, id);
  }
});

test("asks set aside under a parked or kept thread keep their owner, and what they are under", () => {
  const model = queueModel(overviewOf(busyPage()));
  const nested = find(model.decide, "shelfgrandkid");
  assert.deepEqual(nested.owner, { threadId: "shelfgrandkid", aside: { id: "shelf", title: "shelf", state: "parked" }, run: null });
  assert.deepEqual(find(model.decide, "keepkid").owner.aside, { id: "keeper", title: "keeper", state: "kept" });
  assert.equal(find(model.decide, "run1").owner.run, "automation:auto_a");
  // The parked and kept threads themselves ask nothing: they are not listed.
  assert.ok(!model.all.some((item) => item.threadId === "shelf" || item.threadId === "keeper"));
});

test("a handoff that is done is no decision: the thread before is in Review for its unread reply alone", () => {
  const model = queueModel(overviewOf(busyPage()));
  const prev = find(model.review, "prev");
  assert.deepEqual(kinds(prev), ["unread"]);
  assert.ok(!model.decide.some((item) => item.threadId === "prev"));
  // Read, it leaves the queue: the mark of a done handoff keeps nothing there.
  const spec = busyPage();
  spec.threads = spec.threads.map((t) => (t.id === "prev" ? { ...t, lastReadAt: NOW } : t));
  assert.ok(!queueModel(overviewOf(spec)).all.some((item) => item.threadId === "prev"));
});

test("notices above the numbered list keep their place in All and are sorted by their source", () => {
  const model = queueModel(overviewOf(busyPage()), NOTICES);
  const decide = model.decide.filter((item) => item.notice).map((item) => item.notice!.source);
  const review = model.review.filter((item) => item.notice).map((item) => item.notice!.source);
  assert.deepEqual(decide, ["watch", "workspace", "held", "key"]);
  assert.deepEqual(review, ["usage", "trace", "capability"]);
  assert.equal(itemOf(model, "notice:trace:trace_1")!.owner.threadId, "rev2");
});

test("an unknown action kind is a decision: a notice from a source not known here, and a line in the queue for no known reason", () => {
  const strange = { source: "novel" as never, id: "n1", threadId: null };
  const spec: Spec = {
    threads: [thread({ id: "main" }), thread({ id: "odd", parentThreadId: "main" })],
    override: { odd: { state: "wants", since: NOW - HOUR, doing: "something new", next: "", waitingOnYou: true } },
  };
  const model = queueModel(overviewOf(spec), [strange]);
  assert.deepEqual(keys(model.decide), ["notice:novel:n1", "line:odd"]);
  assert.deepEqual(kinds(find(model.decide, "odd")), ["unknown"]);
  // Its words say nothing to the sort: a line whose words read as a reply is still a decision.
  const worded = queueModel(overviewOf({ ...spec, override: { odd: { ...spec.override!.odd!, doing: "replied to you: all good", next: "read it: Enter, or Space once seen" } } }));
  assert.equal(find(worded.all, "odd").view, "decide");
});

test("a parentless thread's reply is told by bb's own read record, never by its words", () => {
  const spec: Spec = { threads: [thread({ id: "main" }), thread({ id: "loose", latestAttentionAt: NOW - 10 * MINUTE, lastReadAt: NOW - HOUR })], beside: ["loose"] };
  const model = queueModel(overviewOf(spec));
  assert.deepEqual(kinds(find(model.review, "loose")), ["unread"]);
  // The same facts, with words that read like a question: still a reply.
  const asking = queueModel(overviewOf({ ...spec, acts: { loose: activity({ output: "Should I deploy? please decide" }) } }));
  assert.deepEqual(kinds(find(asking.review, "loose")), ["unread"]);
});

test("an ask and a reply at once, resolved in stages: Decide until the last ask is answered, then Review, then gone once seen", () => {
  const base = busyPage();
  const stage = (asks: Ask[], seen?: number) => queueModel(overviewOf({ ...base, asks: { ...base.asks, decider: asks }, seen: seen === undefined ? {} : { decider: seen } }));
  const both = stage([ask("ask_d1", "decider", 60), ask("ask_d2", "decider", 30)]);
  const one = stage([ask("ask_d2", "decider", 30)]);
  const none = stage([]);
  const read = stage([], 10);
  assert.equal(find(both.all, "decider").view, "decide");
  assert.deepEqual(find(one.decide, "decider").askIds, ["ask_d2"]);
  assert.deepEqual(find(one.decide, "decider").reply, { seq: 10, held: true });
  assert.deepEqual(find(none.review, "decider").reply, { seq: 10, held: false });
  assert.ok(!none.decide.some((item) => item.threadId === "decider"));
  assert.ok(!read.all.some((item) => item.threadId === "decider"));
  // The selection follows the thread by identity from Decide's last ask into All, and falls to the next item once it is gone.
  assert.equal(reselect(both, none, "all", "line:decider"), "line:decider");
  const after = reselect(none, read, "all", "line:decider");
  assert.notEqual(after, "line:decider");
  assert.ok(viewKeys(read, "all").includes(after!));
});

test("a refused permission and an ask at once: one Decide item with both, and its asks", () => {
  const base = busyPage();
  const model = queueModel(overviewOf({ ...base, asks: { ...base.asks, blocked: [ask("ask_b", "blocked", 20)] } }));
  const item = find(model.decide, "blocked");
  assert.deepEqual(kinds(item), ["ask", "blocked"]);
  assert.deepEqual(item.askIds, ["ask_b"]);
});

test("a move that stopped part-way, then undone: Decide while partial, gone once undone or done", () => {
  const base = busyPage();
  const partial = queueModel(overviewOf(base));
  assert.deepEqual(kinds(find(partial.decide, "succ")), ["partial-move"]);
  for (const state of ["undone", "done"] as const) {
    // An undone record marks nothing: placeMarks leaves it out, as here.
    const { succ: _partial, ...others } = base.marks!;
    const marks: Record<string, PlaceMark> = state === "undone" ? others : { ...others, succ: { kind: "took", record: record("succ", "x", state) } };
    const model = queueModel(overviewOf({ ...base, marks }));
    assert.ok(!model.all.some((item) => item.threadId === "succ"), state);
  }
});

test("unread work outside the queue is offered in Review after what demands the person, once each, unnumbered and uncounted", () => {
  const overview = overviewOf(busyPage());
  const model = queueModel(overview, NOTICES);
  const quiet = model.review.filter((item) => !item.demands);
  assert.deepEqual(quiet.map((item) => item.threadId).sort(), ["quietproj", "settled"]);
  assert.ok(quiet.every((item) => item.queueNumber === null && item.view === "review" && kinds(item).join() === "unseen"));
  const firstQuiet = model.review.findIndex((item) => !item.demands);
  assert.ok(model.review.slice(firstQuiet).every((item) => !item.demands));
  assert.equal(model.counts.review, model.review.length - quiet.length);
  assert.equal(new Set(keys(model.review)).size, model.review.length);
  assert.ok(!model.all.some((item) => !item.demands));
  assert.equal(find(quiet, "quietproj").reply?.seq, 3);
});

test("the action coverage of Decide and Review matches the original queue on the same inputs, exactly once each", () => {
  const overview = overviewOf(busyPage());
  const model = queueModel(overview, NOTICES);
  const result = coverage(overview, NOTICES, model);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.twice, []);
  assert.deepEqual(result.extra, []);
  // What it compares, so a change in the fixture shows here.
  assert.equal(result.original.filter((ref) => ref.startsWith("ask:")).length, 5);
  assert.equal(result.original.filter((ref) => ref.startsWith("reply:")).length, 3);
  assert.equal(result.original.filter((ref) => ref.startsWith("outside:")).length, 1);
  assert.equal(result.original.filter((ref) => ref.startsWith("notice:")).length, NOTICES.length);
  assert.equal(result.original.filter((ref) => ref.startsWith("line:")).length, overview.queue.length);
});

test("an updated list: selection holds by identity through a refresh that reorders and drops items", () => {
  const base = busyPage();
  const before = queueModel(overviewOf(base));
  const selected = "line:rev2";
  // rev1 is read, and a new ask arrives on rev2: it moves to Decide.
  const after = queueModel(overviewOf({ ...base, seen: { rev1: 5 }, asks: { ...base.asks, rev2: [ask("ask_r2", "rev2", 1)] } }));
  assert.equal(reselect(before, after, "all", selected), selected);
  assert.equal(reselect(before, after, "decide", selected), selected);
  // In Review it is gone: the next item that was after it, and still is.
  const was = viewKeys(before, "review");
  const now = viewKeys(after, "review");
  assert.ok(!now.includes(selected));
  const expected = was.slice(was.indexOf(selected) + 1).find((key) => now.includes(key));
  assert.ok(expected !== undefined);
  assert.equal(reselect(before, after, "review", selected), expected);
});

test("modelled navigation steps within a view and stops at its ends", () => {
  const model = queueModel(overviewOf(busyPage()));
  const decide = viewKeys(model, "decide");
  assert.equal(step(model, "decide", null, 1), decide[0]);
  assert.equal(step(model, "decide", null, -1), decide.at(-1));
  assert.equal(step(model, "decide", decide[0]!, -1), decide[0]);
  assert.equal(step(model, "decide", decide[0]!, 1), decide[1]);
  assert.equal(step(model, "decide", decide.at(-1)!, 1), decide.at(-1));
});

test("Explore lists only explicit saves with a reason and a link, beside the queue and changing nothing in it", () => {
  const overview = overviewOf(busyPage());
  const plain = queueModel(overview, NOTICES);
  const saves: Save[] = [
    { id: "s1", reason: "a cleaner way to cache", link: { kind: "url", url: "https://example.com/caching" }, savedAt: NOW - HOUR },
    { id: "s2", reason: "follow up after the release", link: { kind: "thread", threadId: "decider" }, savedAt: NOW - 30 * MINUTE },
    { id: "s3", reason: "  ", link: { kind: "url", url: "https://example.com" }, savedAt: NOW },
    { id: "s4", reason: "no link", link: { kind: "url", url: "not a link" }, savedAt: NOW },
  ];
  const model = queueModel(overview, NOTICES, saves);
  assert.deepEqual(keys(model.explore), ["save:s1", "save:s2"]);
  assert.deepEqual(model.rejected.map((each) => [each.save.id, each.why]), [["s3", "it has no reason"], ["s4", "it has no link"]]);
  // A save of a thread in the queue links to its item, which stays where it was, with every action.
  assert.equal(model.explore[1]!.queued, "line:decider");
  assert.deepEqual(keys(model.all), keys(plain.all));
  assert.deepEqual(keys(model.decide), keys(plain.decide));
  assert.deepEqual(keys(model.review), keys(plain.review));
  assert.deepEqual(find(model.decide, "decider").askIds, ["ask_d1", "ask_d2"]);
  // Without saves, Explore is empty: nothing is suggested.
  assert.deepEqual(plain.explore, []);
});

test("building the views changes nothing: the overview's lines, numbers and order are as they were, and the views are frozen", () => {
  const overview = overviewOf(busyPage());
  const snapshot = JSON.stringify(overview);
  const model = queueModel(overview, NOTICES, [{ id: "s1", reason: "why", link: { kind: "thread", threadId: "rev1" }, savedAt: NOW }]);
  assert.equal(JSON.stringify(overview), snapshot);
  assert.ok(Object.isFrozen(model.all) && Object.isFrozen(model.decide) && Object.isFrozen(model.review) && Object.isFrozen(model.all[0]));
  assert.throws(() => (model.all as QueueItem[]).push(model.all[0]!));
});

test("lineCauses reads Main's own reply by cow's record, not bb's", () => {
  const spec: Spec = { threads: [thread({ id: "main", lastReadAt: null })], acts: { main: replied(4, 5) } };
  const overview = overviewOf(spec);
  assert.deepEqual(lineCauses(overview.main!, "main").map((cause) => cause.kind), ["reply"]);
  assert.deepEqual(kinds(find(queueModel(overview).review, "main")), ["reply"]);
});
