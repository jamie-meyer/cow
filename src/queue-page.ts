// What the page does with the queue's views: which view each key shows, the
// entry Tab goes to in a narrower view, what each control counts, the words
// that say why an entry waits and which key deals with it, and the saves
// Explore lists, kept in this browser for one project.
//
// Pure, apart from the storage it is handed. Nothing here marks anything
// seen, acknowledges, answers or opens a chat: moving through a view moves a
// cursor, and only the keys and clicks the page already has act.

import type { NoticeSource, QueueItem, QueueModel, QueueView, Save } from "./queue.ts";
import { reselect, viewKeys } from "./queue.ts";

/** The key that shows each view. None of them means anything else on the page. */
export const VIEW_KEY: Record<QueueView, string> = { all: "0", decide: "D", review: "R", explore: "E" };
export const VIEW_NAME: Record<QueueView, string> = { all: "All", decide: "Decide", review: "Review", explore: "Explore" };
/** What each view holds, in a line under its control. */
export const VIEW_SAYS: Record<QueueView, string> = {
  all: "everything waiting on you, oldest first, as numbered",
  decide: "what waits on a choice of yours, and why",
  review: "replies to read and things to acknowledge; no choice in them",
  explore: "threads you saved for later, with your reason",
};

/** Which view a key shows, for a key read in normal mode. */
export function viewOfKey(key: string): QueueView | null {
  for (const [view, own] of Object.entries(VIEW_KEY) as [QueueView, string][]) if (own === key) return view;
  return null;
}

/** An entry of a narrower view the cursor is on that is not a thread's line: a notice or a save. Held while the tree's cursor stays where it was. */
export interface ViewCursor {
  key: string;
  /** The tree's cursor when it was set: moving that lets it go. */
  anchor: string | null;
}

/** The entry of a view that is current: a notice or a save Tab went to, else the selected thread's entry when the view lists it. */
export function activeEntry(model: QueueModel, view: QueueView, selected: string | null, cursor: ViewCursor | null): string | null {
  const keys = viewKeys(model, view);
  if (cursor !== null && cursor.anchor === selected && keys.includes(cursor.key)) return cursor.key;
  if (selected === null) return null;
  if (view === "explore") return model.explore.find((item) => item.save.link.kind === "thread" && item.save.link.threadId === selected)?.key ?? null;
  const own = `line:${selected}`;
  return keys.includes(own) ? own : null;
}

/**
 * Whether the notice or save Tab went to has gone stale: it is no longer
 * listed in the view, or the tree's cursor moved without the person
 * selecting anything. Enter and Space then act on nothing, rather than on
 * the line that was behind it. Any selection of a row clears the cursor.
 */
export function staleEntry(model: QueueModel, view: QueueView, selected: string | null, cursor: ViewCursor | null): boolean {
  if (view === "all" || cursor === null) return false;
  return cursor.anchor !== selected || !viewKeys(model, view).includes(cursor.key);
}

/** Where Tab goes in a view, and what the tree's cursor follows. */
export interface TabTarget {
  key: string;
  /** The thread to put the tree's cursor on, or null to leave it where it is. */
  threadId: string | null;
}

/**
 * Tab (`by` 1) or Shift+Tab (-1) in a view: round its ends, as Tab goes
 * round the queue. From nothing current, the first or the last; when the
 * entry last current was resolved, the one that took its place.
 */
export function tabTarget(
  model: QueueModel,
  view: QueueView,
  active: string | null,
  by: 1 | -1,
  last: { key: string; model: QueueModel } | null = null,
  listed: (threadId: string) => boolean = () => true,
): TabTarget | null {
  const keys = viewKeys(model, view);
  if (keys.length === 0) return null;
  let key: string;
  if (active !== null && keys.includes(active)) key = keys[(keys.indexOf(active) + by + keys.length) % keys.length]!;
  else if (last !== null && keys.includes(last.key)) key = keys[(keys.indexOf(last.key) + by + keys.length) % keys.length]!;
  else if (last !== null && viewKeys(last.model, view).includes(last.key)) key = reselect(last.model, model, view, last.key) ?? keys[0]!;
  else key = by > 0 ? keys[0]! : keys[keys.length - 1]!;
  return { key, threadId: threadOfEntry(model, key, listed) };
}

