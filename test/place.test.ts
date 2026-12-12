import assert from "node:assert/strict";
import test from "node:test";
import { draftAsk } from "../src/asks/ask.ts";
import { parkNow } from "../src/park.ts";
import { type LeadFacts, createLeadRules, createLeadStore } from "../src/lead-rules.ts";
import type { Kv } from "../src/kv.ts";
import { PLACE_STEPS, type PlaceRecord, type PlaceRole, besideMain, continuesFrom, noticed, openIds, placeMarks, placeRefusal, statusPlace, withPlace } from "../src/place/place.ts";
import { type PlaceDeps, createPlaces } from "../src/place/service.ts";
import type { ProjectMark } from "../src/shared.ts";
import type { ThreadFacts } from "../src/state.ts";
import { statusReport, statusText } from "../src/status.ts";
import { buildOverview, projectIds } from "../src/tree.ts";
import { LIMITS, derive } from "../src/state.ts";
import { activity } from "./fixtures.ts";

function memoryKv(): Kv & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    set: async (key, value) => void data.set(key, structuredClone(value)),
    delete: async (key) => void data.delete(key),
    list: async (prefix = "") => [...data.keys()].filter((key) => key.startsWith(prefix)),
  };
}

let created = 0;
function thread(id: string, more: Partial<ThreadFacts> = {}): ThreadFacts {
  created += 1;
  return {
    id,
    projectId: "proj_a",
    title: id,
    parentThreadId: null,
    status: "idle",
    hasPendingInteraction: false,
    archivedAt: null,
    lastReadAt: null,
    latestAttentionAt: 0,
    createdAt: created,
    sectionId: null,
    parentNotifications: "auto",
    ...more,
  };
}

/** A small bb: threads that `update` changes as bb does (a new parent gives its section), and every call recorded. */
function world(threads: ThreadFacts[], options: { main?: string; marks?: string[]; fail?: (call: string) => boolean; enabled?: boolean } = {}) {
  const byId = new Map(threads.map((each) => [each.id, { ...each }]));
  const mains: Record<string, string> = options.main ? { proj_a: options.main } : {};
  const marks = new Map<string, ProjectMark>((options.marks ?? []).map((id) => [id, { at: 1, by: null }]));
  const calls: string[] = [];
  const sent: { threadId: string; text: string }[] = [];
  const logged: { answer: string; what: string }[] = [];
  let enabled = options.enabled ?? true;
  const fail = (call: string) => {
    calls.push(call);
    if (options.fail?.(call)) throw new Error(`bb refused ${call}`);
  };
  const kv = memoryKv();
  const deps: PlaceDeps = {
    kv,
    now: () => 1000,
    enabled: () => enabled,
    thread: async (id) => (byId.has(id) ? { ...byId.get(id)! } : null),
    threads: async () => [...byId.values()].map((each) => ({ ...each })),
    update: async (update) => {
      const target = byId.get(update.threadId)!;
      const parts = Object.keys(update).filter((key) => key !== "threadId").sort();
      fail(`update ${update.threadId} ${parts.map((key) => `${key}=${String((update as unknown as Record<string, unknown>)[key])}`).join(" ")}`);
      if (update.parentThreadId !== undefined) {
        target.parentThreadId = update.parentThreadId;
        target.sectionId = update.parentThreadId === null ? "sec_old_parent" : (byId.get(update.parentThreadId)?.sectionId ?? null);
      }
      if (update.parentNotifications !== undefined) target.parentNotifications = update.parentNotifications;
      if (update.sectionId !== undefined) target.sectionId = update.sectionId;
      if (update.title !== undefined) target.title = update.title;
    },
    mains: async () => ({ ...mains }),
    chooseMain: async (projectId, id) => {
      fail(`main ${projectId} ${id}`);
      if (id === null) delete mains[projectId];
      else mains[projectId] = id;
    },
    mark: async (id) => marks.get(id) ?? null,
    setMark: async (id, mark) => {
      fail(`mark ${id} ${mark === null ? "off" : "on"}`);
      if (mark === null) marks.delete(id);
      else marks.set(id, mark);
    },
    lead: (id) => ({ main: Object.values(mains).includes(id), project: marks.has(id) || [...byId.values()].some((each) => each.parentThreadId === id), projectBrief: false }),
    brief: (_id, text) => /^\s*(WORKER|PROJECT) BRIEF\s*$/m.test(text.split("\n").find((line) => line.trim() !== "") ?? ""),
    send: async (threadId, text) => {
      fail(`send ${threadId}`);
      sent.push({ threadId, text });
    },
    log: async (entry) => void logged.push({ answer: entry.answer, what: entry.what }),
    changed: () => undefined,
    warn: () => undefined,
  };
  const places = createPlaces(deps);
  /**
   * A thread's first message, as bb's hook reports it. bb gives every new
   * thread's first message `initiator: "user"` and no sender; "app" is a
   * thread the person starts in bb's app (Hand off to new thread), "agent"
   * one an agent starts with `bb thread spawn` (origin "cli"), "cli" one
   * the person starts with it in a terminal.
   */
  const first = (threadId: string, text: string, how: "app" | "agent" | "cli" = "app") =>
    places.dispatch({ threadId, projectId: byId.get(threadId)?.projectId ?? "proj_a", status: "pending", attempt: "start-turn", initiator: "user", senderThreadId: null, origin: how === "app" ? "app" : "cli", text });
  return { byId, mains, marks, calls, sent, logged, kv, deps, places, first, setEnabled: (on: boolean) => void (enabled = on) };
}

