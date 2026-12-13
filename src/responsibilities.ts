// A point-in-time account from Main. Its words are display text only.
import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
// The interchange counts UTF-16 units, including both halves of a pair.
const line = z.string().regex(/^[^\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]+$/u).trim().refine((s) => s.length > 0 && s.length <= 200);
const current = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("assigned"), item: line }),
  z.strictObject({
    state: z.literal("review"),
    item: line,
    recommendation: line.optional(),
    askId: z.string().regex(/^ask_[a-z0-9]{1,40}$/).optional(),
    threadId: id.optional(),
  }),
]).refine((work) => work.state !== "review" || !work.threadId || !!work.askId);

const item = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  title: line,
  paused: z.boolean(),
  queued: z.int().min(0).max(9999),
  goal: line.optional(),
  future: line.optional(),
  next: line.optional(),
  outcome: line.optional(),
  current: current.optional(),
}).refine((entry) => entry.next === undefined || entry.queued > 0);

export const responsibilityScope = z.strictObject({ projectId: id, mainId: id });
export const responsibilitySchema = z.strictObject({
  version: z.literal(1),
  mainId: id,
  generatedAt: z.int().nonnegative(),
  complete: z.boolean(),
  items: z.array(item).max(40),
}).refine(({ items }) => new Set(items.map((entry) => entry.id)).size === items.length);

export type ResponsibilitySnapshot = z.infer<typeof responsibilitySchema>;
export type Responsibility = ResponsibilitySnapshot["items"][number];
export const STALE_AFTER = 24 * 60 * 60 * 1000;

export function parseResponsibilities(raw: string, now: number): ResponsibilitySnapshot | null {
  // Count the optional line ending too. Never forward JSON or schema diagnostics.
  if (raw.length > 16384 || new TextEncoder().encode(raw).length > 16384 || /[\r\n]/.test(raw.replace(/\r?\n$/, ""))) return null;
  try {
    const parsed = responsibilitySchema.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.generatedAt <= now ? parsed.data : null;
  } catch {
    return null;
  }
}
