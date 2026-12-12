// cow's server keeps each finished worker's merge-readiness: asked for by
// the page (and `bb cow status`) for threads that have finished a turn, and
// worked out by the host entry on the checkout's machine. It is looked at
// again at most every CHECK_MS for one environment, and the answer is worked
// out again only when the branch's tip or the base's tip has moved: the host
// entry is given the last answer, keyed by the two commit ids, and gives it
// back as it was while both stand still. One call per environment at a time;
// a failure or a timeout reads as not known, never as clean.

import { type BbPluginApi, defineRpcContract } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import { z } from "zod";
import { cloneHostContract } from "../clone/contract.ts";
import { MERGE_CHANGED, type MergeFacts, mergeFactsSchema } from "./text.ts";
import { CHECK_MS, asOf, checkoutScope, expired, samePair, staleHistory, trialFor } from "./evidence.ts";

/** One environment's tips are looked at again after this long, at the soonest. */
export { CHECK_MS };
/** Which environment a thread is in is asked again after this long. */
const ENV_MS = 60_000;
/** How many environments are looked at at once, across repositories. */
const AT_ONCE = 3;
/** Two full page reads. Forget history when the last binding is evicted. */
const MAX_LOOKUPS = 1000;

export interface MergeEnvironment {
  id: string;
  hostId: string;
  path: string;
  baseBranch: string | null;
  defaultBranch: string | null;
}

export interface MergeDeps {
  /** The thread's environment when it is a git checkout cow can look at; null for none. */
  environmentOf: (threadId: string) => Promise<MergeEnvironment | null>;
  /** The host entry's answer: never throws for a git failure, may for a host that does not answer. */
  compute: (environment: MergeEnvironment, known: MergeFacts | null) => Promise<MergeFacts>;
  now: () => number;
  /** Monotonic elapsed time alongside the server clock. */
  tick?: () => number;
  /** Something the page shows changed. */
  changed: () => void;
}

export interface MergeWatch {
  /** What is known for these threads now; those due are looked at in the background. */
  read: (threadIds: readonly string[]) => Record<string, MergeFacts>;
  /** What is known for these threads now, starting nothing. */
  peek: (threadIds: readonly string[]) => Record<string, MergeFacts>;
  /** The same, once those due have been looked at, waiting at most `ms`. */
  settled: (threadIds: readonly string[], ms: number) => Promise<Record<string, MergeFacts>>;
}

const notKnown = (why: string, now: number, before: MergeFacts | null): MergeFacts => ({
  state: "unknown",
  why,
  base: before?.base ?? null,
  branch: before?.branch ?? null,
  ahead: null,
  behind: null,
  conflicts: [],
  conflictCount: 0,
  dirty: null,
  head: null,
  baseTip: null,
  at: now,
  checkedAt: now,
  clone: before?.clone ?? false,
});

const same = (a: MergeFacts | null, b: MergeFacts): boolean =>
  a !== null &&
  a.state === b.state &&
  a.ahead === b.ahead &&
  a.behind === b.behind &&
  a.dirty === b.dirty &&
  a.base === b.base &&
  a.branch === b.branch &&
  a.head === b.head &&
  a.baseTip === b.baseTip &&
  a.why === b.why &&
  a.at === b.at &&
  a.conflicts.join("\0") === b.conflicts.join("\0");

/** Keep attempts through a gap for the next host comparison. Marking
 * the answer unknown forces a new trial even after an earlier success. */
function interrupted(before: MergeFacts | null, facts: MergeFacts, now: number): MergeFacts | null {
  if (!before || facts.state !== "unknown" || facts.trial || !trialFor(before, now)) return null;
  if (!samePair(before, facts)) return null;
  return { ...before, state: "unknown" };
}

