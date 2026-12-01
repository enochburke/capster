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
    [VM_ABI.constants]: shared(program.constants),
    [VM_ABI.globals]: shared(new Array(program.globalCount)),
    [VM_ABI.imports]: shared(imports),
    [VM_ABI.functions]: shared(functions),
    [VM_ABI.undefinedValue]: () => undefined,
    [VM_ABI.push]: (stack, value) => { stack.push(value); },
    [VM_ABI.pop]: (stack) => stack.pop(),
    [VM_ABI.peek]: (stack) => stack[stack.length - 1],
    [VM_ABI.read]: read,
    [VM_ABI.write]: write,
    [VM_ABI.readAt]: read,
    [VM_ABI.writeAt]: write,
    [VM_ABI.array]: takeValues,
    [VM_ABI.object]: takeObject,
    [VM_ABI.call]: Reflect.apply,
    [VM_ABI.construct]: (fn, args) => Reflect.construct(fn, args),
    [VM_ABI.truth]: (value) => Boolean(value),
    [VM_ABI.add]: (left, right) => left + right,
    [VM_ABI.less]: (left, right) => left < right,
    [VM_ABI.equal]: (left, right) => left === right,
    [VM_ABI.unequal]: (left, right) => left !== right,
    [VM_ABI.not]: (value) => !value,
    [VM_ABI.suspend](pc, stack, locals, pending) {
      return Promise.resolve(pending).then((value) => {
        stack.push(value);
        return run(pc, stack, locals);
      });
    },
  };
  const module = new WebAssembly.Module(coreBytes);
  const instance = new WebAssembly.Instance(module, { [VM_ABI.bridge]: bridge });
  const memory = instance.exports[VM_ABI.memory];
  const bytes = program.code.length * Uint32Array.BYTES_PER_ELEMENT;
  if (bytes > memory.buffer.byteLength) {
    memory.grow(Math.ceil((bytes - memory.buffer.byteLength) / 65536));
  }
  const words = new DataView(memory.buffer, 0, bytes);
  for (let i = 0; i < program.code.length; i++) {
    words.setUint32(i * Uint32Array.BYTES_PER_ELEMENT, program.code[i], true);
  }
  run = instance.exports[VM_ABI.run];
  return functions[program.start]();
}
