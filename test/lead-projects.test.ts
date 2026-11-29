// A thread that status calls a project is given the lead rules, and the two
// are decided by the same definition: each case below asserts what status
// says for `project`, what the rules say, and that they agree.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createLeadRules, createLeadStore, createRules } from "../src/lead-rules.ts";
import { statusReport, withWorkerRules } from "../src/status.ts";
import { type ThreadFacts, derive } from "../src/state.ts";
import { buildOverview, projectIds } from "../src/tree.ts";
import { type DispatchFacts, type WorkerSettings, createWorkerRules, createWorkerStore } from "../src/worker-rules.ts";
import { HOUR, NOW, thread } from "./fixtures.ts";
import { memoryKv } from "./memory.ts";

const LEAD = readFileSync(new URL("../rules/lead.md", import.meta.url), "utf8");
const WORKER = readFileSync(new URL("../rules/worker.md", import.meta.url), "utf8");
const ON: WorkerSettings = { enabled: true, extra: "" };
const first = (threadId: string, text: string): DispatchFacts => ({ threadId, status: "pending", attempt: "start-turn", initiator: "agent", text });
const settle = () => new Promise((done) => setImmediate(done));

/** cow's two rule pieces wired as server.ts wires them. */
function setup(options: { lead?: WorkerSettings; leadText?: string | null } = {}) {
  const kv = memoryKv();
  const leadStore = createLeadStore(kv);
  const workerStore = createWorkerStore(kv);
  const lead = createLeadRules({
    store: leadStore,
    rules: options.leadText === undefined ? LEAD : options.leadText,
    settings: () => options.lead ?? ON,
    now: () => 1000,
    warn: () => undefined,
    workerBrief: (threadId) => workerStore.has(threadId),
  });
  const worker = createWorkerRules({ store: workerStore, rules: WORKER, settings: () => ON, now: () => 1000, warn: () => undefined });
  return { leadStore, rules: createRules(lead, worker) };
}
type Rules = ReturnType<typeof setup>["rules"];

interface Said {
  project: boolean;
  leadRules: boolean;
  workerRules: boolean;
  noLeadRules?: string;
}

/** What `bb cow status --json` says of each thread under Main, built from the same threads and marks. */
function status(threads: readonly ThreadFacts[], marked: readonly string[], rules: Rules): Map<string, Said> {
  const projects = projectIds(threads, marked, "main");
  const deriveThread = (t: ThreadFacts) => derive(t, undefined, NOW, null, null, null, { project: projects.has(t.id), main: t.id === "main", seenSeq: null });
  const overview = buildOverview(threads, "main", deriveThread, NOW, { note: () => null, todos: () => [], marked: (id) => marked.includes(id) });
  const report = withWorkerRules(statusReport(overview, NOW, false), rules.worker, rules.lead, rules.whyNotLead);
  const said = new Map<string, Said>();
  for (const line of [report.main, ...report.queue, ...report.threads, ...report.parked, ...report.settle, ...report.kept, ...report.archived]) {
    said.set(line.id, { project: line.project, leadRules: line.leadRules!, workerRules: line.workerRules!, ...(line.noLeadRules ? { noLeadRules: line.noLeadRules } : {}) });
  }
  return said;
}

/** Status's `project` and the rules agree: a project gets the lead rules, or status says why not. */
function agree(said: Map<string, Said>, except: readonly string[] = []) {
  for (const [id, line] of said) {
    if (except.includes(id)) continue;
    assert.equal(line.project === line.leadRules || line.noLeadRules !== undefined, true, `${id}: project ${line.project}, leadRules ${line.leadRules}`);
    if (line.noLeadRules !== undefined) assert.deepEqual([line.project, line.leadRules], [true, false], `${id} has a reason only as a project without the lead rules`);
  }
}

const main = thread({ id: "main", createdAt: 1 });

test("a plain thread gains its first thread under it while cow runs: it is a project and gets the lead rules", async () => {
  const { leadStore, rules } = setup();
  leadStore.setMains(["main"]);
  const a = thread({ id: "a", parentThreadId: "main", createdAt: 2 });
  await rules.dispatch(first("a", "Please look into the build."));
  leadStore.placed([main, a]);
  assert.deepEqual(status([main, a], [], rules).get("a"), { project: false, leadRules: false, workerRules: false });
  // bb's event for the new thread: what server.ts passes on.
  const b = thread({ id: "b", parentThreadId: "a", createdAt: 3 });
  leadStore.placed([b]);
  const said = status([main, a, b], [], rules);
  assert.deepEqual(said.get("a"), { project: true, leadRules: true, workerRules: false });
  assert.equal(rules.instructions("a"), LEAD.trim());
  assert.deepEqual(said.get("b"), { project: false, leadRules: false, workerRules: false });
  agree(said);
});

