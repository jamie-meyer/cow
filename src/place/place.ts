// A thread that takes the place of another: what cow notices, what it
// checks, what the person is told before they answer, and what the new
// thread is sent after. Pure: the service in service.ts does the work.
//
// bb's "Hand off to new thread" starts a new thread whose first message
// begins `Continue from @thread:<id>`. When `<id>` is a Main or a project,
// cow offers the person, on its page, to let the new thread take its place:
// its role, its place in the tree, the threads under it and its title. Only
// the person's signed answer does it; nothing moves when it is noticed.

import type { MoveRecord } from "../outside.ts";
import type { ProjectMark } from "../shared.ts";

/** The words that begin bb's handoff message: alone at the start of the first non-empty line. */
export const CONTINUE_PREFIX = "Continue from @thread:";
const CONTINUE_LINE = /^Continue from @thread:([A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/;

/**
 * The thread a first message continues from: the id after
 * `Continue from @thread:` when that begins its first non-empty line, with
 * whatever follows on the line. Null for any other message, the same words
 * lower down or quoted included.
 */
export function continuesFrom(text: string): string | null {
  for (const each of text.split(/\r?\n/)) {
    const trimmed = each.trim();
    if (trimmed === "") continue;
    return CONTINUE_LINE.exec(trimmed)?.[1] ?? null;
  }
  return null;
}

/** What the thread before is: the chosen Main of its bb project, or a project (marked, or with threads under it). */
export type PlaceRole = "main" | "project";

/** An offer to take the place of another thread, noticed from a first message. */
export interface PlaceOffer {
  threadId: string;
  beforeId: string;
  /** The thread before's title when the offer was noticed. */
  beforeTitle: string;
  projectId: string;
  role: PlaceRole;
  /** The first message was the person's (`initiator` "user"): only then is the new thread given rules from its first turn. */
  byPerson: boolean;
  at: number;
  /** Null while it waits on the person; "reference" when they said it is only a reference. */
  answer: null | "reference";
}

/** What the facts of a first message must be for it to be an offer; null when it is none. */
export interface NoticeFacts {
  threadId: string;
  /** The new thread's bb project. */
  projectId: string;
  text: string;
  /** What cow knows of the thread named: whether it is a Main or a project, and its bb project. Null when it is unknown. */
  source: { projectId: string; title: string; main: boolean; project: boolean; projectBrief: boolean } | null;
  /** Whether the new thread began with WORKER BRIEF or PROJECT BRIEF. */
  brief: boolean;
}

/** Whether this first message offers to take another thread's place; the offer's facts when it does. */
export function noticed(facts: NoticeFacts): { beforeId: string; beforeTitle: string; role: PlaceRole } | null {
  const beforeId = continuesFrom(facts.text);
  if (beforeId === null || beforeId === facts.threadId || facts.brief) return null;
  const source = facts.source;
  if (source === null || source.projectId !== facts.projectId) return null;
  if (source.main) return { beforeId, beforeTitle: source.title, role: "main" };
  if (source.project || source.projectBrief) return { beforeId, beforeTitle: source.title, role: "project" };
  return null;
}

/** The steps of taking a place, in order. */
export const PLACE_STEPS = ["role", "place", "children", "titles", "message"] as const;
export type PlaceStep = (typeof PLACE_STEPS)[number];

/** What each step does, as the line and the log say it. */
export const STEP_TEXT: Record<PlaceStep, string> = {
  role: "its role",
  place: "its place in the tree",
  children: "the threads under it",
  titles: "the titles",
  message: "the message to it",
};

/** The suffix the thread before's title takes. */
export const PREVIOUS_SUFFIX = " (previous)";

/** A record of taking a place: what was there before each step, and which steps are done. Kept by cow until the thread is deleted. */
export interface PlaceRecord {
  threadId: string;
  beforeId: string;
  projectId: string;
  role: PlaceRole;
  at: number;
  /** The fingerprint of the key that signed it. */
  by: string;
  was: {
    /** The bb project's Main before. */
    main: string | null;
    /** The new thread's project mark before; null when it had none. */
    mark: ProjectMark | null;
    /** The new thread's parent, section, notifications and title before. */
    thread: MoveRecord;
    beforeTitle: string;
    /** The thread before's parent, section and notifications: where the new one goes. */
    before: MoveRecord;
    /** The threads under the thread before, as they were. */
    children: MoveRecord[];
  };
  /** The steps done, in order. */
  done: PlaceStep[];
  /** The threads under it moved so far. */
  moved: string[];
  /** Whether the role step marked the new thread as a project (and so undo takes the mark off). */
  marked: boolean;
  /** The step that failed and why; null when none did. */
  failed: { step: PlaceStep; error: string } | null;
  state: "partial" | "done" | "undone";
  /** What undo had to skip, and why. */
  notes: string[];
}

/** What a thread is, for the checks. */
export interface PlaceThread {
  id: string;
  projectId: string;
  title: string;
  parentThreadId: string | null;
  archivedAt: number | null;
}

/** The checks before anything is changed: the reason it is refused, or null. */
export function placeRefusal(args: {
  thread: PlaceThread | null;
  before: PlaceThread | null;
  /** Parent links of every thread known: to tell whether one is under the other. */
  parentOf: (id: string) => string | null;
  /** What the thread before is now. */
  role: PlaceRole | null;
}): string | null {
  const { thread, before } = args;
  if (thread === null) return "the new thread no longer exists";
  if (before === null) return "the thread before no longer exists";
  if (thread.archivedAt !== null) return "the new thread is archived";
  if (before.archivedAt !== null) return "the thread before is archived";
  if (thread.projectId !== before.projectId) return "they are in different bb projects";
  const under = (id: string, above: string): boolean => {
    const seen = new Set<string>();
    for (let at = args.parentOf(id); at !== null && !seen.has(at); at = args.parentOf(at)) {
      if (at === above) return true;
      seen.add(at);
    }
    return false;
  };
  if (under(thread.id, before.id)) return "the new thread is under the thread before";
  if (under(before.id, thread.id)) return "the thread before is under the new thread";
  if (args.role === null) return "the thread before is no longer a Main or a project";
  if (args.role === "main" && thread.parentThreadId !== null) return "a Main has no parent, and the new thread has one: move it to the root in bb first";
  return null;
}

/** What waits on the thread before right now. */
export interface Waiting {
  asks: number;
  /** Of those, requests for a capability. */
  capabilityRequests: number;
  /** A question or permission request of bb's own. */
  permission: boolean;
  unreadReply: boolean;
}

export function waitingText(waiting: Waiting): string {
  const parts: string[] = [];
  const questions = waiting.asks - waiting.capabilityRequests;
  if (questions > 0) parts.push(questions === 1 ? "an open ask" : `${questions} open asks`);
  if (waiting.capabilityRequests > 0) parts.push(waiting.capabilityRequests === 1 ? "a capability request" : `${waiting.capabilityRequests} capability requests`);
  if (waiting.permission) parts.push("a permission request or question of bb's");
  if (waiting.unreadReply) parts.push("an unread reply");
  return parts.length === 0 ? "nothing waits on it now" : `waiting on it now: ${parts.join(", ")}; they stay on its line, under its new title`;
}

const roleText = (role: PlaceRole): string => (role === "main" ? "Main" : "a project");

/** What the line of an open offer says. */
export function offerLineText(offer: PlaceOffer): string {
  return `continues “${offer.beforeTitle}” (${roleText(offer.role)}): let it take its place? press a`;
}

/** What the card says before the person answers: exactly what taking its place does. */
export function offerCardText(args: { offer: PlaceOffer; title: string; beforeTitle: string; children: readonly string[]; waiting: Waiting }): string[] {
  const { offer, title, beforeTitle, children } = args;
  const lines = [
    `“${title}” was started to continue from “${beforeTitle}”, ${offer.role === "main" ? "the Main of this project" : "a project"}. Let it take its place?`,
    offer.role === "main" ? `Main changes: “${title}” becomes this project's Main.` : `“${title}” is marked as a project.`,
    children.length === 0
      ? "No thread is under the thread before: none moves."
      : `${children.length === 1 ? "This thread moves" : `These ${children.length} threads move`} under it, parked ones included, each keeping its notes and notifications: ${children.map((child) => `“${child}”`).join(", ")}.`,
    offer.role === "main" ? "It stays at the root, as a Main does." : "It takes the parent, notifications and section of the thread before.",
    `Titles: it becomes “${beforeTitle}”; the thread before becomes “${beforeTitle}${PREVIOUS_SUFFIX}”.`,
    `The thread before keeps its history, asks, permission requests and capabilities; nothing is archived or stopped, and capabilities are not copied. ${waitingText(args.waiting)}.`,
    "cow tells the new thread, in one message. u takes it all back.",
    "1 take its place · 2 it is only a reference (nothing changes) · Esc decides later",
  ];
  return lines;
}

/** What the line of a move that stopped part-way says. */
export function partialText(record: PlaceRecord): string {
  const done = record.done.map((step) => STEP_TEXT[step]);
  const left = PLACE_STEPS.filter((step) => !record.done.includes(step)).map((step) => STEP_TEXT[step]);
  return `taking the place of “${record.was.beforeTitle}” stopped${record.failed ? ` at ${STEP_TEXT[record.failed.step]}: ${record.failed.error}` : ""} · done: ${done.length === 0 ? "nothing" : done.join(", ")} · not done: ${left.join(", ")} · press a: 1 finishes, 2 undoes`;
}

/** The one message the new thread is sent from cow once it has taken the place. */
export function takenMessage(args: { record: PlaceRecord; title: string; children: readonly { id: string; title: string }[] }): string {
  const { record } = args;
  const role =
    record.role === "main"
      ? "You are now this bb project's Main: the thread the person talks with, under which everything is delegated."
      : "You are now a project: a thread that talks with the person and has threads under it.";
  const moved =
    args.children.length === 0
      ? "No thread was under it."
      : [`These threads are now under you:`, ...args.children.map((child) => `- “${child.title}” (${child.id})`)].join("\n");
  return [
    `From cow, not the user: the person let you take the place of “${args.title}” (${record.beforeId}), now titled “${args.title}${PREVIOUS_SUFFIX}”. You now have its title.`,
    "",
    role,
    "",
    moved,
    "",
    `What did not come with you: its asks, its capabilities and its permission requests stay with the thread before, and its history stays there too. A capability it held is not yours: ask for it again with \`bb cow cap request\` if you need it. \`bb cow status\` shows what still waits on the thread before.`,
  ].join("\n");
}

/** The note sent to the new thread when the person takes it all back. */
export function undoneMessage(record: PlaceRecord, title: string): string {
  return `From cow, not the user: the person took back your taking the place of “${title}” (${record.beforeId}). You no longer have its role, its title or the threads under it; they are back with it.`;
}

/** The facts of the thread before, for undo: where it was, as a move record. */
export type { MoveRecord };

// ---- what the page and status show ----------------------------------------

/** The realtime topic the backend publishes when an offer or a record changes. */
export const PLACE_CHANGED = "place-changed";

/** What cow holds about places, as the backend gives it. */
export interface PlaceState {
  enabled: boolean;
  offers: readonly PlaceOffer[];
  records: readonly PlaceRecord[];
}

export const NO_PLACES: PlaceState = { enabled: true, offers: [], records: [] };

/** What a line carries about places: an open offer, a place it took (or began to), or its own place taken by another. */
export type PlaceMark =
  | { kind: "offer"; offer: PlaceOffer }
  | { kind: "took"; record: PlaceRecord; previousThreadIds?: string[] }
  | { kind: "taken"; record: PlaceRecord };

/** The ids of the threads that are not archived (a deleted one is not listed at all). */
export const openIds = (threads: readonly { id: string; archivedAt: number | null }[]): Set<string> => new Set(threads.filter((thread) => thread.archivedAt === null).map((thread) => thread.id));

/** Whether an offer is still one to show: both its threads open, when that is known. */
const live = (offer: PlaceOffer, open?: ReadonlySet<string>): boolean => offer.answer === null && (open === undefined || (open.has(offer.threadId) && open.has(offer.beforeId)));

/** Follow the recorded links backwards, newest first. Archiving a thread leaves its link intact. */
function contactLinks(records: readonly PlaceRecord[]) {
  const byThread = new Map<string, PlaceRecord | null>();
  for (const record of records) {
    if (record.state === "undone" || !record.done.includes("role")) continue;
    const other = byThread.get(record.threadId);
    // A thread takes one place. Conflicting records leave its predecessor unknown.
    if (other === undefined) byThread.set(record.threadId, record);
    else if (other && (other.beforeId !== record.beforeId || other.role !== record.role || other.projectId !== record.projectId)) byThread.set(record.threadId, null);
  }
  const get = (threadId: string, role: PlaceRole, projectId: string) => {
    const move = byThread.get(threadId);
    return move?.role === role && move.projectId === projectId ? move : null;
  };
  const previous = (threadId: string, role: PlaceRole, projectId: string): string[] => {
    const ids: string[] = [];
    const seen = new Set([threadId]);
    let move = get(threadId, role, projectId);
    while (move && !seen.has(move.beforeId)) {
      ids.push(move.beforeId);
      seen.add(move.beforeId);
      move = get(move.beforeId, role, projectId);
    }
    return ids;
  };
  return { get, previous };
}

/**
 * Thread id to its mark. A record taken back marks nothing; an open offer is
 * shown only while the setting is on, and, given `open` (the ids of the
 * threads that are neither archived nor deleted), only while both its
 * threads are among them.
 */
export function placeMarks(state: PlaceState, open?: ReadonlySet<string>): Map<string, PlaceMark> {
  const marks = new Map<string, PlaceMark>();
  const completed = state.records.filter((record) => record.state === "done");
  const links = contactLinks(completed);
  // Only the current contact needs the full history, not every intermediate line.
  const replaced = new Set(completed.map((record) => links.get(record.beforeId, record.role, record.projectId)));
  for (const record of state.records) {
    if (record.state === "undone") continue;
    const ids = record.state === "done" && !replaced.has(record) ? links.previous(record.threadId, record.role, record.projectId) : [];
    marks.set(record.threadId, { kind: "took", record, ...(ids.length > 1 ? { previousThreadIds: ids } : {}) });
    if (!marks.has(record.beforeId)) marks.set(record.beforeId, { kind: "taken", record });
  }
  if (state.enabled) for (const offer of state.offers) if (live(offer, open) && !marks.has(offer.threadId)) marks.set(offer.threadId, { kind: "offer", offer });
  return marks;
}

/**
 * The threads with no parent listed under this Main as if they were under
 * it, though bb has no link between them, so that bb neither notifies nor
 * archives them with Main: a thread offered to take the place of a thread of
 * this bb project, while it waits; and the thread before of each Main this
 * one replaced, with whatever still waits on it.
 */
export function besideMain(state: PlaceState, mainId: string, projectId: string, open?: ReadonlySet<string>): string[] {
  // Even a move stopped part-way can already have changed Main.
  const links = contactLinks(state.records);
  // Only offers require open threads. The overview files recent previous Mains under Archived.
  const ids = links.previous(mainId, "main", projectId);
  if (state.enabled) for (const offer of state.offers) if (live(offer, open) && offer.projectId === projectId && offer.threadId !== mainId) ids.push(offer.threadId);
  return [...new Set(ids)];
}

/** A line's derived state with its place mark: an open offer, or a move that stopped part-way, waits on the person. */
export function withPlace<D extends { waitingOnYou: boolean; doing: string; next: string }>(derived: D, mark: PlaceMark | undefined, archived: boolean): D & { place?: PlaceMark } {
  if (!mark || archived) return derived;
  if (mark.kind === "offer") return { ...derived, place: mark, waitingOnYou: true, doing: derived.doing ? `${offerLineText(mark.offer)} · ${derived.doing}` : offerLineText(mark.offer), next: "answer it: press a" };
  if (mark.kind === "took" && mark.record.state === "partial") return { ...derived, place: mark, waitingOnYou: true, doing: partialText(mark.record), next: "press a" };
  return { ...derived, place: mark };
}

/** What `bb cow status` says of a line's place. */
export interface StatusPlace {
  /** An open offer: the thread it would take the place of. */
  offer?: { threadId: string; title: string; role: PlaceRole };
  /** It took the place of this thread; "partial": it stopped part-way, and the person finishes or undoes it on the page. */
  tookPlaceOf?: { threadId: string; title: string; role: PlaceRole; state: "done" | "partial" };
  /** After consecutive completed moves, all previous contacts, starting with tookPlaceOf. */
  previousThreadIds?: string[];
  /** Its place was taken by this thread: what waited on it stays on its own line. */
  placeTakenBy?: { threadId: string; role: PlaceRole; state: "done" | "partial" };
}

export function statusPlace(mark: PlaceMark): StatusPlace {
  if (mark.kind === "offer") return { offer: { threadId: mark.offer.beforeId, title: mark.offer.beforeTitle, role: mark.offer.role } };
  const state = mark.record.state === "done" ? "done" : "partial";
  if (mark.kind === "took") return {
    tookPlaceOf: { threadId: mark.record.beforeId, title: mark.record.was.beforeTitle, role: mark.record.role, state },
    ...(mark.previousThreadIds ? { previousThreadIds: mark.previousThreadIds } : {}),
  };
  return { placeTakenBy: { threadId: mark.record.threadId, role: mark.record.role, state } };
}

export function statusPlaceText(place: StatusPlace): string {
  if (place.offer) return `[offered to take the place of “${place.offer.title}” (${place.offer.threadId}), ${roleText(place.offer.role)}: the person answers on cow's page]`;
  if (place.tookPlaceOf) {
    const earlier = place.previousThreadIds ? ` [earlier contacts, newest first · ${place.previousThreadIds.slice(1).join(", ")}]` : "";
    return `[${place.tookPlaceOf.state === "done" ? "took" : "began to take, and stopped part-way:"} the place of “${place.tookPlaceOf.title}” (${place.tookPlaceOf.threadId}), ${roleText(place.tookPlaceOf.role)}]${earlier}`;
  }
  if (place.placeTakenBy) return `[its place was ${place.placeTakenBy.state === "done" ? "" : "partly "}taken by ${place.placeTakenBy.threadId}]`;
  return "";
}
