import type { Attempt, CheckView } from "./check.ts";
import type { Phase } from "./choice.ts";
import type { Target } from "./intent.ts";

const outcome = {
  passed: "29 tests passed",
  failed: "Check failed",
  incomplete: "Check incomplete",
  "not run": "Check did not start",
};

// A fresh choice changes the ID even when the check is identical.
function matches(run: Attempt, target: Target): boolean {
  return run.scope === target.scope && run.repository === target.repository && run.command === target.command &&
    run.commit === target.commit && run.tree === target.tree && run.testBlob === target.testBlob && run.lockBlob === target.lockBlob;
}

export function reviewTarget({ state, selected }: CheckView): Target | null {
  return state === "ready" || state === "refused" ? selected : null;
}

export function choiceStatus(target: Target, history: readonly Attempt[], phase: Phase): string {
  if (phase === "signing") return "Signing…";
  if (phase === "sent") return "Waiting for local result…";
  if (phase === "error") return "No result received. Cancel to review again.";
  if (phase === "closed") return "";
  // History is newest first, including attempts that never started.
  const latest = history.find((run) => matches(run, target));
  return latest ? "Latest check for the selected revision · " + outcome[latest.result] : "No result for the selected revision.";
}

export function historyText(run: Attempt, selected: Target | null): string {
  let label = "Historical result";
  if (selected && run.commit !== selected.commit) label += " for another commit";
  else if (selected && !matches(run, selected)) label += " for a different check";
  return label + " · " + outcome[run.result];
}
