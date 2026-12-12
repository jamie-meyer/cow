// Mixed and unfamiliar lines in the queue's views: a dispute beside an
// acknowledgement, states and handoffs this model does not know, a notice
// source that shares a name with an inherited property. Each is built the
// way the page builds it (derive, then withPlace, then buildOverview), and
// where a fact is unfamiliar, the real derivation is changed in that fact
// alone. Positive controls hold the known paths where they were.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ask } from "../src/asks/ask.ts";
import type { AutomationRecord, AutomationsRead } from "../src/automations.ts";
import type { BriefMark } from "../src/briefs/review.ts";
import { type PlaceMark, type PlaceRecord, withPlace } from "../src/place/place.ts";
import { type NoticeRef, type QueueItem, type QueueModel, coverage, queueModel } from "../src/queue.ts";
import type { WaitNote } from "../src/shared.ts";
import { type Activity, type Derived, type OutsideFlag, type ThreadFacts, derive } from "../src/state.ts";
import { buildOverview } from "../src/tree.ts";
import { DAY, HOUR, MINUTE, NOW, activity, thread } from "./fixtures.ts";

const ask = (id: string, threadId: string, minutesAgo: number): Ask =>
  ({ id, threadId, askedBy: threadId, question: "Which one?", status: "open", createdAt: NOW - minutesAgo * MINUTE, capability: null }) as unknown as Ask;
/** A finished turn the person started, ending in a reply at `seq`, not seen. */
const replied = (seq: number, minutesAgo: number): Activity =>
  activity({
    output: "done, see above",
    turn: { phase: "completed", at: NOW - minutesAgo * MINUTE, failed: false },
    replies: { last: { seq, at: NOW - minutesAgo * MINUTE }, toPerson: { seq, at: NOW - minutesAgo * MINUTE }, personSpokeSeq: seq - 2 },
  });
const record = (threadId: string, beforeId: string, state: string): PlaceRecord =>
  ({ threadId, beforeId, projectId: "proj_test", role: "main", at: NOW - HOUR, by: "key", done: [], moved: [], marked: false, failed: state === "partial" ? { step: "children", error: "refused" } : null, state, notes: [], was: {} }) as unknown as PlaceRecord;
const brief = (more: Partial<BriefMark>): BriefMark =>
  ({ version: 1, state: "checked", contradicted: 0, notEstablished: 0, judgementCalls: 0, at: NOW - 40 * MINUTE, read: false, ...more }) as BriefMark;
const flag = (id: string): OutsideFlag => ({ id, text: "approved outside cow: run: make", at: NOW - 33 * MINUTE });

interface Spec {
  threads: ThreadFacts[];
  acts?: Record<string, Activity>;
  asks?: Record<string, Ask[]>;
  waits?: Record<string, WaitNote>;
  outside?: Record<string, OutsideFlag[]>;
  briefs?: Record<string, BriefMark>;
  marks?: Record<string, PlaceMark>;
  beside?: string[];
  automations?: AutomationsRead;
  /** Changes one fact of what the page derives, for a line with something this model does not know. */
  tweak?: Record<string, (derived: Derived) => Derived>;
}

function overviewOf(spec: Spec) {
  return buildOverview(
    spec.threads,
    "main",
    (t) => {
      const derived = withPlace(
        derive(t, spec.acts?.[t.id], NOW, null, null, null, { project: false, main: t.id === "main", seenSeq: null }, { asks: spec.asks?.[t.id] ?? [], brief: spec.briefs?.[t.id] ?? null, outside: spec.outside?.[t.id] }, spec.waits?.[t.id]),
        spec.marks?.[t.id],
        t.archivedAt !== null,
      );
      return spec.tweak?.[t.id]?.(derived) ?? derived;
    },
    NOW,
    { note: () => null, todos: () => [], marked: (id) => id === "main", beside: spec.beside, automations: spec.automations },
  );
}

const find = (items: readonly QueueItem[], id: string): QueueItem | undefined => items.find((each) => each.threadId === id && each.line !== null);
const kinds = (item: QueueItem | undefined) => item?.causes.map((cause) => cause.kind);

