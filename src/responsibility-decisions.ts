import type { Ask } from "./asks/ask.ts";
import type { ThreadFacts } from "./state.ts";
import type { Overview } from "./tree.ts";
import { type Responsibility, type ResponsibilitySnapshot, STALE_AFTER } from "./responsibilities.ts";

// Only threads with a reachable line of their own. A listed run, a thread
// beside Main or a child across a project boundary is not evidence of ancestry.
export function decisionIndex(
  overview: Overview,
  threads: readonly ThreadFacts[],
  otherMains: ReadonlySet<string>,
  asks: ReadonlyMap<string, readonly Ask[]>,
): ReadonlyMap<string, Ask> {
  const main = overview.main;
  const decisions = new Map<string, Ask>();
  if (!main) return decisions;
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const listed = new Set([main, ...overview.lines, ...overview.parked, ...overview.kept, ...overview.asideAsks, ...overview.settle].map((line) => line.thread.id));
  const belongs = (owner: string) => {
    if (!listed.has(owner)) return false;
    const seen = new Set<string>();
    let id: string | null = owner;
    while (id !== null && !seen.has(id)) {
      const thread = byId.get(id);
      if (!thread || thread.archivedAt !== null || thread.projectId !== main.thread.projectId || otherMains.has(id)) return false;
      if (id === main.thread.id) return true;
      seen.add(id);
      id = thread.parentThreadId;
    }
    return false;
  };
  const seen = new Set<string>();
  for (const [owner, entries] of asks) {
    for (const ask of entries) {
      if (ask.status !== "open") continue;
      if (seen.has(ask.id)) {
        decisions.delete(ask.id);
        continue;
      }
      seen.add(ask.id);
      if (ask.threadId === owner && ask.projectId === main.thread.projectId && belongs(owner)) decisions.set(ask.id, ask);
    }
  }
  return decisions;
}

export function originalDecision(
  report: ResponsibilitySnapshot,
  entry: Responsibility,
  decisions: ReadonlyMap<string, Ask>,
  now: number,
): Ask | null {
  const work = entry.current;
  if (now < report.generatedAt || now - report.generatedAt >= STALE_AFTER || work?.state !== "review" || !work.askId || !work.threadId) return null;
  const ask = decisions.get(work.askId);
  return ask?.threadId === work.threadId ? ask : null;
}
