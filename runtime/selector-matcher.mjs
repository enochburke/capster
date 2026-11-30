import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

export function createSelectorMatcher({ key, rules }, marker, active) {
  const encoder = new TextEncoder();
  const mac = hmac.create(sha256, hexToBytes(key));
  const attributesOf = Object.getOwnPropertyDescriptor(Element.prototype, "attributes").get;
  const byPrefix = new Map();
  for (const { prefix, length, hash } of rules) {
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, new Map());
    const lengths = byPrefix.get(prefix);
    if (!lengths.has(length)) lengths.set(length, new Set());
    lengths.get(length).add(hash);
  }

  function fingerprint(text) {
    const bytes = Uint8Array.from(encoder.encode(text));
    return bytesToHex(mac.clone().update(bytes).digest());
  }

  function containsFragment(text) {
    const value = text.toLowerCase();
    for (const [prefix, lengths] of byPrefix) {
      let offset = value.indexOf(prefix);
      while (offset !== -1 && offset < value.length) {
        for (const [length, hashes] of lengths) {
          const end = offset + length;
          if (end <= value.length && hashes.has(fingerprint(value.slice(offset, end)))) return true;
        }
        offset = value.indexOf(prefix, offset + 1);
      }
    }
    return false;
  }

  return (element) => {
    const attributes = attributesOf.call(element);
    for (let i = 0; i < attributes.length; i++) {
      const attribute = attributes[i];
      if (attribute.name === marker || attribute.name === active) continue;
      if (containsFragment(attribute.name) || containsFragment(attribute.value)) return true;
    }
    return false;
  };
}
