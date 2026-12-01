import { createHmac, randomBytes } from "node:crypto";
import blocklists from "../blocklists.json" with { type: "json" };

function literals(entries) {
  if (!Array.isArray(entries) || entries.some(value => typeof value !== "string" || !value.length)) {
    throw new Error("Blocklists must be arrays of nonempty strings");
  }
  return [...new Set(entries.map(value => value.toLowerCase()))];
}

const urlContains = literals(blocklists.urlContains);
const urlEndsWith = literals(blocklists.urlEndsWith);
const elementFragments = literals(blocklists.elementAttributeContains);
const protectedLiterals = literals([...urlContains, ...elementFragments, ...blocklists.releaseSubstringChecks]);

export function buildElementTable() {
  const key = randomBytes(32);
  const byPrefix = new Map();
  for (const value of elementFragments) {
    const prefix = value.slice(0, Math.min(2, value.length - 1));
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, new Map());
    const lengths = byPrefix.get(prefix);
    if (!lengths.has(value.length)) lengths.set(value.length, []);
    lengths.get(value.length).push(createHmac("sha256", key).update(value).digest("hex"));
  }
  const groups = Array.from(byPrefix, ([prefix, lengths]) => [prefix, [...lengths]]);
  return { key: key.toString("hex"), groups };
}

function urlCondition(value, suffix) {
  if (!/^[\x21-\x7e]+$/.test(value)) throw new Error("Use URL-encoded ASCII in request blocklists");
  if (/[|*^]/.test(value)) {
    const pattern = Array.from(value, char => "\\x" + char.charCodeAt(0).toString(16)).join("");
    return { regexFilter: pattern + (suffix ? "$" : "") };
  }
  const pattern = Array.from(value, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  return { urlFilter: JSON.rawJSON('"' + pattern + (suffix ? "|" : "") + '"') };
}

export function buildRequestRuleset() {
  const suffixPatterns = urlEndsWith.map(value => urlCondition(value, true));
  const patterns = [
    ...urlContains.map(value => urlCondition(value, false)),
    ...suffixPatterns,
  ];
  const conditions = [
    ...patterns.map(pattern => ({ initiatorDomains: ["capy.ai"], ...pattern })),
    ...suffixPatterns.map(pattern => ({ requestDomains: ["api.capy.ai"], ...pattern })),
  ];
  const rules = [];
  for (const condition of conditions) {
    for (const resourceScope of [{ excludedResourceTypes: ["main_frame"] }, { resourceTypes: ["main_frame"] }]) {
      rules.push({ id: rules.length + 1, action: { type: "block" }, condition: { ...condition, ...resourceScope, isUrlFilterCaseSensitive: false } });
    }
  }
  return JSON.stringify(rules);
}

export function assertNoRuleLiterals(strings) {
  for (const value of strings) {
    if (typeof value === "string" && protectedLiterals.some(literal => value.toLowerCase().includes(literal))) {
      throw new Error("Protected blocklist text in compiled policy or release asset");
    }
  }
}
