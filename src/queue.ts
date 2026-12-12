// The queue in three views beside the whole of it: Decide, what waits on a
// choice of the person's; Review, what is theirs to read or acknowledge; and
// Explore, what someone saved on purpose, with a reason and a link. All is
// the queue as it is, every item in its order.
//
// Pure, and read only: it sorts what the overview and the notices already
// say, by the structured facts of each (an ask, a request of bb's, a
// refusal, a reply's place in the event log), never by words, titles or
// colours. Each item of the queue is in exactly one of Decide and Review, with
// every cause it has: a thread with an ask and a reply is in Decide until its
// last choice is made, and its reply is offered there while it waits. What
// cannot be told apart is a decision. Nothing here marks anything seen,
// acknowledges, answers, moves or stores anything; the lines are the
// overview's own, unchanged.

import { briefWaits } from "./briefs/review.ts";
import type { PlaceMark, PlaceRecord } from "./place/place.ts";
import { type LineState, hasUnreadReply } from "./state.ts";
import type { Line, Overview } from "./tree.ts";

export type QueueView = "all" | "decide" | "review" | "explore";
export const QUEUE_VIEWS: readonly QueueView[] = ["all", "decide", "review", "explore"];

/** What waits on a choice. `unknown`: a line in the queue for no reason known here. */
export type DecideKind =
  | "ask"
  | "capability"
  | "request"
  | "blocked"
  | "failed"
  | "brief"
  | "offer"
  | "partial-move"
  | "park-due"
  | "wait-due"
  | "notice"
  | "unknown";
/** What is the person's to read or acknowledge, with no choice to make. */
export type ReviewKind = "reply" | "unread" | "outside" | "notice" | "unseen";

export type Cause = { view: "decide"; kind: DecideKind; ref: string } | { view: "review"; kind: ReviewKind; ref: string };

/** Where a notice above the numbered list comes from, in the order the page lists them. */
export const NOTICE_SOURCES = ["usage", "watch", "workspace", "held", "trace", "key", "capability"] as const;
export type NoticeSource = (typeof NOTICE_SOURCES)[number];

/**
 * How each source of notices is sorted, by what it asks of the person.
 * Acknowledging alone is Review: a usage notice, what an agent took out of
 * the queue, a new capability. A choice is Decide: a workspace file to
 * approve or dismiss, a clone held back, a key to enrol. A worker's cap or
 * stuck check is a failure that may need the person: Decide.
 */
export const NOTICE_VIEW: Record<NoticeSource, "decide" | "review"> = {
  usage: "review",
  watch: "decide",
  workspace: "decide",
  held: "decide",
  trace: "review",
  key: "decide",
  capability: "review",
};

/** One notice listed above the numbered queue, as far as this needs it. */
export interface NoticeRef {
  source: NoticeSource;
  /** Its own id: a notice's id, a workspace's folder, a key's fingerprint. */
  id: string;
  /** The thread it is about, when it names one. */
  threadId: string | null;
}

/** The notices the page lists above its numbered queue, each list as it holds it. */
export interface PageNotices {
  usage?: readonly { id: string }[];
  watch?: readonly { id: string; threadId?: string | null }[];
  workspace?: readonly { folder: string }[];
  held?: readonly { id: string }[];
  trace?: readonly { id: string; threadId?: string | null }[];
  key?: readonly { fingerprint: string }[];
  capability?: readonly { id: string; threadId?: string | null }[];
}

/** The page's notices in the order it lists them. */
export function pageNotices(page: PageNotices): NoticeRef[] {
  const of = (source: NoticeSource, list: readonly { id: string; threadId?: string | null }[] | undefined): NoticeRef[] =>
    (list ?? []).map((each) => ({ source, id: each.id, threadId: each.threadId ?? null }));
  return [
    ...of("usage", page.usage),
    ...of("watch", page.watch),
    ...of("workspace", page.workspace?.map((view) => ({ id: view.folder }))),
    ...of("held", page.held),
    ...of("trace", page.trace),
    ...of("key", page.key?.map((request) => ({ id: request.fingerprint }))),
    ...of("capability", page.capability),
  ];
}

/** Something saved for later on purpose: why, and where it leads. Never inferred. */
export interface Save {
  id: string;
  reason: string;
  link: { kind: "thread"; threadId: string } | { kind: "url"; url: string };
  savedAt: number;
}

