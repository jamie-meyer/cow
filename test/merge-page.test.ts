import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { CHECK_MS, asOf, checkoutScope, trialText } from "../src/merge/evidence.ts";
import { pageView, readPage, scopePage } from "../src/merge/page.ts";
import { type MergeFacts, conflictNote, mergeLineText, mergeSection, statusMerge } from "../src/merge/text.ts";

const scope = checkoutScope("env", "host", "checkout");
const checkout = createHash("sha256").update(scope).digest("hex");
const wanted = [{ id: "one", scope }];
const head = "1".repeat(40);
const baseTip = "2".repeat(40);
const clean: MergeFacts = {
  state: "clean", why: null, branch: "work", base: "main", baseTip, head, clone: false,
  ahead: 1, behind: 0, dirty: false, conflictCount: 0, conflicts: [], at: 12000, checkedAt: 12000,
  trial: { baseTip, head, attempts: [{ at: 12002, ms: 3, result: "clean" }] },
  reportedAt: 12005,
  observation: { checkout, askedAt: 10000, sentAt: 11000, until: 10000 + CHECK_MS },
};
const conflict: MergeFacts = {
  ...clean, state: "conflict", conflicts: ["file"], conflictCount: 1,
  // This conflict precedes the successful recovery check above.
  at: 11000, checkedAt: 11000, reportedAt: 11005,
  trial: { baseTip, head, attempts: [{ at: 11002, ms: 3, result: "conflict" }] },
  observation: { checkout, askedAt: 9000, sentAt: 10000, until: 9000 + CHECK_MS },
};

test("the page charges the whole request and time since receipt, with unrelated browser and server clocks", async () => {
  for (const start of [9000, 13000, 200000]) {
    const clock = { wall: start, tick: 100 };
    const page = await readPage(wanted, new Map(), async () => {
      clock.wall += 300;
      clock.tick += 300;
      return { one: clean };
    }, () => clock);
    const fresh = pageView(page, clock);
    assert.equal(fresh.shown.one?.state, "clean");
    assert.equal(fresh.next, CHECK_MS - 1300);
    assert.match(trialText(fresh.shown.one, clock.wall).content, /00:00:12.002Z .*3 ms · no conflict/);
    for (const elapsed of [{ wall: start + 29000, tick: 400 }, { wall: start + 300, tick: 29100 }, { wall: start, tick: 400 }]) {
      const stale = pageView(page, elapsed).shown.one!;
      assert.equal(stale.state, "unknown");
      assert.match(trialText(stale, elapsed.wall).label, /stale/);
      assert.doesNotMatch(mergeLineText(stale)?.text ?? "", /clean/);
      assert.doesNotMatch(JSON.stringify(mergeSection(stale, elapsed.wall)), /clean/);
      assert.equal(statusMerge(stale)?.state, "unknown");
      assert.equal(conflictNote(stale), null);
    }
  }
});

test("empty and failed reads retain only the same thread's stale warning until a known change", async () => {
  const time = { wall: 9000, tick: 100 };
  const clock = () => time;
  const first = await readPage(wanted, new Map(), async () => ({ one: conflict }), clock);
  assert.equal(pageView(first, time).shown.one?.state, "conflict");
  const empty = await readPage(wanted, first, async () => ({}), clock);
  const failed = await readPage(wanted, empty, async () => { throw new Error("private"); }, clock);
  for (const page of [empty, failed, scopePage([...wanted, { id: "two", scope }], failed)]) {
    const { one, two } = pageView(page, time).shown;
    assert.equal(two, undefined);
    assert.equal(one?.state, "unknown");
    assert.match(mergeLineText(one)?.text ?? "", /stale.*conflict/);
    assert.match(conflictNote(one)!, /stale.*conflict/);
    assert.match(trialText(one, time.wall).label, /stale.*conflict/);
    assert.match(trialText(one, time.wall).content, /git merge-tree/);
    assert.equal(statusMerge(one)?.state, "unknown");
  }
  assert.equal(scopePage([{ id: "one", scope: "other" }], failed).size, 0);
  assert.equal(scopePage([{ id: "two", scope }], failed).size, 0);
  for (const change of [
    { head: "3".repeat(40) }, { base: "other" }, { clone: true }, { state: "none" as const },
    { observation: { ...clean.observation!, checkout: "a".repeat(64) } },
  ]) {
    const page = await readPage(wanted, failed, async () => ({ one: { ...clean, state: "unknown", trial: null, ...change } }), clock);
    assert.doesNotMatch(trialText(pageView(page, time).shown.one, time.wall).content, /Attempt /);
  }
  const ok = await readPage(wanted, failed, async () => ({ one: clean }), clock);
  assert.equal(pageView(ok, time).shown.one?.state, "clean");
  const gap = await readPage(wanted, ok, async () => ({}), clock);
  assert.notEqual(pageView(gap, time).shown.one?.state, "clean");
});

