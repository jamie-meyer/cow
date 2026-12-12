import assert from "node:assert/strict";
import { test } from "node:test";
import type { Attempt, CheckView, Observation, Prepare } from "../src/handoff-check/check.ts";
import { createChoice, type PageActions, type Phase } from "../src/handoff-check/choice.ts";
import { choiceStatus, historyText, reviewTarget } from "../src/handoff-check/display.ts";
import { ACTION, COMMAND, createCheckKey, type Target } from "../src/handoff-check/intent.ts";
import { PERSON_ACTIONS, type Envelope } from "../src/signing/envelope.ts";
import { enrollCheck } from "./handoff-check-fixture.ts";

const repository = "a".repeat(64);
const first = { commit: "1".repeat(40), tree: "2".repeat(40), testBlob: "3".repeat(40), lockBlob: "4".repeat(40) };
const sameTree = { ...first, commit: "5".repeat(40) };
const sameTest = { ...first, commit: "6".repeat(40), tree: "7".repeat(40) };
const titles = Array.from({ length: 29 }, (_, i) => "✔ synthetic " + i + " (0.001ms)\n").join("");
const summary = "ℹ tests 29\nℹ suites 0\nℹ pass 29\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 0.42\n";
const stdout = titles + summary;

async function world() {
  const page = await createCheckKey();
  const calls: string[] = [];
  let patch: Partial<Observation> = {};
  let change: Partial<Target> = {};
  const prepare: Prepare = async (request) => {
    calls.push("prepare");
    return {
      actual: { ...request, ...change },
      async runPlace() {
        calls.push("observe");
        return { id: request.id, at: Date.now(), ms: 0, code: 0, signal: null, complete: true, stdout, stderr: "", ...patch };
      },
      async dispose() { calls.push("dispose"); },
    };
  };
  const { fingerprint, check } = await enrollCheck(page.key, repository, prepare);
  const sign = (target = check.read().selected!) => page.sign(target, fingerprint);
  const run = async (next: Partial<Observation> = {}, mismatch: Partial<Target> = {}) => {
    patch = next;
    change = mismatch;
    return (await check.submit(await sign())).history[0]!;
  };
  check.select(first);
  return { page, check, sign, run, calls, fingerprint };
}

test("without an adapter a real enrolled signature cannot launch or claim success", async () => {
  const page = await createCheckKey();
  const { check, fingerprint } = await enrollCheck(page.key, repository);
  const view = check.select(first);
  assert.equal(view.state, "unavailable");
  assert.deepEqual(await check.submit(await page.sign(view.selected!, fingerprint)), view);
  assert.deepEqual(check.read().history, []);
  assert.ok(!PERSON_ACTIONS.some((action: string) => action === ACTION));
});

test("a selection needs full consistent object IDs and a pinned local repository", async () => {
  const { check, page } = await world();
  for (const commit of ["", "main", "1234567", "0".repeat(40), "x".repeat(40), "b".repeat(64)]) {
    assert.equal(check.select({ ...first, commit }).selected, null);
  }
  assert.equal(check.select(null).selected, null);
  await assert.rejects(enrollCheck(page.key, "some path"));
  assert.deepEqual(check.read().history, []);
});

test("only the exact signed choice is usable, even once, with concurrent activation and replay", async () => {
  const { check, sign, calls, fingerprint } = await world();
  const stranger = await createCheckKey();
  const initial = check.read().selected!;
  const old = await sign();
  check.cancel(initial.id);
  for (const invalid of [
    () => null, () => old, () => ({ result: "passed", stdout }),
    async () => ({ ...await sign(), action: "ask_answer" }),
    async () => ({ ...await sign(), sig: "" }),
    async () => ({ ...await sign(), at: 0 }),
    async () => ({ ...await sign(), claim: "passed" }),
    async () => stranger.sign(check.read().selected!, fingerprint),
    async () => ({ ...await sign({ ...check.read().selected!, ...sameTree }), args: check.read().selected }),
    ...[sameTree, sameTest, { repository: "b".repeat(64) }, { lockBlob: first.tree }, { testBlob: first.tree },
      { id: "a".repeat(32) }, { scope: "remote" }, { command: "other" }, { extra: "passed" }]
      .map((change) => () => sign({ ...check.read().selected!, ...change } as Target)),
  ]) {
    assert.equal((await check.submit(await invalid())).state, "refused");
  }
  assert.deepEqual(calls, []);
  const good = await sign();
  const pending = check.submit(good);
  assert.equal((await check.submit(good)).state, "busy");
  const view = await pending;
  assert.equal(view.history[0].result, "passed");
  assert.deepEqual(view.history[0], { ...initial, id: good.nonce, at: view.history[0].at, ms: 0, result: "passed" });
  assert.equal(view.history[0].command, COMMAND);
  assert.equal(view.history[0].scope, "local");
  assert.equal((await check.submit(good)).state, "refused");
  assert.deepEqual(calls, ["prepare", "observe", "dispose"]);
});

