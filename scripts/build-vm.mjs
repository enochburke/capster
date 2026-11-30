import { randomBytes, randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import wabtFactory from "wabt";
import { opcodeNames } from "../runtime/opcodes.mjs";

function shuffle(items) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function shuffleDeclarations(wat, pattern) {
  const declarations = [...wat.matchAll(pattern)].map(([declaration]) => declaration);
  if (declarations.length < 2) throw new Error("Could not find interpreter declarations to shuffle");
  shuffle(declarations);
  let index = 0;
  return wat.replace(pattern, () => declarations[index++]);
}

export async function buildVm() {
  const wabt = await wabtFactory();
  const source = await readFile(new URL("../runtime/core.wat", import.meta.url), "utf8");
  const slots = shuffle(opcodeNames.map((_, slot) => slot));
  const opcodes = Object.fromEntries(opcodeNames.map((name, index) => [name, slots[index]]));
  const values = { ...opcodes, OPCODE_COUNT: slots.length };
  const names = new Map();
  const aliases = new Set();
  const rename = (name) => {
    if (!names.has(name)) {
      let alias;
      do { alias = "v" + randomBytes(6).toString("hex"); } while (aliases.has(alias));
      aliases.add(alias);
      names.set(name, alias);
    }
    return names.get(name);
  };
  const imports = /^  \(import .*\)$/gm;
  const handlers = /^  \(func \$(\w+) \(type \$step\)[\s\S]+?^  \(elem \(i32\.const \{\{\1\}\}\) \$\1\)$/gm;
  const wat = shuffleDeclarations(shuffleDeclarations(source, imports), handlers)
    .replace(/\(import "js" "(\w+)"/g, (_, name) => `(import "${rename("bridge")}" "${rename(name)}"`)
    .replace(/\(export "(\w+)"\)/g, (_, name) => `(export "${rename(name)}")`)
    .replace(/\{\{(\w+)\}\}/g, (_, name) => {
      if (!Object.hasOwn(values, name)) throw new Error(`Unknown interpreter instruction ${name}`);
      return String(values[name]);
    });
  const module = wabt.parseWat("core.wat", wat, { reference_types: true });
  try {
    module.resolveNames();
    module.validate();
    const core = module.toBinary({ write_debug_names: false }).buffer;
    const compiled = new WebAssembly.Module(core);
    const imports = WebAssembly.Module.imports(compiled);
    const exports = WebAssembly.Module.exports(compiled);
    if (imports.some(({ module, name }) => module !== names.get("bridge") || !aliases.has(name)) ||
        exports.some(({ name }) => !aliases.has(name)) ||
        WebAssembly.Module.customSections(compiled, "name").length) {
      throw new Error("Interpreter includes a non-generated ABI name or debug names");
    }
    return {
      opcodes,
      core,
      define: Object.fromEntries([...names].map(([name, alias]) => [`VM_ABI.${name}`, JSON.stringify(alias)])),
    };
  } finally {
    module.destroy();
  }
}
