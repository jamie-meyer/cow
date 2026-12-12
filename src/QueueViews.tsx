// The queue's controls at the side, and what a narrower view adds to an
// entry: why it waits, the keys that deal with it, and routes to its chat,
// its options and its brief. A click on a route does what its key does.

import type { ReactNode } from "react";
import { QUEUE_VIEWS, type ExploreItem, type QueueItem, type QueueModel, type QueueView } from "./queue.ts";
import { VIEW_KEY, VIEW_NAME, VIEW_SAYS, disputeHidden, reasonsOf, viewCount } from "./queue-page.ts";

/** One control per view, with its key and its count. A click or its hint shows the view. */
export function QueueTabs({ model, view, onView }: { model: QueueModel; view: QueueView; onView: (view: QueueView) => void }) {
  return (
    <div className="cow-qviews" role="tablist" aria-label="Views of the queue" data-cow-qviews={view}>
      {QUEUE_VIEWS.map((each) => {
        const { count, title } = viewCount(model, each);
        const on = each === view;
        const hot = each === "decide" && model.counts.decide > 0;
        return (
          <button
            key={each}
            type="button"
            role="tab"
            id={`cow-qview-${each}`}
            aria-selected={on}
            aria-controls="cow-qpanel"
            aria-keyshortcuts={VIEW_KEY[each]}
            aria-label={`${VIEW_NAME[each]}: ${title}`}
            title={`${VIEW_NAME[each]}: ${VIEW_SAYS[each]} · ${title} · key ${VIEW_KEY[each]}`}
            tabIndex={on ? 0 : -1}
            className={["cow-qview", on ? "cow-on" : "", hot ? "cow-hot" : ""].join(" ").trim()}
            data-cow-qview={each}
            data-cow-hint=""
            onClick={() => onView(each)}
          >
            <kbd>{VIEW_KEY[each]}</kbd>
            {VIEW_NAME[each]}
            <b data-cow-qcount={each}>{count}</b>
          </button>
        );
      })}
    </div>
  );
}

/** A route on an entry: a small button that does what its key does. */
function Route({ name, keys, label, onRun }: { name: string; keys: string; label: string; onRun: () => void }) {
  return (
    <button
      type="button"
      className="cow-q-route"
      data-cow-route={name}
      data-cow-hint=""
      aria-keyshortcuts={keys === "⏎" ? "Enter" : keys}
      onClick={(event) => {
        event.stopPropagation();
        onRun();
      }}
    >
      <kbd>{keys}</kbd> {label}
    </button>
  );
}

export interface EntryRoutes {
  /** Open the thread's chat: its context. */
  chat?: () => void;
  /** Its options, by the key that deals with them; offered on the current entry. */
  answer?: () => void;
  /** Its brief: the proof. */
  brief?: () => void;
}

/** Why an entry of Decide or Review waits, the keys that deal with it, and its routes. */
export function EntryWhy({ item, current, routes }: { item: QueueItem; current: boolean; routes: EntryRoutes }) {
  const reasons = reasonsOf(item);
  const hidden = disputeHidden(item);
  const hasBrief = item.line?.derived.brief != null;
  const options = item.askIds.length > 0 || item.causes.some((cause) => ["capability", "request", "blocked", "offer", "partial-move", "wait-due"].includes(cause.kind));
  return (
    <>
      <small className="cow-q-why" data-cow-why={item.causes.map((cause) => cause.kind).join(" ")}>
        {reasons.map((reason, index) => (
          <span key={index}>
            {index > 0 ? " · " : ""}
            {reason.text}: <em>{reason.keys}</em>
          </span>
        ))}
      </small>
      {item.line !== null && (current || hidden) ? (
        <span className="cow-q-routes">
          {hidden && routes.brief ? <Route name="brief" keys="b" label="its brief has disputes" onRun={routes.brief} /> : null}
          {current && routes.chat ? <Route name="chat" keys="⏎" label="context" onRun={routes.chat} /> : null}
          {current && options && routes.answer ? <Route name="answer" keys="a" label="options" onRun={routes.answer} /> : null}
          {current && hasBrief && !hidden && routes.brief ? <Route name="brief" keys="b" label="proof" onRun={routes.brief} /> : null}
        </span>
      ) : null}
    </>
  );
}

/** A thread saved for later: the reason, where it leads, and routes to open it or take the save off. */
export function ExploreRow({
  item,
  title,
  current,
  onSelect,
  onOpen,
  onRemove,
}: {
  item: ExploreItem;
  /** The thread's title, or null when no thread of that id is known here. */
  title: string | null;
  current: boolean;
  onSelect: () => void;
  onOpen: (() => void) | null;
  onRemove: () => void;
}): ReactNode {
  return (
    <li className={current ? "cow-q cow-q-save cow-cur" : "cow-q cow-q-save"} data-cow-save={item.save.id} data-cow-hint="" onClick={onSelect}>
      <span className="cow-qn">·</span>
      <span className="cow-gl" />
      <div>
        <p>{item.save.reason}</p>
        <small>{title === null ? "its thread is no longer listed here" : `${title}${item.queued ? " · also in the queue" : ""}`}</small>
        <span className="cow-q-routes">
          {onOpen ? <Route name="open" keys="⏎" label="open" onRun={onOpen} /> : null}
          <Route name="remove" keys="S" label="remove" onRun={onRemove} />
        </span>
      </div>
    </li>
  );
}
