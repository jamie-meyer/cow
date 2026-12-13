import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server.ts";
import type { Ask } from "./asks/ask.ts";
import type { CapStepsControl } from "./caps/CapSteps.tsx";
import { clockNow } from "./clock.ts";
import { decisionIndex, originalDecision } from "./responsibility-decisions.ts";
import { responsibilitySchema, STALE_AFTER, type Responsibility, type ResponsibilitySnapshot } from "./responsibilities.ts";
import type { ThreadFacts } from "./state.ts";
import { formatAge } from "./text.ts";
import type { Line, Overview } from "./tree.ts";
import type { Verbs } from "./useVerbs.tsx";

const notices = {
  loading: "Reading Main’s report…",
  unavailable: "No report available for this Main.",
  malformed: "Malformed report. Ask Main to check its snapshot.",
  ahead: "The report time is ahead of this page’s clock. Decision links are unavailable. Check the clock and refresh.",
  failed: "Could not read the report. Try refreshing.",
};

function summary({ current, paused, queued }: Responsibility) {
  return [
    current?.state === "review" ? "Under review" : current ? "Assignment recorded" : !queued && !paused ? "Idle" : "",
    paused ? "Future work paused" : "",
    queued ? `${queued} queued` : "",
  ].filter(Boolean).join(" · ");
}