const HANDOFF = (id: string) => `Continue from @thread:${id} with a new provider.\n\nKeep going with the plan.`;

// ---- the first line ---------------------------------------------------------

test("only the first non-empty line, in bb's form, names the thread before", () => {
  assert.equal(continuesFrom(HANDOFF("thr_old1")), "thr_old1");
  assert.equal(continuesFrom("\n   Continue from @thread:thr_old1"), "thr_old1");
  assert.equal(continuesFrom("Continue from @thread:thr_old1."), "thr_old1");
  assert.equal(continuesFrom("> Continue from @thread:thr_old1"), null, "a quoted line");
  assert.equal(continuesFrom("Please read this.\nContinue from @thread:thr_old1"), null, "lower down");
  assert.equal(continuesFrom("We could Continue from @thread:thr_old1"), null, "not at the start");
  assert.equal(continuesFrom("Continue from thread thr_old1"), null);
  assert.equal(continuesFrom(""), null);
});

test("an offer needs a Main or a project of the same bb project, not itself, and no brief", () => {
  const source = { projectId: "proj_a", title: "Old", main: false, project: true, projectBrief: false };
  const base = { threadId: "thr_new", projectId: "proj_a", text: HANDOFF("thr_old"), brief: false, source };
  assert.deepEqual(noticed(base), { beforeId: "thr_old", beforeTitle: "Old", role: "project" });
  assert.deepEqual(noticed({ ...base, source: { ...source, main: true } })?.role, "main");
  assert.deepEqual(noticed({ ...base, source: { ...source, project: false, projectBrief: true } })?.role, "project");
  assert.equal(noticed({ ...base, source: { ...source, project: false } }), null, "an ordinary thread");
  assert.equal(noticed({ ...base, source: { ...source, projectId: "proj_b" } }), null, "another bb project");
  assert.equal(noticed({ ...base, text: HANDOFF("thr_new") }), null, "itself");
  assert.equal(noticed({ ...base, brief: true }), null, "a WORKER BRIEF or PROJECT BRIEF thread");
  assert.equal(noticed({ ...base, source: null }), null, "unknown");
});

test("the dispatch hook records an offer only for a first message, and says whether it was the person's", async () => {
  const w = world([thread("old", { title: "Old work" }), thread("kid", { parentThreadId: "old" }), thread("new"), thread("agentnew"), thread("later"), thread("plain"), thread("ordinary")]);
  await w.first("new", HANDOFF("old"));
  assert.equal(w.places.offer("new")?.beforeTitle, "Old work");
  assert.equal(w.places.offeredTitle("new"), "Old work");
  await w.first("agentnew", HANDOFF("old"), "agent");
  assert.equal(w.places.offer("agentnew")?.byPerson, false);
  assert.equal(w.places.offeredTitle("agentnew"), null, "an agent's spawn gets no rules from this");
  await w.places.dispatch({ threadId: "later", projectId: "proj_a", status: "idle", attempt: "start-turn", initiator: "user", senderThreadId: null, origin: null, text: HANDOFF("old") });
  assert.equal(w.places.offer("later"), null, "a later message");
  await w.places.dispatch({ threadId: "plain", projectId: "proj_a", status: "pending", attempt: "start-turn", initiator: "system", senderThreadId: null, origin: null, text: HANDOFF("old") });
  assert.equal(w.places.offer("plain"), null, "a notice of bb's");
  await w.first("ordinary", HANDOFF("kid"));
  assert.equal(w.places.offer("ordinary"), null, "kid is an ordinary thread");
  assert.deepEqual(w.calls, [], "noticing moves nothing");
});

test("with the setting off, nothing is noticed, shown or taken", async () => {
  const w = world([thread("old", { title: "Old" }), thread("kid", { parentThreadId: "old" }), thread("new")]);
  await w.first("new", HANDOFF("old"));
  w.setEnabled(false);
  assert.equal(w.places.offer("new"), null);
  assert.deepEqual(w.places.state().offers, []);
  await assert.rejects(w.places.decide({ threadId: "new", beforeId: "old", answer: "take" }, "key"), /turned off/);
  assert.deepEqual(w.calls, []);
  const off = world([thread("old"), thread("kid", { parentThreadId: "old" }), thread("new")], { enabled: false });
  await off.first("new", HANDOFF("old"));
  off.setEnabled(true);
  assert.equal(off.places.offer("new"), null);
});

