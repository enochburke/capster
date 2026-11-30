import { parse } from "acorn";

function reject(node, reason = node.type) {
  throw new Error(`Unsupported policy syntax at ${node.loc.start.line}:${node.loc.start.column + 1}: ${reason}`);
}

function register(map, name) {
  if (!map.has(name)) map.set(name, map.size);
  return map.get(name);
}

function variableName(node) {
  if (node.type !== "Identifier" || node.name === "undefined" || node.name === "arguments") {
    reject(node, "expected a simple variable name");
  }
  return node.name;
}

function collectVariables(node, variables) {
  switch (node.type) {
    case "Program":
    case "BlockStatement":
      for (const child of node.body) collectVariables(child, variables);
      break;
    case "IfStatement":
      collectVariables(node.consequent, variables);
      if (node.alternate) collectVariables(node.alternate, variables);
      break;
    case "ForStatement":
      if (node.init) collectVariables(node.init, variables);
      collectVariables(node.body, variables);
      break;
    case "VariableDeclaration":
      if (node.kind !== "var") reject(node, "only var declarations are supported");
      for (const declaration of node.declarations) register(variables, variableName(declaration.id));
      break;
  }
}

export function compilePolicy(source, imports, opcodes) {
  const binaryOps = new Map([
    ["+", opcodes.ADD],
    ["<", opcodes.LT],
    ["===", opcodes.EQ],
    ["!==", opcodes.NE],
  ]);
  const ast = parse(source, { ecmaVersion: 2022, locations: true });
  const importSlots = new Map(imports.map((name, index) => [name, index]));
  const globals = new Map();
  const functions = new Map();
  const constants = new Map();
  const metadata = [];
  const code = [];
  const declarations = ast.body.filter((node) => node.type === "FunctionDeclaration");
  collectVariables(ast, globals);
  for (const fn of declarations) {
    const name = variableName(fn.id);
    if (fn.generator || functions.has(name) || globals.has(name)) reject(fn, "conflicting or unsupported function declaration");
    functions.set(name, functions.size + 1);
  }

  function emit(op, ...operands) {
    if (!Number.isInteger(op)) throw new Error("Missing policy opcode");
    code.push(op, ...operands);
  }

  function jump(op) {
    emit(op, 0);
    return code.length - 1;
  }

  function patch(operand) {
    code[operand] = code.length;
  }

  function literal(value) {
    emit(opcodes.CONST, register(constants, value));
  }

  function identifier(node, locals, store = false) {
    const name = node.name;
    if (locals.has(name)) return emit(store ? opcodes.STORE_LOCAL : opcodes.LOCAL, locals.get(name));
    if (globals.has(name)) return emit(store ? opcodes.STORE_GLOBAL : opcodes.GLOBAL, globals.get(name));
    if (store) reject(node, `cannot assign ${name}`);
    if (functions.has(name)) return emit(opcodes.FUNCTION, functions.get(name));
    if (name === "undefined") return emit(opcodes.UNDEFINED);
    if (importSlots.has(name)) return emit(opcodes.IMPORT, importSlots.get(name));
    reject(node, `unknown binding ${name}`);
  }

  function member(node, locals) {
    expression(node.object, locals);
    if (node.computed) expression(node.property, locals);
    else if (node.property.type === "Identifier") literal(node.property.name);
    else reject(node.property);
  }

  function expression(node, locals) {
    switch (node.type) {
      case "Identifier":
        return identifier(node, locals);
      case "Literal":
        if (node.regex || node.bigint || (typeof node.value === "number" && !Number.isFinite(node.value))) reject(node);
        return literal(node.value);
      case "MemberExpression":
        member(node, locals);
        return emit(opcodes.GET);
      case "AssignmentExpression": {
        if (node.operator !== "=") reject(node, node.operator);
        if (node.left.type === "Identifier") {
          expression(node.right, locals);
          return identifier(node.left, locals, true);
        }
        if (node.left.type !== "MemberExpression") reject(node.left);
        member(node.left, locals);
        expression(node.right, locals);
        return emit(opcodes.SET);
      }
      case "ArrayExpression":
        for (const item of node.elements) {
          if (!item) reject(node, "sparse array");
          expression(item, locals);
        }
        return emit(opcodes.ARRAY, node.elements.length);
      case "ObjectExpression":
        for (const item of node.properties) {
          if (item.type !== "Property" || item.kind !== "init" || item.method) reject(item);
          if (item.computed) expression(item.key, locals);
          else if (item.key.type === "Identifier") literal(item.key.name);
          else if (item.key.type === "Literal") literal(item.key.value);
          else reject(item.key);
          expression(item.value, locals);
        }
        return emit(opcodes.OBJECT, node.properties.length);
      case "BinaryExpression":
        if (!binaryOps.has(node.operator)) reject(node, node.operator);
        expression(node.left, locals);
        expression(node.right, locals);
        return emit(binaryOps.get(node.operator));
      case "UnaryExpression":
        if (node.operator !== "!") reject(node, node.operator);
        expression(node.argument, locals);
        return emit(opcodes.NOT);
      case "LogicalExpression": {
        if (node.operator !== "&&" && node.operator !== "||") reject(node, node.operator);
        expression(node.left, locals);
        emit(opcodes.DUP);
        const done = jump(node.operator === "&&" ? opcodes.FALSE : opcodes.TRUE);
        emit(opcodes.POP);
        expression(node.right, locals);
        return patch(done);
      }
      case "CallExpression":
      case "NewExpression": {
        const method = node.type === "CallExpression" && node.callee.type === "MemberExpression";
        if (method) {
          member(node.callee, locals);
          emit(opcodes.PREPARE_METHOD);
        } else {
          expression(node.callee, locals);
        }
        for (const argument of node.arguments) expression(argument, locals);
        const operation = node.type === "NewExpression" ? opcodes.CONSTRUCT : method ? opcodes.METHOD : opcodes.CALL;
        return emit(operation, node.arguments.length);
      }
      case "AwaitExpression":
        expression(node.argument, locals);
        return emit(opcodes.AWAIT);
      default:
        reject(node);
    }
  }

  function statement(node, locals) {
    switch (node.type) {
      case "EmptyStatement":
        return;
      case "BlockStatement":
        for (const child of node.body) statement(child, locals);
        return;
      case "VariableDeclaration":
        for (const declaration of node.declarations) {
          if (!declaration.init) continue;
          expression(declaration.init, locals);
          identifier(declaration.id, locals, true);
          emit(opcodes.POP);
        }
        return;
      case "ExpressionStatement":
        expression(node.expression, locals);
        return emit(opcodes.POP);
      case "IfStatement": {
        expression(node.test, locals);
        const otherwise = jump(opcodes.FALSE);
        statement(node.consequent, locals);
        if (!node.alternate) return patch(otherwise);
        const done = jump(opcodes.JUMP);
        patch(otherwise);
        statement(node.alternate, locals);
        return patch(done);
      }
      case "ForStatement": {
        if (node.init?.type === "VariableDeclaration") statement(node.init, locals);
        else if (node.init) {
          expression(node.init, locals);
          emit(opcodes.POP);
        }
        const head = code.length;
        let done;
        if (node.test) {
          expression(node.test, locals);
          done = jump(opcodes.FALSE);
        }
        statement(node.body, locals);
        if (node.update) {
          expression(node.update, locals);
          emit(opcodes.POP);
        }
        emit(opcodes.JUMP, head);
        if (done !== undefined) patch(done);
        return;
      }
      case "ReturnStatement":
        if (node.argument) expression(node.argument, locals);
        else emit(opcodes.UNDEFINED);
        return emit(opcodes.RETURN);
      default:
        reject(node);
    }
  }

  function compileFunction(fn) {
    const locals = new Map();
    if (fn) {
      for (const param of fn.params) {
        const name = variableName(param);
        if (locals.has(name)) reject(param, "duplicate parameter");
        register(locals, name);
      }
      collectVariables(fn.body, locals);
    }
    metadata.push([code.length, locals.size, fn?.async ?? false, fn?.params.length ?? 0]);
    const body = fn ? fn.body.body : ast.body.filter((node) => node.type !== "FunctionDeclaration");
    for (const child of body) statement(child, locals);
    emit(opcodes.UNDEFINED);
    emit(opcodes.RETURN);
  }

  compileFunction(null);
  for (const fn of declarations) compileFunction(fn);
  return { code, constants: [...constants.keys()], functions: metadata, globalCount: globals.size, start: 0 };
}
