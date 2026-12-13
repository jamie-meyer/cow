import assert from "node:assert/strict";
import { test } from "node:test";
import { draftAsk, type Ask } from "../src/asks/ask.ts";
import { type CliActions, cowCli, responsibilityCommands } from "../src/cli.ts";
import { KeyReader } from "../src/keys.ts";
import { createResponsibilities } from "../src/responsibilities-backend.ts";
import { parseResponsibilities, type ResponsibilitySnapshot } from "../src/responsibilities.ts";
import { decisionIndex, originalDecision } from "../src/responsibility-decisions.ts";
import { derive } from "../src/state.ts";
import { buildOverview } from "../src/tree.ts";
import { DAY, NOW, thread } from "./fixtures.ts";

const mainId = "thr_editor";
const projectId = "proj_test";
const scope = { mainId, projectId };
const context = { projectId, threadId: mainId };
const review = { item: "Article on tides", state: "review", askId: "ask_tides", threadId: "thr_desk", recommendation: "Publish" } as const;
const editor = {
  id: "editing", title: "Editing", goal: "Review articles", paused: true, queued: 1, next: "Article on rain",
  current: review, outcome: "Published the field guide",
};
const idle = { id: "art", title: "Illustrations", paused: false, queued: 0 };
const report: ResponsibilitySnapshot = {
  version: 1, mainId, generatedAt: NOW - 1, complete: true,
  items: [
    editor,
    { id: "covers", title: "Cover design", paused: false, queued: 0, current: { item: "Spring issue", state: "assigned" }, future: "Use larger type" },
    { ...idle, id: "layout", title: "Layout", queued: 2 },
    { ...idle, id: "index", title: "Index", paused: true },
    idle,
  ],
};
const raw = JSON.stringify(report);
const parse = (change: Record<string, unknown>) => parseResponsibilities(JSON.stringify({ ...report, ...change }), NOW);

test("one optional, strictly typed report preserves paused current work, the queue and future preferences", () => {
  assert.deepEqual(parseResponsibilities(raw, NOW), report);
  assert.deepEqual(parse({ items: [], complete: false }), { ...report, items: [], complete: false });
  assert.deepEqual(parse({ items: [] })?.items, []);
  for (const bad of [
    { version: 2 }, { mainId: "bad id" }, { mainId: "@thread:thr_editor" }, { mainId: "a".repeat(201) },
    { generatedAt: -1 }, { generatedAt: NOW + 1 }, { generatedAt: 0.5 }, { complete: 0 }, { complete: undefined },
    { items: null }, { extra: true }, { items: [idle, idle] }, { items: [null] },
  ]) assert.equal(parse(bad), null);
  const items = Array.from({ length: 40 }, (_, i) => ({ ...idle, id: String(i) }));
  assert.equal(parse({ items })?.items.length, 40);
  assert.equal(parse({ items: [...items, idle] }), null);
});

test("single-line UTF-8 size, trimmed UTF-16 lengths and plain text", () => {
  for (const bad of ["", "null", "[]", raw + raw, raw + "\n\n", JSON.stringify(report, null, 2)]) {
    assert.equal(parseResponsibilities(bad, NOW), null);
  }
  const title = "🌱".repeat(100);
  assert.equal(parse({ items: [{ ...idle, title: "  " + title + " " }] })?.items[0]?.title, title);
  for (const bad of [title + "x", "", "  ", "a\tb", "\na", "a\r", "a\u2028b", "a\u2029b", "a\u0000b", "a\u009fb", "\u2067x", "x\u202e", "\ud800"]) {
    assert.equal(parse({ items: [{ ...idle, title: bad }] }), null);
  }
  const bytes = JSON.stringify({ ...report, items: [{ ...idle, title }] });
  const exact = bytes + " ".repeat(16384 - Buffer.byteLength(bytes));
  assert.ok(parseResponsibilities(exact, NOW));
  assert.equal(parseResponsibilities(exact + " ", NOW), null);
});

test("slugs, counts, next and decision-only fields fail closed", () => {
  const current = { item: "Spring issue", state: "assigned" };
  for (const bad of [
    { id: "a.b" }, { id: "" }, { id: "x".repeat(65) }, { title: null }, { goal: null }, { extra: "x" },
    { paused: 1 }, { queued: "1" }, { queued: -1 }, { queued: 10000 }, { queued: 0.5 }, { next: "No queue" },
    { current: null }, { current: { state: "review" } }, { current: { ...current, state: "running" } },
    { current: { ...current, recommendation: "x" } }, { current: { ...current, askId: review.askId } },
    { current: { ...review, askId: undefined } }, { current: { ...review, askId: "ask_bad_id" } },
    { current: { ...review, threadId: "other project" } }, { current: { ...review, extra: true } },
  ]) assert.equal(parse({ items: [{ ...idle, ...bad }] }), null);
  assert.ok(parse({ items: [{ ...idle, id: "_9-".repeat(21) + "x", queued: 9999 }] }));
  for (const askId of [undefined, review.askId]) {
    assert.ok(parse({ items: [{ ...idle, current: { ...review, askId, threadId: undefined } }] }));
  }
});