// ---- taking it ---------------------------------------------------------------

function projectWorld(options: { fail?: (call: string) => boolean } = {}) {
  return world(
    [
      thread("main", { title: "Main" }),
      thread("old", { title: "Billing", parentThreadId: "main", sectionId: "sec_main", parentNotifications: "stuck" }),
      thread("w1", { title: "Worker one", parentThreadId: "old", parentNotifications: "auto" }),
      thread("w2", { title: "Parked worker", parentThreadId: "old", parentNotifications: "off" }),
      thread("gone", { title: "Done long ago", parentThreadId: "old", archivedAt: 5 }),
      thread("new", { title: "Fresh", parentThreadId: "main", sectionId: "sec_main", parentNotifications: "auto" }),
    ],
    { main: "main", marks: ["old"], ...options },
  );
}

test("taking a project's place: role, place, threads under it, titles, message, in that order", async () => {
  const w = projectWorld();
  await w.first("new", HANDOFF("old"));
  const record = await w.places.decide({ threadId: "new", beforeId: "old", answer: "take" }, "key");
  assert.equal(record?.state, "done");
  assert.deepEqual(record?.done, [...PLACE_STEPS]);
  assert.deepEqual(w.calls, [
    "mark new on",
    "update new parentNotifications=stuck parentThreadId=main",
    // bb gave it its new parent's section, so the thread before's is set after, alone.
    "update new sectionId=sec_main",
    "update w1 parentNotifications=auto parentThreadId=new",
    "update w2 parentNotifications=off parentThreadId=new",
    "update new title=Billing",
    "update old title=Billing (previous)",
    "send new",
  ]);
  assert.equal(w.byId.get("w1")!.parentThreadId, "new");
  assert.equal(w.byId.get("w2")!.parentNotifications, "off", "each keeps its own notifications");
  assert.equal(w.byId.get("gone")!.parentThreadId, "old", "an archived one stays");
  assert.ok(w.marks.has("old"), "the thread before keeps its mark");
  assert.match(w.sent[0]!.text, /^From cow, not the user:/);
  assert.match(w.sent[0]!.text, /“Worker one” \(w1\)/);
  assert.match(w.sent[0]!.text, /capabilities .*stay with the thread before/);
  assert.equal(w.places.offer("new"), null, "the offer is answered");
  assert.equal(w.logged[0]?.answer, "take");
});

test("taking a Main's place: Main changes, the new thread stays at the root, and the thread before is listed under it", async () => {
  const w = world(
    [thread("main", { title: "Main", sectionId: "sec_1" }), thread("w1", { parentThreadId: "main", parentNotifications: "stuck" }), thread("new", { title: "Handed off", sectionId: "sec_2" })],
    { main: "main" },
  );
  await w.first("new", HANDOFF("main"));
  assert.equal(w.places.offer("new")?.role, "main");
  assert.deepEqual(besideMain(w.places.state(), "main", "proj_a"), ["new"], "while it asks, it is listed under Main");
  const record = await w.places.decide({ threadId: "new", beforeId: "main", answer: "take" }, "key");
  assert.equal(record?.state, "done");
  assert.equal(w.mains.proj_a, "new");
  assert.deepEqual(w.calls.slice(0, 3), ["main proj_a new", "update new sectionId=sec_1", "update w1 parentNotifications=stuck parentThreadId=new"]);
  assert.equal(w.byId.get("new")!.parentThreadId, null);
  assert.deepEqual(besideMain(w.places.state(), "new", "proj_a"), ["main"]);
  const marks = placeMarks(w.places.state());
  assert.equal(marks.get("new")?.kind, "took");
  assert.equal(marks.get("main")?.kind, "taken");
});