export interface QueueItem {
  /** Its identity, the same across refreshes: what a selection holds. */
  key: string;
  view: "decide" | "review";
  /** In the original queue or its notices. False for an unread line outside it, offered in Review without asking for anything. */
  demands: boolean;
  /** Its number in the original queue; null for a notice and a line outside it. */
  queueNumber: number | null;
  /** The overview's own line, unchanged; null for a notice. */
  line: Line | null;
  notice: NoticeRef | null;
  /** The thread it is about, if any. */
  threadId: string | null;
  /** Whose it is: the thread, what it is set aside under, the automation it is a run of. */
  owner: { threadId: string | null; aside: Line["aside"] | null; run: string | null };
  /** Every reason it waits, decisions first, each with a reference to the action it stands for. */
  causes: readonly Cause[];
  /** Every open ask of its thread, oldest first. */
  askIds: readonly string[];
  /** Its unread reply, if any: `held` while something else on the line comes first. Offered wherever it is listed. */
  reply: { seq: number; held: boolean } | null;
}

export interface ExploreItem {
  key: string;
  save: Save;
  /** The item of the queue its link names, when there is one: it stays where it is. */
  queued: string | null;
}

export interface QueueModel {
  /** Notices, then the numbered queue: exactly what the page lists now, in its order. */
  all: readonly QueueItem[];
  decide: readonly QueueItem[];
  /** What demands the person first, in queue order, then unread lines outside the queue. */
  review: readonly QueueItem[];
  explore: readonly ExploreItem[];
  /** Saves left out, and why: a save needs a reason and a link. */
  rejected: readonly { save: Save; why: string }[];
  /** What each view holds that waits on the person: unread lines outside the queue are not counted. */
  counts: Record<QueueView, number>;
}

/** Every state of a line known here: any other is a decision. Own keys only, so that an inherited name is not one. */
const KNOWN_STATE: Record<LineState, true> = { wants: true, blocked: true, running: true, waiting: true, stuck: true, parked: true, kept: true, failed: true, idle: true, done: true };
const KNOWN_MOVE: Record<PlaceRecord["state"], true> = { partial: true, done: true, undone: true };

/** Whether a line's place is one known here: an offer, or a handoff, either side, in a known state. */
function placeKnown(place: PlaceMark): boolean {
  if (place.kind === "offer") return true;
  if (place.kind !== "took" && place.kind !== "taken") return false;
  return Object.hasOwn(KNOWN_MOVE, String(place.record?.state));
}

/** Each structured reason a line of the queue waits on the person. */
export function lineCauses(line: Line, mainId: string | null): Cause[] {
  const { thread, derived } = line;
  const id = thread.id;
  const causes: Cause[] = [];
  const decide = (kind: DecideKind, ref: string) => causes.push({ view: "decide", kind, ref });
  const review = (kind: ReviewKind, ref: string) => causes.push({ view: "review", kind, ref });
  if (!Object.hasOwn(KNOWN_STATE, String(derived.state))) decide("unknown", `state:${id}`);
  if (derived.state === "failed") decide("failed", `failed:${id}`);
  if (thread.hasPendingInteraction && thread.archivedAt === null) decide("request", `request:${id}`);
  for (const ask of derived.asks ?? []) decide(ask.capability ? "capability" : "ask", `ask:${ask.id}`);
  if (derived.blocked) decide("blocked", `blocked:${id}`);
  // An unread dispute waits whatever the line shows first: an acknowledgement outranks it there, but does not settle it.
  if (derived.briefWaits || (derived.brief && briefWaits(derived.brief))) decide("brief", `brief:${id}`);
  if (derived.place && !placeKnown(derived.place)) decide("unknown", `place:${id}`);
  if (derived.place?.kind === "offer") decide("offer", `offer:${id}`);
  if (derived.place?.kind === "took" && derived.place.record.state === "partial") decide("partial-move", `move:${id}`);
  if (derived.park?.due) decide("park-due", `park:${id}`);
  if (derived.wait?.due) decide("wait-due", `wait:${id}`);
  for (const flag of derived.outside ?? []) review("outside", `outside:${flag.id}`);
  const reply = derived.reply ?? derived.replyHeld;
  if (reply) review("reply", `reply:${id}:${reply.seq}`);
  // bb's own record of an unread reply, for a thread with no parent that is not Main: see `hasUnreadReply` in state.ts.
  else if (derived.state === "wants" && !thread.hasPendingInteraction && hasUnreadReply(thread, id === mainId)) review("unread", `unread:${id}`);
  // Nothing known: a decision, so that nothing waiting goes unseen.
  if (causes.length === 0) decide("unknown", `line:${id}`);
  return causes.sort((a, b) => (a.view === b.view ? 0 : a.view === "decide" ? -1 : 1));
}

