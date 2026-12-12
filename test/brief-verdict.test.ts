// Replays the live suite's clean-brief sample with synthetic checker answers,
// so the clean and the disputed page paths can be checked without a model.
//
// What runs here is cow's own code: the stored record is read by briefView
// (review and markOf), the line by derive, the queue by buildOverview and
// queueModel, the sheet's Needs you by needsYou. What is modelled: the page's
// mark is the one view.tsx's briefKind picks from the same mark (state, then
// disputeCount), which this test cannot render. Rendering, focus and keys are
// the browser's to check, with the same synthetic records.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClaimVerdict, CheckRun } from "../src/briefs/review.ts";
import { briefWaitText, briefWaits, disputeCount, needsYou } from "../src/briefs/review.ts";
import { type BriefRecord, briefView } from "../src/briefs/service.ts";
import { queueModel } from "../src/queue.ts";
import { type Activity, type ThreadFacts, derive } from "../src/state.ts";
import { buildOverview } from "../src/tree.ts";
import { SAMPLE_BRIEF, observeSample } from "./brief-verdict-sample.ts";
import { MINUTE, NOW, activity, thread } from "./fixtures.ts";

const SUPPORTED: ClaimVerdict = { id: "retries", shows: "the excerpt sets retries = 2", verdict: "supported", needs: null };
const CANNOT_TELL: ClaimVerdict = {
  id: "retries",
  shows: "the excerpt sets retries = 2",
  verdict: "cannot-tell",
  needs: "the whole file, to rule out a later line that sets retries again",
};
const NOT_SUPPORTED: ClaimVerdict = { id: "retries", shows: "the excerpt sets retries = 3", verdict: "not-supported", needs: null };

const done = (verdicts: ClaimVerdict[], n = 1, tasks?: ClaimVerdict[]): CheckRun => ({
  status: "done",
  verdicts,
  ...(tasks ? { tasks } : {}),
  threadId: `checker_${n}`,
  startedAt: NOW - 50 * MINUTE,
  finishedAt: NOW - 45 * MINUTE + n,
});
const failed = (n = 1): CheckRun => ({ status: "failed", error: "the checker could not be started", threadId: `checker_${n}`, startedAt: NOW - 50 * MINUTE, finishedAt: NOW - 45 * MINUTE });

/** The sample, stored as cow stores a submitted brief, with the given check runs and read state. */
function stored(runs: CheckRun[], more: Partial<BriefRecord> = {}): BriefRecord {
  return {
    threadId: "worker",
    projectId: "proj_test",
    version: 1,
    submittedAt: NOW - 50 * MINUTE,
    submittedBy: "worker",
    brief: { ...SAMPLE_BRIEF, claims: SAMPLE_BRIEF.claims.map((claim) => ({ ...claim })), judgementCalls: [], notDone: [] },
    check: { model: null, provider: null, startedAt: NOW - 50 * MINUTE, runs },
    earlierChecks: 0,
    readAt: null,
    earlierDisputes: 0,
    earlierContradicted: null,
    earlierTasks: null,
    replaced: null,
    failedRecheck: null,
    shown: null,
    ...more,
  } as BriefRecord;
}

/** The worker answered the person 20 minutes ago, after its brief; the reply is unread. */
const replied: Activity = activity({
  output: "GOT keep it one more week",
  turn: { phase: "completed", at: NOW - 20 * MINUTE, failed: false },
  replies: { last: { seq: 6, at: NOW - 20 * MINUTE }, toPerson: { seq: 6, at: NOW - 20 * MINUTE }, personSpokeSeq: 4 },
});

