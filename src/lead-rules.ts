// Lead rules: the threads that talk with the person are given the text of
// rules/lead.md as part of their instructions, and not the worker rules,
// which say never to address the person. They are every project, as
// projectKind in tree.ts says (a chosen Main, a thread marked as a project,
// a thread that has or has had threads under it), and a thread whose first
// message begins with the line `PROJECT BRIEF`; but not a thread whose first
// message began with `WORKER BRIEF` and is not marked: a worker that starts
// helpers stays a worker for its rules.
//
// The instructions callback is synchronous, so the facts are held in
// memory: the Mains from cow's own stored state, set when it loads and each
// time a Main is chosen; the project marks mirrored in cow's storage each
// time one is set or taken off, with the marks made before this existed
// found once by reading the threads; the PROJECT BRIEF threads recorded when
// their first message is dispatched, as workers are; which thread is under
// which, read from the threads once when cow loads, from bb's event for each
// thread made after, and from every listing of status and the verbs. Only
// text is given: nothing here enforces anything. The whole piece is this file, the rule
// file and a few lines in server.ts; the leadRules setting turns it off.
import type { Kv } from "./kv.ts";
import { isProject, projectKind } from "./tree.ts";
import { type DispatchFacts, type WorkerRules, type WorkerSettings, firstLineIs, rulesWith } from "./worker-rules.ts";

/** The line that makes a thread one that talks with the person, alone on the first non-empty line of its first message. */
export const PROJECT_LINE = "PROJECT BRIEF";
const BRIEF_PREFIX = "lead-rules:brief:";
const PROJECT_PREFIX = "lead-rules:project:";

/** Whether this message's first non-empty line is exactly `PROJECT BRIEF` (surrounding spaces aside). */
export const isProjectBrief = (text: string): boolean => firstLineIs(text, PROJECT_LINE);

/** What the store knows of one thread, for the lead rules. */
export interface LeadFacts {
  main: boolean;
  marked: boolean;
  /** It has or has had threads under it. */
  head: boolean;
  /** Its first message began with the line PROJECT BRIEF. */
  projectBrief: boolean;
}

/** A thread as bb lists it: enough to know what it is under. */
export interface Placed {
  id: string;
  parentThreadId: string | null;
  visibility?: string;
}

/**
 * Whether a thread is given the lead rules, the settings and the rule file
 * aside: a Main, a marked thread or a PROJECT BRIEF thread always; any other
 * project, as projectKind says, unless it started with WORKER BRIEF.
 */
export function leadFor(facts: LeadFacts, workerBrief: boolean): boolean {
  if (facts.main || facts.marked || facts.projectBrief) return true;
  return projectKind(facts) !== null && !workerBrief;
}

/** Why a project is not given the lead rules, in `bb cow status --json`'s `noLeadRules`. */
export type NoLeadRules = "setting-off" | "rules-unreadable" | "worker-brief";

/** Which threads talk with the person, held in memory for the synchronous callback. */
export interface LeadStore {
  /** Read the recorded briefs and the mirrored project marks. */
  load(): Promise<void>;
  /** Whether this thread is a Main, marked as a project, or started with a project brief. */
  has(threadId: string): boolean;
  /** Everything known of this thread that decides its lead rules. */
  facts(threadId: string): LeadFacts;
  /**
   * Threads as bb lists them, or one bb just made: each visible one with a
   * parent makes that parent a head, as the page's listing would. A thread
   * forgotten as deleted is not taken back from an older listing.
   */
  placed(threads: Iterable<Placed>): void;
  /** The chosen Mains, all projects': replaces those known before. */
  setMains(threadIds: Iterable<string>): void;
  recordBrief(threadId: string, at: number): Promise<void>;
  /** A project mark set (true) or taken off (false). */
  setProject(threadId: string, marked: boolean, at: number): Promise<void>;
  /** A count that moves with every mark set or taken off: what `found` was read after. */
  changes(): number;
  /**
   * The marks found by reading the threads themselves, which began when
   * `changes()` was `since`: a mark not yet mirrored is added, unless that
   * thread's mark has been changed since.
   */
  found(marked: readonly string[], since: number): Promise<void>;
  forget(threadId: string): Promise<void>;
}