/** The thread an entry puts the tree's cursor on: a line's own, a save's when its thread is listed; never a notice's. */
export function threadOfEntry(model: QueueModel, key: string, listed: (threadId: string) => boolean = () => true): string | null {
  const save = model.explore.find((item) => item.key === key);
  if (save) return save.save.link.kind === "thread" && listed(save.save.link.threadId) ? save.save.link.threadId : null;
  const item = model.all.find((each) => each.key === key) ?? model.review.find((each) => each.key === key);
  return item?.line ? item.line.thread.id : null;
}

/** What a view's control counts. Review's quiet unread lines are counted apart, so a Review with only those never reads 0. */
export function viewCount(model: QueueModel, view: QueueView): { count: string; title: string } {
  if (view === "review") {
    const waiting = model.counts.review;
    const quiet = model.review.length - waiting;
    if (quiet === 0) return { count: String(waiting), title: `${waiting} to read or acknowledge` };
    const unread = `${quiet} unread outside the queue, asking nothing`;
    return waiting === 0 ? { count: `${quiet} unread`, title: unread } : { count: `${waiting} +${quiet}`, title: `${waiting} to read or acknowledge, and ${unread}` };
  }
  const count = model.counts[view];
  return { count: String(count), title: view === "decide" ? `${count} waiting on a choice of yours` : view === "explore" ? `${count} saved for later` : `${count} waiting on you` };
}

/** One reason an entry waits, and the keys that deal with it. */
export interface Reason {
  text: string;
  keys: string;
}

const NOTICE_REASON: Record<NoticeSource, Reason> = {
  usage: { text: "usage near a limit or a budget", keys: "␣ acknowledges" },
  watch: { text: "a worker over its cap or caught by a stuck check", keys: "⏎ opens the worker · ␣ acknowledges" },
  workspace: { text: "a workspace file waits for your approval", keys: "⏎ opens it in the reader" },
  held: { text: "a clone was held back: decide what to keep", keys: "⏎ opens it in W" },
  trace: { text: "an agent took something out of your queue", keys: "⏎ shows it in C" },
  key: { text: "a page asks to act as you", keys: "⏎ opens C to approve or refuse" },
  capability: { text: "a new capability", keys: "⏎ opens C to acknowledge" },
};

/** Why an entry waits, decisions first, each kind once, with the keys that deal with it. */
export function reasonsOf(item: QueueItem): Reason[] {
  const out: Reason[] = [];
  const seen = new Set<string>();
  const asks = item.askIds.length;
  for (const cause of item.causes) {
    if (seen.has(cause.kind)) continue;
    seen.add(cause.kind);
    if (cause.kind === "notice") {
      const source = item.notice?.source;
      out.push(source !== undefined && Object.hasOwn(NOTICE_REASON, source) ? NOTICE_REASON[source] : { text: "a notice this page does not know", keys: "f or a click on it" });
      continue;
    }
    switch (cause.kind) {
      case "ask":
        out.push({ text: asks > 1 ? `${asks} asks wait for your answer` : "an ask waits for your answer", keys: "a answers" });
        break;
      case "capability":
        out.push({ text: "asks for a capability", keys: "a allows or refuses" });
        break;
      case "request":
        out.push({ text: "asks a question or permission in its chat", keys: "a answers · ⏎ opens the chat" });
        break;
      case "blocked":
        out.push({ text: "bb refused it something without asking you", keys: "a deals with it" });
        break;
      case "failed":
        out.push({ text: "its last turn failed", keys: "⏎ opens it to retry · e archives" });
        break;
      case "brief":
        out.push({ text: "its brief has disputes you have not read", keys: "b opens the brief" });
        break;
      case "offer":
        out.push({ text: "offers to take a place", keys: "a takes it or says it is a reference" });
        break;
      case "partial-move":
        out.push({ text: "a move stopped part-way", keys: "a finishes or undoes it" });
        break;
      case "park-due":
        out.push({ text: "parked work came back", keys: "r resumes · x drops" });
        break;
      case "wait-due":
        out.push({ text: "a reminder came due", keys: "a keeps it waiting or takes it back" });
        break;
      case "unknown":
        out.push({ text: "waits for a reason this page does not know", keys: "⏎ opens its chat" });
        break;
      case "reply":
        out.push(item.reply?.held ? { text: "a reply waits behind the rest", keys: "⏎ reads it" } : { text: "a reply to read", keys: "⏎ reads · ␣ marks seen" });
        break;
      case "unread":
        out.push({ text: "an unread reply", keys: "⏎ reads · ␣ marks seen" });
        break;
      case "outside":
        out.push({ text: "decided outside cow", keys: "␣ acknowledges" });
        break;
      case "unseen":
        out.push({ text: "unread; asks nothing", keys: "⏎ reads · ␣ marks it read" });
        break;
    }
  }
  return out;
}