/** What cow's page is built from for the worker's line, from a stored record. */
function page(record: BriefRecord, seenSeq: number | null = null) {
  const view = briefView(record);
  const threads: ThreadFacts[] = [thread({ id: "main" }), thread({ id: "worker", parentThreadId: "main" })];
  const deriveOne = (t: ThreadFacts) =>
    derive(t, t.id === "worker" ? replied : undefined, NOW, null, null, null, { project: false, main: t.id === "main", seenSeq: t.id === "worker" ? seenSeq : null }, { asks: [], brief: t.id === "worker" ? view.mark : null });
  const overview = buildOverview(threads, "main", deriveOne, NOW, { note: () => null, todos: () => [], marked: (id) => id === "main" });
  const line = deriveOne(threads[1]!);
  const queue = queueModel(overview).all.find((item) => item.threadId === "worker" && item.line !== null) ?? null;
  // Modelled: view.tsx's briefKind, for a checked brief with nothing flagged.
  const mark = view.mark.state === "checked" ? (disputeCount(view.mark) > 0 ? "disputed" : "clean") : view.mark.state;
  // As the sheet writes each need: data-cow-brief-need and data-cow-brief-need-item.
  const needs = needsYou(view.review, view.mark, "worker").map((need) => `${need.kind} ${need.item ?? ""}`.trim());
  return { view, line, queue, mark, needs };
}
type Page = ReturnType<typeof page>;

const kinds = (seen: Page) => seen.queue?.causes.map((cause) => cause.kind) ?? null;

/** The reply is on the line and queued on its own, unheld, until Space marks it seen; the brief is not queued. */
function expectReplyShown(seen: Page) {
  assert.equal(seen.line.state, "wants");
  assert.ok(seen.line.reply, "the line shows the worker's reply");
  assert.equal(seen.line.replyHeld, undefined);
  assert.deepEqual(kinds(seen), ["reply"]);
  assert.deepEqual(seen.queue?.reply, { seq: 6, held: false });
}

/** Once Space has marked the reply seen: at rest, out of the queue. */
function expectSeen(seen: Page) {
  assert.equal(seen.line.state, "done");
  assert.equal(seen.line.reply, undefined);
  assert.equal(seen.line.replyHeld, undefined);
  assert.equal(seen.queue, null);
}

/** The clean path, with the reply unread: the mark, the reply queued on its own, nothing in Needs you. */
function expectClean(seen: Page) {
  assert.equal(seen.mark, "clean");
  assert.equal(seen.view.review.disputes.length, 0);
  assert.equal(briefWaits(seen.view.mark), false);
  expectReplyShown(seen);
  assert.deepEqual(seen.needs, []);
}

/** The disputed path, unread: the mark with its count, the line wanting you on the brief, the reply held behind it, and the claim in Needs you. */
function expectDisputed(seen: Page, kind: "not-established" | "contradicted", needs: string[] = [`${kind} claim:retries`]) {
  assert.equal(seen.mark, "disputed");
  assert.equal(disputeCount(seen.view.mark), 1);
  assert.equal(seen.view.review.disputes[0]?.dispute, kind);
  assert.equal(briefWaits(seen.view.mark), true);
  assert.equal(seen.line.state, "wants");
  assert.equal(seen.line.reply, undefined, "the reply waits behind the brief");
  assert.deepEqual(seen.line.replyHeld, { seq: 6 });
  assert.equal(briefWaitText(seen.view.mark), "brief: 1 disputed");
  assert.ok(seen.queue, "the disputed brief is queued");
  assert.ok(seen.queue.causes.some((cause) => cause.kind === "brief"));
  assert.deepEqual(seen.queue.reply, { seq: 6, held: true });
  assert.deepEqual(seen.needs, needs);
}

test("the sample supported by the checker: clean, its unread reply on the line and queued as a reply until Space marks it seen", () => {
  const record = stored([done([SUPPORTED])]);
  assert.deepEqual(observeSample(record).needs, []);
  assert.equal(observeSample(record).expect, "clean");
  expectClean(page(record));
  expectSeen(page(record, 6));
  assert.equal(page(record, 6).mark, "clean");
});