export function createLeadStore(kv: Kv): LeadStore {
  let mains = new Set<string>();
  const briefs = new Set<string>();
  const projects = new Set<string>();
  /** For each thread whose mark changed, the count at that change. */
  const changedAt = new Map<string, number>();
  let count = 0;
  /** For each thread under another, its parent; and the threads under each parent. */
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, Set<string>>();
  const deleted = new Set<string>();
  const unplace = (threadId: string) => {
    const parent = parentOf.get(threadId);
    if (parent === undefined) return;
    parentOf.delete(threadId);
    const siblings = childrenOf.get(parent);
    siblings?.delete(threadId);
    if (siblings?.size === 0) childrenOf.delete(parent);
  };
  return {
    async load() {
      for (const key of await kv.list(BRIEF_PREFIX)) briefs.add(key.slice(BRIEF_PREFIX.length));
      for (const key of await kv.list(PROJECT_PREFIX)) projects.add(key.slice(PROJECT_PREFIX.length));
    },
    has: (threadId) => mains.has(threadId) || projects.has(threadId) || briefs.has(threadId),
    facts: (threadId) => ({ main: mains.has(threadId), marked: projects.has(threadId), head: childrenOf.has(threadId), projectBrief: briefs.has(threadId) }),
    placed(threads) {
      for (const thread of threads) {
        if (deleted.has(thread.id) || thread.visibility === "hidden" || thread.parentThreadId === null) continue;
        if (parentOf.get(thread.id) === thread.parentThreadId) continue;
        unplace(thread.id);
        parentOf.set(thread.id, thread.parentThreadId);
        const siblings = childrenOf.get(thread.parentThreadId);
        if (siblings) siblings.add(thread.id);
        else childrenOf.set(thread.parentThreadId, new Set([thread.id]));
      }
    },
    setMains(threadIds) {
      mains = new Set(threadIds);
    },
    async recordBrief(threadId, at) {
      // In memory first: the first turn's instructions are resolved right after the hook answers.
      briefs.add(threadId);
      await kv.set(`${BRIEF_PREFIX}${threadId}`, { at });
    },
    async setProject(threadId, marked, at) {
      count += 1;
      changedAt.set(threadId, count);
      if (marked) {
        projects.add(threadId);
        await kv.set(`${PROJECT_PREFIX}${threadId}`, { at });
      } else {
        projects.delete(threadId);
        await kv.delete(`${PROJECT_PREFIX}${threadId}`);
      }
    },
    changes: () => count,
    async found(marked, since) {
      for (const threadId of marked) {
        if (projects.has(threadId) || (changedAt.get(threadId) ?? 0) > since) continue;
        projects.add(threadId);
        await kv.set(`${PROJECT_PREFIX}${threadId}`, { at: null });
      }
    },
    async forget(threadId) {
      deleted.add(threadId);
      unplace(threadId);
      childrenOf.delete(threadId);
      briefs.delete(threadId);
      projects.delete(threadId);
      await kv.delete(`${BRIEF_PREFIX}${threadId}`);
      await kv.delete(`${PROJECT_PREFIX}${threadId}`);
    },
  };
}

export interface LeadRulesDeps {
  store: LeadStore;
  /** The rule file's text, or null when it could not be read. */
  rules: string | null;
  /** The settings as last read: the callback is synchronous. */
  settings: () => WorkerSettings;
  now: () => number;
  warn: (text: string) => void;
  /** Whether this thread's first message began with WORKER BRIEF. Absent: none did. */
  workerBrief?: (threadId: string) => boolean;
  /**
   * For a thread the person started to continue a Main or a project, while
   * cow asks them whether it takes its place: that thread's title. Null for
   * any other thread. Absent: none is.
   */
  offered?: (threadId: string) => string | null;
  /** The added text for such a thread (rules/offered.md), with `{title}` for the title; null when it could not be read. */
  offeredRules?: string | null;
}