test("the same, known only from the read when cow loads", () => {
  const { leadStore, rules } = setup();
  leadStore.setMains(["main"]);
  const threads = [main, thread({ id: "a", parentThreadId: "main", createdAt: 2 }), thread({ id: "b", parentThreadId: "a", createdAt: 3 })];
  assert.equal(rules.lead("a"), false, "nothing known yet");
  // The one listing server.ts makes when it loads.
  leadStore.placed(threads);
  const said = status(threads, [], rules);
  assert.deepEqual(said.get("a"), { project: true, leadRules: true, workerRules: false });
  agree(said);
});

test("a worker with an open helper keeps the worker rules, and status says why it has no lead rules", async () => {
  const { leadStore, rules } = setup();
  leadStore.setMains(["main"]);
  await rules.dispatch(first("w", "WORKER BRIEF\n\nShip it."));
  await settle();
  const threads = [main, thread({ id: "w", parentThreadId: "main", createdAt: 2 }), thread({ id: "helper", parentThreadId: "w", createdAt: 3 })];
  leadStore.placed(threads);
  const said = status(threads, [], rules);
  assert.deepEqual(said.get("w"), { project: true, leadRules: false, workerRules: true, noLeadRules: "worker-brief" });
  assert.equal(rules.instructions("w"), WORKER.trim());
  agree(said);
});

test("a thread whose only helper is archived is still a project for status, so it keeps the lead rules", async () => {
  const { leadStore, rules } = setup();
  leadStore.setMains(["main"]);
  await rules.dispatch(first("w", "WORKER BRIEF\n"));
  await settle();
  const threads = [
    main,
    thread({ id: "a", parentThreadId: "main", createdAt: 2 }),
    thread({ id: "gone", parentThreadId: "a", createdAt: 3, archivedAt: NOW - HOUR }),
    thread({ id: "w", parentThreadId: "main", createdAt: 4 }),
    thread({ id: "w-gone", parentThreadId: "w", createdAt: 5, archivedAt: NOW - HOUR }),
  ];
  leadStore.placed(threads);
  const said = status(threads, [], rules);
  // Archiving the last helper changes neither: a thread that has had threads under it stays a project.
  assert.deepEqual(said.get("a"), { project: true, leadRules: true, workerRules: false });
  assert.deepEqual(said.get("w"), { project: true, leadRules: false, workerRules: true, noLeadRules: "worker-brief" });
  agree(said);
});

test("a marked thread, a Main and a PROJECT BRIEF thread get the lead rules as before", async () => {
  const { leadStore, rules } = setup();
  leadStore.setMains(["main"]);
  await leadStore.setProject("marked", true, 1);
  await rules.dispatch(first("brief", "PROJECT BRIEF\n\nThe roadmap."));
  await rules.dispatch(first("marked-worker", "WORKER BRIEF\n"));
  await leadStore.setProject("marked-worker", true, 2);
  await settle();
  const threads = [
    main,
    thread({ id: "marked", parentThreadId: "main", createdAt: 2 }),
    thread({ id: "brief", parentThreadId: "main", createdAt: 3 }),
    thread({ id: "marked-worker", parentThreadId: "main", createdAt: 4 }),
    thread({ id: "kid", parentThreadId: "marked-worker", createdAt: 5 }),
  ];
  leadStore.placed(threads);
  const said = status(threads, ["marked", "marked-worker"], rules);
  assert.deepEqual(said.get("main"), { project: true, leadRules: true, workerRules: false });
  assert.deepEqual(said.get("marked"), { project: true, leadRules: true, workerRules: false });
  assert.deepEqual(said.get("marked-worker"), { project: true, leadRules: true, workerRules: false });
  // A PROJECT BRIEF thread talks with the person before it is a project: the one way lead rules go beyond status's `project`.
  assert.deepEqual(said.get("brief"), { project: false, leadRules: true, workerRules: false });
  agree(said, ["brief"]);
});