test("incomplete, inconsistent, over-budget or late observations never grant fresh success", async () => {
  const seen = clean.observation!;
  for (const invalid of [
    { reportedAt: undefined }, { reportedAt: 12004 }, { reportedAt: 12001 + CHECK_MS },
    { observation: { ...seen, sentAt: undefined } }, { observation: { ...seen, sentAt: seen.askedAt - 1 } },
    { observation: { ...seen, until: seen.until + 1 } }, { observation: { ...seen, sentAt: seen.until } },
    { state: "unknown" as const }, { dirty: null }, { trial: undefined },
  ]) {
    const clock = () => ({ wall: 13000, tick: 20 });
    const page = await readPage(wanted, new Map(), async () => ({ one: { ...clean, ...invalid } }), clock);
    assert.notEqual(pageView(page, clock()).shown.one?.state, "clean");
  }
  const time = { wall: 13000, tick: 20 };
  const page = await readPage(wanted, new Map(), async () => {
    time.tick += CHECK_MS;
    return { one: clean };
  }, () => time);
  assert.notEqual(pageView(page, time).shown.one?.state, "clean");
  assert.equal(asOf({ ...clean, reportedAt: 12004 }, 13000).state, "unknown");
});

function replay() {
  const time = { wall: 9000, tick: 100 };
  let page: Awaited<ReturnType<typeof readPage>> = new Map();
  return {
    time,
    advance(ms: number) {
      time.wall += ms;
      time.tick += ms;
    },
    async read(facts?: MergeFacts | Error) {
      page = await readPage(wanted, page, async (): Promise<Record<string, MergeFacts>> => {
        if (facts instanceof Error) throw facts;
        return facts ? { one: structuredClone(facts) } : {};
      }, () => time);
      return pageView(page, time);
    },
    view: () => pageView(page, time),
  };
}

const newerConflict: MergeFacts = {
  ...conflict, at: 42000, checkedAt: 42000, reportedAt: 42005,
  trial: { head, baseTip, attempts: [{ at: 42002, ms: 3, result: "conflict" }] },
  observation: { checkout, askedAt: 40000, sentAt: 41000, until: 40000 + CHECK_MS },
};

test("a later RPC cannot restart the budget of an expired observation", async () => {
  const page = replay();
  assert.equal((await page.read(clean)).shown.one?.state, "clean");
  page.advance(CHECK_MS + 1);
  assert.equal(page.view().shown.one?.state, "unknown");
  assert.equal((await page.read(clean)).shown.one?.state, "unknown");
  await page.read();
  assert.notEqual((await page.read(clean)).shown.one?.state, "clean");
});

test("a repeated cache response only spends the original budget, even if sent again", async () => {
  const page = replay();
  const first = await page.read(clean);
  page.advance(5000);
  const cached = await page.read(clean);
  assert.equal(cached.shown.one?.state, "clean");
  assert.equal(cached.next, first.next - 5000);
  page.advance(5000);
  const resent = await page.read({ ...clean, observation: { ...clean.observation!, sentAt: 12000 } });
  assert.equal(resent.next, first.next - 10000);
  page.advance(resent.next);
  assert.equal(page.view().shown.one?.state, "unknown");
});