const mains = { [projectId]: mainId, proj_books: "thr_books" };
const state = { mains, currentProjectId: "proj_books" };
function setup() {
  const reports = createResponsibilities(async () => state, () => NOW);
  const cli = cowCli({} as CliActions, undefined, responsibilityCommands(reports));
  return { reports, run: (argv: string[], ctx: { threadId?: string; projectId?: string } = context) => cli.run(["responsibilities", ...argv], ctx) };
}

test("real CLI accepts only the rewritten string option with matching Main, payload and project", async () => {
  const { reports, run } = setup();
  const argv = ["--snapshot", raw];
  assert.match((await run(["--help"])).stdout ?? "", /--snapshot-stdin/);
  for (const wrong of [{}, { projectId }, { threadId: mainId }, { ...context, threadId: "thr_desk" }, { ...context, projectId: "proj_books" }]) {
    assert.equal((await run(argv, wrong)).exitCode, 1);
  }
  assert.equal((await run(["--snapshot", JSON.stringify({ ...report, mainId: "thr_desk" })])).exitCode, 1);
  assert.equal(await reports.read(scope), null);
  assert.equal((await run(argv)).exitCode, 0);
  assert.deepEqual(await reports.read(scope), report);
});

test("SDK parse errors and handler failures never echo input or replace good evidence", async () => {
  const { run, reports } = setup();
  await run(["--snapshot", raw]);
  const word = "fictional-private-input";
  for (const args of [
    [], ["--snapshot-stdin"], [word], ["--path", word], ["--prompt", word], ["--command", word],
    ["--snapshot", word], ["--snapshot", raw, word], ["--snapshot", raw, "--snapshot", word],
    ["--snapshot", JSON.stringify({ ...report, [word]: true })],
  ]) {
    const output = await run(args);
    assert.equal(output.exitCode, 1);
    assert.doesNotMatch(JSON.stringify(output), /fictional-private-input|Article on tides/);
  }
  assert.deepEqual(await reports.read(scope), report);
});

test("per-project memory, no cross-Main reads, no resurrection after replacement or restart", async () => {
  const { reports } = setup();
  const books = { mainId: "thr_books", projectId: "proj_books" };
  const other = { ...report, mainId: books.mainId, items: [] };
  assert.ok(await reports.submit(raw, context));
  assert.ok(await reports.submit(JSON.stringify(other), { projectId: books.projectId, threadId: books.mainId }));
  for (const wrong of [null, {}, { projectId }, { mainId }, { ...scope, mainId: books.mainId }, { ...books, mainId }, { ...scope, extra: 1 }]) {
    assert.equal(await reports.read(wrong), null);
  }
  assert.deepEqual(await reports.read(scope), report);
  reports.changed({ ...mains, [projectId]: "thr_other" });
  reports.changed(mains);
  assert.equal(await reports.read(scope), null);
  assert.deepEqual(await reports.read(books), other);
  assert.equal(await setup().reports.read(books), null);
});

// Stall just the next state lookup. Later operations can complete first,
// and every lookup sees the same mutable selection map.
function delayedReports() {
  const selected = { ...mains };
  let delay: Promise<void> | undefined;
  const reports = createResponsibilities(async () => {
    const wait = delay;
    delay = undefined;
    await wait;
    return { ...state, mains: selected };
  }, () => NOW);
  function pause() {
    let resume!: () => void;
    delay = new Promise<void>((resolve) => { resume = resolve; });
    return resume;
  }
  function choose(project: keyof typeof selected, id: string) {
    selected[project] = id;
    reports.changed(selected);
  }
  return { reports, pause, choose };
}

test("changing another project's Main leaves a pending read intact", async () => {
  const { reports, pause, choose } = delayedReports();
  assert.ok(await reports.submit(raw, context));
  const resume = pause();
  const read = reports.read(scope);
  choose("proj_books", "thr_publisher");
  resume();
  assert.deepEqual(await read, report);
});

test("changing another project's Main leaves a pending newer submission intact", async () => {
  const { reports, pause, choose } = delayedReports();
  assert.ok(await reports.submit(raw, context));
  const newer = { ...report, generatedAt: NOW, items: [] };
  const resume = pause();
  const submit = reports.submit(JSON.stringify(newer), context);
  choose("proj_books", "thr_publisher");
  resume();
  assert.equal(await submit, true);
  assert.deepEqual(await reports.read(scope), newer);
});

test("changing Main away and back invalidates pending work even before the first report", async () => {
  const { reports, pause, choose } = delayedReports();
  const resumeRead = pause();
  const read = reports.read(scope);
  const resumeSubmit = pause();
  const submit = reports.submit(raw, context);
  choose(projectId, "thr_publisher");
  choose(projectId, mainId);
  const replacement = { ...report, generatedAt: NOW - 2, items: [] };
  assert.ok(await reports.submit(JSON.stringify(replacement), context));
  resumeRead();
  resumeSubmit();
  assert.equal(await read, null);
  assert.equal(await submit, false);
  assert.deepEqual(await reports.read(scope), replacement);
});