export function createMergeWatch(deps: MergeDeps, checkMs = CHECK_MS): MergeWatch {
  type Binding = { id: string; key: string; checkout: string; since?: number };
  type Lookup = {
    at: number;
    found: Promise<MergeEnvironment | null | undefined>;
    binding?: Binding;
    confirmed: boolean;
    retired?: { checkout: string; at: number };
  };
  const environments = new Map<string, Lookup>();
  /** Keep one answer per environment, only while referenced by a thread. */
  type Entry = {
    key: string;
    facts: MergeFacts | null;
    retry: MergeFacts | null;
    askedAt: number;
    tick: number;
    running: Promise<void> | null;
  };
  const kept = new Map<string, Entry>();
  let active = 0;
  const waiting: (() => void)[] = [];
  const slot = async () => {
    if (active >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
    active += 1;
  };
  const free = () => {
    active -= 1;
    waiting.shift()?.();
  };

  const forget = (binding: Binding | undefined) => {
    if (!binding) return;
    for (const lookup of environments.values()) if (lookup.binding?.id === binding.id) return;
    kept.delete(binding.id);
  };

  const needsRetirement = (binding: Binding) => {
    const entry = kept.get(binding.id);
    if (entry?.key !== binding.key) return false;
    const { since } = binding;
    const attempts = (entry.retry ?? entry.facts)?.trial?.attempts;
    // A page may have received a conflict without any execution history.
    if (since === undefined) return attempts?.at(-1)?.result === "conflict";
    return attempts?.some((run) => run.result !== "clean" && run.at >= since);
  };

  const environmentOf = (threadId: string): Lookup => {
    const now = deps.now();
    const cached = environments.get(threadId);
    if (cached && now >= cached.at && now - cached.at < ENV_MS) return cached;
    // A failed read says nothing about identity. An explicit null retires it.
    const found = deps.environmentOf(threadId).catch(() => undefined);
    const lookup: Lookup = { at: now, found, binding: cached?.binding, confirmed: false, retired: cached?.retired };
    environments.delete(threadId);
    environments.set(threadId, lookup);
    if (environments.size > MAX_LOOKUPS) {
      const [oldest, old] = environments.entries().next().value!;
      environments.delete(oldest);
      forget(old.binding);
    }
    return lookup;
  };

  const look = async (threadId: string): Promise<void> => {
    const lookup = environmentOf(threadId);
    const environment = await lookup.found;
    if (environments.get(threadId) !== lookup || environment === undefined) return;
    const first = !lookup.confirmed;
    if (first) {
      const previous = lookup.binding;
      if (!environment?.id || !environment.path || !environment.hostId) {
        // An empty page reply means a transport gap. Explicitly retire a
        // previously visible warning when the checkout is known to be gone.
        if (previous && needsRetirement(previous)) lookup.retired = { checkout: previous.checkout, at: deps.now() };
        lookup.binding = undefined;
        forget(previous);
        if (previous) deps.changed();
        return;
      }
      const { id, hostId, path, baseBranch, defaultBranch } = environment;
      const checkout = createHash("sha256").update(checkoutScope(id, hostId, path)).digest("hex");
      const key = createHash("sha256").update(JSON.stringify([checkout, baseBranch, defaultBranch])).digest("hex");
      lookup.binding = previous?.key === key ? previous : { id, checkout, key };
      if (previous && previous.key !== key && needsRetirement(previous)) {
        lookup.retired = { checkout: previous.checkout, at: deps.now() };
        deps.changed();
      }
      lookup.confirmed = true;
      if (previous && previous.id !== id) forget(previous);
    }
    if (!environment || !lookup.binding) return;
    const binding = lookup.binding;
    const { key } = binding;
    const entry = kept.get(environment.id) ?? { key, facts: null, retry: null, askedAt: 0, tick: 0, running: null };
    kept.set(environment.id, entry);
    // One live observation can serve concurrent readers of this checkout.
    // A later thread cannot inherit attempts preceding its first observation.
    const joining = entry.key === key && entry.facts !== null && binding.since === undefined;
    const observe = () => {
      if (entry.key !== key || !entry.facts) return;
      lookup.retired = undefined;
      // A tip reread can confirm a conflict without recording an attempt
      // for the thread that requested the reread.
      if (!joining) binding.since ??= 0;
      else if (!entry.retry && (!entry.facts.trial || entry.facts.checkedAt === entry.facts.at)) {
        binding.since = trialFor(entry.facts, deps.now())?.attempts.at(-1)?.at ?? 0;
      }
    };
    if (entry.running) {
      await entry.running;
      observe();
      return;
    }
    if (entry.key === key && entry.facts !== null && deps.now() >= entry.askedAt && deps.now() - entry.askedAt < checkMs) {
      if (first) deps.changed();
      return;
    }
    if (entry.key !== key) {
      entry.key = key;
      entry.facts = null;
      entry.retry = null;
    }
    entry.askedAt = deps.now();
    entry.tick = deps.tick?.() ?? entry.askedAt;
    entry.running = (async () => {
      await slot();
      try {
        const before = entry.retry ?? entry.facts;
        let facts: MergeFacts;
        try {
          facts = await deps.compute(environment, before);
        } catch (cause) {
          facts = notKnown(`cow's host entry did not answer: ${cause instanceof Error ? cause.message.slice(0, 160) : "no reason given"}`, deps.now(), before);
        }
        // A replay is not a new tip read, even when a new RPC returned it.
        if (before?.reportedAt !== undefined && facts.reportedAt !== undefined &&
            (facts.checkedAt < before.reportedAt || facts.checkedAt <= before.checkedAt)) {
          facts = { ...facts, state: "unknown", trial: undefined, why: "the tip check did not advance" };
        }
        // A tip reread ends the stale interval even when the execution is unchanged.
        const changed = facts.trial !== undefined || !same(entry.facts, facts);
        entry.retry = interrupted(before, facts, deps.now());
        entry.facts = facts;
        observe();
        if (changed) deps.changed();
      } finally {
        free();
        entry.running = null;
      }
    })();
    return entry.running;
  };

  const known = (threadIds: readonly string[]): Record<string, MergeFacts> => {
    const out: Record<string, MergeFacts> = {};
    for (const threadId of threadIds) {
      const lookup = environments.get(threadId);
      const now = deps.now();
      if (lookup?.retired) {
        // A later read of this notice must not outrank a replacement
        // check that started after the change and is still in flight.
        const { checkout, at } = lookup.retired;
        out[threadId] = {
          ...notKnown("checkout changed", at, null), state: "none",
          observation: { checkout, askedAt: at, until: at, sentAt: now },
        };
        continue;
      }
      if (!lookup?.binding) continue;
      const entry = kept.get(lookup.binding.id);
      if (!entry?.facts || entry.key !== lookup.binding.key) continue;
      const { askedAt, facts } = entry;
      const { since } = lookup.binding;
      const scoped = (answer: MergeFacts) => {
        if (!since || !answer.trial || !trialFor(answer, now)) return answer;
        const attempts = answer.trial.attempts.filter((run) => run.at >= since);
        return { ...answer, trial: attempts.length ? { ...answer.trial, attempts } : undefined };
      };
      // Never compare the host's wall clock with this deadline. The
      // server's budget starts before queueing or contacting the host.
      const { checkout, key: binding } = lookup.binding;
      const pending = !lookup.confirmed || now < lookup.at || now >= lookup.at + ENV_MS;
      const elapsed = Math.ceil((deps.tick?.() ?? now) - entry.tick);
      const until = pending || entry.running || elapsed < 0 ? askedAt :
        Math.min(askedAt + checkMs, now + Math.max(0, checkMs - elapsed), lookup.at + ENV_MS);
      const observation = { checkout, binding, askedAt, until, sentAt: now };
      if (since === undefined) {
        // A current conflict belongs to the checkout. Never give a later
        // reader the executions behind it, a stale warning or a clean mark.
        const current = { ...facts, observation };
        if (facts.state === "conflict" && facts.reportedAt !== undefined && !facts.lastTrial &&
            !expired(current, now) && trialFor(facts, now)) {
          out[threadId] = { ...current, trial: undefined };
        }
        continue;
      }
      // The watch never republishes an interrupted success. A page that
      // already saw its retries can still offer that local history.
      const previous = entry.retry ?? facts;
      const warning = (pending || entry.retry) && previous.trial?.attempts.at(-1)?.result !== "clean" &&
        staleHistory({ ...scoped(previous), observation }, now);
      if (warning) out[threadId] = warning;
      else if (!pending) {
        const observed = { ...scoped(facts), observation };
        out[threadId] = facts.trial === undefined ? observed : asOf(observed, now);
      }
    }
    return out;
  };

  return {
    read: (threadIds) => {
      for (const threadId of threadIds) void look(threadId).catch(() => undefined);
      return known(threadIds);
    },
    peek: known,
    settled: async (threadIds, ms) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(threadIds.map((threadId) => look(threadId).catch(() => undefined))), new Promise((done) => (timer = setTimeout(done, ms)))]);
      clearTimeout(timer);
      return known(threadIds);
    },
  };
}

