// Only the open ask's own report and the page's checkout-scoped merge watch.
// Neither a brief nor the PR card identifies a test run on a checked commit.
import { type Ask, RECOMMENDED_MARKER } from "./ask.ts";
import { plain } from "../card.ts";
import { expired, trialFor, trialText } from "../merge/evidence.ts";
import { type MergeFacts, asksAboutMerging } from "../merge/text.ts";

type Attempts = NonNullable<NonNullable<Ask["report"]>["tests"]>;
// Keep the two IDs on the card distinguishable even with a shared prefix.
function short(id: string, other?: string | null) {
  let length = 8;
  while (other && other !== id && length < id.length && other.startsWith(id.slice(0, length))) length++;
  return id.slice(0, length);
}

/** Keep a retry with the failure it followed. Never group unknown revisions. */
function attemptsLine(tests: Attempts, head: string | null): string {
  const last = tests.at(-1)!;
  let start = tests.length - 1;
  while (start && last.revision && tests[start - 1]!.test === last.test && tests[start - 1]!.revision === last.revision) start--;
  const results = tests.slice(start).map((run) => run.result).join(" → ");
  const earlier = tests.slice(0, start);
  const failed = earlier.filter((run) => run.result === "failed").length;
  const more = start ? ` · ${start} earlier (${failed} failed)` : "";
  return `“${plain(last.test, 48)}” ${results} ${last.revision ? "on " + short(last.revision, head) : "· revision unknown"}${more}`;
}

function checkedHead(facts: MergeFacts | undefined, now: number): string | null {
  if (!facts || facts.lastTrial || expired(facts, now)) return null;
  if (facts.state !== "conflict" && !(facts.state === "clean" && typeof facts.dirty === "boolean")) return null;
  return trialFor(facts, now)?.head ?? null;
}

function checkoutGap(head: string | null, tests: Attempts): string {
  if (!head) return "No fresh checkout revision. No confirmed application test.";
  const scope = !tests.length ? "No structured test result attached."
    : tests.some((run) => run.revision === head) ? "Results on this commit are self-reported."
    : tests.every((run) => run.revision) ? "All reported attempts name other commits."
    : "No reported test identifies this commit.";
  return `No confirmed application test for checkout ${short(head, tests.at(-1)?.revision)}. ${scope}`;
}

export function askDecision(ask: Ask, byThread: Readonly<Record<string, MergeFacts>>, now: number) {
  if (ask.capability) return null;
  const merging = asksAboutMerging(ask);
  const { report, askedBy, threadId } = ask;
  if (!merging && !report) return null;
  const facts = merging ? byThread[threadId] : undefined;
  const git = merging ? trialText(facts, now) : null;
  const source = !askedBy ? "Unattributed report" : askedBy === threadId ? "Self-report" : "Report from an ancestor thread";
  const option = report?.recommend && ask.options[report.recommend - 1];
  const label = option ? option.label.replace(RECOMMENDED_MARKER, "") : "";
  const recommendation = option ? `Recommends ${report.recommend}${label ? ` (${label})` : ""}` : null;
  const tests = report?.tests ?? [];
  const head = checkedHead(facts, now);
  const gap = git ? checkoutGap(head, tests) : null;
  const limit = "This ask pins no commit. PR checks without a revision can’t confirm a commit.";
  const lines = [`Ask ${ask.id} · for ${threadId}`];
  if (report) {
    lines.push(`${source} · unverified${askedBy ? " · submitted by " + askedBy : ""}`);
    if (recommendation) lines.push(recommendation);
    if (report.why) lines.push(`Why · ${report.why}`);
    if (report.reconsider) lines.push(`Would reconsider · ${report.reconsider}`);
    if (report.changed) lines.push(`Reported change · ${report.changed}`);
    if (askedBy && report.setup) lines.push(`Submitter’s reported setup · ${report.setup}`);
    if (tests.length) lines.push("", "Reported application tests · in submission order");
    tests.forEach((run, index) => lines.push(`${index + 1}. ${run.result} · ${run.test} · ${run.revision ?? "revision unknown"}`));
  }
  if (git && gap) lines.push("", gap, limit, "", git.content);
  return {
    source, recommendation,
    why: plain(report?.why, 92),
    reconsider: plain(report?.reconsider, 92),
    changed: plain(report?.changed, 92),
    attempts: tests.length ? attemptsLine(tests, head) : null,
    label: git ? `cow trial merge · ${git.label} · details ›` : "Report details ›",
    gap, limit, content: lines.join("\n"),
  };
}