test("a concurrent submission compares timestamps when it finishes checking Main", async () => {
  const { reports, pause } = delayedReports();
  const resume = pause();
  const older = reports.submit(raw, context);
  const newer = { ...report, generatedAt: NOW, items: [] };
  assert.ok(await reports.submit(JSON.stringify(newer), context));
  resume();
  assert.equal(await older, false);
  assert.deepEqual(await reports.read(scope), newer);
});

test("delayed, older, equal-time conflicting and future snapshots cannot revive a decision", async () => {
  const { reports } = setup();
  const latest = { ...report, generatedAt: NOW, items: [] };
  assert.ok(await reports.submit(raw, context));
  assert.ok(await reports.submit(JSON.stringify(latest), context));
  for (const generatedAt of [NOW - 1, NOW, NOW + 1]) {
    assert.equal(await reports.submit(JSON.stringify({ ...report, generatedAt }), context), false);
  }
  assert.deepEqual(await reports.read(scope), latest);
  const pendingRead = reports.read(scope);
  const pendingWrite = reports.submit(raw, context);
  reports.changed({});
  reports.changed(mains);
  assert.equal(await pendingRead, null);
  assert.equal(await pendingWrite, false);
  assert.equal(await reports.read(scope), null);
});

function ask(overrides: Partial<Ask> = {}): Ask {
  const made = draftAsk({
    question: "Publish this article?", threadId: review.threadId, projectId, askedBy: mainId,
    options: ["Publish", "Hold"], optionsOnly: false, proofs: [], context: null, risk: "high",
  }, review.askId, NOW, null);
  assert.ok(made.ok);
  return { ...made.value, ...overrides };
}

const main = thread({ id: mainId });
const desk = thread({ id: review.threadId, parentThreadId: main.id, status: "active" });
const index = (asks: Ask[], threads = [main, desk], other: string[] = []) => {
  const overview = buildOverview(threads, mainId, (t) => derive(t, undefined, NOW), NOW);
  const grouped = new Map<string, Ask[]>();
  for (const a of asks) grouped.set(a.threadId, [...(grouped.get(a.threadId) ?? []), a]);
  return decisionIndex(overview, threads, new Set(other), grouped);
};

test("T inspects without replacing existing queue shortcuts", () => {
  const reader = new KeyReader();
  assert.deepEqual(reader.read("T", false, NOW), { kind: "responsibilities" });
  assert.deepEqual(reader.read("1", false, NOW), { kind: "ask-number", number: 1 });
  assert.deepEqual(reader.read("R", false, NOW), { kind: "view", view: "review" });
});

test("only the exact unique open decision and owner, independent of question text and order", () => {
  const original = ask();
  const another = ask({ id: "ask_another" });
  for (const entries of [[original, another], [another, original]]) {
    assert.equal(originalDecision(report, editor, index(entries), NOW), original);
  }
  for (const entries of [
    [another], [original, original], [original, ask({ threadId: mainId })], [ask({ threadId: mainId })],
    [ask({ status: "withdrawn" }), another], [ask({ status: "answered" })], [ask({ status: "closed" })],
    [ask({ projectId: "proj_books" })],
  ]) assert.equal(originalDecision(report, editor, index(entries), NOW), null);
  for (const askId of [review.askId, undefined]) {
    const entry = { ...editor, current: { ...review, askId, threadId: undefined } };
    assert.equal(originalDecision(report, entry, index([original]), NOW), null);
  }
});

test("no action across Outside, another Main, a foreign project, an archived or missing ancestor", () => {
  const owner = ask();
  const above = thread({ id: "thr_above", parentThreadId: mainId });
  const child = { ...desk, parentThreadId: above.id };
  for (const threads of [
    [main], [main, { ...desk, parentThreadId: null }], [main, child], [main, { ...desk, archivedAt: NOW }],
    [main, { ...above, projectId: "proj_books" }, child], [main, { ...above, archivedAt: NOW }, child],
  ]) assert.equal(originalDecision(report, editor, index([owner], threads), NOW), null);
  assert.equal(originalDecision(report, editor, index([owner], [main, above, child], [above.id]), NOW), null);
  assert.equal(originalDecision(report, editor, index([owner], [main, above, child]), NOW), owner);
});

test("decision activation expires at exactly 24 hours even before a redraw", () => {
  const owner = ask();
  const decisions = index([owner]);
  assert.equal(originalDecision(report, editor, decisions, report.generatedAt + DAY - 1), owner);
  assert.equal(originalDecision(report, editor, decisions, report.generatedAt + DAY), null);
  assert.equal(originalDecision(report, editor, decisions, report.generatedAt - 1), null);
});