const lineKey = (id: string): string => `line:${id}`;
const noticeKey = (notice: NoticeRef): string => `notice:${notice.source}:${notice.id}`;

function lineItem(line: Line, mainId: string | null, demands: boolean, causes = lineCauses(line, mainId)): QueueItem {
  const { derived } = line;
  const shown = derived.reply ?? (demands ? undefined : derived.unseen);
  const reply = shown ? { seq: shown.seq, held: false } : derived.replyHeld ? { seq: derived.replyHeld.seq, held: true } : null;
  return Object.freeze({
    key: lineKey(line.thread.id),
    view: causes.some((cause) => cause.view === "decide") ? "decide" : "review",
    demands,
    queueNumber: demands ? line.queueNumber : null,
    line,
    notice: null,
    threadId: line.thread.id,
    owner: { threadId: line.thread.id, aside: line.aside ?? null, run: line.run ?? null },
    causes: Object.freeze(causes),
    askIds: Object.freeze((derived.asks ?? []).map((ask) => ask.id)),
    reply,
  });
}

function noticeItem(notice: NoticeRef): QueueItem {
  // Own keys only: a source named like an inherited property ("constructor") is not known here.
  const view = Object.hasOwn(NOTICE_VIEW, notice.source) ? NOTICE_VIEW[notice.source] : "decide";
  return Object.freeze({
    key: noticeKey(notice),
    view,
    demands: true,
    queueNumber: null,
    line: null,
    notice,
    threadId: notice.threadId,
    owner: { threadId: notice.threadId, aside: null, run: null },
    causes: Object.freeze([{ view, kind: "notice", ref: noticeKey(notice) } as Cause]),
    askIds: Object.freeze([]),
    reply: null,
  });
}

/**
 * Lines outside the queue with a reply the person has not seen: a project
 * at rest with its unread mark, a line to settle. Offered in Review, after
 * what demands the person, asking for nothing; each thread once.
 */
function unseenOutside(overview: Overview, queued: ReadonlySet<string>): Line[] {
  const candidates = [...(overview.main ? [overview.main] : []), ...overview.lines, ...overview.settle];
  const out: Line[] = [];
  const taken = new Set(queued);
  for (const line of candidates) {
    if (taken.has(line.thread.id) || line.derived.waitingOnYou || line.thread.archivedAt !== null) continue;
    if (line.derived.unseen === undefined && line.unseenUnder === 0) continue;
    taken.add(line.thread.id);
    out.push(line);
  }
  return out;
}

const linkValid = (link: Save["link"] | undefined): boolean => {
  if (!link) return false;
  if (link.kind === "thread") return typeof link.threadId === "string" && link.threadId.trim() !== "";
  if (link.kind === "url") return /^https?:\/\/\S+$/.test(link.url ?? "");
  return false;
};

/** The views of the queue, from the overview, the page's notices and what was saved for later. Changes none of them. */
export function queueModel(overview: Overview, notices: readonly NoticeRef[] = [], saves: readonly Save[] = []): QueueModel {
  const mainId = overview.main?.thread.id ?? null;
  const all = [...notices.map(noticeItem), ...overview.queue.map((line) => lineItem(line, mainId, true))];
  const queued = new Set(overview.queue.map((line) => line.thread.id));
  const quiet = unseenOutside(overview, queued).map((line) => lineItem(line, mainId, false, [{ view: "review", kind: "unseen", ref: `unseen:${line.thread.id}` }]));
  const decide = all.filter((item) => item.view === "decide");
  const review = [...all.filter((item) => item.view === "review"), ...quiet];
  const byThread = new Map(all.filter((item) => item.line !== null).map((item) => [item.threadId!, item.key]));
  const explore: ExploreItem[] = [];
  const rejected: { save: Save; why: string }[] = [];
  const seen = new Set<string>();
  for (const save of saves) {
    if (typeof save.reason !== "string" || save.reason.trim() === "") rejected.push({ save, why: "it has no reason" });
    else if (!linkValid(save.link)) rejected.push({ save, why: "it has no link" });
    else if (seen.has(save.id)) rejected.push({ save, why: "it is saved twice" });
    else {
      seen.add(save.id);
      explore.push(Object.freeze({ key: `save:${save.id}`, save, queued: save.link.kind === "thread" ? (byThread.get(save.link.threadId) ?? null) : null }));
    }
  }
  return Object.freeze({
    all: Object.freeze(all),
    decide: Object.freeze(decide),
    review: Object.freeze(review),
    explore: Object.freeze(explore),
    rejected: Object.freeze(rejected),
    counts: { all: all.length, decide: decide.length, review: review.filter((item) => item.demands).length, explore: explore.length },
  });
}

