import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import wabtFactory from "wabt";
import { Op } from "../runtime/opcodes.mjs";

export async function buildVm() {
  const wabt = await wabtFactory();
  const source = await readFile(new URL("../runtime/core.wat", import.meta.url), "utf8");
  const values = { ...Op, OPCODE_COUNT: Object.keys(Op).length };
  const prefix = "v" + randomBytes(6).toString("hex");
  const names = { bridge: prefix };
  const rename = (name) => names[name] ??= prefix + Object.keys(names).length.toString(16);
  const wat = source
    .replace(/\(import "js" "(\w+)"/g, (_, name) => `(import "${names.bridge}" "${rename(name)}"`)
    .replace(/\(export "(\w+)"\)/g, (_, name) => `(export "${rename(name)}")`)
    .replace(/\{\{(\w+)\}\}/g, (_, name) => {
      if (!Object.hasOwn(values, name)) throw new Error(`Unknown interpreter instruction ${name}`);
      return String(values[name]);
    });
  const module = wabt.parseWat("core.wat", wat, { reference_types: true });
  try {
    module.resolveNames();
    module.validate();
    return {
      core: module.toBinary({ write_debug_names: false }).buffer,
      define: Object.fromEntries(Object.entries(names).map(([name, alias]) => [`VM_ABI.${name}`, JSON.stringify(alias)])),
    };
  } finally {
    module.destroy();
  }
}
