import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { hostData } from "./host-data.ts";
import { type MergeEnvironment, createMergeWatch } from "../src/merge/backend.ts";
import { CHECK_MS, HISTORY, asOf, checkoutScope, matchesCheckout, trialFor, trialText } from "../src/merge/evidence.ts";
import { RepoLocks, defaultDeps, resetVersionCheck, workOutBounded } from "../src/merge/facts.ts";
import { mergeInput } from "../src/merge/host.ts";
import { pageView, readPage } from "../src/merge/page.ts";
import { type MergeFacts, conflictNote, mergeFactsSchema, mergeLineText, mergeSection, statusMerge } from "../src/merge/text.ts";

const baseTip = "1".repeat(40);
const head = "2".repeat(40);
const env = { id: "checkout", hostId: "machine", path: "folder", baseBranch: "main", defaultBranch: null };
const clean: MergeFacts = {
  state: "clean", why: null, branch: "work", base: "main", baseTip, head, clone: false,
  ahead: 1, behind: 0, dirty: false, conflictCount: 0, conflicts: [], at: 100, checkedAt: 100,
  trial: { baseTip, head, attempts: [{ at: 102, ms: 3, result: "clean" }] },
  observation: { checkout: "a".repeat(64), askedAt: 100, until: 100 + CHECK_MS },
};

