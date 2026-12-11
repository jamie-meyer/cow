// Taking a place, wired to bb: the service with bb's thread calls, one
// read-only RPC method for the page, and a realtime topic when anything
// changes. The answer itself is a signed call (place_decide), dispatched in
// signing/backend.ts: there is no unsigned way to it.

import { type BbPluginApi, defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { listThreads, toFacts } from "../activity.ts";
import type { Kv } from "../kv.ts";
import type { ProjectMark } from "../shared.ts";
import { PLACE_CHANGED, type PlaceOffer, type PlaceRecord } from "./place.ts";
import { type PlaceAnswer, type Places, createPlaces } from "./service.ts";


export const placeRpcContract = defineRpcContract({
  /** The open offers and every record of a place taken. Only reads. */
  place_state: {
    input: z.null(),
    output: z.custom<{ enabled: boolean; offers: PlaceOffer[]; records: PlaceRecord[] }>(),
  },
});

export interface PlaceWiring {
  kv: Kv;
  enabled: () => boolean;
  mains: () => Promise<Readonly<Record<string, string>>>;
  chooseMain: (projectId: string, threadId: string | null) => Promise<unknown>;
  mark: (threadId: string) => Promise<ProjectMark | null>;
  setMark: (threadId: string, mark: ProjectMark | null) => Promise<void>;
  lead: (threadId: string) => { main: boolean; project: boolean; projectBrief: boolean };
  brief: (threadId: string, text: string) => boolean;
  log: (entry: { threadId: string; beforeId: string; answer: PlaceAnswer; what: string }, by: string) => Promise<void>;
}

export async function registerPlaces(bb: BbPluginApi, wiring: PlaceWiring): Promise<Places> {
  const places = createPlaces({
    kv: wiring.kv,
    now: Date.now,
    enabled: wiring.enabled,
    thread: async (threadId) => {
      const [found] = await bb.sdk.threads.list({ threadIds: [threadId], limit: 1, includeHidden: true });
      return found && found.id === threadId ? toFacts(found) : null;
    },
    threads: async () => (await listThreads(bb.sdk.threads)).threads,
    update: async (update) => {
      await bb.sdk.threads.update(update);
    },
    mains: wiring.mains,
    chooseMain: async (projectId, threadId) => {
      await wiring.chooseMain(projectId, threadId);
    },
    mark: wiring.mark,
    setMark: wiring.setMark,
    lead: wiring.lead,
    brief: wiring.brief,
    send: async (threadId, text) => {
      await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] });
    },
    log: wiring.log,
    changed: () => bb.realtime.publish(PLACE_CHANGED, {}),
    warn: (text) => bb.log.warn(text),
  });
  await places.load().catch((cause: unknown) => bb.log.warn(`could not read the offers to take a place: ${String(cause)}`));
  bb.rpc.register(placeRpcContract, { place_state: async () => places.state() });
  return places;
}
