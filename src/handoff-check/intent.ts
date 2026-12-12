// Isolated fixture only. This action is deliberately outside PERSON_ACTIONS.
import { type Envelope, type PublicKey, signedText } from "../signing/envelope.ts";

export const ACTION = "prototype_cow_place_once";
export const COMMAND = "node --test test/place.test.ts";

export interface Revision {
  commit: string;
  tree: string;
  testBlob: string;
  lockBlob: string;
}

export type Target = Readonly<Revision & {
  scope: "local";
  repository: string;
  command: typeof COMMAND;
  id: string;
}>;

/** Make a fresh page key for a private fixture. Nothing goes in browser storage. */
export async function createCheckKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const key: PublicKey = { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! };
  const sign = async (target: Target, fingerprint: string): Promise<Envelope> => {
    const call = { action: ACTION, args: target, nonce: target.id, at: Date.now() };
    const bytes = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(signedText(call)));
    const sig = btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return { ...call, key: fingerprint, sig };
  };
  return { key, sign };
}