/** Every action of the original queue is offered once, in one view or the other, and each item is in exactly one. */
function whole(spec: Spec, notices: readonly NoticeRef[] = []): QueueModel {
  const overview = overviewOf(spec);
  const model = queueModel(overview, notices);
  const result = coverage(overview, notices, model);
  assert.deepEqual([result.missing, result.twice, result.extra], [[], [], []]);
  const demanded = model.review.filter((item) => item.demands);
  assert.equal(model.decide.length + demanded.length, model.all.length);
  assert.deepEqual(new Set([...model.decide, ...demanded].map((item) => item.key)), new Set(model.all.map((item) => item.key)));
  return model;
}

const base = (...ids: string[]): ThreadFacts[] => [thread({ id: "main" }), ...ids.map((id) => thread({ id, parentThreadId: "main" }))];

// 1. A dispute beside an acknowledgement.

test("an unread disputed brief beside an outside acknowledgement and a reply: Decide, with the acknowledgement and the reply kept", () => {
  const spec: Spec = { threads: base("mixed"), acts: { mixed: replied(10, 50) }, outside: { mixed: [flag("flag_m")] }, briefs: { mixed: brief({ contradicted: 2 }) } };
  const overview = overviewOf(spec);
  const line = overview.queue.find((each) => each.thread.id === "mixed")!;
  // The line shows the acknowledgement first, as before: the dispute is only in its brief.
  assert.equal(line.derived.briefWaits, undefined);
  assert.equal(line.derived.brief?.contradicted, 2);
  const model = whole(spec);
  const item = find(model.decide, "mixed");
  assert.ok(item, "in Decide");
  assert.deepEqual(kinds(item), ["brief", "outside", "reply"]);
  assert.ok(item.causes.some((cause) => cause.ref === "outside:flag_m"));
  assert.deepEqual(item.reply, { seq: 10, held: true });
  assert.ok(!find(model.review, "mixed"));
});

test("a brief that still carries earlier disputes, unread, beside an acknowledgement: Decide", () => {
  const model = whole({ threads: base("again"), outside: { again: [flag("flag_a")] }, briefs: { again: brief({ earlierDisputes: 1 } as Partial<BriefMark>) } });
  assert.deepEqual(kinds(find(model.decide, "again")), ["brief", "outside"]);
});

test("controls: an acknowledgement alone, and one beside a brief already read or with nothing disputed, stay in Review", () => {
  for (const briefs of [{}, { ack: brief({ contradicted: 2, read: true }) }, { ack: brief({}) }] as Record<string, BriefMark>[]) {
    const model = whole({ threads: base("ack"), outside: { ack: [flag("flag_1")] }, briefs });
    assert.deepEqual(kinds(find(model.review, "ack")), ["outside"], JSON.stringify(briefs));
  }
});

test("control: an acknowledgement with a reply under it is in Review, its reply held", () => {
  const model = whole({ threads: base("held"), acts: { held: replied(6, 20) }, outside: { held: [flag("flag_h")] } });
  const item = find(model.review, "held")!;
  assert.deepEqual(kinds(item), ["outside", "reply"]);
  assert.deepEqual(item.reply, { seq: 6, held: true });
});

test("control: a disputed brief shown on its own line is Decide, as before", () => {
  const model = whole({ threads: base("disputed"), acts: { disputed: activity({ output: "finished", turn: { phase: "completed", at: NOW - 40 * MINUTE, failed: false } }) }, briefs: { disputed: brief({ contradicted: 1 }) } });
  assert.deepEqual(kinds(find(model.decide, "disputed")), ["brief"]);
});

// 2–4. States and handoffs this model does not know.

test("a line with a reply and a state not known here: Decide, beside its reply", () => {
  const spec: Spec = { threads: base("novel"), acts: { novel: replied(4, 10) }, tweak: { novel: (d) => ({ ...d, state: "pondering" as never }) } };
  const model = whole(spec);
  const item = find(model.decide, "novel");
  assert.ok(item, "in Decide");
  assert.deepEqual(kinds(item), ["unknown", "reply"]);
  assert.ok(!item.causes.some((cause) => cause.kind === "outside"), "not an acknowledgement");
});

test("a line with a reply and a place of a kind not known here: Decide, beside its reply", () => {
  const strange = { kind: "swapped", record: record("odd", "x", "done") } as unknown as PlaceMark;
  const model = whole({ threads: base("odd"), acts: { odd: replied(4, 10) }, marks: { odd: strange } });
  assert.deepEqual(kinds(find(model.decide, "odd")), ["unknown", "reply"]);
});

