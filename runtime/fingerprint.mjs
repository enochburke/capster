import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

export function createFingerprint(key) {
  const encoder = new TextEncoder();
  const mac = hmac.create(sha256, hexToBytes(key));
  return (text) => {
    const bytes = Uint8Array.from(encoder.encode(text));
    return bytesToHex(mac.clone().update(bytes).digest());
  };
}