test("each check refuses with its reason and changes nothing", async () => {
  const cases: { name: string; setup: (w: ReturnType<typeof projectWorld>) => void; reason: RegExp }[] = [
    { name: "new archived", setup: (w) => void (w.byId.get("new")!.archivedAt = 9), reason: /new thread is archived/ },
    { name: "before archived", setup: (w) => void (w.byId.get("old")!.archivedAt = 9), reason: /thread before is archived/ },
    { name: "before deleted", setup: (w) => void w.byId.delete("old"), reason: /no longer exists/ },
    { name: "other project", setup: (w) => void (w.byId.get("new")!.projectId = "proj_b"), reason: /different bb projects/ },
    { name: "new under before", setup: (w) => void (w.byId.get("new")!.parentThreadId = "w1"), reason: /new thread is under the thread before/ },
    { name: "before under new", setup: (w) => void (w.byId.get("old")!.parentThreadId = "new"), reason: /thread before is under the new thread/ },
    {
      name: "no longer a project",
      setup: (w) => {
        w.marks.delete("old");
        for (const id of ["w1", "w2", "gone"]) w.byId.get(id)!.parentThreadId = "main";
      },
      reason: /no longer a Main or a project/,
    },
  ];
  for (const each of cases) {
    const w = projectWorld();
    await w.first("new", HANDOFF("old"));
    each.setup(w);
    const before = JSON.stringify([...w.byId.values()]);
    await assert.rejects(w.places.decide({ threadId: "new", beforeId: "old", answer: "take" }, "key"), each.reason, each.name);
    assert.deepEqual(w.calls, [], each.name);
    assert.equal(JSON.stringify([...w.byId.values()]), before, each.name);
    assert.notEqual(w.places.offer("new"), null, `${each.name}: the offer stays`);
  }
  // A Main's place needs a thread at the root.
  const w = world([thread("main", { title: "Main" }), thread("x"), thread("new", { parentThreadId: "x" })], { main: "main" });
  await w.first("new", HANDOFF("main"));
  await assert.rejects(w.places.decide({ threadId: "new", beforeId: "main", answer: "take" }, "key"), /a Main has no parent/);
  assert.deepEqual(w.calls, []);
});

test("a failure after each step leaves a record that both finish and undo work from", async () => {
  const steps = ["mark new", "update new parent", "update w2", "update old title", "send new"];
  for (const failing of steps) {
    for (const then of ["finish", "undo"] as const) {
      let broken = true;
      const w = projectWorld({ fail: (call) => broken && call.startsWith(failing) });
      const original = JSON.stringify([...w.byId.values()]);
      await w.first("new", HANDOFF("old"));
      const record = (await w.places.decide({ threadId: "new", beforeId: "old", answer: "take" }, "key"))!;
      assert.equal(record.state, "partial", failing);
      assert.ok(record.failed, failing);
      assert.equal(placeMarks(w.places.state()).get("new")?.kind, "took");
      assert.equal(withPlace({ waitingOnYou: false, doing: "", next: "" }, placeMarks(w.places.state()).get("new"), false).waitingOnYou, true, "a move part-way waits on the person");
      broken = false;
      const after = (await w.places.decide({ threadId: "new", beforeId: "old", answer: then }, "key"))!;
      if (then === "finish") {
        assert.equal(after.state, "done", failing);
        assert.equal(w.byId.get("w2")!.parentThreadId, "new");
        assert.equal(w.byId.get("new")!.title, "Billing");
        assert.equal(w.sent.length, 1);
      } else {
        assert.equal(after.state, "undone", failing);
        assert.equal(JSON.stringify([...w.byId.values()]), original, `${failing}: everything is back`);
        assert.equal(w.marks.has("new"), false);
      }
    }
  }
});

test("undo puts back the role, the parents, the notifications, the sections and both titles, and skips what was archived since", async () => {
  const w = projectWorld();
  const original = JSON.stringify([...w.byId.values()]);
  await w.first("new", HANDOFF("old"));
  await w.places.decide({ threadId: "new", beforeId: "old", answer: "take" }, "key");
  const undone = (await w.places.decide({ threadId: "new", beforeId: "old", answer: "undo" }, "key"))!;
  assert.equal(undone.state, "undone");
  assert.equal(JSON.stringify([...w.byId.values()]), original);
  assert.equal(w.marks.has("new"), false);
  assert.match(w.sent[1]!.text, /took back/);
  assert.equal(placeMarks(w.places.state()).size, 0, "a record taken back marks nothing");

  const m = world([thread("main", { title: "Main", sectionId: "sec_1" }), thread("w1", { parentThreadId: "main", sectionId: "sec_1" }), thread("new", { title: "Handed off", sectionId: "sec_2" })], { main: "main" });
  await m.first("new", HANDOFF("main"));
  await m.places.decide({ threadId: "new", beforeId: "main", answer: "take" }, "key");
  m.byId.get("w1")!.archivedAt = 50;
  const back = (await m.places.decide({ threadId: "new", beforeId: "main", answer: "undo" }, "key"))!;
  assert.equal(back.state, "undone");
  assert.equal(m.mains.proj_a, "main");
  assert.equal(m.byId.get("new")!.title, "Handed off");
  assert.equal(m.byId.get("new")!.sectionId, "sec_2");
  assert.equal(m.byId.get("main")!.title, "Main");
  assert.equal(m.byId.get("w1")!.parentThreadId, "new", "archived since: left where it is");
  assert.match(back.notes.join(" "), /archived since/);
});

