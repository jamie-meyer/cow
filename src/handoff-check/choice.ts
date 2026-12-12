import type { Envelope } from "../signing/envelope.ts";
import type { Target } from "./intent.ts";

export interface PageActions {
  sign(target: Target): Promise<Envelope>;
  submit(envelope: Envelope): Promise<void>;
  cancel(id: string): void;
}
export type Phase = "idle" | "review" | "signing" | "sent" | "error" | "closed";

/** One displayed choice. Latch synchronously, before signing or a React redraw. */
export function createChoice(target: Target, show: (phase: Phase) => void) {
  let phase: Phase = "idle";
  const is = (value: Phase) => phase === value;
  function move(next: Phase) {
    phase = next;
    show(next);
  }
  return {
    review() {
      if (phase === "idle") move("review");
    },
    cancel(actions: PageActions) {
      if (phase === "review" || phase === "signing" || phase === "error") {
        move("closed");
        actions.cancel(target.id);
      }
    },
    detach() {
      if (phase !== "idle") phase = "closed";
    },
    async confirm(actions: PageActions) {
      if (!is("review")) return;
      move("signing");
      try {
        const envelope = await actions.sign(target);
        if (!is("signing")) return;
        move("sent");
        await actions.submit(envelope);
      } catch {
        if (!is("closed")) move("error");
      }
    },
  };
}