/** A dispute the line's own words do not show: what it shows first is something else, so the brief needs its own route. */
export function disputeHidden(item: QueueItem): boolean {
  return item.line !== null && item.causes.some((cause) => cause.kind === "brief") && item.line.derived.briefWaits !== true;
}

// Saves: kept in this browser, one list per project. A save names a thread
// and a reason; nothing else is kept, and nothing about the thread changes.

/** The storage key of one project's saves. */
export const savesKey = (projectId: string): string => `cow:saves:${projectId}`;

/** The saves in what was stored: only those with an id, a reason and a thread; anything else is dropped. */
export function parseSaves(raw: string | null): Save[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: Save[] = [];
  for (const each of parsed as unknown[]) {
    if (typeof each !== "object" || each === null) continue;
    const { id, reason, link, savedAt } = each as Record<string, unknown>;
    const threadId = typeof link === "object" && link !== null && (link as Record<string, unknown>).kind === "thread" ? (link as Record<string, unknown>).threadId : null;
    if (typeof id !== "string" || typeof reason !== "string" || reason.trim() === "" || typeof threadId !== "string" || threadId.trim() === "") continue;
    out.push({ id, reason, link: { kind: "thread", threadId }, savedAt: typeof savedAt === "number" ? savedAt : 0 });
  }
  return out;
}

/** The saves with a thread saved, or its reason changed: one save per thread, newest last. Refused with a blank reason. */
export function addSave(saves: readonly Save[], threadId: string, reason: string, now: number): { saves: Save[]; error: string | null } {
  const text = reason.trim();
  if (text === "") return { saves: [...saves], error: "a save needs a reason: say why you want to come back to it" };
  if (threadId.trim() === "") return { saves: [...saves], error: "nothing to save: select a thread's line" };
  const id = `thread:${threadId}`;
  return { saves: [...saves.filter((save) => save.id !== id), { id, reason: text, link: { kind: "thread", threadId }, savedAt: now }], error: null };
}

export const removeSave = (saves: readonly Save[], id: string): Save[] => saves.filter((save) => save.id !== id);

/** The save of a thread, if it has one. */
export const saveOf = (saves: readonly Save[], threadId: string): Save | null => saves.find((save) => save.link.kind === "thread" && save.link.threadId === threadId) ?? null;

/** Reading and writing one project's saves. An error says the saves last only as long as the page. */
export function readSaves(storage: Pick<Storage, "getItem"> | null, projectId: string): { saves: Save[]; error: string | null } {
  if (storage === null) return { saves: [], error: "this window keeps no storage: saves last until the page is reloaded" };
  try {
    return { saves: parseSaves(storage.getItem(savesKey(projectId))), error: null };
  } catch {
    return { saves: [], error: "saves could not be read here: they last until the page is reloaded" };
  }
}

export function writeSaves(storage: Pick<Storage, "setItem"> | null, projectId: string, saves: readonly Save[]): string | null {
  if (storage === null) return "this window keeps no storage: saves last until the page is reloaded";
  try {
    storage.setItem(savesKey(projectId), JSON.stringify(saves));
    return null;
  } catch {
    return "saves could not be stored here: they last until the page is reloaded";
  }
}
