// The page's side of taking a place: its copy of the offers and records,
// kept current with the backend, and the card that says exactly what
// taking the place does before the person answers.

import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { placeRpcContract } from "./backend.ts";
import { NO_PLACES, PLACE_CHANGED, type PlaceMark, type PlaceState, type Waiting, offerCardText, partialText } from "./place.ts";

export function usePlaces(): PlaceState {
  const rpc = useRpc<typeof placeRpcContract>();
  const [state, setState] = useState<PlaceState>(NO_PLACES);
  const request = useRef(0);
  const reload = useCallback(() => {
    const seq = ++request.current;
    // Offers only add to the page: if they cannot be read it still shows its threads.
    rpc.call("place_state").then(
      (next) => {
        if (seq === request.current) setState(next);
      },
      () => undefined,
    );
  }, [rpc]);
  useEffect(reload, [reload]);
  useRealtime(PLACE_CHANGED, reload);
  return state;
}

/** What the card needs to know besides the mark: the titles, the threads under the thread before, and what waits on it. */
export interface PlaceCardFacts {
  title: string;
  beforeTitle: string;
  children: readonly string[];
  waiting: Waiting;
}

export function PlaceCard({ mark, facts, sending, note }: { mark: PlaceMark; facts: PlaceCardFacts | null; sending: boolean; note: string }) {
  const lines =
    mark.kind === "offer"
      ? facts
        ? offerCardText({ offer: mark.offer, ...facts })
        : [`continues “${mark.offer.beforeTitle}”: the thread before is not listed here, so what would move cannot be said. Esc decides later.`]
      : [partialText(mark.record), "1 finishes the steps not done · 2 takes back the steps done · Esc decides later"];
  return (
    <div className="cow-ans cow-perm" data-cow-place={mark.kind}>
      {lines.map((line, index) => (
        <p key={index} className="cow-perm-row">
          {line}
        </p>
      ))}
      {sending ? <p className="cow-perm-row">working…</p> : null}
      {note ? <p className="cow-perm-row">{note}</p> : null}
    </div>
  );
}