test("a line with a reply that took a place, in a state not known here: Decide, beside its reply", () => {
  const model = whole({ threads: base("took"), acts: { took: replied(4, 10) }, marks: { took: { kind: "took", record: record("took", "x", "halfway") } } });
  assert.deepEqual(kinds(find(model.decide, "took")), ["unknown", "reply"]);
});

test("controls: a completed handoff is no decision on either side; a partial one is the decision of the thread that took the place", () => {
  const spec: Spec = {
    threads: [thread({ id: "main" }), thread({ id: "succ", parentThreadId: "main" }), thread({ id: "prev", lastReadAt: NOW - 3 * HOUR, latestAttentionAt: NOW - 25 * MINUTE })],
    acts: { succ: replied(4, 10) },
    marks: { succ: { kind: "took", record: record("succ", "prev", "done") }, prev: { kind: "taken", record: record("succ", "prev", "done") } },
    beside: ["prev"],
  };
  const done = whole(spec);
  assert.deepEqual(kinds(find(done.review, "succ")), ["reply"]);
  // The thread before, with an unread reply of bb's own record.
  assert.deepEqual(kinds(find(done.review, "prev")), ["unread"]);
  assert.equal(done.decide.length, 0);
  const partial = whole({ ...spec, marks: { succ: { kind: "took", record: record("succ", "prev", "partial") }, prev: { kind: "taken", record: record("succ", "prev", "partial") } } });
  assert.deepEqual(kinds(find(partial.decide, "succ")), ["partial-move", "reply"]);
  assert.deepEqual(kinds(find(partial.review, "prev")), ["unread"]);
});

test("controls: an old pending request, a due wait reminder, and asks keep their causes and owners", () => {
  const spec: Spec = {
    threads: [...base("waiter", "asker"), thread({ id: "req2", parentThreadId: "main", hasPendingInteraction: true })],
    acts: { req2: activity({ ask: { kind: "permission", text: "may it run the build?", at: NOW - 8 * DAY } }) },
    waits: { waiter: { on: "the reviewer", for: null, remindAt: NOW - HOUR, at: NOW - 3 * DAY, by: null } },
    asks: { asker: [ask("ask_1", "asker", 30)] },
  };
  const model = whole(spec);
  const req = find(model.decide, "req2")!;
  assert.equal(req.line!.derived.state, "stuck");
  assert.deepEqual(kinds(req), ["request"]);
  assert.deepEqual(kinds(find(model.decide, "waiter")), ["wait-due"]);
  const asker = find(model.decide, "asker")!;
  assert.deepEqual(kinds(asker), ["ask"]);
  assert.deepEqual(asker.askIds, ["ask_1"]);
  assert.equal(asker.owner.threadId, "asker");
});

test("control: an automation's run with only an unread reply asks nothing of Decide", () => {
  const automations = {
    available: true,
    automations: [{ automation: { id: "auto_a", projectId: "proj_test", projectName: "test", name: "auto_a", enabled: true, trigger: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" }, mode: "agent", targetThreadId: null, nextRunAt: NOW + HOUR, lastRunAt: NOW - HOUR, runCount: 1, lastRunStatus: "succeeded", lastRunThreadId: "run1", lastError: null } as AutomationRecord, runs: [{ id: "arun_1", threadId: "run1", status: "succeeded", skipReason: null, error: null, output: null, exitCode: 0, scheduledFor: NOW - HOUR, startedAt: NOW - HOUR, finishedAt: NOW - HOUR + MINUTE }], moreRuns: false }],
  } as unknown as AutomationsRead;
  const model = whole({ threads: [thread({ id: "main" }), thread({ id: "run1", originPluginId: "automations", lastReadAt: NOW - 3 * HOUR, latestAttentionAt: NOW - 25 * MINUTE })], automations });
  assert.ok(!model.decide.some((item) => item.threadId === "run1"));
  assert.ok(!model.all.some((item) => item.threadId === "run1"));
});

// 5. Notice sources.

test("a notice from a source not known here is a decision, whatever its name, inherited ones included", () => {
  const names = ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf", "novel"];
  const notices = names.map((source, index) => ({ source: source as never, id: `n${index}`, threadId: null }));
  const model = whole({ threads: [thread({ id: "main" })] }, notices);
  assert.deepEqual(model.decide.map((item) => item.notice?.source), names);
  assert.ok(model.decide.every((item) => item.view === "decide" && item.causes.every((cause) => cause.view === "decide")));
  assert.equal(model.review.length, 0);
  assert.equal(model.counts.decide, names.length);
});
