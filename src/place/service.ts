// Taking a place: the offers noticed from first messages, the person's
// answer, and the move itself, step by step, each recorded so that a
// failure part-way is plain and both finishing and undoing work from the
// record. Everything bb is asked to do goes through the deps, so the rules
// are tested without bb.

import { type Kv, Refusal, serial } from "../kv.ts";
import { type MoveRecord, type ThreadUpdate, moveRecord, undoUpdates } from "../outside.ts";
import type { ProjectMark } from "../shared.ts";
import type { ThreadFacts } from "../state.ts";
import {
  PLACE_STEPS,
  PREVIOUS_SUFFIX,
  type PlaceOffer,
  type PlaceRecord,
  type PlaceRole,
  type PlaceStep,
  STEP_TEXT,
  continuesFrom,
  noticed,
  placeRefusal,
  takenMessage,
  undoneMessage,
} from "./place.ts";

const OFFER_PREFIX = "place:offer:";
const RECORD_PREFIX = "place:record:";

/** What the dispatch hook passes: enough to tell a thread's first message, and its bb project. */
export interface PlaceDispatchFacts {
  threadId: string;
  projectId: string;
  status: string;
  attempt: "start-turn" | "join-turn";
  initiator: string;
  /** The thread that sent the message, as bb's hook gives it; null when none did. */
  senderThreadId: string | null;
  /** How the dispatch was requested, as bb's hook gives it: "app" for a thread the person starts in bb's app, "cli" for `bb thread spawn`. */
  origin: string | null;
  text: string;
}

/**
 * Whether a first message is the person's own, for the first turn's rules.
 * bb reports the first message of every new thread as `initiator: "user"`
 * with no sender thread, whoever started it: only `origin` tells bb's app
 * (where Hand off to new thread is) from `bb thread spawn`, which agents
 * run. So a thread started from the command line or an SDK is not counted,
 * even by the person; its offer is still shown.
 */
export const firstMessageIsThePersons = (facts: Pick<PlaceDispatchFacts, "initiator" | "senderThreadId" | "origin">): boolean =>
  facts.initiator === "user" && facts.senderThreadId === null && facts.origin === "app";

export type PlaceAnswer = "take" | "reference" | "finish" | "undo";

export interface PlaceDeps {
  kv: Kv;
  now: () => number;
  /** The setting: off, nothing is noticed, offered or taken (a finished one can still be undone). */
  enabled: () => boolean;
  /** One thread as bb has it now, hidden ones included; null when it is deleted or unknown. */
  thread: (threadId: string) => Promise<ThreadFacts | null>;
  /** Every thread bb lists, archived ones included: for parent links and what is under a thread. */
  threads: () => Promise<readonly ThreadFacts[]>;
  /** Ask bb to change a thread. */
  update: (update: ThreadUpdate & { title?: string }) => Promise<void>;
  /** Project id to its chosen Main. */
  mains: () => Promise<Readonly<Record<string, string>>>;
  chooseMain: (projectId: string, threadId: string | null) => Promise<void>;
  mark: (threadId: string) => Promise<ProjectMark | null>;
  setMark: (threadId: string, mark: ProjectMark | null) => Promise<void>;
  /** What the lead rules know of a thread now: synchronous, for the dispatch hook. */
  lead: (threadId: string) => { main: boolean; project: boolean; projectBrief: boolean };
  /** Whether this thread's first message began with WORKER BRIEF or PROJECT BRIEF. */
  brief: (threadId: string, text: string) => boolean;
  send: (threadId: string, text: string) => Promise<void>;
  log: (entry: { threadId: string; beforeId: string; answer: PlaceAnswer; what: string }, by: string) => Promise<void>;
  changed: () => void;
  warn: (text: string) => void;
}

