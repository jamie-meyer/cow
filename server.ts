// cow's backend: remembers which thread is Main for each bb project, keeps
// cow's notes on a thread (why it is parked, why it was archived, which
// refused permissions were dismissed) in that thread's plugin metadata, and
// registers the `bb cow` CLI.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { CowError, createActions } from "./src/actions.ts";
import { Refusal } from "./src/kv.ts";
import { judgementSchema, rowSchema, type LedgerSummary } from "./src/ledger.ts";
import { registerLedger } from "./src/ledger-backend.ts";
import { type UsageReport, registerLimits } from "./src/limits-backend.ts";
import { type WatchReport, registerWatch } from "./src/watch-backend.ts";
import { createTicker } from "./src/ticker.ts";
import type { Spend } from "./src/spend.ts";
import { type TraceSink, registerAttention } from "./src/raised-backend.ts";
import { registerAutomations } from "./src/automations-backend.ts";
import { registerCard } from "./src/card-backend.ts";
import { registerMerge } from "./src/merge/backend.ts";
import { statusMerge } from "./src/merge/text.ts";
import { registerCaps } from "./src/caps/backend.ts";
import { registerCloneProvider } from "./src/clone/provider.ts";
import { registerWorkspaces, workspaceCommands } from "./src/workspace/backend.ts";
import { createLogStore } from "./src/caps/logstore.ts";
import { registerSigning, sha256Hex } from "./src/signing/backend.ts";
import { capCommands } from "./src/caps/cli.ts";
import { automationRunCommands, cowCli, responsibilityCommands } from "./src/cli.ts";
import { createResponsibilities } from "./src/responsibilities-backend.ts";
import { responsibilitySchema, responsibilityScope } from "./src/responsibilities.ts";
import { createWorkerRules, createWorkerStore, readRules } from "./src/worker-rules.ts";
import { createLeadRules, createLeadStore, createRules, isProjectBrief } from "./src/lead-rules.ts";
import { isWorkerBrief } from "./src/worker-rules.ts";
import { registerPlaces } from "./src/place/backend.ts";
import type { Places } from "./src/place/service.ts";
import { NO_PLACES } from "./src/place/place.ts";
import { listThreads, toFacts } from "./src/activity.ts";
import { AUTOMATION_RUNS_CHANGED, type StartedStore, createStartedStore } from "./src/automation-runs.ts";
import {
  archiveNoteSchema,
  dismissalSchema,
  keepNoteSchema,
  nextNoteSchema,
  parkRecordSchema,
  projectMarkSchema,
  seenSchema,
  todoListSchema,
  waitNoteSchema,
} from "./src/shared.ts";

const id = z.string().min(1).max(200);
const MAX_NOTE_LIST = 5000;

const mainStateSchema = z.object({
  /** Project id to that project's Main thread id. */
  mains: z.record(z.string(), z.string()),
  /** The project whose Main was chosen last: where a new window starts. */
  currentProjectId: z.string().nullable(),
});
export type MainState = z.infer<typeof mainStateSchema>;

/**
 * What the page reads, and the notes anyone may leave: an agent leaves the
 * same ones with `bb cow`. What takes a line out of the person's queue
 * (seen, dismissed, a brief read), and recording which thread is Main, are
 * not here: those are signed calls.
 */