test("a mark taken off a thread with open threads under it: a plain one stays a project, a worker goes back to its rules", async () => {
  const { leadStore, rules } = setup();
  leadStore.setMains(["main"]);
  await rules.dispatch(first("w", "WORKER BRIEF\n"));
  await settle();
  await leadStore.setProject("a", true, 1);
  await leadStore.setProject("w", true, 2);
  const threads = [
    main,
    thread({ id: "a", parentThreadId: "main", createdAt: 2 }),
    thread({ id: "a-kid", parentThreadId: "a", createdAt: 3 }),
    thread({ id: "w", parentThreadId: "main", createdAt: 4 }),
    thread({ id: "w-kid", parentThreadId: "w", createdAt: 5 }),
  ];
  leadStore.placed(threads);
  assert.deepEqual([rules.lead("a"), rules.lead("w")], [true, true]);
  await leadStore.setProject("a", false, 3);
  await leadStore.setProject("w", false, 4);
  const said = status(threads, [], rules);
  assert.deepEqual(said.get("a"), { project: true, leadRules: true, workerRules: false });
  assert.deepEqual(said.get("w"), { project: true, leadRules: false, workerRules: true, noLeadRules: "worker-brief" });
  agree(said);
});

test("the setting off gives nobody the lead rules, and every project says so; an unreadable rule file says that", async () => {
  const threads = [main, thread({ id: "a", parentThreadId: "main", createdAt: 2 }), thread({ id: "b", parentThreadId: "a", createdAt: 3 })];
  for (const [options, why] of [
    [{ lead: { enabled: false, extra: "" } }, "setting-off"],
    [{ leadText: null }, "rules-unreadable"],
  ] as const) {
    const { leadStore, rules } = setup(options);
    leadStore.setMains(["main"]);
    await leadStore.setProject("marked", true, 1);
    leadStore.placed(threads);
    const said = status([...threads, thread({ id: "marked", parentThreadId: "main", createdAt: 4 })], ["marked"], rules);
    for (const id of ["main", "a", "marked"]) assert.deepEqual(said.get(id), { project: true, leadRules: false, workerRules: false, noLeadRules: why }, `${id}, ${why}`);
    assert.deepEqual(said.get("b"), { project: false, leadRules: false, workerRules: false });
    agree(said);
  }
});

test("a deleted thread is forgotten: its parent is a project only while bb lists a thread under it", async () => {
  const { leadStore, rules } = setup();
  leadStore.setMains(["main"]);
  const a = thread({ id: "a", parentThreadId: "main", createdAt: 2 });
  const b = thread({ id: "b", parentThreadId: "a", createdAt: 3 });
  leadStore.placed([main, a, b]);
  assert.equal(rules.lead("a"), true);
  await leadStore.forget("b");
  // An older listing that still has it does not bring it back.
  leadStore.placed([main, a, b]);
  const said = status([main, a], [], rules);
  assert.deepEqual(said.get("a"), { project: false, leadRules: false, workerRules: false });
  agree(said);
  // A hidden thread is not listed, so it makes no project either.
  leadStore.placed([{ id: "h", parentThreadId: "a", visibility: "hidden" }]);
  assert.equal(rules.lead("a"), false);
  // A thread moved to another parent moves the fact with it.
  leadStore.placed([{ id: "c", parentThreadId: "a" }]);
  leadStore.placed([{ id: "c", parentThreadId: "main" }]);
  assert.equal(rules.lead("a"), false);
});

test("the threads status lists reach the store before status asks it, so the two read the same listing", async () => {
  const { createActions } = await import("../src/actions.ts");
  const raw = (id: string, parent: string | null) => ({ id, projectId: "proj_1", title: id, parentThreadId: parent, status: "idle", archivedAt: null, createdAt: 1 });
  const threads = [raw("main", null), raw("a", "main"), raw("b", "a")];
  const bb = {
    pluginId: "cow",
    storage: { kv: memoryKv() },
    realtime: { publish: () => undefined },
    log: { warn: () => undefined, info: () => undefined },
    sdk: {
      threads: {
        list: async (args: { threadIds?: string[]; offset?: number }) => ((args.offset ?? 0) > 0 ? [] : threads.filter((t) => !args.threadIds || args.threadIds.includes(t.id))),
        experimental_listPluginMetadata: async ({ threadIds }: { threadIds: string[] }) => ({ threads: threadIds.map((threadId) => ({ threadId, metadata: {} })) }),
        updatePluginMetadata: async () => undefined,
        events: { list: async () => [] },
        interactions: { list: async () => [] },
      },
      projects: { list: async () => [] },
    },
  };
  const { rules, leadStore } = setup();
  leadStore.setMains(["main"]);
  const actions = createActions(bb as never, async () => ({ mains: { proj_1: "main" }, currentProjectId: "proj_1" }), undefined, undefined, undefined, undefined, (listed) => leadStore.placed(listed));
  assert.equal(rules.lead("a"), false);
  const report = withWorkerRules(await actions.status("main", "proj_1"), rules.worker, rules.lead, rules.whyNotLead);
  const a = report.threads.find((line) => line.id === "a")!;
  assert.deepEqual([a.project, a.leadRules, a.noLeadRules], [true, true, undefined]);
});
