import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";
import { build } from "esbuild";
import JavaScriptObfuscator from "javascript-obfuscator";
import { sealProgram } from "../runtime/image.mjs";
import { buildVm } from "./build-vm.mjs";
import { compilePolicy } from "./compile-policy.mjs";
import { releaseDiagnostics, releaseError } from "./diagnostics.mjs";
import { assertNoRuleLiterals, buildElementTable, buildRequestRuleset } from "./blocklists.mjs";
import privateIdentifiers from "./private-identifiers.json" with { type: "json" };

const root = new URL("../", import.meta.url);
const targets = {
  content: {
    browserApi: "browserApi",
    pageDocument: "globalThis.document",
    NativeMutationObserver: "globalThis.MutationObserver",
    NativeStyleSheet: "globalThis.CSSStyleSheet",
    NativeArray: "Array",
    NativeSet: "Set",
    NativeObject: "Object",
    NativeElement: "globalThis.Element",
    NativeNodeFilter: "globalThis.NodeFilter",
    readAdoptedSheets: "readAdoptedSheets",
    createFingerprint: "createFingerprint",
    guardedCallback: "guardedCallback",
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

function scriptLiterals(code, comments) {
  const literals = [];
  parse(code, {
    ecmaVersion: "latest",
    onComment: comments,
    onToken({ type, value }) {
      if ((type.label === "string" || type.label === "template") && typeof value === "string") literals.push(value);
    },
  });
  return literals;
}

function stripComments(code, comments) {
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
    import { browserApi, bufferBrowserEvents, emitError, guardedCallback, readAdoptedSheets } from "./runtime/browser.mjs";
    import { createFingerprint } from "./runtime/fingerprint.mjs";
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
    define,
  });
  const bundled = built.outputFiles[0].text;
  if (/\bVM_ABI\b/.test(bundled)) throw new Error("Unresolved interpreter bridge name");
  const surface = [bundled, ...scriptLiterals(bundled)];
  assertNoRuleLiterals(surface);
  if (surface.some(containsIdentifier)) throw new Error("Personal identifier in bundled source");
  const native = await releaseDiagnostics(bundled, { vendor: true });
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
  const entry = `((capsterImage) => { try {\n${protectedLoader}\n} catch { console.error(${JSON.stringify(releaseError)}); } })(${JSON.stringify(image)});`;
  const comments = [];
  const literals = scriptLiterals(entry, comments);
  const bundle = stripComments(entry, comments);
  const output = [bundle, ...literals];
  assertNoRuleLiterals(output);
  if (!output.some(containsIdentifier)) return bundle;
}

const { core, define, opcodes } = await buildVm();
const coreText = Buffer.from(core).toString("latin1");
assertNoRuleLiterals([coreText]);
if (containsIdentifier(coreText)) throw new Error("Personal identifier in interpreter");
const bundles = { "requests.json": buildRequestRuleset() };
assertNoRuleLiterals([bundles["requests.json"]]);
if (containsIdentifier(JSON.stringify(JSON.parse(bundles["requests.json"])))) {
  throw new Error("Personal identifier in request rules");
}
const matcher = await readFile(new URL("extension/matcher-policy.js", root), "utf8");
for (const [name, bindings] of Object.entries(targets)) {
  const source = await readFile(new URL(`extension/${name}-policy.js`, root), "utf8");
  const policy = name === "content"
    ? `var elementFragments = ${JSON.stringify(buildElementTable())};\n${matcher}\n${source}`
    : source;
  const program = compilePolicy(policy, Object.keys(bindings), opcodes);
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
process.stdout.write(JSON.stringify(bundles));