test("older success cannot replace a newer conflict, including after a gap", async () => {
  const page = replay();
  await page.read(clean);
  page.advance(CHECK_MS);
  assert.equal((await page.read(newerConflict)).shown.one?.state, "conflict");
  for (const incoming of [clean, undefined, clean]) {
    const got = (await page.read(incoming)).shown.one;
    assert.notEqual(got?.state, "clean");
    assert.match(mergeLineText(got, page.time.wall)?.text ?? "", /conflict/);
    assert.match(trialText(got, page.time.wall).label, /conflict/);
  }
});

test("a successful retry remains readable as history across empty and failed reads", async () => {
  const retry: MergeFacts = {
    ...clean,
    trial: { head, baseTip, attempts: [{ at: 1000, ms: 2, result: "failed" }, ...clean.trial!.attempts] },
  };
  const page = replay();
  assert.equal((await page.read(retry)).shown.one?.state, "clean");
  for (const gap of [undefined, new Error("private"), { ...clean, state: "unknown" as const, trial: null }]) {
    const got = (await page.read(gap)).shown.one;
    assert.equal(got?.state, "unknown");
    const line = mergeLineText(got, page.time.wall)!;
    assert.match(line.text, /stale/);
    assert.doesNotMatch(line.text, /trial failed|conflict|clean/);
    const reader = trialText(got, page.time.wall);
    assert.match(reader.label, /stale.*history/);
    assert.match(reader.content, /Attempt .*command failed\nRetry .*no conflict/);
    assert.doesNotMatch(reader.content, /private/);
    assert.equal(conflictNote(got), null);
    assert.equal(statusMerge(got, page.time.wall)?.state, "unknown");
    assert.doesNotMatch(JSON.stringify(mergeSection(got, page.time.wall)), /clean|trial failed/);
  }
  const removed = await page.read({ ...clean, state: "none", trial: null });
  assert.doesNotMatch(trialText(removed.shown.one, page.time.wall).content, /Attempt /);
});

test("contradictory success at the same observation time cannot clear a warning", async () => {
  const page = replay();
  await page.read(conflict);
  await page.read();
  const got = await page.read({
    ...clean, at: conflict.at, checkedAt: conflict.checkedAt, reportedAt: conflict.reportedAt, observation: conflict.observation,
    trial: { head, baseTip, attempts: [{ at: 11002, ms: 3, result: "clean" }] },
  });
  assert.match(trialText(got.shown.one, page.time.wall).label, /stale.*conflict/);
});

test("a pending refresh and its completion share the server start time, only a real tip check renews freshness", async () => {
  const page = replay();
  await page.read(clean);
  page.advance(CHECK_MS);
  const seen = newerConflict.observation!;
  const pending = await page.read({
    ...clean, state: "unknown", observation: { ...seen, until: seen.askedAt, sentAt: seen.askedAt },
  });
  assert.equal(pending.shown.one?.state, "unknown");
  const replayed = await page.read({ ...clean, observation: seen });
  assert.notEqual(replayed.shown.one?.state, "clean");

  const refreshed = await page.read({ ...clean, observation: seen, checkedAt: 42000, reportedAt: 42005 });
  assert.equal(refreshed.shown.one?.state, "clean");
  assert.equal(refreshed.next, CHECK_MS - 1000);
  assert.match(trialText(refreshed.shown.one, page.time.wall).label, /cached/);
  assert.deepEqual(refreshed.shown.one?.trial, clean.trial);
});

test("a gap retains the original time bound even when only the monotonic clock advanced", async () => {
  const page = replay();
  await page.read(clean);
  page.time.tick += 3000;
  await page.read(new Error("offline"));
  page.time.tick += 4000;
  const stillFresh = await page.read(clean);
  assert.equal(stillFresh.shown.one?.state, "clean");
  assert.equal(stillFresh.next, CHECK_MS - 8000);
  page.time.tick += CHECK_MS;
  await page.read();
  assert.notEqual((await page.read(clean)).shown.one?.state, "clean");
});
