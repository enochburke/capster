import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";
import { build } from "esbuild";
import JavaScriptObfuscator from "javascript-obfuscator";
import wabtFactory from "wabt";
import { sealProgram } from "../runtime/image.mjs";
import { Op } from "../runtime/opcodes.mjs";
import { compilePolicy } from "./compile-policy.mjs";
import { releaseDiagnostics, releaseError } from "./diagnostics.mjs";
import { assertNoRuleLiterals, buildElementTable, buildRequestRuleset } from "./blocklists.mjs";
import privateIdentifiers from "./private-identifiers.json" with { type: "json" };

const flavor = process.argv[2] || "extension";
const root = new URL("../", import.meta.url);
const targets = {
  content: {
    browserApi: "browserApi",
    pageDocument: "globalThis.document",
    NativeMutationObserver: "globalThis.MutationObserver",
    NativeStyleSheet: "globalThis.CSSStyleSheet",
    readAdoptedSheets: "readAdoptedSheets",
    createSelectorMatcher: "createSelectorMatcher",
    findRuleCandidates: "findRuleCandidates",
    guardedCallback: "guardedCallback",
    makeWorkSet: "makeWorkSet",
    getWorkItems: "getWorkItems",
    emitError: "emitError",
  },
  background: {
    browserApi: "browserApi",
    NativePromise: "Promise",
    emitError: "emitError",
    listenForClick: "events.listeners[0]",
    listenForStartup: "events.listeners[1]",
    listenForInstall: "events.listeners[2]",
  },
};

async function compileInterpreter() {
  const wabt = await wabtFactory();
  const source = await readFile(new URL("runtime/core.wat", root), "utf8");
  const values = { ...Op, OPCODE_COUNT: 1 + Math.max(...Object.values(Op)) };
  const wat = source.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`Unknown interpreter instruction ${name}`);
    return String(values[name]);
  });
  const module = wabt.parseWat("core.wat", wat, { reference_types: true });
  try {
    module.resolveNames();
    module.validate();
    return module.toBinary({ write_debug_names: false }).buffer;
  } finally {
    module.destroy();
  }
}

function stripComments(code) {
  const comments = [];
  parse(code, { ecmaVersion: "latest", onComment: comments });
  for (const { start, end } of comments.reverse()) {
    const space = code.slice(start, end).replace(/[^\r\n]/g, " ");
    code = code.slice(0, start) + space + code.slice(end);
  }
  return code;
}

function containsIdentifier(text) {
  const lowercase = text.toLowerCase();
  return privateIdentifiers.some(identifier => lowercase.includes(identifier));
}

async function buildBundle(name, bindings, program, attempt) {
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const encodedKey = Buffer.from(keyBytes).toString("base64");
  if (containsIdentifier(encodedKey)) return;
  const buildKey = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const image = Buffer.from(await sealProgram(name, program, core, buildKey)).toString("base64");
  if (containsIdentifier(image)) return;
  const loader = `
    import { startMachine } from "./runtime/machine.mjs";
    import { openProgram } from "./runtime/image.mjs";
    import { browserApi, bufferBrowserEvents, emitError, findRuleCandidates, makeWorkSet, getWorkItems, guardedCallback, readAdoptedSheets } from "./runtime/browser.mjs";
    import { createSelectorMatcher } from "./runtime/selector-matcher.mjs";
    const decode = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));
    ${name === "background" ? "const events = bufferBrowserEvents([browserApi.action.onClicked, browserApi.runtime.onStartup, browserApi.runtime.onInstalled]);" : ""}
    async function boot() {
      const key = await crypto.subtle.importKey("raw", decode(${JSON.stringify(encodedKey)}), "AES-GCM", false, ["decrypt"]);
      const {program, coreBytes} = await openProgram(${JSON.stringify(name)}, decode(capsterImage), key);
      startMachine(program, [${Object.values(bindings).join(", ")}], coreBytes);
    }
    boot().catch(() => emitError(${JSON.stringify(releaseError)}))${name === "background" ? ".finally(events.finish)" : ""};
  `;
  const built = await build({
    stdin: { contents: loader, resolveDir: fileURLToPath(root) },
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    write: false,
    minify: true,
    legalComments: "none",
  });
  assertNoRuleLiterals([built.outputFiles[0].text]);
  if (containsIdentifier(built.outputFiles[0].text)) throw new Error("Personal identifier in bundled source");
  const native = await releaseDiagnostics(built.outputFiles[0].text, { vendor: true });
  const protectedLoader = JavaScriptObfuscator.obfuscate(native, {
    optionsPreset: "high-obfuscation",
    target: "browser-no-eval",
    seed: `capster/${name}.js/${attempt}`,
    selfDefending: false,
    debugProtection: false,
    debugProtectionInterval: 0,
    disableConsoleOutput: false,
    sourceMap: false,
  }).getObfuscatedCode();
  const bundle = stripComments(`((capsterImage) => { try {\n${protectedLoader}\n} catch { console.error(${JSON.stringify(releaseError)}); } })(${JSON.stringify(image)});`);
  if (!containsIdentifier(bundle)) return bundle;
}

const core = await compileInterpreter();
if (containsIdentifier(Buffer.from(core).toString("latin1"))) throw new Error("Personal identifier in interpreter");
const bundles = {};
if (flavor === "extension") {
  bundles["requests.json"] = buildRequestRuleset();
  if (containsIdentifier(JSON.stringify(JSON.parse(bundles["requests.json"])))) {
    throw new Error("Personal identifier in request rules");
  }
}
for (const [name, bindings] of Object.entries(targets)) {
  const source = await readFile(new URL(`${flavor}/${name}-policy.js`, root), "utf8");
  const policy = name === "content"
    ? `var elementFragments = ${JSON.stringify(buildElementTable())};\n${source}`
    : source;
  const program = compilePolicy(policy, Object.keys(bindings));
  assertNoRuleLiterals(program.constants);
  if (program.constants.some(value => typeof value === "string" && containsIdentifier(value))) {
    throw new Error("Personal identifier in policy constants");
  }
  let bundle;
  for (let attempt = 0; !bundle && attempt < 16; attempt++) {
    bundle = await buildBundle(name, bindings, program, attempt);
  }
  if (!bundle) throw new Error("Could not generate an identifier-free bundle");
  bundles[`${name}.js`] = bundle;
}
assertNoRuleLiterals(Object.values(bundles));
process.stdout.write(JSON.stringify(bundles));