const id = z.string().min(1).max(200);

export const mergeRpcContract = defineRpcContract({
  /**
   * Merge-readiness of these threads, the page's finished workers: what is
   * known now. Those due are looked at in the background, and the realtime
   * event MERGE_CHANGED says when an answer changed. Only reads.
   */
  merge_read: {
    input: z.object({ threadIds: z.array(id).max(500) }),
    output: z.record(z.string(), mergeFactsSchema),
  },
});

/** How long the host entry's answer may take, its own limit of 15 s per repository included. */
const HOST_MS = 25_000;

/** The watch on bb: the page's `merge_read`, and what the card and `bb cow status` read. */
export function registerMerge(bb: BbPluginApi): MergeWatch {
  const host = bb.hosts.experimental_client({ contract: cloneHostContract });
  let publish: ReturnType<typeof setTimeout> | null = null;
  const watch = createMergeWatch({
    environmentOf: async (threadId) => {
      const thread = await bb.sdk.threads.get({ threadId });
      if (!thread.environmentId) return null;
      const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
      // Nothing at all for a folder that is not a git checkout, or one bb has removed.
      if (environment === null || environment.path === null || !environment.isGitRepo || environment.status === "destroyed" || environment.lifecycle.phase !== "active") return null;
      return { id: environment.id, hostId: environment.hostId, path: environment.path, baseBranch: environment.baseBranch, defaultBranch: environment.defaultBranch };
    },
    compute: async (environment, known) => {
      const facts = await host
        .call("merge_facts", { path: environment.path, baseBranch: environment.baseBranch, defaultBranch: environment.defaultBranch, known }, { hostId: environment.hostId, timeoutMs: HOST_MS })
        .catch(() => null);
      // Git diagnostics and transport errors may include local paths.
      if (!facts) return notKnown("cow's host entry did not answer", Date.now(), known);
      if (facts.state === "unknown") {
        return { ...facts, why: facts.trial ? "the trial merge failed" : "the checkout or revisions were unavailable for a trial merge" };
      }
      if (facts.state === "clean" && (!facts.trial || facts.reportedAt === undefined)) {
        return { ...facts, state: "unknown", trial: undefined, why: "no complete trial record from the host" };
      }
      return facts;
    },
    now: Date.now,
    tick: () => performance.now(),
    // A burst of answers is one event.
    changed: () => {
      publish ??= setTimeout(() => {
        publish = null;
        void Promise.resolve(bb.realtime.publish(MERGE_CHANGED, {})).catch(() => undefined);
      }, 250);
    },
  });
  bb.onDispose(() => {
    if (publish) clearTimeout(publish);
  });
  bb.rpc.register(mergeRpcContract, { merge_read: ({ threadIds }) => watch.read(threadIds) });
  return watch;
}