test("a refresh or selection change while verifying or preparing prevents launch, even after switching back", async () => {
  const { page, check, sign, calls } = await world();
  const pending = check.submit(await sign());
  check.select(sameTree);
  check.select(first);
  await pending;
  assert.equal(calls.length, 0);
  const refresh = await sign();
  check.select(first);
  assert.equal((await check.submit(refresh)).state, "refused");
  assert.equal(calls.length, 0);
  const during = await enrollCheck(page.key, repository, async (actual) => {
    during.check.select(sameTest);
    return {
      actual,
      async runPlace(): Promise<Observation> { calls.push("observe"); throw Error(); },
      async dispose() { calls.push("dispose"); },
    };
  });
  const selected = during.check.select(first).selected!;
  const done = await during.check.submit(await page.sign(selected, during.fingerprint));
  assert.deepEqual(calls, ["dispose"]);
  assert.equal(done.history[0].result, "not run");
  assert.equal(done.history[0].commit, first.commit);
  assert.equal(done.selected?.commit, sameTest.commit);
});

test("a substituted export is discarded even with an identical tree or test", async () => {
  const { calls, run } = await world();
  for (const mismatch of [sameTree, sameTest, { repository: "b".repeat(64) }, { testBlob: first.tree }, { lockBlob: first.tree }]) {
    assert.equal((await run({}, mismatch)).result, "not run");
    assert.deepEqual(calls.splice(0), ["prepare", "dispose"]);
  }
});

test("preparation, startup and cleanup errors disclose no details and cannot pass", async () => {
  const page = await createCheckKey();
  for (const stage of ["prepare", "start", "cleanup"]) {
    const { check, fingerprint } = await enrollCheck(page.key, repository, async (actual) => {
      if (stage === "prepare") throw Error("private directory");
      return {
        actual,
        async runPlace() {
          if (stage === "start") throw Error("private diagnostic");
          return { id: actual.id, at: Date.now(), ms: 0, code: 0, signal: null, complete: true, stdout, stderr: "" };
        },
        async dispose() { if (stage === "cleanup") throw Error("private directory"); },
      };
    });
    const signed = await page.sign(check.select(first).selected!, fingerprint);
    const done = await check.submit(signed);
    assert.equal(done.history[0].result, stage === "prepare" ? "not run" : "incomplete");
    assert.doesNotMatch(JSON.stringify(done), /private|synthetic/);
  }
});

test("selection changes after launch leave the result with its original commit", async () => {
  const page = await createCheckKey();
  const { check, fingerprint } = await enrollCheck(page.key, repository, async (actual) => ({
    actual,
    async runPlace() {
      check.select(sameTree);
      return { id: actual.id, at: Date.now(), ms: 0, code: 0, signal: null, complete: true, stdout, stderr: "" };
    },
    async dispose() {},
  }));
  const signed = await page.sign(check.select(first).selected!, fingerprint);
  const done = await check.submit(signed);
  assert.equal(done.selected?.commit, sameTree.commit);
  assert.equal(done.history[0].commit, first.commit);
  assert.equal(done.history[0].result, "passed");
});

test("only a complete consistent Node report and successful exit pass, without exposing output", async () => {
  const { check, run } = await world();
  assert.equal((await run({ code: 1 })).result, "failed");
  for (const patch of [
    { complete: false }, { signal: "SIGTERM" }, { code: null }, { code: undefined }, { stderr: "private diagnostic" },
    { id: "b".repeat(32) }, { at: 0 }, { ms: -1 }, { ms: Infinity }, { ms: 100_000 }, { stdout: undefined },
    ...["", summary, titles, stdout.slice(0, -1), stdout + summary, stdout + "private diagnostic\n",
      stdout.replace("✔", "✖"), stdout.replace("synthetic 1 ", "synthetic 0 "),
      stdout.replace(" (", " # SKIP ("), stdout.replace("tests 29", "tests 0"), stdout.replace("pass 29", "pass 28"),
      stdout.replace("fail 0", "fail 1"), stdout.replace("cancelled 0", "cancelled 1"),
      stdout.replace("skipped 0", "skipped 1"), stdout.replace("todo 0", "todo 1"),
      stdout.replace("0.42", "NaN"), stdout.replace("0.42", "-2"), stdout.replace("0.42", "0"),
      stdout.replace("0.42", "2"), stdout.replace("0.001ms", "0.7ms")]
      .map((stdout) => ({ stdout })),
  ]) {
    assert.equal((await run(patch)).result, "incomplete");
    assert.doesNotMatch(JSON.stringify(check.read()), /private|synthetic|stdout|stderr/);
  }
  assert.equal(check.read().history.length, 5);
});

