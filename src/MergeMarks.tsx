// Only the existing read-only merge watch supplies the page's trial results.
// Opening a snapshot in the reader starts no work and marks nothing read.
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { type PluginSidebarThread, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { mergeRpcContract } from "./merge/backend.ts";
import { CHECK_MS, checkoutScope, trialText } from "./merge/evidence.ts";
import { type MergePage, elapsed, pageClock, pageView, readPage, scopePage } from "./merge/page.ts";
import { MERGE_CHANGED, type MergeFacts, mergeLineText } from "./merge/text.ts";

type Found = Readonly<Record<string, MergeFacts>>;
export const MergeContext = createContext<{ facts: Found; open: (content: string, heading?: string) => void }>({ facts: {}, open: () => undefined });

/** Each finished worker's facts, only while still looking at the same checkout. */
export function useMerge(threadIds: readonly string[], sidebar: ReadonlyMap<string, PluginSidebarThread>): Found {
  const rpc = useRpc<typeof mergeRpcContract>();
  const wanted = threadIds.slice(0, 500).sort().map((id) => {
    const thread = sidebar.get(id);
    const env = thread?.environment;
    const host = thread?.host;
    return { id, scope: env?.id && host?.id && env.path ? checkoutScope(env.id, host.id, env.path) : null };
  });
  const key = JSON.stringify(wanted);
  const [found, setFound] = useState<{ key: string; page: MergePage }>({ key, page: new Map() });
  const request = useRef(0);
  const active = found.key === key ? found.page : scopePage(wanted, found.page);
  if (found.key !== key) {
    ++request.current;
    setFound({ key, page: active });
  }
  const current = useRef({ key, wanted, page: active });
  current.current = { key, wanted, page: active };
  const reload = useCallback(async () => {
    const { key, wanted, page } = current.current;
    const seq = ++request.current;
    if (!wanted.length) return;
    const next = await readPage(wanted, page, () => rpc.call("merge_read", { threadIds: wanted.map(({ id }) => id) }));
    if (seq === request.current && key === current.current.key) setFound({ key, page: next });
  }, [rpc]);
  useEffect(() => {
    void reload();
    const every = setInterval(() => {
      if (document.visibilityState !== "hidden") void reload();
    }, CHECK_MS);
    return () => clearInterval(every);
  }, [reload, key]);
  useRealtime(MERGE_CHANGED, reload);

  // Expire on screen even if a request hangs or a realtime event is missed.
  // This timer only repaints. It never calls the service.
  const rendered = pageClock();
  const { shown, next } = pageView(active, rendered);
  const [revision, repaint] = useState(0);
  useEffect(() => {
    if (Number.isFinite(next)) {
      const timer = setTimeout(() => repaint((n) => n + 1), Math.max(0, next - elapsed(rendered, pageClock())));
      return () => clearTimeout(timer);
    }
  }, [next, active, revision]);
  return shown;
}

export function SnapshotButton({ read, label, title, heading }: { read: () => string; label: string; title?: string; heading?: string }) {
  const { open } = useContext(MergeContext);
  return (
    <button
      type="button"
      className="cow-trial"
      data-cow-hint=""
      data-cow-trial=""
      tabIndex={-1}
      title={title ?? "Show cow’s trial merge details · f for hints"}
      onMouseDown={(event) => event.preventDefault()}
      onDoubleClick={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        open(read(), heading);
      }}
    >
      {label}
    </button>
  );
}

export function TrialLink({ threadId, from }: { threadId: string; from: "brief" | "checkout" }) {
  const facts = useContext(MergeContext).facts[threadId];
  return (
    <span className="cow-trial-link">
      <SnapshotButton read={() => trialText(facts, Date.now()).content} label={`cow trial merge · ${trialText(facts, Date.now()).label} ›`} />
      {from !== "checkout" ? ` · This ${from} has no confirmed revision. Only the checkout’s commits are compared.` : ""}
    </span>
  );
}

/** Quiet when clean or not known, loud for a conflict. */
export function MergeMark({ facts }: { facts: MergeFacts | undefined }) {
  const said = mergeLineText(facts);
  if (said === null || facts === undefined) return null;
  const Tag = said.tone === "loud" ? "b" : "small";
  return (
    <Tag
      className={said.tone === "loud" ? "cow-merge cow-merge-bad" : "cow-merge"}
      data-cow-merge={facts.state}
      data-cow-merge-files={facts.conflicts.join("\n") || undefined}
      data-cow-merge-behind={facts.behind ?? undefined}
      title={`${said.title} · shown only: cow never merges`}
    >
      <SnapshotButton read={() => trialText(facts, Date.now()).content} title={`${said.title} · f for trial merge details`} label={said.text} />
      {" · "}
    </Tag>
  );
}