/** The added text for a thread offered to take a place, with its title put in. */
export function offeredText(rules: string, title: string): string {
  return rules.trim().replaceAll("{title}", title.replace(/\s+/g, " ").trim());
}

export function createLeadRules(deps: LeadRulesDeps) {
  const workerBrief = deps.workerBrief ?? (() => false);
  const offered = (threadId: string): string | null => deps.offered?.(threadId) ?? null;
  const gave = (threadId: string): boolean =>
    deps.settings().enabled && deps.rules !== null && (leadFor(deps.store.facts(threadId), workerBrief(threadId)) || offered(threadId) !== null);
  return {
    /** Whether cow gives this thread the lead rules. */
    gave,
    /** For a project, or a PROJECT BRIEF thread, that is not given the lead rules: why. Null for any other thread. */
    whyNot(threadId: string): NoLeadRules | null {
      const facts = deps.store.facts(threadId);
      if (!isProject(facts) && !facts.projectBrief) return null;
      if (!deps.settings().enabled) return "setting-off";
      if (deps.rules === null) return "rules-unreadable";
      return leadFor(facts, workerBrief(threadId)) ? null : "worker-brief";
    },
    instructions(threadId: string): string | null {
      if (!gave(threadId)) return null;
      const rules = rulesWith(deps.rules!, deps.settings().extra);
      // A thread offered to take a place is told, after the rules, that it is not that thread until the person says so.
      const title = offered(threadId);
      return title !== null && deps.offeredRules ? `${rules}\n\n${offeredText(deps.offeredRules, title)}` : rules;
    },
    /** Before a message reaches the agent: a thread's first message that is a project brief is recorded. Always lets it through. */
    async dispatch(facts: DispatchFacts): Promise<{ action: "proceed" }> {
      const failed = (cause: unknown) => {
        try {
          deps.warn(`could not record ${facts.threadId} as a project brief: ${String(cause)}`);
        } catch {
          // Nothing more to do: the message goes through either way.
        }
      };
      try {
        if (!deps.settings().enabled) return { action: "proceed" };
        const first = facts.status === "pending" && facts.attempt === "start-turn" && facts.initiator !== "system";
        if (first && isProjectBrief(facts.text)) void deps.store.recordBrief(facts.threadId, deps.now()).catch((cause: unknown) => failed(cause));
      } catch (cause) {
        failed(cause);
      }
      return { action: "proceed" };
    },
  };
}
export type LeadRules = ReturnType<typeof createLeadRules>;

/** Both rule files, as one thread sees them: the lead rules win over the worker rules. */
export function createRules(lead: LeadRules, worker: WorkerRules) {
  const leadGave = (threadId: string): boolean => {
    try {
      return lead.gave(threadId);
    } catch {
      return false;
    }
  };
  const whyNot = (threadId: string): NoLeadRules | null => {
    try {
      return lead.whyNot(threadId);
    } catch {
      return null;
    }
  };
  return {
    instructions: (threadId: string): string | null => (leadGave(threadId) ? lead.instructions(threadId) : worker.instructions(threadId)),
    lead: leadGave,
    /** Why a project is not given the lead rules; null when it is, or is no project. */
    whyNotLead: whyNot,
    worker: (threadId: string): boolean => !leadGave(threadId) && worker.gave(threadId),
    /** Both hooks see every message; the answer is always proceed. */
    async dispatch(facts: DispatchFacts): Promise<{ action: "proceed" }> {
      await Promise.all([worker.dispatch(facts).catch(() => undefined), lead.dispatch(facts).catch(() => undefined)]);
      return { action: "proceed" };
    },
  };
}
