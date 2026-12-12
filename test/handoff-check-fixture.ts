import { createLogStore } from "../src/caps/logstore.ts";
import { createHandoffCheck, type Prepare } from "../src/handoff-check/check.ts";
import { sha256Hex, verifyP256 } from "../src/signing/backend.ts";
import type { PublicKey } from "../src/signing/envelope.ts";
import { createKeys } from "../src/signing/keys.ts";
import { memoryKv } from "./memory.ts";

/** Trusted setup for one isolated page. Never uses Cow's live key store. */
export async function enrollCheck(key: PublicKey, repository: string, prepare?: Prepare) {
  const kv = memoryKv();
  const log = createLogStore({ kv, now: Date.now, hash: sha256Hex });
  const keys = createKeys({
    kv, now: Date.now, hash: sha256Hex, verify: verifyP256, log,
    resetPath: "", takeResetFile: async () => false, changed: () => {},
  });
  const { fingerprint } = await keys.enrol(key, "Handoff fixture");
  return { fingerprint, check: createHandoffCheck({ keys, repository, prepare }) };
}