function repository(t: TestContext) {
  resetVersionCheck();
  const path = mkdtempSync(join(tmpdir(), "cow-trial-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", ...args,
  ], { cwd: path, encoding: "utf8" }).trim();
  const commit = (text: string) => {
    writeFileSync(join(path, "file"), text);
    git("add", "file");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const base = commit("one");
  git("checkout", "-qb", "work");
  return { git, commit, base, path };
}

test("host and watch record only merge-tree attempts for this checkout and exact pair", async (t) => {
  const { git, commit, base, path } = repository(t);
  let now = 1000;
  const locks = new RepoLocks();
  const deps = defaultDeps();
  const run = deps.git;
  const commands: string[][] = [];
  let fail: "exit" | "output" | null = "exit";
  deps.now = () => now;
  deps.git = async (cwd, args, options) => {
    if (args[0] === "merge-tree") {
      commands.push([...args]);
      now += 7;
      if (fail === "exit") return { code: 128, stdout: "", stderr: "private diagnostic" };
      if (fail === "output") return { code: 0, stdout: `${head}\0unrelated\0`, stderr: "" };
    }
    return run(cwd, args, options);
  };
  const watch = createMergeWatch({
    environmentOf: async () => ({ ...env, path }),
    compute: async (environment, known) => {
      const got = await workOutBounded(locks, mergeInput(hostData, environment), known && mergeFactsSchema.parse(known), deps);
      return mergeFactsSchema.parse(got);
    },
    now: deps.now,
    changed: () => undefined,
  });
  const read = async () => mergeFactsSchema.parse((await watch.settled(["worker"], 5000)).worker);
  const next = () => { now += CHECK_MS; return read(); };
  assert.equal(trialText(await read(), now).label, "not run");
  assert.equal(commands.length, 0);

  const branch = commit("two");
  const first = await next();
  assert.equal(first.state, "unknown");
  assert.equal(first.trial?.attempts[0]?.result, "failed");
  assert.equal(first.trial?.attempts[0]?.ms, 7);
  assert.doesNotMatch(trialText(first, now).content, /private diagnostic/);
  assert.deepEqual((await read()).trial, first.trial);
  assert.equal(commands.length, 1);

  fail = null;
  const retry = await next();
  assert.deepEqual(commands[1], ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", base, branch]);
  assert.deepEqual(retry.trial?.attempts.map((run) => run.result), ["failed", "clean"]);
  const { content } = trialText(retry, now);
  assert.ok(content.includes(`git ${commands[1]!.join(" ")}`));
  assert.match(content, /Checkout host/);
  assert.match(content, /command failed\nRetry .*no conflict/);
  assert.match(content, /no application tests/);
  assert.ok(!content.includes(path) && !content.includes(env.hostId));
  assert.ok(await matchesCheckout(retry, checkoutScope(env.id, env.hostId, path)));
  assert.ok(!await matchesCheckout(retry, checkoutScope(env.id, env.hostId, env.path)));

  writeFileSync(join(path, "new"), "untracked");
  const cached = await next();
  assert.equal(commands.length, 2);
  assert.deepEqual(cached.trial, retry.trial);
  assert.ok(cached.checkedAt > retry.checkedAt);
  assert.match(trialText(cached, now).label, /cached.*uncommitted changes excluded/);

  const moved = commit("three");
  const work = await next();
  assert.equal(work.trial?.head, moved);
  assert.equal(work.trial?.attempts.length, 1);
  git("checkout", "-q", "main");
  const newBase = commit("different");
  git("checkout", "-q", "work");
  const clash = await next();
  assert.equal(clash.trial?.baseTip, newBase);
  assert.deepEqual(clash.trial?.attempts.map((run) => run.result), ["conflict"]);
  assert.match(conflictNote(clash)!, /conflicts with main/);
  assert.doesNotMatch(trialText(clash, now).content, /Retry/);
  assert.equal(commands.length, 4);

  commit("four");
  fail = "output";
  for (let i = 0; i <= HISTORY; i++) {
    const invalid = await next();
    assert.equal(invalid.state, "unknown");
    assert.equal(invalid.trial?.attempts.length, Math.min(i + 1, HISTORY));
    assert.ok(invalid.trial?.attempts.every((run) => run.result === "invalid"));
    assert.doesNotMatch(trialText(invalid, now).content, /no conflict|unrelated/);
  }
});

for (const gap of ["offline", "unreadable tips"] as const) {
  test(`a real retry keeps attempts after an interruption (${gap}) without publishing or reusing an old answer`, async (t) => {
    const { path, commit } = repository(t);
    commit("two");
    let place = { ...env, path };
    let now = 1000;
    let mode: "failed" | "clean" | typeof gap = "failed";
    let attempts = 0;
    const locks = new RepoLocks();
    const deps = defaultDeps();
    const run = deps.git;
    const offset = gap === "offline" ? 2000 : -2000;
    deps.now = () => now + offset;
    deps.git = async (cwd, args, options) => {
      if (mode === "unreadable tips" && args[0] === "rev-parse") return { code: 128, stdout: "", stderr: "" };
      if (args[0] === "rev-list") now += 2;
      if (args[0] === "merge-tree") {
        attempts++;
        now += 5;
        if (mode === "failed") return { code: 128, stdout: "", stderr: "" };
      }
      return run(cwd, args, options);
    };
    const watch = createMergeWatch({
      environmentOf: async () => place,
      compute: async (environment, known) => {
        if (mode === "offline") throw new Error("offline");
        return workOutBounded(locks, mergeInput(hostData, environment), known && mergeFactsSchema.parse(known), deps);
      },
      now: () => now,
      changed: () => undefined,
    });
    const next = async (step: typeof gap | "failed" | "clean") => {
      mode = step;
      now += 61_000;
      return mergeFactsSchema.parse((await watch.settled(["worker"], 5000)).worker);
    };
    const first = await next("failed");
    assert.equal(first.trial?.attempts[0]?.result, "failed");
    assert.equal(first.trial?.attempts[0]?.at, now + offset - 5);
    assert.equal(trialText(first, now).label, "command failed · working tree unknown");
    const missing = await next(gap);
    assert.equal(missing.state, "unknown");
    assert.ok(!missing.trial);
    assert.match(trialText(missing, now).label, /stale.*command failed/);
    assert.match(trialText(missing, now).content, /Attempt .*5 ms · command failed/);
    assert.equal(attempts, 1);
    const retry = await next("clean");
    assert.equal(attempts, 2);
    assert.equal(retry.state, "clean");
    assert.equal(asOf(retry, now - 7 + CHECK_MS - 1).state, "clean");
    assert.equal(asOf(retry, now - 7 + CHECK_MS).state, "unknown");
    assert.deepEqual(retry.trial?.attempts[0], first.trial?.attempts[0]);
    assert.match(trialText(retry, now).content, /command failed\nRetry .*no conflict/);

    for (let i = 0; i < 2; i++) {
      const interrupted = await next(gap);
      assert.equal(interrupted.state, "unknown");
      assert.doesNotMatch(trialText(interrupted, now).content, /no conflict|git merge-tree/);
    }
    const recovered = await next("clean");
    assert.equal(attempts, 3);
    assert.deepEqual(recovered.trial?.attempts.map((run) => run.result), ["failed", "clean", "clean"]);
    assert.deepEqual((await next("clean")).trial, recovered.trial);
    assert.equal(attempts, 3);
    await next(gap);
    commit("three");
    assert.equal((await next("clean")).trial?.attempts.length, 1);
    assert.equal(attempts, 4);
    await next(gap);
    place = { ...place, hostId: "other" };
    assert.equal((await next("clean")).trial?.attempts.length, 1);
    assert.equal(attempts, 5);
  });
}

test("the trial may start after the tip check but must have finished before it can count", () => {
  assert.equal(asOf(clean, 105).state, "clean");
  assert.match(trialText(clean, 105).label, /no conflict/);
  for (const at of [103, 100 + 86_400_000]) {
    const future = { ...clean, trial: { ...clean.trial!, attempts: [{ ...clean.trial!.attempts[0]!, at }] } };
    assert.equal(asOf(future, 105).state, "unknown");
    assert.equal(trialText(future, 105).label, "unavailable");
    assert.doesNotMatch(trialText(asOf(future, 105), 105).content, /git merge-tree|no conflict/);
  }
  assert.equal(asOf({ ...clean, checkedAt: 104 }, 200).state, "unknown");
  assert.equal(asOf({ ...clean, checkedAt: 150 }, 200).state, "clean");
});

test("unrelated data, legacy clean facts and malformed or mismatched trial records cannot attest to a run", () => {
  const unrelated = { label: "checked", checker: "supported", passing: 8, section: "merge-tree", output: "clean" };
  for (const value of [
    unrelated, { ...clean, trial: undefined }, { ...clean, head: baseTip }, { ...clean, baseTip: head },
    { ...clean, trial: { ...clean.trial, head: "a".repeat(41) } }, { ...clean, trial: { ...clean.trial, attempts: [] } },
    { ...clean, trial: { ...clean.trial, attempts: [{ at: 102, ms: 2, result: "failed" }] } },
    { ...clean, trial: { ...clean.trial, attempts: Array(HISTORY + 1).fill(clean.trial!.attempts[0]) } },
    { ...clean, trial: { ...clean.trial, note: "raw output" } },
  ]) {
    const facts = value as MergeFacts;
    assert.equal(trialFor(facts), null);
    assert.doesNotMatch(trialText(facts, 200).content, /git merge-tree|no conflict|raw output/);
  }
  assert.equal(trialText(undefined, 200).label, "unavailable");
  assert.equal(trialText({ ...clean, trial: null, state: "none" }, 200).label, "not run");
  assert.equal(trialText({ ...clean, observation: undefined }, 200).label, "unavailable");
  assert.equal(asOf({ ...clean, dirty: null }, 200).state, "unknown");
  assert.equal(asOf({ ...clean, trial: undefined }, 200).state, "unknown");
  const long = { head: head.padEnd(64, "a"), baseTip: baseTip.padEnd(64, "b") };
  assert.equal(trialFor({ ...clean, ...long, trial: { ...clean.trial!, ...long } })?.head, long.head);
});

test("an expired answer stays stale while refreshing and is replaced on host failure or missing environment", async () => {
  let now = 100;
  let reject!: (cause: Error) => void;
  let present = true;
  const watch = createMergeWatch({
    environmentOf: async () => present ? env : null,
    compute: async () => {
      if (now !== 100) return new Promise((_, fail) => { reject = fail; });
      now = 105; // The successful command started at 102 and took 3 ms.
      return clean;
    },
    now: () => now,
    changed: () => undefined,
  });
  const old = (await watch.settled(["worker"], 1000)).worker!;
  assert.equal(old.state, "clean");
  now += CHECK_MS;
  assert.equal(asOf(old, now).state, "unknown");
  assert.match(trialText(old, now).label, /stale/);
  assert.equal(watch.read(["worker"]).worker?.state, "unknown");
  const waiting = await watch.settled(["worker"], 5);
  assert.match(trialText(waiting.worker, now).label, /stale/);
  assert.equal(watch.peek(["worker"]).worker?.state, "unknown");
  assert.equal(asOf({ ...old, observation: { ...old.observation!, askedAt: now, until: now + CHECK_MS } }, now).state, "unknown");
  reject(new Error("diagnostic"));
  const lost = (await watch.settled(["worker"], 1000)).worker!;
  assert.equal(lost.state, "unknown");
  assert.equal(trialText(lost, now).label, "unavailable");
  assert.doesNotMatch(trialText(lost, now).content, /diagnostic|no conflict/);
  present = false;
  now += CHECK_MS;
  assert.deepEqual(watch.read(["worker"]), {});
  assert.deepEqual(await watch.settled(["worker"], 1000), {});
});

test("reusing a thread or environment id never passes facts across checkout, host or base changes", async () => {
  let now = 100;
  let place: MergeEnvironment = env;
  const known: (MergeFacts | null)[] = [];
  const watch = createMergeWatch({
    environmentOf: async () => place,
    compute: async (_, previous) => {
      known.push(previous);
      return { ...clean, at: now, checkedAt: now, trial: { ...clean.trial!, attempts: [{ result: "clean", at: now, ms: 1 }] } };
    },
    now: () => now,
    changed: () => undefined,
  });
  for (const change of [{}, { hostId: "other" }, { path: "elsewhere" }, { baseBranch: "release" }, { id: "new" }]) {
    place = { ...place, ...change };
    assert.deepEqual(watch.read(["worker"]), {});
    const got = (await watch.settled(["worker"], 1000)).worker!;
    assert.ok(await matchesCheckout(got, checkoutScope(place.id, place.hostId, place.path)));
    assert.ok(!await matchesCheckout(got, null));
    now += 60_000;
  }
  assert.deepEqual(known, [null, null, null, null, null]);
});

const conflict: MergeFacts = {
  ...clean, state: "conflict", conflictCount: 1, conflicts: ["file"],
  trial: { head, baseTip, attempts: [{ at: 102, ms: 3, result: "conflict" }] },
};

test("a conflict stays readable but stale during lookup, lookup failure and host outage, only on its checkout", async () => {
  let now = 100;
  let place: MergeEnvironment = env;
  let offline = false;
  let failLookup = false;
  let resume!: () => void;
  const watch = createMergeWatch({
    environmentOf: async () => {
      if (failLookup) {
        await new Promise<void>((done) => { resume = done; });
        throw new Error("private");
      }
      return place;
    },
    compute: async () => {
      if (offline) throw new Error("private");
      now += 5;
      return { ...conflict, reportedAt: now };
    },
    now: () => now,
    changed: () => undefined,
  });
  const stale = (facts: MergeFacts | undefined) => {
    assert.ok(facts);
    const parsed = mergeFactsSchema.parse(facts);
    assert.equal(parsed.state, "unknown");
    assert.match(trialText(parsed, now).label, /^stale · conflict/);
    assert.match(conflictNote(parsed)!, /stale.*conflict/);
    assert.doesNotMatch(trialText(parsed, now).content, /private/);
  };
  const read = async () => (await watch.settled(["worker"], 1000)).worker;
  assert.equal((await read())?.state, "conflict");
  now += CHECK_MS * 2;
  failLookup = true;
  stale(watch.peek(["worker"]).worker);
  stale(watch.read(["worker"]).worker);
  assert.equal(watch.peek(["other"]).other, undefined);
  resume();
  stale(await read());
  now += CHECK_MS * 2;
  failLookup = false;
  offline = true;
  stale(await read());
  now += CHECK_MS * 2;
  place = { ...env, baseBranch: "different" };
  assert.doesNotMatch(trialText(await read(), now).content, /Attempt /);
});

test("a shared environment can lend a current conflict but no attempts or stale warning", async () => {
  let now = 100;
  let present = true;
  const watch = createMergeWatch({
    environmentOf: async () => present ? env : null,
    compute: async () => {
      now += 5;
      return { ...conflict, reportedAt: 105 };
    },
    now: () => now,
    changed: () => undefined,
  });
  const read = async (id: string) => (await watch.settled([id], 1000))[id];
  assert.equal((await read("one"))?.state, "conflict");
  const later = await read("two");
  assert.equal(later?.state, "conflict");
  assert.equal(later?.trial, undefined);
  assert.equal(later?.lastTrial, undefined);
  assert.equal(trialText(later, now).label, "unavailable");
  now += CHECK_MS;
  assert.match(trialText(await read("one"), now).label, /stale.*conflict/);
  assert.equal(watch.peek(["two"]).two, undefined);
  now += CHECK_MS;
  present = false;
  const removed = await read("one");
  assert.equal(removed?.state, "none");
  assert.doesNotMatch(trialText(removed, now).content, /Attempt /);
});

test("the server charges time in flight and a replay cannot renew a successful check", async () => {
  let now = 100;
  let tick = 0;
  const watch = createMergeWatch({
    environmentOf: async () => env,
    compute: async () => {
      now += 5;
      tick += CHECK_MS - 1;
      return { ...clean, reportedAt: 105 };
    },
    now: () => now,
    tick: () => tick,
    changed: () => undefined,
  });
  const read = async () => (await watch.settled(["worker"], 1000)).worker!;
  assert.equal((await read()).state, "clean");
  tick++;
  assert.equal(watch.peek(["worker"]).worker?.state, "unknown");
  now += CHECK_MS;
  assert.equal((await read()).state, "unknown");
});

test("removing a checkout retires retry history even after a successful attempt", async () => {
  let now = 100;
  let present = true;
  const watch = createMergeWatch({
    environmentOf: async () => present ? env : null,
    compute: async () => {
      now += 5;
      return {
        ...clean, reportedAt: now,
        trial: { head, baseTip, attempts: [{ at: 10, ms: 5, result: "failed" }, ...clean.trial!.attempts] },
      };
    },
    now: () => now,
    changed: () => undefined,
  });
  const read = async () => (await watch.settled(["worker"], 1000)).worker;
  assert.equal((await read())?.state, "clean");
  now += 2 * CHECK_MS;
  present = false;
  const removed = await read();
  assert.equal(removed?.state, "none");
  assert.doesNotMatch(trialText(removed, now).content, /Attempt /);
});

test("reading a retirement notice cannot make the replacement check look older", async () => {
  let now = 100;
  let place: MergeEnvironment = env;
  let started!: () => void;
  let finish!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const watch = createMergeWatch({
    environmentOf: async () => place,
    compute: async () => {
      if (place === env) {
        now += 5;
        return { ...conflict, reportedAt: now };
      }
      const at = now;
      started();
      await new Promise<void>((resolve) => { finish = resolve; });
      return {
        ...clean, base: place.baseBranch, at, checkedAt: at, reportedAt: now,
        trial: { head, baseTip, attempts: [{ at, ms: 3, result: "clean" }] },
      };
    },
    now: () => now,
    changed: () => undefined,
  });
  const read = async () => (await watch.settled(["worker"], 1000)).worker!;
  assert.equal((await read()).state, "conflict");
  place = { ...env, baseBranch: "other" };
  now += 2 * CHECK_MS;
  const replacing = read();
  await running;
  now += 10;
  const retired = watch.peek(["worker"]).worker!;
  finish();
  const replacement = await replacing;
  assert.equal(retired.state, "none");
  assert.equal(replacement.state, "clean");
  assert.ok(retired.observation!.askedAt <= replacement.observation!.askedAt);
});

for (const refreshFirst of ["one", "two"]) {
  test(`staggered readers see the current checkout conflict when ${refreshFirst} refreshes first`, async () => {
    let now = 0;
    let checks = 0;
    const trial: MergeFacts["trial"] = {
      head, baseTip, attempts: [{ at: 10, ms: 3, result: "failed" }, ...conflict.trial!.attempts],
    };
    const watch = createMergeWatch({
      environmentOf: async () => env,
      compute: async () => {
        checks++;
        const checkedAt = now + 100;
        now += 5;
        return { ...conflict, trial, checkedAt, reportedAt: checkedAt + 5 };
      },
      now: () => now,
      changed: () => undefined,
    });
    const scope = checkoutScope(env.id, env.hostId, env.path);
    for (let cycle = 0; cycle < 4; cycle++) {
      const start = cycle * (CHECK_MS + 1);
      const first = cycle === 0 ? "one" : refreshFirst;
      for (const id of [first, first === "one" ? "two" : "one"]) {
        now = start + (id === first ? 0 : 100);
        const answer = (await watch.settled([id], 1000))[id];
        assert.equal(answer?.state, "conflict", `${id} at ${now}`);
        const facts = mergeFactsSchema.parse(answer);
        assert.deepEqual(watch.peek([id])[id], answer);
        assert.equal(statusMerge(facts, now)?.state, "conflict");
        assert.equal(facts.observation!.askedAt, start);
        assert.ok(facts.observation!.until <= start + CHECK_MS);
        if (id === "one") assert.deepEqual(facts.trial, trial);
        else {
          assert.equal(facts.trial, undefined);
          assert.equal(facts.lastTrial, undefined);
        }
        const browser = { wall: Date.now(), tick: 0 };
        const page = await readPage([{ id, scope }], new Map(), async () => ({ [id]: facts }), () => browser);
        const { shown, next } = pageView(page, browser);
        assert.equal(next, facts.observation!.until - now);
        assert.equal(mergeLineText(shown[id])?.text, "conflicts in 1 file");
        assert.equal(mergeSection(shown[id], Date.now())?.rows[0]?.text, "conflicts in 1 file");
        assert.match(conflictNote(shown[id])!, /^its branch conflicts with main/);
        if (id === "two") {
          assert.equal(trialText(shown[id], Date.now()).label, "unavailable");
          const expired = pageView(page, { ...browser, tick: next }).shown[id];
          assert.equal(expired?.state, "unknown");
          assert.equal(conflictNote(expired), null);
          const gap = await readPage([{ id, scope }], page, async () => ({}));
          assert.equal(pageView(gap).shown[id], undefined);
        }
      }
      assert.equal(checks, cycle + 1);
      now = start + CHECK_MS;
      assert.equal(watch.peek(["two"]).two, undefined);
    }
  });
}

test("only a verified conflict can be shared from the checkout cache", async () => {
  for (const answer of [
    { ...clean, reportedAt: 105 },
    { ...conflict, reportedAt: 104 },
    { ...conflict, reportedAt: 105, head: "3".repeat(40) },
    { ...conflict, reportedAt: 105, trial: undefined },
    conflict,
  ]) {
    let now = 100;
    const watch = createMergeWatch({
      environmentOf: async () => env,
      compute: async () => {
        const checkedAt = now;
        now += 5;
        return answer.state === "clean" ? { ...answer, checkedAt, reportedAt: now } : answer;
      },
      now: () => now,
      changed: () => undefined,
    });
    await watch.settled(["one"], 1000);
    assert.equal((await watch.settled(["two"], 1000)).two, undefined);
    if (answer.state === "clean") {
      now += CHECK_MS;
      assert.equal((await watch.settled(["two"], 1000)).two, undefined);
      assert.equal(watch.peek(["one"]).one?.state, "clean");
    }
  }
});

test("removal retires a shared conflict even when another thread keeps that checkout current", async () => {
  let now = 100;
  let present = true;
  const watch = createMergeWatch({
    environmentOf: async (id) => id === "one" || present ? env : null,
    compute: async () => {
      const checkedAt = now;
      now += 5;
      return { ...conflict, checkedAt, reportedAt: now };
    },
    now: () => now,
    changed: () => undefined,
  });
  const read = async (id: string) => (await watch.settled([id], 1000))[id];
  await read("one");
  assert.equal((await read("two"))?.state, "conflict");
  now = 50_000;
  await read("one");
  const shared = (await read("two"))!;
  assert.equal(shared.state, "conflict");
  present = false;
  now = 60_200;
  const removed = (await read("two"))!;
  assert.equal(removed?.state, "none");
  assert.equal((await read("one"))?.state, "conflict");
  assert.equal(watch.peek(["two"]).two?.state, "none");

  const wanted = [{ id: "two", scope: checkoutScope(env.id, env.hostId, env.path) }];
  const page = await readPage(wanted, new Map(), async () => ({ two: shared }));
  const retired = await readPage(wanted, page, async () => ({ two: removed }));
  const replay = await readPage(wanted, retired, async () => ({ two: shared }));
  assert.equal(conflictNote(pageView(replay).shown.two), null);
});