test("only a reference clears the offer and changes nothing", async () => {
  const w = projectWorld();
  await w.first("new", HANDOFF("old"));
  assert.equal(await w.places.decide({ threadId: "new", beforeId: "old", answer: "reference" }, "key"), null);
  assert.equal(w.places.offer("new"), null);
  assert.equal(w.places.offeredTitle("new"), null);
  assert.deepEqual(w.calls, []);
  await assert.rejects(w.places.decide({ threadId: "new", beforeId: "old", answer: "take" }, "key"), /no open offer/);
});

test("the move touches no ask, capability or permission: its only calls are bb's thread updates, Main, the mark and one message", async () => {
  const w = projectWorld();
  await w.first("new", HANDOFF("old"));
  await w.places.decide({ threadId: "new", beforeId: "old", answer: "take" }, "key");
  for (const call of w.calls) assert.match(call, /^(update|main|mark|send) /);
  assert.deepEqual(w.sent.map((each) => each.threadId), ["new"], "the thread before is not messaged");
});

test("placeRefusal checks the place of each thread without bb", () => {
  const facts = { id: "a", projectId: "p", title: "A", parentThreadId: null, archivedAt: null };
  assert.equal(placeRefusal({ thread: facts, before: { ...facts, id: "b" }, parentOf: () => null, role: "main" }), null);
  assert.match(placeRefusal({ thread: null, before: facts, parentOf: () => null, role: "main" })!, /no longer exists/);
});

// ---- the first turn ----------------------------------------------------------

test("an offered thread the person started gets the lead rules and the added text from its first turn; an agent's gets nothing", async () => {
  const w = world([thread("old", { title: "Billing" }), thread("kid", { parentThreadId: "old" }), thread("mine"), thread("theirs")]);
  await w.first("mine", HANDOFF("old"));
  await w.first("theirs", HANDOFF("old"), "agent");
  const store = createLeadStore(memoryKv());
  const rules = createLeadRules({
    store,
    rules: "LEAD RULES",
    settings: () => ({ enabled: true, extra: "" }),
    now: () => 1,
    warn: () => undefined,
    offered: (id) => w.places.offeredTitle(id),
    offeredRules: "This thread was started to continue from “{title}”.",
  });
  assert.equal(rules.instructions("mine"), "LEAD RULES\n\nThis thread was started to continue from “Billing”.");
  assert.equal(rules.instructions("theirs"), null);
  await w.places.decide({ threadId: "mine", beforeId: "old", answer: "reference" }, "key");
  assert.equal(rules.instructions("mine"), null, "only a reference: no longer given");
  const facts: LeadFacts = store.facts("mine");
  assert.equal(facts.marked, false);
});

// ---- the page and status ------------------------------------------------------

test("a root thread offered a Main's place is listed under Main and in the queue, not under Outside Main", async () => {
  const w = world([thread("main", { title: "Main" }), thread("new", { title: "Handed off" }), thread("stray", { title: "Stray" })], { main: "main" });
  await w.first("new", HANDOFF("main"));
  const state = w.places.state();
  const marks = placeMarks(state);
  const threads = [...w.byId.values()];
  const overview = buildOverview(threads, "main", (each) => withPlace(derive(each, undefined, 2000), marks.get(each.id), each.archivedAt !== null), 2000, {
    note: () => null,
    todos: () => [],
    beside: besideMain(state, "main", "proj_a"),
  });
  assert.ok(overview.lines.some((line) => line.thread.id === "new"));
  assert.ok(overview.queue.some((line) => line.thread.id === "new"));
  assert.match(overview.queue.find((line) => line.thread.id === "new")!.derived.doing, /continues “Main” \(Main\): let it take its place\?/);
  assert.deepEqual(overview.outside.lines.map((line) => line.thread.id), ["stray"]);
});

test("a record survives a restart", async () => {
  const w = projectWorld();
  await w.first("new", HANDOFF("old"));
  await w.places.decide({ threadId: "new", beforeId: "old", answer: "take" }, "key");
  const again = createPlaces({ ...({} as PlaceDeps), kv: w.kv, enabled: () => true } as PlaceDeps);
  await again.load();
  const records: PlaceRecord[] = again.state().records;
  assert.equal(records[0]?.state, "done");
});

// ---- who started it ----------------------------------------------------------

test("only a first message from bb's app counts as the person's: bb reports every spawn as the user's, with no sender", async () => {
  const w = world([thread("old", { title: "Billing" }), thread("kid", { parentThreadId: "old" }), thread("app"), thread("agent"), thread("cli"), thread("sent")]);
  await w.first("app", HANDOFF("old"), "app");
  await w.first("agent", HANDOFF("old"), "agent");
  await w.first("cli", HANDOFF("old"), "cli");
  await w.places.dispatch({ threadId: "sent", projectId: "proj_a", status: "pending", attempt: "start-turn", initiator: "user", senderThreadId: "old", origin: "app", text: HANDOFF("old") });
  assert.equal(w.places.offer("app")?.byPerson, true);
  for (const id of ["agent", "cli", "sent"]) {
    assert.equal(w.places.offer(id)?.byPerson, false, id);
    assert.equal(w.places.offeredTitle(id), null, `${id}: no rules from its first turn`);
  }
});

