// Keep receipts only for the current sidebar selection. A gap can show
// history for the same thread and checkout, never a current success.
import { asOf, expired, matchesCheckout, samePair, staleHistory } from "./evidence.ts";
import type { MergeFacts } from "./text.ts";

type Wanted = readonly { id: string; scope: string | null }[];
type Clock = { wall: number; tick: number };
export const pageClock = (): Clock => ({ wall: Date.now(), tick: performance.now() });
type Receipt = { scope: string; facts: MergeFacts; received: Clock; remaining: number; gap?: boolean };
export type MergePage = ReadonlyMap<string, Receipt>;

export function scopePage(wanted: Wanted, previous: MergePage) {
  const kept = new Map<string, Receipt>();
  for (const { id, scope } of wanted) {
    const prior = previous.get(id);
    if (prior && prior.scope === scope) kept.set(id, prior);
  }
  return kept;
}

// Charge both transit and time on screen. Use the longer local duration
// (including sleep) and fail closed if either clock moves backwards.
export function elapsed(start: Clock, end: Clock): number {
  const wall = end.wall - start.wall;
  const tick = end.tick - start.tick;
  return wall >= 0 && tick >= 0 ? Math.ceil(Math.max(wall, tick)) : Infinity;
}

type Observation = NonNullable<MergeFacts["observation"]>;

function older(seen: Observation, last: Observation): boolean {
  if (last.sentAt !== undefined && (seen.sentAt === undefined || seen.sentAt < last.sentAt)) return true;
  return seen.askedAt < last.askedAt;
}

export async function readPage(
  wanted: Wanted,
  previous: MergePage,
  read: () => Promise<Record<string, MergeFacts>>,
  clock = pageClock,
): Promise<MergePage> {
  const start = { ...clock() };
  let got: Record<string, MergeFacts>;
  try {
    got = await read();
  } catch {
    got = {};
  }
  const page = new Map<string, Receipt>();
  await Promise.all(wanted.map(async ({ id, scope }) => {
    if (!scope) return;
    const next = got?.[id];
    if (next && !await matchesCheckout(next, scope).catch(() => false)) return;
    const received = { ...clock() };
    const previousRead = previous.get(id);
    const prior = previousRead?.scope === scope ? previousRead : undefined;
    const last = prior?.facts.observation;
    const seen = next?.observation;

    // Even a successful new RPC can return an older snapshot. Keep the
    // original receipt through gaps, including its deadline and ordering.
    if (!next || !seen || (last && older(seen, last))) {
      if (prior) page.set(id, { ...prior, gap: true });
      return;
    }

    const budget = seen.sentAt !== undefined && next.reportedAt !== undefined && !expired(next, seen.sentAt)
      ? seen.until - seen.sentAt : 0;
    let remaining = Math.max(0, budget - elapsed(start, received));
    if (prior && last) {
      const before = prior.facts;
      const same = seen.binding === last.binding && samePair(before, next);
      if (same && next.state === "unknown" && !next.trial && !next.lastTrial) {
        const history = staleHistory(before, received.wall);
        if (history) {
          page.set(id, { scope, facts: { ...history, observation: seen }, received, remaining: 0 });
          return;
        }
      }

      // A cache read can shorten the local deadline, never restart it.
      // The watch can announce a pending check with the new askedAt but
      // the previous host times. Its completion advances checkedAt.
      const started = seen.askedAt > last.askedAt || last.until === last.askedAt;
      const advanced = before.reportedAt === undefined || (next.checkedAt > before.checkedAt && next.checkedAt >= before.reportedAt);
      if (!started || !advanced) {
        if (next.state === "clean" && same && (before.state !== "clean" || next.checkedAt < before.checkedAt)) {
          page.set(id, { ...prior, gap: true });
          return;
        }
        const left = Math.max(0, prior.remaining - elapsed(prior.received, received));
        remaining = same ? Math.min(remaining, left) : 0;
      }
    }
    page.set(id, { scope, facts: next, received, remaining });
  }));
  return page;
}

/** Only the observation window is translated into page time. Execution
 * and tip check times stay in the host's clock, including cached attempts. */
export function pageView(page: MergePage, now = pageClock()) {
  const shown: Record<string, MergeFacts> = {};
  let next = Infinity;
  for (const [id, receipt] of page) {
    const { received, remaining, gap } = receipt;
    const facts = gap ? staleHistory(receipt.facts, now.wall) : receipt.facts;
    if (!facts) continue;
    const left = gap ? 0 : Math.max(0, remaining - elapsed(received, now));
    const observation = { ...facts.observation!, askedAt: received.wall, sentAt: received.wall, until: now.wall + left };
    shown[id] = asOf({ ...facts, observation }, now.wall);
    if (left > 0) next = Math.min(next, left);
  }
  return { shown, next };
}
