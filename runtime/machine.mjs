function takeValues(stack, count) {
  const start = stack.length - count;
  const values = stack.slice(start);
  stack.length = start;
  return values;
}

function takeObject(stack, count) {
  const start = stack.length - count * 2;
  const object = {};
  for (let i = start; i < stack.length; i += 2) {
    Object.defineProperty(object, stack[i], {
      value: stack[i + 1],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  stack.length = start;
  return object;
}

export function startMachine(program, imports, coreBytes) {
  let run;
  const functions = program.functions.map(([entry, localCount, isAsync, formalCount]) => {
    function enter(args) {
      if (args.length > formalCount) args.length = formalCount;
      args.length = localCount;
      return run(entry, [], args);
    }
    if (isAsync) return async function (...args) { return enter(args); };
    return function (...args) { return enter(args); };
  });
  const shared = (value) => new WebAssembly.Global({ value: "externref" }, value);
  const read = (object, key) => object[key];
  const write = (object, key, value) => { object[key] = value; };
  const bridge = {
    constants: shared(program.constants),
    globals: shared(new Array(program.globalCount)),
    imports: shared(imports),
    functions: shared(functions),
    undefinedValue: () => undefined,
    push: (stack, value) => { stack.push(value); },
    pop: (stack) => stack.pop(),
    peek: (stack) => stack[stack.length - 1],
    read,
    write,
    readAt: read,
    writeAt: write,
    array: takeValues,
    object: takeObject,
    call: Reflect.apply,
    construct: (fn, args) => Reflect.construct(fn, args),
    truth: (value) => Boolean(value),
    add: (left, right) => left + right,
    less: (left, right) => left < right,
    equal: (left, right) => left === right,
    unequal: (left, right) => left !== right,
    not: (value) => !value,
    suspend(pc, stack, locals, pending) {
      return Promise.resolve(pending).then((value) => {
        stack.push(value);
        return run(pc, stack, locals);
      });
    },
  };
  const module = new WebAssembly.Module(coreBytes);
  const instance = new WebAssembly.Instance(module, { js: bridge });
  const memory = instance.exports.memory;
  const bytes = program.code.length * Uint32Array.BYTES_PER_ELEMENT;
  if (bytes > memory.buffer.byteLength) {
    memory.grow(Math.ceil((bytes - memory.buffer.byteLength) / 65536));
  }
  const words = new DataView(memory.buffer, 0, bytes);
  for (let i = 0; i < program.code.length; i++) {
    words.setUint32(i * Uint32Array.BYTES_PER_ELEMENT, program.code[i], true);
  }
  run = instance.exports.run;
  return functions[program.start]();
}