export const rpcContract = defineRpcContract({
  main_state: { input: z.null(), output: mainStateSchema },
  responsibilities_read: { input: responsibilityScope, output: responsibilitySchema.nullable() },
  /** cow's notes on these threads; threads without one are left out. */
  notes_list: {
    input: z.object({ threadIds: z.array(id).max(MAX_NOTE_LIST) }),
    output: z.object({
      parks: z.record(z.string(), parkRecordSchema),
      archives: z.record(z.string(), archiveNoteSchema),
      dismissals: z.record(z.string(), dismissalSchema),
      nexts: z.record(z.string(), nextNoteSchema),
      todos: z.record(z.string(), todoListSchema),
      seen: z.record(z.string(), seenSchema),
      projects: z.record(z.string(), projectMarkSchema),
      waits: z.record(z.string(), waitNoteSchema),
      keeps: z.record(z.string(), keepNoteSchema),
    }),
  },
  /** Keep a thread on the Kept shelf, or with null take it off. The page's z; there is no command for it. */
  keep_set: {
    input: z.object({ threadId: id, keep: keepNoteSchema.nullable() }),
    output: z.null(),
  },
  /** Say a thread waits on someone other than the person, or with null that it no longer does. */
  wait_set: {
    input: z.object({ threadId: id, wait: waitNoteSchema.nullable() }),
    output: z.null(),
  },
  /** Mark a thread as a project, or with null, take the mark off. */
  project_set: {
    input: z.object({ threadId: id, project: projectMarkSchema.nullable() }),
    output: z.null(),
  },
  /** Take an item off a thread's list of work not started, or move it one place. */
  todo_change: {
    input: z.object({ threadId: id, itemId: id, change: z.enum(["remove", "up", "down"]) }),
    output: z.null(),
  },
  /** Park a thread, or with a null note, resume it. */
  park_set: {
    input: z.object({ threadId: id, park: parkRecordSchema.nullable() }),
    output: z.null(),
  },
  /** Record why a thread was archived, or with a null note, forget it. */
  archive_note_set: {
    input: z.object({ threadId: id, note: archiveNoteSchema.nullable() }),
    output: z.null(),
  },
  /**
   * The ledger: rows of the workers archived in the last `days` days, newest
   * first, their summary, and the latest outcome of every worker that has
   * one. Only reads; an outcome is set from the page by a signed call.
   */
  ledger_read: {
    input: z.object({ days: z.number().int().min(1).max(3650) }),
    output: z.object({
      rows: z.array(rowSchema),
      summary: z.custom<LedgerSummary>(),
      outcomes: z.record(z.string(), judgementSchema),
      /** Each row's list-price dollars, worked out now; null when its usage is unknown or its model has no price. */
      costs: z.record(z.string(), z.number().nullable()),
      priceError: z.string().nullable(),
    }),
  },
  /** The last 30 days' (or a calendar month's, YYYY-MM) tokens and list-price dollars under a Main, archived threads included. Only reads. */
  spend_read: {
    input: z.object({ mainId: id, month: z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/).optional() }),
    output: z.custom<Spend & { priceError: string | null }>(),
  },
  /**
   * The usage line: every usage window bb reports for each signed-in provider,
   * the last 30 days' list-price dollars of every thread on this bb with the
   * budget for 30 days when one is set, and the usage notices waiting. Only reads; a
   * notice is acknowledged by a signed call.
   */
  usage_read: {
    input: z.object({ fresh: z.boolean().optional() }),
    output: z.custom<UsageReport>(),
  },
  /**
   * The caps and stuck checks: each worker's marks (what it is over or caught
   * by now), the notices waiting, and the settings as read. Only reads; a
   * notice is acknowledged by a signed call. Nothing stops a worker.
   */
  watch_read: {
    input: z.null(),
    output: z.custom<WatchReport>(),
  },
  /**
   * Archive a thread in bb with cow's reason for it; a null reason forgets an
   * earlier one. `dropped` stops its turn first. A worker gets its ledger row,
   * archived by the person.
   */
  thread_archive: {
    input: z.object({ threadId: id, reason: z.string().min(1).max(300).nullable(), dropped: z.boolean(), at: z.number() }),
    output: z.null(),
  },
});

const STATE_KEY = "main-state";
/** How long `bb cow status` waits for merge-readiness being worked out; what is not ready by then is left as last known. */
const MERGE_WAIT_MS = 20_000;