// The overview keeps its cursor and its mounted cards. Only an explicitly
// opened single ask belongs to this sheet. Never transfer another draft here.
export function useResponsibilities(
  main: Line,
  overview: Overview,
  threads: readonly ThreadFacts[],
  otherMains: ReadonlySet<string>,
  asks: ReadonlyMap<string, readonly Ask[]>,
) {
  const rpc = useRpc<typeof rpcContract>();
  const [result, setResult] = useState<ResponsibilitySnapshot | keyof typeof notices | null>(null);
  const [selected, select] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const request = useRef(0);
  const previous = useRef<HTMLElement | null>(null);
  const sheet = useRef<HTMLElement | null>(null);
  const row = useRef<HTMLButtonElement | null>(null);
  const open = result !== null;
  const report = typeof result === "object" ? result : null;
  const { id: mainId, projectId } = main.thread;
  const decisions = useMemo(() => open ? decisionIndex(overview, threads, otherMains, asks) : null, [open, overview, threads, otherMains, asks]);

  const refresh = () => {
    const attempt = ++request.current;
    setNote("");
    setResult("loading");
    rpc.call("responsibilities_read", { projectId, mainId }).then((value) => {
      if (request.current !== attempt) return;
      if (value === null) return setResult("unavailable");
      const checked = responsibilitySchema.safeParse(value);
      if (!checked.success || checked.data.mainId !== mainId) return setResult("malformed");
      if (checked.data.generatedAt > clockNow()) return setResult("ahead");
      setResult(checked.data);
      select((before) => before ?? checked.data.items[0]?.id ?? null);
    }, () => {
      if (request.current === attempt) setResult("failed");
    });
  };
  const show = () => {
    if (document.activeElement instanceof HTMLElement) previous.current = document.activeElement;
    refresh();
  };
  const close = () => {
    request.current++;
    setResult(null);
    select(null);
  };
  // The overview unmounts on a change of Main or project.
  useLayoutEffect(() => () => { request.current++; }, []);
  useLayoutEffect(() => {
    if (open) sheet.current?.focus({ preventScroll: true });
    else if (previous.current) {
      previous.current.focus({ preventScroll: true });
      previous.current = null;
    }
  }, [open]);
  useLayoutEffect(() => {
    if (!report) return;
    row.current?.focus({ preventScroll: true });
    row.current?.parentElement?.scrollIntoView({ block: "nearest" });
  }, [report, selected]);

  // One deadline, independent of the ordinary age tick. Activation checks
  // the clock again in case the browser suspended this window.
  const [, tick] = useState(0);
  const now = open ? clockNow() : 0;
  const age = report ? now - report.generatedAt : 0;
  const stale = age >= STALE_AFTER;
  useEffect(() => {
    if (!report || stale) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.max(0, report.generatedAt + STALE_AFTER - clockNow()));
    return () => clearTimeout(timer);
  }, [report, stale]);

  function view(verbs: Verbs, steps: CapStepsControl) {
    if (!open || !decisions) return null;
    const card = verbs.card?.fromReport ? verbs.card.node : steps.node;
    const items = report?.items ?? [];
    const at = items.findIndex((entry) => entry.id === selected);
    const entry = items[at];
    const decision = report && entry && originalDecision(report, entry, decisions, now);
    const activate = () => {
      if (!report || !entry || entry.current?.state !== "review") return;
      const ask = originalDecision(report, entry, decisions, clockNow());
      if (!ask) return setNote("Check the decision with Main.");
      if (verbs.mode !== null) return setNote("Your open answer is still in place. Return to it first.");
      setNote("");
      verbs.startDecision(ask);
    };
    const move = (id: string) => {
      select(id);
      setNote("");
    };
    const onKey = (key: string) => {
      if (key === "Escape" || key === "q") close();
      else if (key === "r") refresh();
      else if (key === "Enter") activate();
      else if (items.length) {
        if (key === "j" || key === "ArrowDown" || key === "Tab") move(items[(at + 1) % items.length]!.id);
        if (key === "k" || key === "ArrowUp") move(items[at <= 0 ? items.length - 1 : at - 1]!.id);
      }
      return true;
    };
    const work = entry?.current;
    return {
      onKey: card ? null : onKey,
      node: (
        <section ref={sheet} className="cow-sheet cow-responsibilities" role="dialog" aria-modal="true" aria-label="Responsibilities"
          tabIndex={-1} data-cow-sheet="" data-cow-responsibilities="">
          <header className="cow-sheet-head">
            <b>{card ? "Original decision" : "Responsibilities"}</b>
            {card ? <button type="button" onClick={() => (steps.onKey ?? verbs.onKey)?.("Escape")}>Esc · Back</button> : <>
              <span>Reported by Main · {main.thread.title}</span>
              {report && <span role="status">
                {age < 0 ? <strong>{notices.ahead}</strong> : age < 60_000 ? "just now" : `${formatAge(age)} ago`}
                {stale && <strong> · Stale</strong>}
                {!report.complete && <strong> · Incomplete</strong>}
              </span>}
              <button type="button" onClick={refresh}><kbd>r</kbd> Refresh</button>
              <button type="button" onClick={close}><kbd>Esc</kbd> Close</button>
            </>}
          </header>
          {card && <div className="cow-sheet-body" key="decision">{card}</div>}
          <div className="cow-sheet-body" hidden={!!card}>
            <p role="status">
              {typeof result === "string" ? notices[result] :
                !items.length ? report?.complete ? "Main reported no standing responsibilities." : "No entries in this partial report." :
                !entry ? "The selected responsibility is no longer listed. Choose another." :
                "A snapshot only. An assignment does not show live activity or grant permission."}
            </p>
            {items.map((item) => (
              <article key={item.id}>
                <button type="button" aria-expanded={item === entry} ref={item === entry ? row : null}
                  onClick={() => move(item.id)} className="cow-responsibility">
                  <b>{item.title}</b> <span>{summary(item)}</span>
                </button>
                {item === entry && <div className="cow-responsibility-detail">
                  {item.goal && <p>Agreement · {item.goal}</p>}
                  {work && <p><b>{work.state === "assigned" ? "Assigned" : "Under review"}</b> · {work.item}</p>}
                  {work?.state === "review" && <>
                    {work.recommendation && <p>Main recommends · {work.recommendation}</p>}
                    {!decision ? <p>Check the decision with Main.</p> :
                      verbs.mode !== null ? <p>Your open answer is still in place. Close this view to return to it.</p> :
                      <button type="button" onClick={activate}><kbd>Enter</kbd> Open original decision</button>}
                  </>}
                  {item.next && <p>First waiting · {item.next}</p>}
                  {item.future && <p>Future items only · {item.future}</p>}
                  {item.outcome && <p>Last outcome · {item.outcome}</p>}
                </div>}
              </article>
            ))}
          </div>
          {!card && <footer><kbd>j</kbd> <kbd>k</kbd> or arrows to move · <kbd>q</kbd> close <span role="status">{note}</span></footer>}
        </section>
      ),
    };
  }
  return { open, show, decisions, view };
}