// ---- the queue, whatever the line's state ----------------------------------------

test("an open offer is in the queue whatever the line's state, until it is answered", async () => {
  const w = world([thread("main", { title: "Main" }), thread("old", { title: "Billing", parentThreadId: "main" }), thread("kid", { parentThreadId: "old" }), thread("new", { parentThreadId: "main" })], { main: "main", marks: ["old"] });
  await w.first("new", HANDOFF("old"));
  const park = { at: 10, reason: "later", pickUp: { kind: "none" }, checkedAt: 10 } as unknown as Parameters<typeof derive>[3];
  const states: Record<string, { status: string; park?: Parameters<typeof derive>[3]; keep?: Parameters<typeof derive>[9]; reply?: boolean }> = {
    running: { status: "active" },
    idle: { status: "idle" },
    done: { status: "idle", reply: true },
    parked: { status: "idle", park },
    kept: { status: "idle", keep: { words: null, at: 10 } },
  };
  for (const [name, how] of Object.entries(states)) {
    const threads = [...w.byId.values()].map((each) => (each.id === "new" ? { ...each, status: how.status } : each));
    const activity = how.reply ? { lastEventAt: 5, turn: { phase: "completed" as const, at: 5, failed: false }, latestStep: "", output: "finished", ask: null, refusals: [] } : undefined;
    const build = (state = w.places.state()) => {
      const marks = placeMarks(state, openIds(threads));
      return buildOverview(
        threads,
        "main",
        (each) => withPlace(derive(each, each.id === "new" ? activity : undefined, 2000, each.id === "new" ? how.park : null, null, null, null, null, null, each.id === "new" ? how.keep : null), marks.get(each.id), each.archivedAt !== null),
        2000,
        { note: () => null, todos: () => [], marked: (id) => w.marks.has(id), beside: besideMain(state, "main", "proj_a", openIds(threads)) },
      );
    };
    const overview = build();
    const line = overview.queue.find((each) => each.thread.id === "new");
    assert.ok(line, `${name}: in the queue`);
    assert.equal(line!.derived.place?.kind, "offer", name);
    assert.ok(!overview.settle.some((each) => each.thread.id === "new"), `${name}: not to settle`);
    const answered = build({ ...w.places.state(), offers: [] });
    assert.ok(!answered.queue.some((each) => each.thread.id === "new") || name === "parked", `${name}: answered, the offer no longer holds it in the queue`);
  }
});

test("an offer whose new thread or thread before is archived or deleted leaves the queue and status by itself", async () => {
  const w = world([thread("main", { title: "Main" }), thread("old", { title: "Billing", parentThreadId: "main" }), thread("kid", { parentThreadId: "old" }), thread("new", { parentThreadId: "main" }), thread("root")], { main: "main", marks: ["old"] });
  await w.first("new", HANDOFF("old"));
  await w.first("root", HANDOFF("main"));
  const all = [...w.byId.values()];
  assert.equal(placeMarks(w.places.state(), openIds(all)).get("new")?.kind, "offer");
  const archivedBefore = all.map((each) => (each.id === "old" ? { ...each, archivedAt: 50 } : each));
  assert.equal(placeMarks(w.places.state(), openIds(archivedBefore)).has("new"), false, "the thread before archived");
  const deletedBefore = all.filter((each) => each.id !== "old");
  assert.equal(placeMarks(w.places.state(), openIds(deletedBefore)).has("new"), false, "the thread before deleted");
  const archivedNew = all.map((each) => (each.id === "root" ? { ...each, archivedAt: 50 } : each));
  assert.ok(!besideMain(w.places.state(), "main", "proj_a", openIds(archivedNew)).includes("root"), "a root thread offered Main's place, archived: no longer listed under Main");
  assert.equal(placeMarks(w.places.state(), openIds(archivedNew)).has("root"), false);
});

// ---- consecutive switches ----------------------------------------------------

function switches(role: PlaceRole, fail?: (call: string) => boolean) {
  const parentThreadId = role === "main" ? null : "root";
  const w = world([
    ...(parentThreadId ? [thread(parentThreadId)] : []),
    thread("first", { title: "Work", parentThreadId, lastReadAt: 1 }), thread("middle", { lastReadAt: 1 }), thread("current"),
    thread("open", { parentThreadId: "first", status: "active" }),
    thread("parked", { parentThreadId: "first", parentNotifications: "off" }),
    thread("stray", { title: "Work", hasPendingInteraction: true }),
  ], { main: parentThreadId ?? "first", marks: parentThreadId ? ["first"] : [], fail });
  const take = async (beforeId: string, threadId: string) => {
    await w.first(threadId, HANDOFF(beforeId));
    return (await w.places.decide({ beforeId, threadId, answer: "take" }, "key"))!;
  };
  const reload = async () => {
    // The clock is fixed and the titles match. Read the newer record first.
    const places = createPlaces({ ...w.deps, kv: { ...w.kv, list: async (prefix) => (await w.kv.list(prefix)).reverse() } });
    await places.load();
    return places;
  };
  return { ...w, take, reload };
}

