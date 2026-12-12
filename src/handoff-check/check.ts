// Private, in-memory fixture. Only the trusted owner can select or prepare a revision.
import { z } from "zod";
import { fullOid, time } from "../merge/evidence.ts";
import { canonical } from "../signing/canonical.ts";
import { envelopeSchema, SIGNATURE_WINDOW_MS } from "../signing/envelope.ts";
import type { Keys } from "../signing/keys.ts";
import { ACTION, COMMAND, type Revision, type Target } from "./intent.ts";

const oid = z.string().refine(fullOid);
const revision = z.strictObject({ commit: oid, tree: oid, testBlob: oid, lockBlob: oid });
const repositoryId = z.string().length(64).refine(fullOid);
const id = z.string().regex(/^[a-f0-9]{32}$/);
const target = revision.extend({
  scope: z.literal("local"), repository: repositoryId, command: z.literal(COMMAND), id,
});
const signed = envelopeSchema.strict().extend({ action: z.literal(ACTION), args: target, at: time });

const observation = z.strictObject({
  id, at: time, ms: z.int().nonnegative(),
  code: z.int().min(0).max(255).nullable(), signal: z.string().min(1).nullable(),
  complete: z.boolean(), stdout: z.string().max(64 * 1024), stderr: z.string(),
});
export type Observation = z.infer<typeof observation>;

/** A new disposable export, independently identified by the trusted harness.
 * runPlace starts the fixed child synchronously. No path or command parameter. */
export type Prepare = (request: Target) => Promise<{
  actual: Target;
  runPlace(): Promise<Observation>;
  dispose(): Promise<void>;
}>;

export type Attempt = Readonly<Target & {
  at: number;
  ms: number;
  result: "passed" | "failed" | "incomplete" | "not run";
}>;
export interface CheckView {
  selected: Target | null;
  state: "unavailable" | "ready" | "busy" | "refused";
  history: readonly Attempt[];
}

// This fixture pins the complete 29-test Node 26 piped report. Reject extra
// diagnostics, duplicate titles, directives, partial summaries and missing EOF.
function passed(stdout: string, ms: number): boolean {
  const lines = stdout.split("\n");
  const counts = ["tests 29", "suites 0", "pass 29", "fail 0", "cancelled 0", "skipped 0", "todo 0"];
  if (lines.length !== 29 + counts.length + 2 || lines.pop() !== "") return false;
  const duration = /^ℹ duration_ms (\d+(?:\.\d+)?)$/.exec(lines.pop()!);
  // Date.now() brackets the child at whole millisecond precision.
  if (!duration || +duration[1] <= 0 || +duration[1] > ms + 1) return false;
  if (!counts.every((count, i) => lines[29 + i] === "ℹ " + count)) return false;
  const titles = new Set<string>();
  for (const line of lines.slice(0, 29)) {
    const match = /^✔ ([^#\p{C}]+) \((\d+(?:\.\d+)?)ms\)$/u.exec(line);
    if (!match || !match[1].trim() || +match[2] > +duration[1]) return false;
    titles.add(match[1].trim());
  }
  return titles.size === 29;
}

function inspect(raw: unknown, request: Target, before: number, end: number): Pick<Attempt, "at" | "ms" | "result"> | undefined {
  const parsed = observation.safeParse(raw);
  if (!parsed.success) return;
  const { id, at, ms, code, signal, complete, stdout, stderr } = parsed.data;
  if (id !== request.id || at < before || at + ms > end || !complete || signal !== null || code === null) return;
  if (code !== 0) return { at, ms, result: "failed" };
  return { at, ms, result: stderr === "" && passed(stdout, ms) ? "passed" : "incomplete" };
}

function matches(actual: unknown, expected: Target): boolean {
  const parsed = target.safeParse(actual);
  return parsed.success && canonical(parsed.data) === canonical(expected);
}

const freshId = () => crypto.randomUUID().replaceAll("-", "");

export function createHandoffCheck({ repository, keys, prepare }: {
  repository: string;
  keys: Keys;
  prepare?: Prepare;
}) {
  repositoryId.parse(repository);
  let selected: Target | null = null;
  let busy = false;
  let refused = false;
  let history: readonly Attempt[] = Object.freeze([]);

  const read = (): CheckView => ({
    selected, history,
    state: typeof prepare !== "function" ? "unavailable" : busy ? "busy" : refused ? "refused" : "ready",
  });

  // Every change invalidates outstanding choices, including A -> B -> A.
  function select(value: Revision | null): CheckView {
    selected = null;
    refused = false;
    const parsed = revision.safeParse(value);
    if (parsed.success && Object.values(parsed.data).every((oid) => oid.length === parsed.data.commit.length)) {
      selected = Object.freeze({ ...parsed.data, repository, scope: "local", command: COMMAND, id: freshId() });
    }
    return read();
  }

  function cancel(id: string): CheckView {
    if (selected?.id === id) {
      selected = Object.freeze({ ...selected, id: freshId() });
      refused = false;
    }
    return read();
  }

  async function attempt(request: Target, at: number, prepare: Prepare): Promise<Attempt> {
    const start = Date.now();
    let run: Pick<Attempt, "at" | "ms" | "result"> | undefined;
    let result: Attempt["result"] = "not run";
    try {
      const copy = await prepare(request);
      try {
        if (typeof copy.dispose === "function" && typeof copy.runPlace === "function" &&
            matches(copy.actual, request) && selected === request && Math.abs(Date.now() - at) <= SIGNATURE_WINDOW_MS) {
          result = "incomplete";
          const before = Date.now();
          const observed = await copy.runPlace();
          run = inspect(observed, request, before, Date.now());
        }
      } finally {
        await copy.dispose();
      }
    } catch {
      // No adapter exception, output or path enters the page, even on cleanup failure.
      run = undefined;
    }
    return Object.freeze({ ...request, ...(run ?? { at: start, ms: Math.max(0, Date.now() - start), result }) });
  }

  async function submit(raw: unknown): Promise<CheckView> {
    const request = selected;
    if (!request || busy || typeof prepare !== "function") return read();
    busy = true;
    try {
      // Parse into a private copy before the first await. Keys.verify consumes
      // the nonce. A refused choice also expires, with no automatic re-sign.
      const call = signed.parse(raw);
      const { envelope } = await keys.verify(call);
      if (selected === request) {
        refused = envelope.nonce !== request.id || !matches(envelope.args, request);
        if (!refused) {
          const done = await attempt(request, envelope.at, prepare);
          history = Object.freeze([done, ...history].slice(0, 5));
        }
      }
    } catch {
      if (selected === request) refused = true;
    } finally {
      if (selected === request) selected = Object.freeze({ ...request, id: freshId() });
      busy = false;
    }
    return read();
  }

  return { read, select, cancel, submit };
}
