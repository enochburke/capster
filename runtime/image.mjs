import { deflateSync, inflateSync } from "fflate/browser";

const nonceBytes = 12;
const tagBits = 128;
const wordBytes = Uint32Array.BYTES_PER_ELEMENT;
const maxImageBytes = 16 * 1024 * 1024;
const formatVersion = 1;

function requireImage(condition) {
  if (!condition) throw new RangeError("Invalid Capster image");
}

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function within(value, upper) {
  return Number.isSafeInteger(value) && value >= 0 && value <= upper;
}

function algorithm(target, record, iv) {
  requireImage(target === "background" || target === "content");
  const domain = JSON.stringify(["capster", formatVersion, target, record]);
  const additionalData = Uint8Array.from(new TextEncoder().encode(domain));
  return { name: "AES-GCM", iv, tagLength: tagBits, additionalData };
}

async function seal(target, record, bytes, key) {
  const iv = crypto.getRandomValues(new Uint8Array(nonceBytes));
  const ciphertext = await crypto.subtle.encrypt(algorithm(target, record, iv), key, bytes);
  const result = new Uint8Array(iv.length + ciphertext.byteLength);
  result.set(iv);
  result.set(new Uint8Array(ciphertext), iv.length);
  return result;
}

async function open(target, record, bytes, key) {
  requireImage(bytes.length >= nonceBytes + tagBits / 8);
  const iv = bytes.subarray(0, nonceBytes);
  const plaintext = await crypto.subtle.decrypt(algorithm(target, record, iv), key, bytes.subarray(nonceBytes));
  return Uint8Array.from(new Uint8Array(plaintext));
}

function pack(parts) {
  const total = parts.reduce((length, part) => length + wordBytes + part.length, 0);
  requireImage(within(total, maxImageBytes));
  const bytes = new Uint8Array(total);
  const header = view(bytes);
  let offset = 0;
  for (const part of parts) {
    header.setUint32(offset, part.length, true);
    bytes.set(part, offset + wordBytes);
    offset += wordBytes + part.length;
  }
  return bytes;
}

function reader(bytes) {
  let offset = 0;
  const header = view(bytes);
  return {
    take() {
      requireImage(offset + wordBytes <= bytes.length);
      const size = header.getUint32(offset, true);
      offset += wordBytes;
      requireImage(size > 0 && size <= bytes.length - offset);
      const part = bytes.subarray(offset, offset + size);
      offset += size;
      return part;
    },
    finish() {
      requireImage(offset === bytes.length);
    },
  };
}

function inflate(bytes, size) {
  requireImage(size > 0 && within(size, maxImageBytes));
  const output = inflateSync(bytes, { out: new Uint8Array(size + 1) });
  requireImage(output.length === size);
  return output;
}

function validate(metadata) {
  const { version, wordCount, coreSize, start, globalCount, functions, constants } = metadata;
  requireImage(version === formatVersion);
  requireImage(wordCount > 0 && within(wordCount, maxImageBytes / wordBytes));
  requireImage(coreSize > 0 && within(coreSize, maxImageBytes));
  requireImage(Array.isArray(functions) && functions.length > 0 && functions.length <= wordCount);
  requireImage(within(start, functions.length - 1) && within(globalCount, maxImageBytes / wordBytes));
  requireImage(Array.isArray(constants) && constants.every(value =>
    value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)));
  let previous = -1;
  for (const fn of functions) {
    requireImage(Array.isArray(fn) && fn.length === 4);
    const [entry, locals, async, formals] = fn;
    requireImage(within(entry, wordCount - 1) && entry > previous);
    requireImage(within(locals, maxImageBytes / wordBytes) && within(formals, locals) && typeof async === "boolean");
    previous = entry;
  }
  requireImage(functions[0][0] === 0);
}

export async function sealProgram(target, program, coreBytes, cryptoKey) {
  const { code, constants, functions, globalCount, start } = program;
  const metadata = { version: formatVersion, wordCount: code.length, coreSize: coreBytes.length, start, globalCount, functions, constants };
  validate(metadata);
  const json = new TextEncoder().encode(JSON.stringify(metadata));
  requireImage(within(json.length, maxImageBytes));
  const header = new Uint8Array(wordBytes);
  view(header).setUint32(0, json.length, true);
  const core = await seal(target, "core", deflateSync(coreBytes, { level: 9 }), cryptoKey);
  const records = await Promise.all(functions.map(([entry], index) => {
    const end = functions[index + 1]?.[0] ?? code.length;
    const bytes = new Uint8Array((end - entry) * wordBytes);
    const words = view(bytes);
    for (let pc = entry; pc < end; pc++) {
      requireImage(within(code[pc], 0xffffffff));
      words.setUint32((pc - entry) * wordBytes, code[pc], true);
    }
    return seal(target, index, deflateSync(bytes, { level: 9 }), cryptoKey);
  }));
  const body = pack([header, deflateSync(json, { level: 9 }), core, ...records]);
  return seal(target, "envelope", body, cryptoKey);
}

export async function openProgram(target, payloadBytes, cryptoKey) {
  requireImage(payloadBytes.length <= maxImageBytes + nonceBytes + tagBits / 8);
  const body = await open(target, "envelope", payloadBytes, cryptoKey);
  const parts = reader(body);
  const header = parts.take();
  requireImage(header.length === wordBytes);
  const json = inflate(parts.take(), view(header).getUint32(0, true));
  const metadata = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json));
  validate(metadata);
  const { wordCount, coreSize, start, globalCount, functions, constants } = metadata;
  const coreRecord = parts.take();
  const records = functions.map(() => parts.take());
  parts.finish();
  const code = new Uint32Array(wordCount);
  const [coreBytes] = await Promise.all([
    open(target, "core", coreRecord, cryptoKey).then(bytes => inflate(bytes, coreSize)),
    ...records.map(async (record, index) => {
      const entry = functions[index][0];
      const end = functions[index + 1]?.[0] ?? wordCount;
      const plaintext = await open(target, index, record, cryptoKey);
      const words = view(inflate(plaintext, (end - entry) * wordBytes));
      for (let pc = entry; pc < end; pc++) code[pc] = words.getUint32((pc - entry) * wordBytes, true);
    }),
  ]);
  return { program: { code, start, globalCount, functions, constants }, coreBytes };
}