function switchedOverview(w: ReturnType<typeof switches>, places: typeof w.places, pending: "ask" | "permission" | null, now = 2000) {
  const threads = [...w.byId.values()];
  const main = w.mains.proj_a;
  const projects = projectIds(threads, w.marks.keys(), main);
  const state = places.state();
  const open = openIds(threads);
  const marks = placeMarks(state, open);
  const ask = draftAsk({
    threadId: "first", askedBy: "first", projectId: "proj_a", question: "Which date?",
    context: null, risk: null, proofs: [], options: [], optionsOnly: false,
  }, "date", 10, null);
  assert.ok(ask.ok);
  const overview = buildOverview(threads, main, (t) => {
    const permission = t.hasPendingInteraction ? activity({ ask: { kind: "permission", text: "Allow the build?", at: 10 } }) : undefined;
    const park = t.id === "parked" ? parkNow("later", { kind: "none" }, 10) : null;
    const raised = pending === "ask" && t.id === "first" ? { asks: [ask.value], brief: null } : null;
    const attention = { project: projects.has(t.id), main: t.id === main, seenSeq: null };
    return withPlace(derive(t, permission, now, park, null, null, attention, raised), marks.get(t.id), t.archivedAt !== null);
  }, now, { note: () => null, todos: () => [], marked: (id) => w.marks.has(id), beside: besideMain(state, main, "proj_a", open) });
  return { overview, report: statusReport(overview, now, false) };
}

test("a previous Main stays in Archived only for the usual listing period", async () => {
  const w = switches("main");
  await w.take("first", "middle");
  w.byId.get("first")!.archivedAt = 1200;
  const last = 1200 + LIMITS.archivedListedMs;
  for (const now of [last, last + 1]) {
    const { overview, report } = switchedOverview(w, w.places, null, now);
    const expected = now === last ? ["first"] : [];
    assert.deepEqual(overview.archived.map((line) => line.thread.id), expected);
    assert.deepEqual(report.archived.map((line) => line.id), expected);
    assert.ok(!overview.unarchived.includes("first"));
    assert.deepEqual(report.queue, []);
  }
});

for (const role of ["main", "project"] as const) {
  for (const pending of ["ask", "permission"] as const) {
    test(`${role} keeps the first thread's ${pending} through two switches and archiving the middle thread`, async () => {
      const w = switches(role);
      w.byId.get("first")!.hasPendingInteraction = pending === "permission";
      await w.take("first", "middle");
      assert.deepEqual(switchedOverview(w, w.places, pending).report.queue.map((line) => line.id), ["first"]);
      await w.take("middle", "current");
      const places = await w.reload();
      for (const archivedAt of [null, 1500]) {
        w.byId.get("middle")!.archivedAt = archivedAt;
        const { overview, report } = switchedOverview(w, places, pending);
        assert.deepEqual(overview.queue.map((line) => line.thread.id), ["first"]);
        assert.deepEqual(report.queue.map((line) => line.id), ["first"]);
        assert.match(report.queue[0].doing, pending === "ask" ? /Which date/ : /Allow the build/);
        assert.equal(report.queue[0].place?.placeTakenBy?.threadId, "middle");
        assert.deepEqual(report.outside.map((line) => line.id), ["stray"]);
        assert.deepEqual(report.parked.map((line) => line.id), ["parked"]);
        assert.ok(report.threads.some((line) => line.id === "open"));
        assert.equal([...report.threads, ...report.settle].filter((line) => line.id === "middle").length, archivedAt === null ? 1 : 0);
      }
      assert.equal(w.byId.get("first")!.parentThreadId, role === "main" ? null : "root");
      assert.equal(w.byId.get("parked")!.parentNotifications, "off");
    });
  }

  test(`${role} identifies both earlier contacts on the current line after ordinary archival`, async () => {
    const w = switches(role);
    await w.take("first", "middle");
    w.byId.get("first")!.archivedAt = 1200;
    await w.take("middle", "current");
    w.byId.get("middle")!.archivedAt = 1500;
    const { overview, report } = switchedOverview(w, await w.reload(), null);
    assert.deepEqual(overview.archived.map((line) => line.thread.id), ["middle", "first"]);
    assert.deepEqual(report.archived.map((line) => line.id), ["middle", "first"]);
    assert.ok(!overview.unarchived.includes("first") && !overview.unarchived.includes("middle"));
    assert.deepEqual(report.queue, []);
    const contact = role === "main" ? report.main : report.threads.find((line) => line.id === "current")!;
    assert.deepEqual(contact.place?.tookPlaceOf, { threadId: "middle", title: "Work", role, state: "done" });
    assert.deepEqual(contact.place?.previousThreadIds, ["middle", "first"]);
    assert.match(statusText(report), /Work \(current\).*\(middle\).*· first\]/);
  });

  test(`${role} refuses stale undo without effects and still undoes the latest switch`, async (t) => {
    const w = switches(role);
    await w.take("first", "middle");
    await w.take("middle", "current");
    const writes = t.mock.method(w.kv, "set");
    const deletes = t.mock.method(w.kv, "delete");
    const changed = t.mock.method(w.deps, "changed");
    const places = await w.reload();
    const snapshot = () => structuredClone([w.byId, w.marks, w.mains, w.calls, w.sent, w.logged, w.kv.data, places.state()]);
    const before = snapshot();
    const undo = (beforeId: string, threadId: string) => places.decide({ beforeId, threadId, answer: "undo" }, "key");
    await assert.rejects(undo("first", "middle"), /superseded/);
    assert.deepEqual(snapshot(), before);
    assert.equal(writes.mock.callCount(), 0);
    assert.equal(deletes.mock.callCount(), 0);
    assert.equal(changed.mock.callCount(), 0);
    for (const id of ["open", "parked"]) assert.equal(w.byId.get(id)!.parentThreadId, "current");

    assert.equal((await undo("middle", "current"))?.state, "undone");
    for (const id of ["open", "parked"]) assert.equal(w.byId.get(id)!.parentThreadId, "middle");
    if (role === "main") assert.equal(w.mains.proj_a, "middle");
    else assert.deepEqual([...w.marks.keys()], ["first", "middle"]);
    assert.deepEqual(statusPlace(placeMarks(places.state()).get("middle")!), {
      tookPlaceOf: { threadId: "first", title: "Work", role, state: "done" },
    });
    assert.equal((await undo("first", "middle"))?.state, "undone", "an undone successor no longer blocks undo");
  });
}