test("the same sample, judged cannot-tell: disputed as not established, the reply held for the dispute", () => {
  const record = stored([done([CANNOT_TELL])]);
  assert.deepEqual(observeSample(record).needs, ["not-established claim:retries"]);
  assert.equal(observeSample(record).expect, "disputed");
  const seen = page(record);
  expectDisputed(seen, "not-established", observeSample(record).needs);
  assert.match(needsYou(seen.view.review, seen.view.mark, "worker")[0]!.text, /^not established: “The config sets retries to 2\.”; would settle it: the whole file/);
});

test("read (b then q), the disputed brief releases the reply: still wanting you, queued as a reply, disputed; only Space takes it out", () => {
  const unread = page(stored([done([CANNOT_TELL])]));
  const read = stored([done([CANNOT_TELL])], { readAt: NOW - 10 * MINUTE });
  const seen = page(read);
  assert.ok(kinds(unread)!.includes("brief"));
  assert.deepEqual(unread.queue?.reply, { seq: 6, held: true });
  assert.equal(seen.mark, "disputed");
  assert.equal(briefWaits(seen.view.mark), false);
  expectReplyShown(seen);
  assert.notEqual(seen.queue, null, "reading the brief does not take the line out of the queue");
  const after = page(read, 6);
  expectSeen(after);
  assert.equal(after.mark, "disputed");
  // Controls: the reply seen but the brief unread leaves the dispute queued; a seen reply never empties an unread dispute.
  assert.throws(() => expectSeen(seen));
  assert.throws(() => expectSeen(page(stored([done([CANNOT_TELL])]), 6)));
});

test("two runs that disagree on the sample: the weaker verdict stands, and the disagreement is kept", () => {
  const record = stored([done([SUPPORTED], 1), done([CANNOT_TELL], 2)]);
  assert.deepEqual(observeSample(record), { said: ["retries: supported", "retries: cannot-tell"], flagged: 0, needs: ["not-established claim:retries"], expect: "disputed" });
  const seen = page(record);
  expectDisputed(seen, "not-established");
  assert.deepEqual(seen.view.review.disputes[0]?.disagreement, ["supported", "cannot-tell"]);
});

test("a contradicted sample is disputed as contradicted", () => {
  const record = stored([done([NOT_SUPPORTED])]);
  assert.deepEqual(observeSample(record).needs, ["contradicted claim:retries"]);
  expectDisputed(page(record), "contradicted", observeSample(record).needs);
});

test("a check that could not run is failed, never clean, and the observation refuses to read it", () => {
  const record = stored([failed()]);
  assert.throws(() => observeSample(record), /gave no answer: the checker could not be started/);
  const seen = page(record);
  assert.equal(seen.mark, "failed");
  assert.equal(briefWaits(seen.view.mark), true);
  assert.deepEqual(seen.line.replyHeld, { seq: 6 });
  assert.deepEqual(seen.needs, ["failed"]);
  assert.throws(() => expectClean(seen));
});

test("the observation refuses what it cannot read: no record, a brief that is not the sample, no check, a running check, a run with no verdict on the claim", () => {
  assert.throws(() => observeSample(null), /no brief/);
  assert.throws(() => observeSample(stored([])), /never checked/);
  assert.throws(() => observeSample(stored([{ status: "running", threadId: "checker_1", startedAt: NOW, finishedAt: null }])), /still running/);
  assert.throws(() => observeSample(stored([done([])])), /no verdict on claim retries/);
  // A brief that is not the sample, or a verdict on an unrelated claim only, never passes.
  const other = stored([done([{ ...SUPPORTED, id: "other" }])]);
  assert.throws(() => observeSample({ ...other, brief: { ...other.brief, claims: [{ ...other.brief.claims[0]!, id: "other" }] } }), /not the sample: claims other/);
  assert.throws(() => observeSample({ ...other, brief: { ...other.brief, claims: [] } }), /not the sample: claims none/);
  assert.throws(() => observeSample(other), /no verdict on claim retries/);
});