test("a retry keeps the failed attempt and no result migrates to another commit", async () => {
  const { check, run } = await world();
  const failed = await run({ code: 1 });
  const passed = await run();
  assert.equal(passed.result, "passed");
  assert.notEqual(failed.id, passed.id);
  for (const revision of [sameTree, sameTest]) {
    const view = check.select(revision);
    assert.deepEqual(view.history, [passed, failed]);
    assert.equal(view.history.some((entry) => entry.commit === view.selected?.commit), false);
  }
});

test("review defaults to no action, cancellation, detachment and double confirmation never resubmit", async () => {
  const { check, calls, sign } = await world();
  const phases: Phase[] = [];
  const submissions: Envelope[] = [];
  const actions: PageActions = {
    sign, cancel: check.cancel,
    async submit(signed) {
      submissions.push(signed);
      await check.submit(signed);
    },
  };
  const choice = () => createChoice(check.read().selected!, (phase) => phases.push(phase));
  const cancelled = choice();
  await cancelled.confirm(actions);
  cancelled.review();
  cancelled.review();
  assert.deepEqual(phases, ["review"]);
  cancelled.cancel(actions);
  await cancelled.confirm(actions);
  for (const detach of [true, false]) {
    const pending = choice();
    pending.review();
    const signed = pending.confirm(actions);
    if (detach) pending.detach();
    else pending.cancel(actions);
    await signed;
  }
  assert.deepEqual(submissions, []);
  const once = choice();
  once.review();
  await Promise.all([once.confirm(actions), once.confirm(actions)]);
  await once.confirm(actions);
  assert.equal(submissions.length, 1);
  assert.deepEqual(calls, ["prepare", "observe", "dispose"]);
});

const selected: Target = { ...first, repository, scope: "local", command: COMMAND, id: "a".repeat(32) };
const prior: Attempt = { ...selected, id: "b".repeat(32), at: 100, ms: 10, result: "passed" };

test("only the exact selected revision gets a current result, independent of the choice ID", () => {
  assert.equal(choiceStatus(selected, [], "idle"), "No result for the selected revision.");
  assert.equal(choiceStatus(selected, [prior], "idle"), "Latest check for the selected revision · 29 tests passed");
  for (const revision of [sameTree, sameTest]) {
    const next = { ...selected, ...revision };
    assert.equal(choiceStatus(next, [prior], "idle"), "No result for the selected revision.");
    assert.equal(historyText(prior, next), "Historical result for another commit · 29 tests passed");
  }
  for (const change of [
    { scope: "remote" }, { repository: "c".repeat(64) }, { command: "other" },
    { tree: first.commit }, { testBlob: first.tree }, { lockBlob: first.tree },
  ]) {
    const other = { ...prior, ...change } as Attempt;
    assert.equal(choiceStatus(selected, [other], "review"), "No result for the selected revision.");
    assert.equal(historyText(other, selected), "Historical result for a different check · 29 tests passed");
  }
});

test("the newest matching attempt decides the status even when an older attempt passed", () => {
  const unrelated = { ...prior, ...sameTree, id: "c".repeat(32), at: 300 };
  for (const [result, text] of [["failed", "Check failed"], ["incomplete", "Check incomplete"], ["not run", "Check did not start"]] as const) {
    const retry = { ...prior, id: "d".repeat(32), at: 200, result };
    assert.equal(choiceStatus(selected, [unrelated, retry, prior], "idle"), "Latest check for the selected revision · " + text);
    assert.equal(historyText(prior, selected), "Historical result · 29 tests passed");
  }
});

test("unavailable, unselected and busy views have no review target, and pending choices hide previous success", () => {
  const view: CheckView = { selected, history: [prior], state: "ready" };
  assert.equal(reviewTarget(view), selected);
  assert.equal(reviewTarget({ ...view, state: "refused" }), selected);
  assert.equal(reviewTarget({ ...view, state: "unavailable" }), null);
  assert.equal(reviewTarget({ ...view, state: "busy" }), null);
  assert.equal(reviewTarget({ ...view, selected: null }), null);
  assert.equal(historyText(prior, null), "Historical result · 29 tests passed");
  for (const phase of ["signing", "sent", "error", "closed"] as const) {
    assert.doesNotMatch(choiceStatus(selected, view.history, phase), /passed/);
  }
});
