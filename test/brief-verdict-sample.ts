// The live suite's clean-brief sample, and how to read what the live checker
// said of it, kept apart from what the page is expected to show for it.
//
// Shared by scripts/e2e.mjs (which imports this file directly, so it uses
// only erasable TypeScript and no runtime imports) and by
// test/brief-verdict.test.ts, which replays synthetic checker answers through
// the real review, mark, line and queue code. Generic data only.

import type { BriefRecord } from "../src/briefs/service.ts";

/**
 * One checked claim and the excerpt it rests on. A reading checker may judge
 * the excerpt enough ("supported"), or may not, since a later line of the
 * same file could override it ("cannot-tell"); either is a real answer.
 */
export const SAMPLE_BRIEF = {
  summary: "Set the retry count.",
  claims: [
    {
      id: "retries",
      text: "The config sets retries to 2.",
      label: "checked" as const,
      evidence: [{ description: "the config file after the change", text: "# service config\nrequest_timeout_seconds = 30\nretries = 2" }],
    },
  ],
};

/** What the checker said of the sample, as stored, and the page that answer calls for. */
export interface SampleObservation {
  /** Each finished run's verdict on each claim, then on each task check, as `id: verdict`. */
  said: string[];
  /** Files the diff flagged, which dispute the brief with no model behind it. */
  flagged: number;
  /**
   * The sheet's Needs you, in its order, as `kind item`: worked out here from
   * the stored verdicts (the weakest of each id across finished runs), never
   * read from the page. Flagged files, contradicted claims, task checks not
   * shown, claims not established, task checks that cannot be told.
   */
  needs: string[];
  /** "clean" only when there is nothing in `needs`. */
  expect: "clean" | "disputed";
}

type Stored = Pick<BriefRecord, "brief" | "check" | "shown"> | null | undefined;
const RANK: Record<string, number> = { "not-supported": 0, "cannot-tell": 1, supported: 2 };

/**
 * Read the checker's answer on a stored sample brief. Throws, rather than
 * guessing, when the record is not the sample or there is no answer to read:
 * no check, one still running, every run failed, or a run that left a claim
 * without a verdict.
 */
export function observeSample(record: Stored): SampleObservation {
  if (!record) throw new Error("no brief is stored for the sample");
  const ids = record.brief.claims.map((claim) => claim.id).join(",");
  const sampleIds = SAMPLE_BRIEF.claims.map((claim) => claim.id).join(",");
  if (ids !== sampleIds) throw new Error(`the stored brief is not the sample: claims ${ids || "none"}, not ${sampleIds}`);
  const runs = record.check?.runs ?? [];
  if (runs.length === 0) throw new Error("the sample was never checked");
  if (runs.some((run) => run.status === "running")) throw new Error("the sample's check is still running");
  const said: string[] = [];
  const weakest = new Map<string, string>();
  const keep = (id: string, verdict: string) => {
    const before = weakest.get(id);
    if (before === undefined || RANK[verdict]! < RANK[before]!) weakest.set(id, verdict);
  };
  let done = 0;
  for (const run of runs) {
    if (run.status !== "done") continue;
    done += 1;
    for (const claim of record.brief.claims) {
      const verdict = run.verdicts.find((entry) => entry.id === claim.id);
      if (!verdict) throw new Error(`a run of the sample's check gave no verdict on claim ${claim.id}`);
      said.push(`${claim.id}: ${verdict.verdict}`);
      keep(`claim:${claim.id}`, verdict.verdict);
    }
    for (const task of run.tasks ?? []) {
      said.push(`${task.id}: ${task.verdict}`);
      keep(`task:${task.id}`, task.verdict);
    }
  }
  if (done === 0) throw new Error(`the sample's check gave no answer: ${runs.map((run) => (run.status === "failed" ? run.error : run.status)).join("; ")}`);
  const flagged = record.shown?.flagged.length ?? 0;
  const claimsAt = (verdict: string) => record.brief.claims.filter((claim) => weakest.get(`claim:${claim.id}`) === verdict && (verdict === "cannot-tell" ? claim.label === "checked" : claim.label !== "not-checked"));
  // Only the checks the task was read to set are judged; a verdict on any other id is not on the page.
  const taskIds = record.shown?.task.state === "read" ? record.shown.task.checks.map((_, index) => `task:t${index + 1}`) : [];
  const tasksAt = (verdict: string) => taskIds.filter((id) => weakest.get(id) === verdict);
  const needs = [
    ...(flagged > 0 ? ["flag flag"] : []),
    ...claimsAt("not-supported").map((claim) => `contradicted claim:${claim.id}`),
    ...tasksAt("not-supported").map((id) => `not-shown ${id}`),
    ...claimsAt("cannot-tell").map((claim) => `not-established claim:${claim.id}`),
    ...tasksAt("cannot-tell").map((id) => `cannot-tell ${id}`),
  ];
  return { said, flagged, needs, expect: needs.length === 0 ? "clean" : "disputed" };
}
