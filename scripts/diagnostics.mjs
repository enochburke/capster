import { parse, parseExpressionAt } from "acorn";
import { full } from "acorn-walk";
import { generate } from "astring";
import { analyze } from "eslint-scope";
import { minify } from "terser";

export const releaseError = "Uh oh! This capybara found itself in some deep shit!";

const globalObjects = new Set(["globalThis", "self", "window"]);
const errors = new Set(["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError"]);
const options = { ecmaVersion: "latest", ranges: true };
const expression = (source) => parseExpressionAt(source, 0, options);
const empty = () => expression("void 0");
const sequence = (first, second) => ({ type: "SequenceExpression", expressions: [first, second] });

function property(node) {
  return node.computed ? node.property.value : node.property.name;
}

function isConsole(node, globals) {
  if (globals.has(node)) return node.name === "console";
  return node.type === "MemberExpression" && globals.has(node.object) &&
    globalObjects.has(node.object.name) && property(node) === "console";
}

function lowerCall(node, globals) {
  const callee = node.callee;
  const values = { type: "ArrayExpression", elements: node.arguments };
  if (globals.has(callee) && errors.has(callee.name)) {
    return sequence(values, { ...node, arguments: [{ type: "Literal", value: "error" }] });
  }
  if (callee.type !== "MemberExpression" || !isConsole(callee.object, globals)) return;
  const method = property(callee);
  if (typeof method !== "string") throw new Error("Use a named console method in the release source");
  const report = expression(`console.error(${JSON.stringify(releaseError)})`);
  let output;
  if (method === "assert") {
    const condition = { type: "MemberExpression", object: values, computed: true, property: expression("0") };
    output = { type: "ConditionalExpression", test: condition, consequent: empty(), alternate: report };
  } else {
    const fatal = ["error", "exception", "fatal"].includes(method);
    output = sequence(values, fatal ? report : empty());
  }
  if (node.optional || callee.optional) {
    const check = { type: "BinaryExpression", operator: "==", left: node.optional ? callee : callee.object, right: expression("null") };
    output = { type: "ConditionalExpression", test: check, consequent: empty(), alternate: output };
  }
  return output;
}

export async function releaseDiagnostics(source, { vendor = false } = {}) {
  const ast = parse(source, options);
  const globals = new Set(analyze(ast, { ecmaVersion: 2022 }).globalScope.through.map((ref) => ref.identifier));
  let changed = false;
  full(ast, (node) => {
    if (node.type !== "CallExpression" && node.type !== "NewExpression") return;
    const replacement = lowerCall(node, globals);
    if (replacement) {
      Object.assign(node, replacement);
      changed = true;
    }
  });
  if (!changed) return source;
  const result = await minify(generate(ast), {
    compress: { defaults: false, side_effects: true, unused: true, reduce_vars: vendor, pure_getters: vendor ? "strict" : false },
    mangle: false,
    format: { comments: false },
  });
  return result.code;
}