export default async function plugin(bb: BbPluginApi) {
  async function readState(): Promise<MainState> {
    const stored = mainStateSchema.safeParse(await bb.storage.kv.get(STATE_KEY));
    return stored.success ? stored.data : { mains: {}, currentProjectId: null };
  }
  const responsibilities = createResponsibilities(readState);

  // Worker rules: a thread whose first message begins with the line WORKER BRIEF is given rules/worker.md
  // as part of its instructions. Recognised when that message is dispatched; it gives text and enforces nothing.
  const workerSettings = bb.settings.define({
    workerRules: {
      type: "boolean",
      label: "Give workers their rules",
      description:
        "A thread whose first message begins with the line WORKER BRIEF is a worker; its agent is given cow's worker rules (rules/worker.md) as part of its instructions from its first turn on. Off: no thread is given them, and no thread is recorded as a worker.",
      default: true,
    },
    workerRulesExtra: {
      type: "string",
      label: "Worker rules on this machine",
      description: "Text added after the worker rules on this machine only, for what differs between machines. Empty: the rules alone.",
      default: "",
    },
  });
  const workerNow = (values: { workerRules: boolean; workerRulesExtra: string }) => ({ enabled: values.workerRules, extra: values.workerRulesExtra });
  let workerSettingsNow = workerNow(await workerSettings.get());
  workerSettings.onChange((next) => {
    workerSettingsNow = workerNow(next);
  });
  const workerStore = createWorkerStore(bb.storage.kv);
  await workerStore.load().catch((cause: unknown) => bb.log.warn(`could not read which threads are workers: ${String(cause)}`));
  const workerRulesText = readRules(new URL("./rules/worker.md", import.meta.url));
  if (workerRulesText === null) bb.log.warn("could not read rules/worker.md: no worker is given its rules");
  const workerRules = createWorkerRules({
    store: workerStore,
    rules: workerRulesText,
    settings: () => workerSettingsNow,
    now: Date.now,
    warn: (text) => bb.log.warn(text),
  });
  // Lead rules: every project (a chosen Main, a thread marked as one, a thread with threads under it) and a
  // thread whose first message begins with the line PROJECT BRIEF are given rules/lead.md instead of the
  // worker rules; a WORKER BRIEF thread that is not marked keeps the worker rules. Text only, as above.
  const leadSettings = bb.settings.define({
    leadRules: {
      type: "boolean",
      label: "Give the threads that talk with you their rules",
      description:
        "A chosen Main, a thread marked as a project, a thread with threads under it (unless it began with the line WORKER BRIEF), and a thread whose first message begins with the line PROJECT BRIEF talk with you; their agents are given cow's rules for asking you (rules/lead.md) as part of their instructions, and not the worker rules. Off: no thread is given them, and no thread is recorded for a PROJECT BRIEF.",
      default: true,
    },
    leadRulesExtra: {
      type: "string",
      label: "Rules for the threads that talk with you, on this machine",
      description: "Text added after the rules for the threads that talk with you on this machine only, for what differs between machines. Empty: the rules alone.",
      default: "",
    },
  });
  const leadNow = (values: { leadRules: boolean; leadRulesExtra: string }) => ({ enabled: values.leadRules, extra: values.leadRulesExtra });
  let leadSettingsNow = leadNow(await leadSettings.get());
  leadSettings.onChange((next) => {
    leadSettingsNow = leadNow(next);
  });
  const leadStore = createLeadStore(bb.storage.kv);
  await leadStore.load().catch((cause: unknown) => bb.log.warn(`could not read which threads talk with the person: ${String(cause)}`));
  leadStore.setMains(Object.values((await readState().catch(() => ({ mains: {} }))).mains));
  // Taking a place: a thread whose first line is `Continue from @thread:<id>`, where that thread is a Main or a
  // project, is offered to take its place; the person answers on the page with a signed call. See src/place/.
  const placeSettings = bb.settings.define({
    placeOffers: {
      type: "boolean",
      label: "Offer a thread started to continue a Main or a project its place",
      description:
        "A thread whose first message begins with the line “Continue from @thread:<id>” (bb's Hand off to new thread), where that thread is a Main or a project, is offered on cow's page to take its place: its role, its place in the tree, the threads under it and its title. Only your answer there does it. While it waits, a thread you started that way is told so in its rules. Off: nothing is noticed or offered, and no place can be taken; one already taken can still be undone.",
      default: true,
    },
  });
  let placeOn = (await placeSettings.get()).placeOffers;
  placeSettings.onChange((next) => {
    placeOn = next.placeOffers;
  });
  let places: Places | null = null;
  const offeredRulesText = readRules(new URL("./rules/offered.md", import.meta.url));
  if (offeredRulesText === null) bb.log.warn("could not read rules/offered.md: a thread offered to take a place is not told so");
  const leadRulesText = readRules(new URL("./rules/lead.md", import.meta.url));
  if (leadRulesText === null) bb.log.warn("could not read rules/lead.md: no thread is given its rules for asking the person");
  const leadRules = createLeadRules({
    store: leadStore,
    rules: leadRulesText,
    settings: () => leadSettingsNow,
    now: Date.now,
    warn: (text) => bb.log.warn(text),
    workerBrief: (threadId) => workerStore.has(threadId),
    offered: (threadId) => places?.offeredTitle(threadId) ?? null,
    offeredRules: offeredRulesText,
  });
  const rules = createRules(leadRules, workerRules);
  bb.agents.contributeInstructions(({ threadId }) => rules.instructions(threadId));
  bb.experimental_hooks.on("message.dispatch", async (context) => {
    try {
      const facts = {
        threadId: context.thread.id,
        status: context.thread.status,
        attempt: context.attempt,
        initiator: context.initiator,
        text: context.input.text,
      };
      // Both are waited for: what they record in memory is in force for the first turn's instructions.
      const place = {
        ...facts,
        projectId: context.thread.projectId,
        senderThreadId: context.senderThreadId ?? null,
        origin: typeof context.origin === "string" ? context.origin : null,
      };
      await Promise.all([rules.dispatch(facts), places?.dispatch(place).catch(() => undefined)]);
      return { action: "proceed" as const };
    } catch {
      return { action: "proceed" };
    }
  });

  // What an agent takes out of the person's queue is traced in the log, once the log's owner is registered.
  const traces: TraceSink = { record: null };
  const attention = registerAttention(bb, traces);
  // A read-through of the automations plugin's own methods: never more than a few seconds, never an error.
  // With the threads scripts said they started (`bb cow automation started`), put under their runs.
  let started: StartedStore | null = null;
  const automations = registerAutomations(bb, async () => (started ? started.all() : new Map()));
  // The context card: bb's own git and pull-request plugins, and every plugin that offers `cow_card`. Only reads.
  // Whether each finished worker's branch still merges into its base: worked out read-only by the host entry, kept by its two tips.
  const merge = registerMerge(bb);
  registerCard(bb, merge);
  // One log for capabilities and keys: one numbering, one chain.
  const log = createLogStore({ kv: bb.storage.kv, now: Date.now, hash: sha256Hex });
  // Which script automation started a thread: cow's record alone, in the log. It changes only where a thread is listed.
  started = createStartedStore({
    kv: bb.storage.kv,
    now: Date.now,
    thread: async (threadId) => {
      const [found] = await bb.sdk.threads.list({ threadIds: [threadId], limit: 1, includeHidden: true });
      if (!found || found.id !== threadId) return null;
      return {
        title: (typeof found.title === "string" && found.title.trim()) || threadId,
        parentThreadId: found.parentThreadId ?? null,
        main: Object.values((await readState()).mains).includes(threadId),
      };
    },
    automations: () => automations.plain(),
    runIds: (automation) => automations.runIds(automation),
    log: async ({ action, threadId, automationId, name, runId, by }) => {
      await log.append({ kind: "automation-run", action, threadId, automationId, name: name.slice(0, 200), runId, actorThreadId: by }, null);
    },
    changed: () => bb.realtime.publish(AUTOMATION_RUNS_CHANGED, {}),
  });
  const startedStore = started;
  // Workspace files: approved on the page, their commands run by the host entry from the approved content only.
  const workspaces = registerWorkspaces(bb, log);
  // A copy-on-write workspace a thread can be started in (macOS): `bb thread spawn --environment-provider <plugin id>-clone`.
  registerCloneProvider(bb, workspaces);
  const caps = registerCaps(bb, log);
  traces.record = async (input) => {
    await caps.trace(input);
  };
  // The ledger, the usage read from bb's events, the list prices and the month's spend. Its project marks are cow's notes.
  // (Called only once the actions below exist.)
  const ledgers = registerLedger(bb, async (ids) => Object.keys((await actions.notes(ids)).projects), (threadId) => watch.work(threadId));
  const ledger = ledgers.ledger;
  // One timer for what cow checks on a clock, page open or not.
  const ticker = createTicker(Date.now, (text) => bb.log.warn(`a timed check failed: ${text}`));
  bb.onDispose(() => ticker.stop());
  // The usage line and the notices before a limit. It only tells.
  const limits = registerLimits(bb, log, () => ledgers.everything(), ticker);
  // Caps and stuck checks on workers: a mark on the line and one notice per reason. It only tells: no thread is ever stopped, paused or sent anything.
  const watch = registerWatch(bb, log, ticker, {
    mains: async () => Object.values((await readState()).mains),
    marked: async (ids) => Object.keys((await actions.notes(ids)).projects),
    label: async (threadId) => (await ledger.label(threadId))?.label ?? null,
    dollars: (threadId) => ledgers.dollars(threadId),
    priced: (threadId, tokens) => ledgers.priced(threadId, tokens),
  });
  const actions = createActions(bb, readState, {
    outside: async () => {
      const found = new Map<string, { id: string; text: string; at: number }[]>();
      for (const notice of (await caps.state()).notices) {
        if (notice.kind === "outside" && notice.threadId !== null) found.set(notice.threadId, [...(found.get(notice.threadId) ?? []), { id: notice.id, text: notice.text, at: notice.at }]);
      }
      return found;
    },
    openAsks: () => attention.asks.list(),
    places: async () => places?.state() ?? NO_PLACES,
    automations: automations.read,
    trace: async (input) => {
      await caps.trace(input);
    },
    traces: async () =>
      (await caps.state()).notices.flatMap((notice) =>
        notice.kind === "trace" && notice.trace !== null && notice.threadId !== null
          ? [{ id: notice.id, threadId: notice.threadId, actorThreadId: notice.trace.actorThreadId, action: notice.trace.action, text: notice.text, at: notice.at }]
          : [],
      ),
    marks: (ids) => attention.briefs.marks(ids),
    delivered: async () => {
      const found = new Map<string, number[]>();
      for (const ask of await attention.asks.list({ all: true })) {
        if (ask.deliveredAt !== null) found.set(ask.threadId, [...(found.get(ask.threadId) ?? []), ask.deliveredAt]);
      }
      return found;
    },
  }, ledger, ledgers.costing, (threadId, marked) => {
    void leadStore.setProject(threadId, marked, Date.now()).catch((cause: unknown) => bb.log.warn(`could not mirror the project mark of ${threadId}: ${String(cause)}`));
  }, (threads) => leadStore.placed(threads));

  const chooseMain = async (projectId: string, threadId: string | null): Promise<MainState> => {
      const state = await readState();
      const { [projectId]: _previous, ...others } = state.mains;
      const next: MainState =
        threadId === null
          ? {
              mains: others,
              currentProjectId: state.currentProjectId === projectId ? null : state.currentProjectId,
            }
          : { mains: { ...others, [projectId]: threadId }, currentProjectId: projectId };
      // Nothing is published: each window keeps the Main chosen in it.
      await bb.storage.kv.set(STATE_KEY, next);
      responsibilities.changed(next.mains);
      leadStore.setMains(Object.values(next.mains));
      return next;
  };

  places = await registerPlaces(bb, {
    kv: bb.storage.kv,
    enabled: () => placeOn,
    mains: async () => (await readState()).mains,
    chooseMain,
    mark: async (threadId) => (await actions.notes([threadId])).projects[threadId] ?? null,
    setMark: (threadId, mark) => actions.setProject(threadId, mark),
    lead: (threadId) => {
      const facts = leadStore.facts(threadId);
      return { main: facts.main, project: facts.marked || facts.head, projectBrief: facts.projectBrief };
    },
    brief: (threadId, text) => workerStore.has(threadId) || isWorkerBrief(text) || isProjectBrief(text),
    log: async (entry, by) => {
      await log.append({ kind: "place", ...entry, what: entry.what.slice(0, 2000) }, by);
    },
  });
  const placesNow = places;

  // Which Main a new window starts on decides whose queue it shows, so recording it is the person's too.
  // Marking a reply as seen, dismissing a refusal and marking a brief as read take a line out of the
  // person's queue, so they are the person's: reached only as signed calls, never as methods here.
  registerSigning(bb, log, caps, attention.asks, {
    setSeen: actions.setSeen,
    setDismissal: actions.setDismissal,
    readBrief: (threadId, version, read) => attention.briefs.read(threadId, version, read),
    chooseMain,
  }, async (threadId, outcome) => {
    try {
      return await actions.outcomeChecked({ callerId: null, threadId, outcome });
    } catch (cause) {
      // The signed call's refusals are the signing module's kind.
      if (cause instanceof CowError) throw new Refusal(cause.code, cause.message, cause.hint);
      throw cause;
    }
  }, workspaces, limits, watch, placesNow);

  bb.rpc.register(rpcContract, {
    usage_read: ({ fresh }) => limits.report(fresh === true),
    watch_read: () => watch.report(),
    main_state: () => readState(),
    responsibilities_read: responsibilities.read,
    ledger_read: ({ days }) => actions.ledger(days),
    spend_read: ({ mainId, month }) => ledgers.spend(mainId, month),
    notes_list: ({ threadIds }) => actions.notes(threadIds),
    park_set: async ({ threadId, park }) => {
      await actions.setPark(threadId, park);
      return null;
    },
    archive_note_set: async ({ threadId, note }) => {
      await actions.setArchiveNote(threadId, note);
      return null;
    },
    wait_set: async ({ threadId, wait }) => {
      await actions.setWait(threadId, wait);
      return null;
    },
    keep_set: async ({ threadId, keep }) => {
      await actions.setKeep(threadId, keep);
      return null;
    },
    project_set: async ({ threadId, project }) => {
      await actions.setProject(threadId, project);
      return null;
    },
    todo_change: async ({ threadId, itemId, change }) => {
      await actions.todo(threadId, change === "remove" ? { kind: "take-id", id: itemId } : { kind: "move", id: itemId, by: change === "up" ? -1 : 1 });
      return null;
    },
    thread_archive: async (args) => {
      await actions.archive(args);
      return null;
    },
  });

  const titleOf = async (threadId: string) => {
    const [found] = await bb.sdk.threads.list({ threadIds: [threadId], limit: 1, includeHidden: true });
    return (typeof found?.title === "string" && found.title.trim()) || threadId;
  };
  const capabilityNames = async (threadIds: readonly string[]) => {
    const found = new Map<string, string[]>();
    // Nothing to look up when no capability is in force, which is the usual case.
    if (!(await caps.state()).capabilities.some((capability) => capability.deletedAt === null)) return found;
    for (const threadId of threadIds) {
      const names = (await caps.heldBy(threadId)).map((entry) => entry.capability.name);
      if (names.length > 0) found.set(threadId, names);
    }
    return found;
  };
  bb.cli.register(
    cowCli({ ...actions, spend: async (mainId, projectId, month) => {
      const main = await actions.mainFor(mainId, projectId);
      return { ...(await ledgers.spend(main, month)), mainTitle: await titleOf(main) };
    }, forgetDeleted: (remove) => ledgers.forgetDeleted(remove), usage: () => limits.report(true), watchMarks: async () => (await watch.check()).marks, mergeFacts: async (ids) => {
      const found = await merge.settled(ids, MERGE_WAIT_MS);
      return Object.fromEntries(Object.entries(found).map(([threadId, facts]) => [threadId, statusMerge(facts)]));
    }, workerRules: rules.worker, leadRules: rules.lead, noLeadRules: rules.whyNotLead }, attention, {
      ...capCommands(caps, attention.asks, titleOf), ...workspaceCommands(workspaces), ...automationRunCommands(startedStore),
      ...responsibilityCommands(responsibilities),
    }, capabilityNames, bb.pluginId),
  );

  // What cow keeps about a thread goes when bb deletes the thread; what was
  // deleted while cow was not running is found when it loads.
  bb.events.on("thread.deleted", ({ thread }) => {
    void startedStore.forget(thread.id).catch(() => undefined);
    void workerStore.forget(thread.id).catch(() => undefined);
    void leadStore.forget(thread.id).catch(() => undefined);
    void placesNow.forget(thread.id).catch(() => undefined);
    void actions.forget(thread.id).catch((cause: unknown) => bb.log.warn(`could not forget the deleted thread ${thread.id}: ${String(cause)}`));
  });
  // A thread made under another makes that one a project, for its rules from its next session.
  bb.events.on("thread.created", ({ thread }) => {
    const facts = toFacts(thread);
    if (facts) leadStore.placed([facts]);
  });
  // Project marks made before cow mirrored them, and which thread is under which, are found once by reading the threads.
  const findMarks = setTimeout(() => {
    const since = leadStore.changes();
    void listThreads(bb.sdk.threads)
      .then(async ({ threads }) => {
        leadStore.placed(threads);
        await leadStore.found(Object.keys((await actions.notes(threads.map((thread) => thread.id))).projects), since);
      })
      .catch((cause: unknown) => bb.log.warn(`could not read which threads are marked as projects: ${String(cause)}`));
  }, 3000);
  bb.onDispose(() => clearTimeout(findMarks));
  const sweep = setTimeout(() => {
    void actions.sweep().catch((cause: unknown) => bb.log.warn(`could not clear records of deleted threads: ${String(cause)}`));
  }, 5000);
  bb.onDispose(() => clearTimeout(sweep));
  // Threads deleted before cow kept a deleted thread's usage get it back from their ledger rows, once: a thread with any usage record is left alone.
  const rebuild = setTimeout(() => {
    void ledgers
      .rebuild()
      .then((made) => (made > 0 ? bb.log.info(`made the usage of ${made} deleted ${made === 1 ? "thread" : "threads"} from the ledger`) : undefined))
      .catch((cause: unknown) => bb.log.warn(`could not make deleted threads' usage from the ledger: ${String(cause)}`));
  }, 3000);
  bb.onDispose(() => clearTimeout(rebuild));
}
