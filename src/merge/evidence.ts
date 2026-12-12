// The only evidence here is a structured observation of cow's own merge-tree
// invocation. Never interpret worker text, Git diagnostics or card rows.
import { z } from "zod";
import type { MergeFacts } from "./text.ts";

export const TRIAL_ARGS = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z"] as const;
export const HISTORY = 3;
export const CHECK_MS = 30_000;

const oid = z.string().regex(/^(?!0+$)(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const fullOid = (value: string) => oid.safeParse(value).success;
export const time = z.int().nonnegative().max(8_640_000_000_000_000);
const attempt = z.strictObject({
  at: time,
  ms: z.int().nonnegative(),
  result: z.enum(["clean", "conflict", "failed", "timeout", "invalid"]),
});
export const trialSchema = z.strictObject({
  head: oid,
  baseTip: oid,
  attempts: z.array(attempt).min(1).max(HISTORY),
});
export type Trial = z.infer<typeof trialSchema>;

// Compare the service's binding to bb's sidebar without sending paths or
// machine identifiers to the page. This value never goes in the reader.
export const checkoutScope = (id: string, hostId: string, path: string) => JSON.stringify([id, hostId, path]);
export const observationSchema = z.strictObject({
  checkout: z.string().regex(/^[a-f0-9]{64}$/),
  /** Opaque identity includes the base selection, which can change in place. */
  binding: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  askedAt: time,
  sentAt: time.optional(),
  until: time,
});

export async function matchesCheckout(facts: MergeFacts, scope: string | null): Promise<boolean> {
  if (!scope || !observationSchema.safeParse(facts.observation).success) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("") === facts.observation!.checkout;
}

// Page-only placeholder. No part of an unverified answer or digest error
// goes into the line, card or reader.
export const verificationUnavailable = {
  state: "unknown", why: "checkout verification unavailable",
  branch: null, base: null, head: null, baseTip: null, clone: false,
  ahead: null, behind: null, dirty: null, conflicts: [], conflictCount: 0,
  at: 0, checkedAt: 0,
} satisfies MergeFacts;
export const verificationHelp = "This page needs Web Crypto to check that the result belongs to this checkout.";

/** A cached result cannot migrate to another pair of tips. */
export function trialFor(facts: MergeFacts, now = Date.now()): Trial | null {
  const parsed = trialSchema.safeParse(facts.trial);
  if (!parsed.success) return null;
  const { head, baseTip, attempts } = parsed.data;
  if (!facts.branch || !facts.base || head !== facts.head || baseTip !== facts.baseTip || head.length !== baseTip.length || head === baseTip) return null;
  const last = attempts.at(-1)!;
  if (!time.safeParse(facts.at).success || !time.safeParse(facts.checkedAt).success || facts.at > last.at || facts.checkedAt < facts.at) return null;
  // The original tip read precedes execution. A later cache read, the next
  // attempt and the observation itself must all follow its completion.
  // Only the host can bound execution in its own clock. For a local
  // (unpublished) record the caller supplies host time directly.
  const end = facts.reportedAt ?? now;
  if (!time.safeParse(end).success || end < facts.checkedAt || (facts.reportedAt !== undefined && end - facts.checkedAt > CHECK_MS)) return null;
  const finished = last.at + last.ms;
  if (finished > end || finished > facts.at + CHECK_MS || (facts.checkedAt > facts.at && finished > facts.checkedAt)) return null;
  if (attempts.some((run, i) => run.ms > CHECK_MS || (i > 0 && run.at < attempts[i - 1]!.at + attempts[i - 1]!.ms))) return null;
  const prior = attempts.at(-2);
  if (prior && prior.at + prior.ms > facts.at) return null;
  if (facts.state === "conflict" && last.result !== "conflict") return null;
  if ((facts.state === "clean" || facts.state === "none") && last.result !== "clean") return null;
  return parsed.data;
}

export function expired(facts: MergeFacts, now: number): boolean {
  const seen = facts.observation;
  if (!seen || !observationSchema.safeParse(seen).success || !time.safeParse(now).success ||
      now < seen.askedAt || now >= seen.until || seen.until - seen.askedAt > CHECK_MS) return true;
  if (seen.sentAt !== undefined && (seen.sentAt < seen.askedAt || now < seen.sentAt)) return true;
  // Legacy same-clock snapshots have no separate host completion time.
  if (facts.reportedAt === undefined) return now < facts.checkedAt || now - facts.checkedAt >= CHECK_MS;
  return seen.sentAt === undefined || facts.reportedAt < facts.checkedAt || facts.reportedAt - facts.checkedAt >= CHECK_MS;
}

/** An interruption can preserve history only if nothing identifies a different pair. */
export function samePair(before: MergeFacts, next: MergeFacts): boolean {
  return next.clone === before.clone && (["branch", "base", "head", "baseTip"] as const)
    .every((key) => next[key] === null || next[key] === before[key]);
}

/** History is deliberately separate from the current host answer. It can
 * never be reused as a successful check or passed back as a new attempt. */
export function staleHistory(facts: MergeFacts, now: number): MergeFacts | null {
  if (facts.state === "none") return null;
  const seen = facts.observation;
  const trial = trialFor(facts.lastTrial ? { ...facts, trial: facts.lastTrial } : facts, now);
  if (!seen || !trial || (facts.lastTrial && (facts.state !== "unknown" || facts.trial))) return null;
  const last = trial.attempts.at(-1)!;
  if (trial.attempts.every((run) => run.result === "clean")) return null;
  const reason = last.result === "clean" ? "attempt history" : last.result === "conflict" ? "conflict" : "trial failed";
  return {
    ...facts, state: "unknown", trial: undefined, lastTrial: trial,
    why: `last check stale · ${reason}`,
    dirty: null, ahead: null, behind: null, conflicts: [], conflictCount: 0,
    observation: { ...seen, until: seen.askedAt },
  };
}

/** Also used by the regular line and card. Keep a conflict warning even while refreshing. */
export function asOf(facts: MergeFacts, now: number): MergeFacts {
  if (expired(facts, now)) {
    const warning = staleHistory(facts, now);
    if (warning) return warning;
    if (facts.state === "clean" || facts.state === "conflict") return { ...facts, state: "unknown", why: "the last tip check is stale" };
  }
  if (facts.state !== "clean") return facts;
  if (typeof facts.dirty !== "boolean") return { ...facts, state: "unknown", why: "the working tree could not be checked" };
  if (facts.lastTrial || !trialFor(facts, now)) return { ...facts, state: "unknown", why: "no trial recorded for these commits" };
  return facts;
}

const results = {
  clean: "no conflict",
  conflict: "conflict",
  failed: "command failed",
  timeout: "timed out",
  invalid: "unusable Git result",
};
const stamp = (ms: number) => new Date(ms).toISOString();

/** A snapshot for cow's local text reader. Only fixed text, IDs of commits and times. */
export function trialText(facts: MergeFacts | undefined, now: number) {
  if (facts === verificationUnavailable) {
    const label = verificationUnavailable.why;
    return { label, content: `cow trial merge · ${label}\n\n${verificationHelp}` };
  }
  const trial = facts?.lastTrial && facts.state === "unknown"
    ? staleHistory(facts, now)?.lastTrial
    : facts && trialFor(facts, now);
  const stale = facts && (facts.lastTrial || expired(facts, now)) ? "stale · " : "";
  const snapshot = (label: string, ...lines: string[]) => ({
    label,
    content: [
      `cow trial merge · ${label}`,
      "Snapshot only. The checkout or either tip may have changed.",
      "This check runs no application tests. A clean merge means only",
      "that Git merged these two commits without a conflict.",
      "",
      ...lines,
    ].join("\n"),
  });
  if (!facts || !trial || !observationSchema.safeParse(facts.observation).success) {
    if (facts?.trial === null) {
      const why = facts.state === "none" ? "There was no branch with new commits to merge." : "Cow could not prepare a trial merge on the checkout host.";
      return snapshot(`${stale}not run`, why);
    }
    return snapshot("unavailable", "No matching host execution record is available.");
  }

  const last = trial.attempts.at(-1)!;
  const cached = facts.checkedAt !== facts.at;
  const unavailable = facts.state === "unknown" || (facts.state === "clean" && typeof facts.dirty !== "boolean");
  const summary = facts.lastTrial && last.result === "clean" ? "attempt history"
    : unavailable && last.result === "clean" ? "unavailable" : results[last.result];
  const dirty = facts.dirty ? " · uncommitted changes excluded" : facts.dirty === null ? " · working tree unknown" : "";
  const label = `${stale}${summary}${cached ? " · cached" : ""}${trial.attempts.length > 1 ? " · retried" : ""}${dirty}`;
  return snapshot(
    label,
    `Checkout host · ${facts.clone ? "clone and its local source" : "local repository"} · no fetch`,
    `Base    ${trial.baseTip}`,
    `Branch  ${trial.head}`,
    "",
    "Git subcommand (cow also applies its fixed Git settings)",
    `git ${TRIAL_ARGS.join(" ")} ${trial.baseTip} ${trial.head}`,
    "",
    "Attempts on this pair, oldest retained first (host time)",
    ...trial.attempts.map((run, i) => `${i ? "Retry" : "Attempt"}  ${stamp(run.at)}  · ${run.ms} ms · ${results[run.result]}`),
    "",
    `Tip check started at ${stamp(facts.checkedAt)} (host time)`,
    cached ? "Cached result reused. Reading the tips did not run the trial again." : "Readers share this result from cow’s cache.",
    "Only committed changes are included. Custom merge drivers are disabled.",
    "Cow cannot tie a brief or ask to these commits.",
    `Up to ${HISTORY} attempts kept in memory for this checkout and pair.`,
  );
}