test("a task check the checker disputes is in Needs you, item for item as the page lists it", () => {
  const shown = { task: { state: "read" as const, chars: 10, clipped: false, hasSection: true, checks: ["the suite passes"], checksDropped: 0 }, diff: { state: "off" as const }, flagged: [], at: NOW };
  const record = stored([done([SUPPORTED], 1, [{ id: "t1", shows: "no test output", verdict: "cannot-tell", needs: "the test run" }])], { shown });
  assert.deepEqual(observeSample(record).needs, ["cannot-tell task:t1"]);
  assert.equal(page(record).mark, "disputed");
  assert.deepEqual(page(record).needs, observeSample(record).needs);
  const notShown = stored([done([CANNOT_TELL], 1, [{ id: "t1", shows: "a failing run", verdict: "not-supported", needs: null }])], { shown });
  assert.deepEqual(observeSample(notShown).needs, ["not-shown task:t1", "not-established claim:retries"]);
  assert.deepEqual(page(notShown).needs, observeSample(notShown).needs);
  // A verdict on a check the task does not set is on no page, and needs nothing.
  const stray = stored([done([SUPPORTED], 1, [{ id: "t2", shows: "-", verdict: "cannot-tell", needs: "-" }])], { shown });
  assert.deepEqual([observeSample(stray).needs, page(stray).needs], [[], []]);
});

test("a flagged file disputes the sample whatever the checker said, first in Needs you", () => {
  const shown = { task: { state: "none" as const, why: "no task" }, diff: { state: "off" as const }, flagged: ["ci/checks.yml"], at: NOW };
  for (const verdict of [SUPPORTED, CANNOT_TELL]) {
    const record = stored([done([verdict])], { shown });
    assert.equal(observeSample(record).needs[0], "flag flag");
    assert.equal(page(record).mark, "disputed");
    assert.deepEqual(page(record).needs, observeSample(record).needs);
  }
});

test("the observation agrees with the page's mark on every synthetic answer", () => {
  for (const runs of [[done([SUPPORTED])], [done([CANNOT_TELL])], [done([NOT_SUPPORTED])], [done([SUPPORTED], 1), done([SUPPORTED], 2)], [done([SUPPORTED], 1), done([CANNOT_TELL], 2)], [done([SUPPORTED], 1), failed(2)]]) {
    const record = stored(runs);
    assert.deepEqual([observeSample(record).expect, observeSample(record).needs], [page(record).mark, page(record).needs], JSON.stringify(runs.map((run) => (run.status === "done" ? run.verdicts.map((v) => v.verdict) : run.status))));
  }
});

test("the wrong mark fails: clean checks reject the disputed page, disputed checks reject the clean one", () => {
  const clean = page(stored([done([SUPPORTED])]));
  const disputed = page(stored([done([CANNOT_TELL])]));
  assert.throws(() => expectClean(disputed));
  assert.throws(() => expectDisputed(clean, "not-established"));
  assert.throws(() => expectDisputed(disputed, "contradicted"));
  // The wrong kind or the wrong item for the sample's claim fails.
  assert.throws(() => expectDisputed(disputed, "not-established", ["contradicted claim:retries"]));
  assert.throws(() => expectDisputed(disputed, "not-established", ["not-established claim:other"]));
  assert.throws(() => expectDisputed(disputed, "not-established", []));
  assert.notDeepEqual(observeSample(stored([done([CANNOT_TELL])])).needs, observeSample(stored([done([NOT_SUPPORTED])])).needs);
  // A reply shown while the brief is disputed and unread would be the wrong state.
  assert.throws(() => expectDisputed({ ...disputed, line: { ...disputed.line, reply: { seq: 6 } as never, replyHeld: undefined } }, "not-established"));
  // A clean page with its brief in the queue would be the wrong state.
  assert.throws(() => expectClean({ ...clean, queue: disputed.queue }));
});