/** The keys a view lists, in order. */
export function viewKeys(model: QueueModel, view: QueueView): string[] {
  return (view === "explore" ? model.explore : model[view]).map((item) => item.key);
}

/** The item of the queue a key names, wherever it is listed. */
export function itemOf(model: QueueModel, key: string): QueueItem | null {
  return model.all.find((item) => item.key === key) ?? model.review.find((item) => item.key === key) ?? null;
}

/**
 * Moving a selection within a view by `delta`, as a model of the keys that
 * will do it: from nothing, to the first; past either end, stays there.
 */
export function step(model: QueueModel, view: QueueView, key: string | null, delta: number): string | null {
  const keys = viewKeys(model, view);
  if (keys.length === 0) return null;
  const at = key === null ? -1 : keys.indexOf(key);
  if (at < 0) return keys[delta < 0 ? keys.length - 1 : 0]!;
  return keys[Math.min(keys.length - 1, Math.max(0, at + delta))]!;
}

/**
 * The selection after a refresh, by identity: the same item when it is still
 * listed in the view; otherwise the next one that was listed after it and
 * still is, then the one before; null when the view is empty.
 */
export function reselect(before: QueueModel | null, after: QueueModel, view: QueueView, key: string | null): string | null {
  const now = viewKeys(after, view);
  if (key === null || now.length === 0) return now[0] ?? null;
  if (now.includes(key)) return key;
  const was = before ? viewKeys(before, view) : [];
  const at = was.indexOf(key);
  if (at >= 0) {
    for (const next of was.slice(at + 1)) if (now.includes(next)) return next;
    for (const prev of was.slice(0, at).reverse()) if (now.includes(prev)) return prev;
  }
  return now[0]!;
}

/**
 * Every action the original queue offers, read straight from the overview
 * and the notices, with no sorting: a reference per item, per open ask, per
 * reply, per decision made outside cow. What `coverage` holds the views to.
 */
export function originalActions(overview: Overview, notices: readonly NoticeRef[]): string[] {
  const refs = notices.map(noticeKey);
  for (const line of overview.queue) {
    refs.push(lineKey(line.thread.id));
    for (const ask of line.derived.asks ?? []) refs.push(`ask:${ask.id}`);
    for (const flag of line.derived.outside ?? []) refs.push(`outside:${flag.id}`);
    const reply = line.derived.reply ?? line.derived.replyHeld;
    if (reply) refs.push(`reply:${line.thread.id}:${reply.seq}`);
  }
  return refs;
}

/** What a view offers of those actions: the item itself, its asks, its reply, its acknowledgements. */
function offered(items: readonly QueueItem[]): string[] {
  return items.flatMap((item) => [
    ...(item.demands ? [item.key] : []),
    ...item.askIds.map((id) => `ask:${id}`),
    ...item.causes.filter((cause) => cause.kind === "outside").map((cause) => cause.ref),
    ...(item.reply && item.demands ? [`reply:${item.threadId}:${item.reply.seq}`] : []),
  ]);
}

/**
 * Whether Decide and Review between them offer every action of the original
 * queue exactly once: what is missing from both, what both offer, and what
 * they offer that the original does not.
 */
export function coverage(overview: Overview, notices: readonly NoticeRef[], model: QueueModel): { original: string[]; missing: string[]; twice: string[]; extra: string[] } {
  const original = originalActions(overview, notices);
  const decided = offered(model.decide);
  const reviewed = offered(model.review);
  const all = [...decided, ...reviewed];
  const count = new Map<string, number>();
  for (const ref of all) count.set(ref, (count.get(ref) ?? 0) + 1);
  return {
    original,
    missing: original.filter((ref) => !count.has(ref)),
    twice: [...count].filter(([, n]) => n > 1).map(([ref]) => ref),
    extra: all.filter((ref) => !original.includes(ref)),
  };
}