const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export function createPlaces(deps: PlaceDeps) {
  const offers = new Map<string, PlaceOffer>();
  const records = new Map<string, PlaceRecord>();
  const queue = serial();

  const saveOffer = async (offer: PlaceOffer) => {
    offers.set(offer.threadId, offer);
    await deps.kv.set(`${OFFER_PREFIX}${offer.threadId}`, offer);
  };
  const saveRecord = async (record: PlaceRecord) => {
    records.set(record.threadId, record);
    await deps.kv.set(`${RECORD_PREFIX}${record.threadId}`, record);
  };

  /** What the thread before is now: Main of its project, a project, or neither. */
  const roleNow = async (before: ThreadFacts, threads: readonly ThreadFacts[]): Promise<PlaceRole | null> => {
    if ((await deps.mains())[before.projectId] === before.id) return "main";
    if ((await deps.mark(before.id)) !== null) return "project";
    if (threads.some((thread) => thread.parentThreadId === before.id)) return "project";
    const lead = deps.lead(before.id);
    return lead.project || lead.projectBrief ? "project" : null;
  };

  /** The threads under `id` that are not archived, in the order bb made them. */
  const childrenOf = (threads: readonly ThreadFacts[], id: string): ThreadFacts[] =>
    threads.filter((thread) => thread.parentThreadId === id && thread.archivedAt === null).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

  const doStep = async (record: PlaceRecord, step: PlaceStep) => {
    const { threadId } = record;
    switch (step) {
      case "role": {
        if (record.role === "main") return deps.chooseMain(record.projectId, threadId);
        if ((await deps.mark(threadId)) !== null) return;
        await deps.setMark(threadId, { at: deps.now(), by: null });
        record.marked = true;
        return;
      }
      case "place": {
        const now = await deps.thread(threadId);
        if (now === null) throw new Error("the new thread no longer exists");
        const want = record.was.before;
        const here = moveRecord(now);
        // A Main stays at the root: only its section follows.
        if (record.role !== "main" && (here.parentThreadId !== want.parentThreadId || here.parentNotifications !== want.parentNotifications)) {
          await deps.update({ threadId, parentThreadId: want.parentThreadId, parentNotifications: want.parentNotifications });
        }
        // bb gives a thread whose parent changes its new parent's section, so the section is set after, on its own.
        const after = record.role === "main" ? here : moveRecord((await deps.thread(threadId)) ?? now);
        if (after.sectionId !== want.sectionId) await deps.update({ threadId, sectionId: want.sectionId });
        return;
      }
      case "children": {
        for (const child of record.was.children) {
          if (record.moved.includes(child.threadId)) continue;
          const now = await deps.thread(child.threadId);
          // Archived or deleted since the offer was answered: it stays where it is.
          if (now === null || now.archivedAt !== null) continue;
          await deps.update({ threadId: child.threadId, parentThreadId: threadId, parentNotifications: child.parentNotifications });
          record.moved.push(child.threadId);
          await saveRecord(record);
        }
        return;
      }
      case "titles": {
        await deps.update({ threadId, title: record.was.beforeTitle });
        await deps.update({ threadId: record.beforeId, title: `${record.was.beforeTitle}${PREVIOUS_SUFFIX}` });
        return;
      }
      case "message": {
        const moved = record.was.children.filter((child) => record.moved.includes(child.threadId)).map((child) => ({ id: child.threadId, title: child.title }));
        await deps.send(threadId, takenMessage({ record, title: record.was.beforeTitle, children: moved }));
        return;
      }
    }
  };

  /** Run the steps not done yet, in order; stop at the first that fails, with the record saying so. */
  const run = async (record: PlaceRecord): Promise<PlaceRecord> => {
    for (const step of PLACE_STEPS) {
      if (record.done.includes(step)) continue;
      try {
        await doStep(record, step);
      } catch (cause) {
        record.failed = { step, error: message(cause) };
        record.state = "partial";
        await saveRecord(record);
        deps.changed();
        return record;
      }
      record.done.push(step);
      record.failed = null;
      await saveRecord(record);
    }
    record.state = "done";
    await saveRecord(record);
    deps.changed();
    return record;
  };

  /** Take back the steps done, last first; a thread archived or deleted since is skipped with a note. Stops at the first failure. */
  const undo = async (record: PlaceRecord): Promise<PlaceRecord> => {
    const { threadId } = record;
    const live = async (id: string, what: string): Promise<ThreadFacts | null> => {
      const now = await deps.thread(id);
      if (now === null || now.archivedAt !== null) {
        record.notes.push(`${what} was ${now === null ? "deleted" : "archived"} since: left as it is`);
        return null;
      }
      return now;
    };
    const back = async (step: PlaceStep) => {
      switch (step) {
        case "message":
          if ((await deps.thread(threadId)) !== null) await deps.send(threadId, undoneMessage(record, record.was.beforeTitle));
          return;
        case "titles":
          if (await live(threadId, `“${record.was.beforeTitle}”`)) await deps.update({ threadId, title: record.was.thread.title });
          if (await live(record.beforeId, `“${record.was.beforeTitle}${PREVIOUS_SUFFIX}”`)) await deps.update({ threadId: record.beforeId, title: record.was.beforeTitle });
          return;
        case "children":
          for (const child of [...record.was.children].reverse()) {
            if (!record.moved.includes(child.threadId)) continue;
            if (await live(child.threadId, `“${child.title}”`)) for (const update of undoUpdates(child)) await deps.update(update);
            record.moved = record.moved.filter((id) => id !== child.threadId);
            await saveRecord(record);
          }
          return;
        case "place":
          if (!(await live(threadId, "the new thread"))) return;
          if (record.role === "main") await deps.update({ threadId, sectionId: record.was.thread.sectionId });
          else for (const update of undoUpdates(record.was.thread)) await deps.update(update);
          return;
        case "role":
          if (record.role === "main") {
            // Only what this did is taken back: a Main chosen since stays.
            if ((await deps.mains())[record.projectId] === threadId) await deps.chooseMain(record.projectId, record.was.main);
            else record.notes.push("Main was chosen again since: left as it is");
          } else if (record.marked) await deps.setMark(threadId, null);
          return;
      }
    };
    // A step that failed part-way may have done some of its work (moved some threads, set one title): it is taken back too. Each is safe to run when nothing was done.
    const partly: PlaceStep[] = record.failed !== null && record.failed.step !== "message" && !record.done.includes(record.failed.step) ? [record.failed.step] : [];
    for (const step of [...PLACE_STEPS.filter((each) => record.done.includes(each) || partly.includes(each))].reverse()) {
      try {
        await back(step);
      } catch (cause) {
        record.failed = { step, error: `undoing it: ${message(cause)}` };
        record.state = "partial";
        await saveRecord(record);
        deps.changed();
        return record;
      }
      record.done = record.done.filter((done) => done !== step);
      await saveRecord(record);
    }
    record.failed = null;
    record.state = "undone";
    await saveRecord(record);
    deps.changed();
    return record;
  };

  /** The words for the log and the page: what was done. */
  const summary = (record: PlaceRecord): string => {
    const done = record.done.map((step) => STEP_TEXT[step]).join(", ") || "nothing";
    const failed = record.failed ? `; stopped at ${STEP_TEXT[record.failed.step]}: ${record.failed.error}` : "";
    const notes = record.notes.length > 0 ? `; ${record.notes.join("; ")}` : "";
    return `${record.state}: ${done}${failed}${notes}`.slice(0, 1900);
  };

  const take = async (offer: PlaceOffer, by: string): Promise<PlaceRecord> => {
    const threads = await deps.threads();
    const [thread, before] = await Promise.all([deps.thread(offer.threadId), deps.thread(offer.beforeId)]);
    const parents = new Map(threads.map((each) => [each.id, each.parentThreadId]));
    if (thread) parents.set(thread.id, thread.parentThreadId);
    if (before) parents.set(before.id, before.parentThreadId);
    const role = before ? await roleNow(before, threads) : null;
    const refused = placeRefusal({ thread, before, parentOf: (id) => parents.get(id) ?? null, role });
    if (refused !== null) throw new Refusal("cannot_take", `nothing was changed: ${refused}`);
    const record: PlaceRecord = {
      threadId: offer.threadId,
      beforeId: offer.beforeId,
      projectId: before!.projectId,
      role: role!,
      at: deps.now(),
      by,
      was: {
        main: (await deps.mains())[before!.projectId] ?? null,
        mark: await deps.mark(offer.threadId),
        thread: moveRecord(thread!),
        beforeTitle: before!.title,
        before: moveRecord(before!),
        children: childrenOf(threads, before!.id).filter((child) => child.id !== offer.threadId).map(moveRecord),
      },
      done: [],
      moved: [],
      marked: false,
      failed: null,
      state: "partial",
      notes: [],
    };
    await saveRecord(record);
    offers.delete(offer.threadId);
    await deps.kv.delete(`${OFFER_PREFIX}${offer.threadId}`);
    return run(record);
  };

  return {
    async load() {
      for (const key of await deps.kv.list(OFFER_PREFIX)) {
        const offer = await deps.kv.get<PlaceOffer>(key);
        if (offer) offers.set(offer.threadId, offer);
      }
      for (const key of await deps.kv.list(RECORD_PREFIX)) {
        const record = await deps.kv.get<PlaceRecord>(key);
        if (record) records.set(record.threadId, record);
      }
    },

    /** The open offer of a thread, while the setting is on; null otherwise. */
    offer(threadId: string): PlaceOffer | null {
      const offer = offers.get(threadId);
      return deps.enabled() && offer && offer.answer === null ? offer : null;
    },

    /**
     * For the rules of a thread's first turn: the title of the thread it was
     * offered to replace, when the offer is open and its first message was the
     * person's. Null otherwise.
     */
    offeredTitle(threadId: string): string | null {
      const offer = this.offer(threadId);
      return offer && offer.byPerson ? offer.beforeTitle : null;
    },

    /** Everything the page and status show: the open offers, and every record of a place taken. */
    state(): { enabled: boolean; offers: PlaceOffer[]; records: PlaceRecord[] } {
      return {
        enabled: deps.enabled(),
        offers: deps.enabled() ? [...offers.values()].filter((offer) => offer.answer === null) : [],
        records: [...records.values()],
      };
    },

    /** Before a message reaches the agent: a thread's first message that continues a Main or a project is recorded as an offer. Always lets it through. */
    async dispatch(facts: PlaceDispatchFacts): Promise<{ action: "proceed" }> {
      try {
        if (!deps.enabled()) return { action: "proceed" };
        const first = facts.status === "pending" && facts.attempt === "start-turn" && facts.initiator !== "system";
        if (!first || offers.has(facts.threadId) || records.has(facts.threadId)) return { action: "proceed" };
        const beforeId = continuesFrom(facts.text);
        if (beforeId === null || beforeId === facts.threadId) return { action: "proceed" };
        const lead = deps.lead(beforeId);
        // Only a thread cow knows as a Main or a project is looked up: any other is no offer.
        if (!lead.main && !lead.project && !lead.projectBrief) return { action: "proceed" };
        const before = await deps.thread(beforeId);
        const mains = await deps.mains();
        const found = noticed({
          threadId: facts.threadId,
          projectId: facts.projectId,
          text: facts.text,
          brief: deps.brief(facts.threadId, facts.text),
          source: before ? { projectId: before.projectId, title: before.title, main: mains[before.projectId] === before.id, project: lead.project || lead.main, projectBrief: lead.projectBrief } : null,
        });
        if (found === null) return { action: "proceed" };
        const offer: PlaceOffer = {
          threadId: facts.threadId,
          beforeId: found.beforeId,
          beforeTitle: found.beforeTitle,
          projectId: facts.projectId,
          role: found.role,
          // Only the person's own message counts for the first turn's rules: an agent's spawn is no handoff of theirs.
          byPerson: firstMessageIsThePersons(facts),
          at: deps.now(),
          answer: null,
        };
        // In memory first: the first turn's instructions are resolved right after the hook answers.
        offers.set(offer.threadId, offer);
        void deps.kv.set(`${OFFER_PREFIX}${offer.threadId}`, offer).then(deps.changed, (cause: unknown) => deps.warn(`could not record the offer of ${facts.threadId}: ${message(cause)}`));
      } catch (cause) {
        try {
          deps.warn(`could not tell whether ${facts.threadId} continues a Main or a project: ${message(cause)}`);
        } catch {
          // The message goes through either way.
        }
      }
      return { action: "proceed" };
    },

    /** The person's answer, signed: take its place, say it is only a reference, finish a move that stopped, or take one back. */
    decide(args: { threadId: string; beforeId: string; answer: PlaceAnswer }, by: string): Promise<PlaceRecord | null> {
      return queue(args.threadId, async () => {
        const { threadId, beforeId, answer } = args;
        if (answer === "undo") {
          const record = records.get(threadId);
          if (!record || record.beforeId !== beforeId || record.state === "undone") throw new Refusal("not_found", "there is nothing to take back: no place was taken by this thread");
          // An older page can still offer undo after the children have moved on.
          for (const next of records.values()) {
            if (next.beforeId === threadId && next.state !== "undone" && next.done.includes("role")) {
              throw new Refusal("superseded", "cannot undo this move because a later switch superseded it");
            }
          }
          const after = await undo(record);
          await deps.log({ threadId, beforeId, answer, what: summary(after) }, by);
          return after;
        }
        if (!deps.enabled()) throw new Refusal("setting_off", "taking a place is turned off in cow's settings");
        if (answer === "finish") {
          const record = records.get(threadId);
          if (!record || record.beforeId !== beforeId || record.state !== "partial") throw new Refusal("not_found", "there is nothing to finish: no move of this thread stopped part-way");
          const after = await run(record);
          await deps.log({ threadId, beforeId, answer, what: summary(after) }, by);
          return after;
        }
        const offer = offers.get(threadId);
        if (!offer || offer.answer !== null || offer.beforeId !== beforeId) throw new Refusal("not_found", "there is no open offer for this thread to take that place");
        if (answer === "reference") {
          await saveOffer({ ...offer, answer: "reference" });
          await deps.log({ threadId, beforeId, answer, what: "nothing changed" }, by);
          deps.changed();
          return null;
        }
        const record = await take(offer, by);
        await deps.log({ threadId, beforeId, answer, what: summary(record) }, by);
        return record;
      });
    },

    /** A deleted thread's offer and record go with it. */
    async forget(threadId: string) {
      offers.delete(threadId);
      records.delete(threadId);
      await deps.kv.delete(`${OFFER_PREFIX}${threadId}`);
      await deps.kv.delete(`${RECORD_PREFIX}${threadId}`);
    },
  };
}
export type Places = ReturnType<typeof createPlaces>;

/** The record a move keeps for each thread it moves: re-exported for the tests. */
export type { MoveRecord };