test("a Main switch stopped after choosing Main keeps pending lines while it waits for finish or undo", async () => {
  for (const answer of ["finish", "undo"] as const) {
    let broken = true;
    const w = switches("main", (call) => broken && call === "send current");
    await w.take("first", "middle");
    assert.equal((await w.take("middle", "current")).state, "partial");
    const places = await w.reload();
    const { report } = switchedOverview(w, places, "ask");
    assert.deepEqual(report.queue.map((line) => line.id).sort(), ["current", "first"]);
    assert.equal(report.main.place?.tookPlaceOf?.state, "partial");
    assert.equal(report.main.place?.previousThreadIds, undefined);
    await assert.rejects(places.decide({ beforeId: "first", threadId: "middle", answer: "undo" }, "key"), /superseded/);
    broken = false;
    const result = await places.decide({ beforeId: "middle", threadId: "current", answer }, "key");
    assert.equal(result?.state, answer === "finish" ? "done" : "undone");
    assert.deepEqual(switchedOverview(w, places, "ask").report.queue.map((line) => line.id), ["first"]);
  }
});

test("only unambiguous links in the same role and project extend a contact's history", async () => {
  const w = switches("main");
  const older = await w.take("first", "middle");
  const latest = await w.take("middle", "current");
  const projection = (records: PlaceRecord[]) => {
    const state = { ...w.places.state(), records };
    return [besideMain(state, "current", "proj_a"), statusPlace(placeMarks(state).get("current")!).previousThreadIds];
  };
  for (const other of [
    { ...older, projectId: "proj_b" }, { ...older, role: "project" as const },
    { ...older, state: "undone" as const }, { ...older, state: "partial" as const, done: [] },
    { ...older, threadId: "stray" },
  ]) assert.deepEqual(projection([latest, other]), [["middle"], undefined]);
  const unrelated = { ...older, threadId: "stray", beforeId: "current", projectId: "proj_b" };
  assert.deepEqual(projection([older, unrelated, latest]), [["middle", "first"], ["middle", "first"]]);
  const interrupted: PlaceRecord = { ...older, state: "partial", done: ["role"] };
  assert.deepEqual(projection([latest, interrupted]), [["middle", "first"], undefined]);
  const conflict = { ...older, beforeId: "stray" };
  for (const pair of [[conflict, older], [older, conflict]]) assert.deepEqual(projection([latest, ...pair]), [["middle"], undefined]);
  const cycle = { ...older, threadId: "first", beforeId: "current" };
  assert.deepEqual(projection([older, cycle, latest]), [["middle", "first"], undefined]);
  assert.deepEqual(besideMain(w.places.state(), "current", "proj_b"), []);
  assert.deepEqual(besideMain(w.places.state(), "current", "proj_a", new Set(["first", "current"])), ["middle", "first"]);
});
