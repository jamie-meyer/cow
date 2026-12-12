import { useLayoutEffect, useRef, useState } from "react";
import type { CheckView } from "./check.ts";
import { createChoice, type PageActions, type Phase } from "./choice.ts";
import { choiceStatus, historyText, reviewTarget } from "./display.ts";
import type { Target } from "./intent.ts";

const rule = { borderTop: "1px solid var(--cow-rule)", paddingBlock: 12 };
const label = { font: "13px/20px var(--cow-sans)", color: "var(--cow-muted)" };
const button = { border: "1px solid var(--cow-rule)", padding: "4px 10px" };

function Choice({ target, history, actions }: { target: Target; history: CheckView["history"]; actions: PageActions }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [choice] = useState(() => createChoice(target, setPhase));
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => () => choice.detach(), [choice]);
  useLayoutEffect(() => { cancel.current?.focus(); }, [phase]);
  return (
    <div role="group" aria-label="Confirm local check" style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}
      onKeyDown={(event) => {
        if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
        if (event.key === "Escape" && phase !== "idle") {
          event.preventDefault();
          event.stopPropagation();
          choice.cancel(actions);
        }
      }}>
      <strong role="status" style={{ flexBasis: "100%" }}>{choiceStatus(target, history, phase)}</strong>
      <button type="button" className="cow-vb" style={button} disabled={phase !== "idle"}
        onClick={(event) => { if (event.detail <= 1) choice.review(); }}>Review check</button>
      {(phase === "review" || phase === "signing" || phase === "error") && (
        <button type="button" className="cow-vb" style={button} ref={cancel} onClick={() => choice.cancel(actions)}>
          Cancel <kbd>Esc</kbd>
        </button>
      )}
      {phase === "review" && (
        <button type="button" className="cow-vb" style={{ ...button, color: "var(--cow-needs)", borderColor: "currentColor" }}
          onClick={(event) => { if (event.detail <= 1) void choice.confirm(actions); }}>Sign and run once</button>
      )}
    </div>
  );
}

/** Inject into an isolated fixture with Cow's stylesheet. No global key listener. */
export function HandoffCheck({ view, actions }: { view: CheckView; actions: PageActions }) {
  const { selected, state, history } = view;
  const target = reviewTarget(view);
  return (
    <section className="cow" aria-label="Local handoff check" style={{ height: "auto", overflow: "auto", padding: 20, overflowWrap: "anywhere" }}>
      <div style={{ maxWidth: "76ch", marginInline: "auto" }}>
        <h2 style={{ fontSize: 20 }}>Cow · local handoff check</h2>
        {selected ? (
          <div style={rule}>
            <div><span style={label}>Local Cow repository </span><code>{selected.repository}</code></div>
            <div><span style={label}>Selected commit </span><code>{selected.commit}</code></div>
            <p><code>{selected.command}</code></p>
            <p style={{ color: "var(--cow-needs)" }}>This runs repository code in a disposable local copy. Cow has full trust. Only run code you trust.</p>
          </div>
        ) : <p>No exact revision selected.</p>}
        <div role="status">
          {state === "unavailable" && "Local execution unavailable. No execution adapter is attached."}
          {state === "busy" && "A local check is in progress."}
          {state === "refused" && "Signature or selection refused. Review again to retry."}
        </div>
        {target && <Choice key={target.id} target={target} history={history} actions={actions} />}
        <h3 style={{ fontSize: 16, marginBottom: 0 }}>Local attempt history</h3>
        <p style={label}>Last five attempts, newest first. Each result applies only to the commit shown in its row. Worker reports and model verdicts are separate.</p>
        {!history.length && <p>No local attempts yet.</p>}
        {history.map((run) => (
          <article key={run.id} style={rule}>
            <span>{historyText(run, selected)}</span>
            <span style={label}> · {new Date(run.at).toISOString()} · {run.ms} ms</span>
            <div>Commit <code>{run.commit}</code></div>
            <div><code>{run.command}</code></div>
            <div style={label}>Local Cow repository <code>{run.repository}</code></div>
            <div style={label}>Attempt <code>{run.id}</code></div>
          </article>
        ))}
      </div>
    </section>
  );
}
